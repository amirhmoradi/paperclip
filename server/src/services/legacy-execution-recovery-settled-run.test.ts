import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { settleUnrecoverableExecutions } from "./execution-recovery-resolution.js";
import { terminalizeLegacyExecution } from "./legacy-execution-recovery.js";

// Added by ubuntu-desktop-init patch 0009 (settled-run recovery loop). Kept in
// its own file so the patch does not depend on the layout of upstream tests.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("legacy execution recovery for an already settled run", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("legacy-settled-run-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovery", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", status: "idle", adapterType: "process" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Interrupted work", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "interrupted",
      errorCode: "server_shutdown_interrupted", contextSnapshot: { issueId } });
    const run = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    const revisit = async () => terminalizeLegacyExecution({ db, run: await run(), status: "interrupted", fromStatuses: ["interrupted"] });
    return { companyId, issueId, runId, actions, revisit };
  }

  it("does not open another recovery action each time the sweep revisits the run", async () => {
    const f = await seed();
    await f.revisit();
    expect(await f.actions()).toMatchObject([{ status: "active", fingerprint: `legacy-execution:${f.runId}` }]);

    await settleUnrecoverableExecutions(db);
    const [settled] = await f.actions();
    expect(settled).toMatchObject({ status: "resolved", outcome: "blocked" });
    expect(settled!.evidence.automaticRecovery).toMatchObject({ runId: f.runId, replay: "blocked" });

    // The task leaves `blocked` again (an agent or operator moved it) while
    // the interrupted run is still its latest one: the sweep revisits it.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    for (let pass = 0; pass < 3; pass += 1) {
      await f.revisit();
      await settleUnrecoverableExecutions(db);
    }
    expect(await f.actions()).toHaveLength(1);
    expect((await f.actions())[0]).toMatchObject({ id: settled!.id, status: "resolved" });
    const settledEvents = (await db.select().from(activityLog).where(eq(activityLog.entityId, f.issueId)))
      .filter((row) => row.action === "issue.execution_recovery_settled");
    expect(settledEvents).toHaveLength(1);
  });

  it("stays closed after an operator superseded the automatic disposition", async () => {
    const f = await seed();
    await f.revisit();
    await settleUnrecoverableExecutions(db);
    const [settled] = await f.actions();
    const { automaticRecovery, ...rest } = settled!.evidence as Record<string, unknown>;
    await db.update(issueRecoveryActions).set({
      evidence: { ...rest, supersededAutomaticRecovery: automaticRecovery, supersededByReconciliationActionId: "operator-sweep" },
    }).where(eq(issueRecoveryActions.id, settled!.id));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
    await f.revisit();
    expect(await f.actions()).toHaveLength(1);
  });

  it("records a disposition when the conversation-hold settler folds a hold without automaticRecovery", async () => {
    const f = await seed();
    // A conversation run: the settler folds its hold as an obsolete conversation
    // hold (cancelled) instead of the no-replay path (blocked). The sweep-opened
    // hold carries no automaticRecovery block of its own.
    await db.update(heartbeatRuns).set({ resultJson: { conversationContinuation: "continue_conversation_v1" } })
      .where(eq(heartbeatRuns.id, f.runId));
    await f.revisit();
    expect(await f.actions()).toMatchObject([{ status: "active", fingerprint: `legacy-execution:${f.runId}` }]);
    expect((await f.actions())[0]!.evidence.automaticRecovery).toBeUndefined();

    await settleUnrecoverableExecutions(db);
    const [folded] = await f.actions();
    expect(folded).toMatchObject({ status: "resolved", outcome: "cancelled" });
    expect(folded!.evidence.automaticRecovery).toMatchObject({
      policy: "preserve_without_replay_v1", runId: f.runId, replay: "conversation_continuation",
    });

    // Every later sweep pass finds the recorded disposition and opens nothing.
    for (let pass = 0; pass < 3; pass += 1) {
      await f.revisit();
      await settleUnrecoverableExecutions(db);
    }
    expect(await f.actions()).toHaveLength(1);
    expect((await f.actions())[0]).toMatchObject({ id: folded!.id, status: "resolved" });
    const settledEvents = (await db.select().from(activityLog).where(eq(activityLog.entityId, f.issueId)))
      .filter((row) => row.action === "issue.execution_recovery_settled");
    expect(settledEvents).toHaveLength(1);
  });

  it("still opens a recovery action for a different interrupted run on the same task", async () => {
    const f = await seed();
    await f.revisit();
    await settleUnrecoverableExecutions(db);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    const [first] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: first!.agentId, status: "interrupted",
      errorCode: "server_shutdown_interrupted", contextSnapshot: { issueId: f.issueId } }).returning();
    await terminalizeLegacyExecution({ db, run: next!, status: "interrupted", fromStatuses: ["interrupted"] });
    const rows = await f.actions();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.status === "active")).toMatchObject({ fingerprint: `legacy-execution:${next!.id}` });
  });
});
