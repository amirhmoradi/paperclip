import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, approvals, companies, createDb, heartbeatRuns, issueApprovals, issueComments,
  issueRecoveryActions, issueRelations, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { ISSUE_BLOCKED_WITHOUT_BLOCKERS_WAKE_REASON } from "@paperclipai/shared";
import { recoveryService } from "../services/recovery/service.js";
import {
  BLOCKED_WITHOUT_BLOCKERS_ATTENTION_ACTION, BLOCKED_WITHOUT_BLOCKERS_QUIET_THRESHOLD_MS, blockedWithoutBlockersWakeKey,
} from "../services/recovery/blocked-without-blockers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);

// ODIAA-2134 sat blocked for three days with no first-class blocker: the
// dependency backstop counted it as not ready, and nothing else woke it.
(support.supported ? describe : describe.skip)("issue_blocked_without_blockers wakes", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("blocked-without-blockers-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  // Records each wake the way the queue does, so the idempotency check sees it.
  function wakeRecorder(companyId: string) {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function fixture(blockedHoursAgo = 25) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Quiet", issuePrefix: `Q${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "engineer", status: "idle" });
    const blockedTransitionAt = hoursAgo(blockedHoursAgo);
    const [issue] = await db.insert(issues).values({ companyId, title: "Blocked, nothing recorded", status: "blocked",
      assigneeAgentId: agentId, blockedTransitionAt }).returning();
    const { calls, enqueueWakeup } = wakeRecorder(companyId);
    const service = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });
    const sweep = (opts: { issueId?: string; onDeferredDeadline?: (at: number) => void } = {}) =>
      service.reconcileResolvedDependencyWakeBackstop({ companyId, ...opts });
    return { companyId, agentId, issue, blockedTransitionAt, calls, sweep };
  }

  /** The agent's run for the wake ended, and the agent blocked the issue again on its own. */
  async function settleWakeAndReblock(f: Awaited<ReturnType<typeof fixture>>, cycleHoursAgo: number) {
    const cycle = hoursAgo(cycleHoursAgo);
    await db.update(agentWakeupRequests).set({ status: "completed", requestedAt: hoursAgo(cycleHoursAgo + 1) })
      .where(eq(agentWakeupRequests.companyId, f.companyId));
    await db.update(issues).set({ blockedTransitionAt: cycle }).where(eq(issues.id, f.issue.id));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.agentId, agentId: f.agentId,
      action: "issue.updated", entityType: "issue", entityId: f.issue.id, details: { status: "blocked" }, createdAt: cycle });
    return cycle;
  }

  it("wakes the assignee once per blocked cycle, asking it to record the wait or move the issue", async () => {
    const f = await fixture();
    const first = await f.sweep();
    await f.sweep();
    expect(first).toMatchObject({ blockedWithoutBlockersWoken: 1, notReadySkipped: 0, issueIds: [f.issue.id] });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ agentId: f.agentId, input: {
      reason: ISSUE_BLOCKED_WITHOUT_BLOCKERS_WAKE_REASON,
      idempotencyKey: blockedWithoutBlockersWakeKey(f.issue.id, f.blockedTransitionAt),
      payload: { issueId: f.issue.id, blockedWithoutBlockers: { blockedSince: f.blockedTransitionAt.toISOString(), quietThresholdHours: 24 } },
      contextSnapshot: { issueId: f.issue.id, wakeReason: ISSUE_BLOCKED_WITHOUT_BLOCKERS_WAKE_REASON },
      issueStateGuard: { statuses: ["blocked"], assigneeAgentId: f.agentId },
    } });
    // Completed, the wake still counts for this cycle.
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersWoken: 0, existingWakeSkipped: 1 });
    const activity = await db.select().from(activityLog).where(eq(activityLog.action, "issue.blocked_without_blockers_wake_emitted"));
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ entityId: f.issue.id, actorType: "system", agentId: f.agentId });
  });

  it("stays quiet inside the threshold and asks to be checked again when it passes", async () => {
    const f = await fixture(2);
    const deadlines: number[] = [];
    const result = await f.sweep({ issueId: f.issue.id, onDeferredDeadline: at => deadlines.push(at) });
    expect(result).toMatchObject({ blockedWithoutBlockersQuiet: 1, blockedWithoutBlockersWoken: 0 });
    expect(deadlines).toEqual([f.blockedTransitionAt.getTime() + BLOCKED_WITHOUT_BLOCKERS_QUIET_THRESHOLD_MS]);
    expect(f.calls).toEqual([]);
  });

  it("does not wake an issue that has a blocker, or no recorded blocked cycle", async () => {
    const withBlocker = await fixture();
    const [open] = await db.insert(issues).values({ companyId: withBlocker.companyId, title: "Open blocker", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId: withBlocker.companyId, issueId: open.id, relatedIssueId: withBlocker.issue.id, type: "blocks" });
    expect(await withBlocker.sweep()).toMatchObject({ notReadySkipped: 1, blockedWithoutBlockersWoken: 0 });
    const noCycle = await fixture();
    await db.update(issues).set({ blockedTransitionAt: null }).where(eq(issues.id, noCycle.issue.id));
    expect(await noCycle.sweep()).toMatchObject({ notReadySkipped: 1, blockedWithoutBlockersWoken: 0 });
    expect([...withBlocker.calls, ...noCycle.calls]).toEqual([]);
  });

  it.each([
    ["a pending interaction", "interactionSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issue.id, kind: "request_confirmation",
        status: "pending", payload: { version: 1, prompt: "Ship it?" } as never });
    }],
    ["a pending approval", "interactionSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval",
        status: "pending", payload: { title: "Spend" } }).returning();
      await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issue.id, approvalId: approval.id });
    }],
    ["an open child", "blockedWithoutBlockersWaitSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(issues).values({ companyId: f.companyId, title: "Child", status: "in_progress", parentId: f.issue.id });
    }],
    ["an open recovery action", "blockedWithoutBlockersWaitSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issue.id, kind: "run_recovery",
        status: "escalated", ownerType: "board", cause: "execution_recovery_budget_exhausted", fingerprint: "f", nextAction: "Retry" });
    }],
    ["an unblock request owned by the board", "blockedWithoutBlockersWaitSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(issues).set({ unblockDescriptor: { owner: "board", action: "Approve the vendor" } }).where(eq(issues.id, f.issue.id));
    }],
    ["a queued wake", "livePathSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
        triggerDetail: "system", reason: "issue_commented", payload: { issueId: f.issue.id }, status: "queued" });
    }],
    ["a running run", "livePathSkipped", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
        contextSnapshot: { issueId: f.issue.id } });
    }],
  ] as const)("does not wake while the issue waits on %s", async (_label, counter, arrange) => {
    const f = await fixture();
    await arrange(f);
    expect(await f.sweep()).toMatchObject({ [counter]: 1, blockedWithoutBlockersWoken: 0 });
    expect(f.calls).toEqual([]);
  });

  it("still wakes when the unblock request names the assignee itself", async () => {
    const f = await fixture();
    await db.update(issues).set({ unblockDescriptor: { owner: { agentId: f.agentId }, action: "Finish the draft" } })
      .where(eq(issues.id, f.issue.id));
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersWoken: 1 });
  });

  it("retries a wake the agent refused, without counting the refusal as this cycle's wake", async () => {
    const f = await fixture();
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      triggerDetail: "system", reason: "heartbeat.wakeOnDemand.disabled", payload: { issueId: f.issue.id },
      idempotencyKey: blockedWithoutBlockersWakeKey(f.issue.id, f.blockedTransitionAt), status: "skipped" });
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersWoken: 1 });
  });

  it("posts one board notice instead of a second wake when the assignee re-blocks the same way", async () => {
    const f = await fixture(72);
    await f.sweep();
    expect(f.calls).toHaveLength(1);
    const cycle = await settleWakeAndReblock(f, 30);

    const flagged = await f.sweep();
    await f.sweep();
    expect(flagged).toMatchObject({ blockedWithoutBlockersWoken: 0, blockedWithoutBlockersAttentionPosted: 1 });
    expect(f.calls).toHaveLength(1);
    const notices = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ authorType: "system",
      presentation: expect.objectContaining({ kind: "system_notice", title: expect.stringMatching(/needs attention/i) }) });
    const attention = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issue.id),
      eq(activityLog.action, BLOCKED_WITHOUT_BLOCKERS_ATTENTION_ACTION)));
    expect(attention).toHaveLength(1);
    expect(attention[0]!.details).toMatchObject({ blockedTransitionAt: cycle.toISOString(), commentId: notices[0]!.id });
  });

  // A routine creates a new issue each run, so its blocked run issue moved to
  // todo "for the next run" is never picked up again (ODIAA-2886).
  it("tells a routine run's issue to close as done or cancelled, not to move to todo", async () => {
    const f = await fixture(72);
    await db.update(issues).set({ originKind: "routine_execution" }).where(eq(issues.id, f.issue.id));
    await f.sweep();
    expect(f.calls[0]!.input.contextSnapshot.blockedWithoutBlockers).toMatchObject({ originKind: "routine_execution" });
    await settleWakeAndReblock(f, 30);
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersAttentionPosted: 1 });
    const [notice] = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(notice!.body).toContain("mark it done or cancelled");
    expect(notice!.body).toContain("Do not move it to todo to wait for the next routine run");
    expect(notice!.body).not.toContain("move it to todo or done");
  });

  it("wakes again when someone other than the assignee opened the new blocked cycle", async () => {
    const f = await fixture(72);
    await f.sweep();
    const cycle = hoursAgo(30);
    await db.update(agentWakeupRequests).set({ status: "completed", requestedAt: hoursAgo(31) })
      .where(eq(agentWakeupRequests.companyId, f.companyId));
    await db.update(issues).set({ blockedTransitionAt: cycle }).where(eq(issues.id, f.issue.id));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "board-user",
      action: "issue.updated", entityType: "issue", entityId: f.issue.id, details: { status: "blocked" }, createdAt: cycle });
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersWoken: 1, blockedWithoutBlockersAttentionPosted: 0 });
    expect(f.calls.map(call => call.input.idempotencyKey))
      .toEqual([blockedWithoutBlockersWakeKey(f.issue.id, f.blockedTransitionAt), blockedWithoutBlockersWakeKey(f.issue.id, cycle)]);
  });

  it("starts over after a person moves the issue, even if the assignee re-blocks it later", async () => {
    const f = await fixture(72);
    await f.sweep();
    const cycle = await settleWakeAndReblock(f, 30);
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "board-user",
      action: "issue.updated", entityType: "issue", entityId: f.issue.id,
      details: { status: "todo", changes: { status: { from: "blocked", to: "todo" } } }, createdAt: new Date(cycle.getTime() - 60_000) });
    expect(await f.sweep()).toMatchObject({ blockedWithoutBlockersWoken: 1, blockedWithoutBlockersAttentionPosted: 0 });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id))).toEqual([]);
  });

  it("does not post twice when two sweeps race for the same cycle", async () => {
    const f = await fixture(72);
    await f.sweep();
    await settleWakeAndReblock(f, 30);
    const results = await Promise.all([f.sweep(), f.sweep({ issueId: f.issue.id })]);
    expect(results.reduce((total, result) => total + result.blockedWithoutBlockersAttentionPosted, 0)).toBe(1);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id))).toHaveLength(1);
  });
});
