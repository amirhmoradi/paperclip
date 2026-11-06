import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("suppressed legacy disposition repair", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("legacy-repair-suppressed-"); db = createDb(temporary.connectionString); }, 90_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Suppressed repair", issuePrefix: `S${companyId.slice(0, 6)}`, defaultResponsibleUserId: "board" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the export", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "board" });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", contextSnapshot: { issueId }, livenessState: "blocked", resultJson: { summary: "All done. Need approval. I will continue." } });
    const recovery = () => recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }),
    });
    const issue = async () => (await db.select().from(issues).where(eq(issues.id, issueId)))[0];
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    return { companyId, agentId, issueId, sourceRunId, recovery, issue, actions };
  }

  async function park(f: Awaited<ReturnType<typeof fixture>>) {
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee_on_accept",
      requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve the plan?" } }).returning();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
    return card;
  }

  it("does not hold or block a parked review after the dispatch gate suppresses a promoted repair", async () => {
    const f = await fixture();
    await f.recovery().reconcileLegacyContinuation(f.sourceRunId);
    const [repair] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "queued")));
    expect(repair.contextSnapshot?.legacyDispositionEpisode).toBeTruthy();
    // The source run parks the task while the repair wake waits for promotion.
    const card = await park(f);
    expect(await f.recovery().legacyRepairDispatchBlock(repair.id)).not.toBeNull();
    // The state the gate in heartbeat.ts leaves behind: claimed and started, then
    // cancelled before the adapter is contacted.
    const startedAt = new Date(Date.now() - 10_000);
    const [suppressed] = await db.update(heartbeatRuns).set({ status: "cancelled", startedAt, runtimeModeResolvedAt: startedAt,
      controllerBootId: randomUUID(), executionStage: "settled", finishedAt: new Date(),
      errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: recorded_disposition" })
      .where(eq(heartbeatRuns.id, repair.id)).returning();
    await db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, repair.wakeupRequestId!));

    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, suppressed)).toBe(false);
    await terminalizeLegacyExecution({ db, run: suppressed, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    await f.recovery().reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    expect((await f.actions()).filter(action => action.cause === "legacy_execution_requires_reconciliation")).toHaveLength(0);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect((await f.issue()).status).toBe("in_review");

    // Accepting the card wakes the assignee. Keep the agent busy elsewhere so
    // admission queues the continuation without launching a provider.
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running", runtimeMode: "legacy" });
    await db.update(issueThreadInteractions).set({ status: "accepted", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, card.id));
    const continuation = await heartbeatService(db).wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, interactionId: card.id, interactionKind: card.kind, interactionStatus: "accepted", mutation: "interaction" },
      idempotencyKey: `interaction:${card.id}:accepted`, requestedByActorType: "user", requestedByActorId: "board",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, interactionId: card.id, interactionKind: card.kind,
        interactionStatus: "accepted", wakeReason: "issue_commented" },
    });
    expect(continuation).toMatchObject({ status: "queued", agentId: f.agentId });
    expect(continuation!.contextSnapshot).toMatchObject({ issueId: f.issueId, interactionId: card.id });
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, continuation!.id));
    expect(wake.status).not.toBe("deferred_issue_execution");
  });

  it.each([
    ["keeps in_review while the card is pending", true, "in_review"],
    ["blocks when no disposition remains", false, "blocked"],
  ])("settling a real interrupted run %s", async (_name, pending, expected) => {
    const f = await fixture();
    const [interrupted] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "failed", runtimeMode: "legacy", errorCode: "process_lost",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(), contextSnapshot: { issueId: f.issueId } }).returning();
    if (pending) await park(f);
    else await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", status: "active", ownerType: "board",
      returnOwnerAgentId: f.agentId, fingerprint: `legacy-execution:${interrupted.id}`, nextAction: "Reconcile",
      evidence: { runId: interrupted.id, originalFailureCode: "process_lost" } }).returning();
    await settleUnrecoverableExecutions(db);
    expect((await f.issue()).status).toBe(expected);
    // The provider was contacted, so the no-replay hold stays in force either way.
    expect((await f.actions()).find(action => action.id === hold.id)).toMatchObject({ status: "resolved", outcome: "blocked",
      evidence: { automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: hold.id });
  });
});
