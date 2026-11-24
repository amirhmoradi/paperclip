import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.ts";
import { BOUNDED_TRANSIENT_HEARTBEAT_RETRY_MAX_ATTEMPTS } from "../services/heartbeat/retries.ts";
import {
  SERVER_RESTART_RETRY_MAX_ATTEMPTS, SERVER_RESTART_RETRY_REASON, SERVER_RESTART_RETRY_WINDOW_MS,
} from "../services/execution-recovery-attempt.ts";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

const support = await getEmbeddedPostgresTestSupport();
const MINUTE = 60_000;
// What a legacy ACPX run records when it stops mid-turn: the next run continues the conversation.
const resultJson = { conversationContinuation: "continue_conversation_v1" };

// Pins the infrastructure-interruption rule seen on 2026-11-17: an ACP
// disconnect (`acpx_turn_failed`) and a deploy's graceful shutdown
// (`server_shutdown_interrupted`) each take a bounded automatic retry lane, and
// no stranded recovery action opens while that lane has budget. The observed
// chain was 6dc93bff (acpx_turn_failed) → ced1dff2 (transient_failure 1,
// acpx_turn_failed) → 01b9108e (transient_failure 2, server_shutdown_interrupted)
// → 967dd815 (server_restart 1, succeeded).
describe("infrastructure interruption retry lanes", () => {
  it("keeps the lane caps that the observed recovery relied on", () => {
    // Raising a cap is fine; lowering one would strand chains like the one above.
    expect(BOUNDED_TRANSIENT_HEARTBEAT_RETRY_MAX_ATTEMPTS).toBeGreaterThanOrEqual(2);
    expect(SERVER_RESTART_RETRY_MAX_ATTEMPTS).toBeGreaterThanOrEqual(6);
    expect(SERVER_RESTART_RETRY_WINDOW_MS).toBeLessThanOrEqual(60 * MINUTE);
  });
});

(support.supported ? describe : describe.skip)("infrastructure interruptions recover without a stranded recovery action", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("infra-interruption-retry-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.execute(sql`truncate companies cascade`);
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const finishedAt = new Date(Date.now() - 5 * MINUTE);
    const issuePrefix = `I${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Infra", issuePrefix, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Board", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Backend Lead", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      runtimeMode: "legacy", status: "failed", errorCode: "acpx_turn_failed", error: "ACP connection closed", resultJson,
      startedAt: new Date(finishedAt.getTime() - MINUTE), finishedAt, createdAt: new Date(finishedAt.getTime() - 2 * MINUTE),
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_continuation_needed" } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Platform work", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user", executionRunId: runId, executionLockedAt: finishedAt, issueNumber: 1, identifier: `${issuePrefix}-1` });
    await db.update(heartbeatRuns).set({ scopeKind: "issue", issueId }).where(eq(heartbeatRuns.id, runId));
    return { companyId, agentId, issueId, runId };
  }

  /** One recovery sweep: it must continue the chain, never open a stranded recovery action. */
  async function sweep(f: Awaited<ReturnType<typeof seed>>, predecessor: string) {
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    expect(await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.issueId),
      eq(issueRecoveryActions.kind, "stranded_assigned_issue")))).toEqual([]);
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.status).toBe("in_progress");
    const children = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, predecessor));
    expect(children).toHaveLength(1);
    return children[0]!;
  }

  /** The scheduled retry ran and ended the way the infrastructure ended it. */
  async function end(runId: string, outcome: "acp_disconnect" | "server_shutdown") {
    const finishedAt = new Date(Date.now() - 5 * MINUTE);
    await db.update(heartbeatRuns).set(outcome === "acp_disconnect"
      ? { status: "failed", errorCode: "acpx_turn_failed", error: "ACP connection closed", startedAt: finishedAt, finishedAt, resultJson }
      : { status: "interrupted", errorCode: "server_shutdown_interrupted", error: "Server shut down", startedAt: finishedAt, finishedAt,
        resultJson })
      .where(eq(heartbeatRuns.id, runId));
  }

  it("continues ACP disconnects in the transient lane, then several back-to-back shutdowns in the server-restart lane", async () => {
    const f = await seed();
    let predecessor: string = f.runId;
    // The two ACP disconnects of the observed chain spend the transient lane.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const retry = await sweep(f, predecessor);
      expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "transient_failure", scheduledRetryAttempt: attempt });
      predecessor = retry.id;
      await end(predecessor, attempt === 2 ? "server_shutdown" : "acp_disconnect");
    }
    // Shutdowns are not failures: every one continues until the window's own cap.
    for (let attempt = 1; attempt <= SERVER_RESTART_RETRY_MAX_ATTEMPTS; attempt += 1) {
      const retry = await sweep(f, predecessor);
      expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: SERVER_RESTART_RETRY_REASON,
        scheduledRetryAttempt: attempt });
      expect(retry.contextSnapshot?.executionRetryAccounting).toMatchObject({ failureRetries: 2, serverRestarts: attempt });
      predecessor = retry.id;
      await end(predecessor, "server_shutdown");
    }
  }, 120_000);

  it("continues a shutdown that lands right after a single ACP disconnect", async () => {
    const f = await seed();
    const first = await sweep(f, f.runId);
    expect(first).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
    await end(first.id, "server_shutdown");
    const second = await sweep(f, first.id);
    expect(second).toMatchObject({ scheduledRetryReason: SERVER_RESTART_RETRY_REASON, scheduledRetryAttempt: 1 });
    // The shutdown left the failure budget as it was: one more ACP disconnect still retries.
    await end(second.id, "acp_disconnect");
    expect(await sweep(f, second.id)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2 });
  }, 120_000);
});
