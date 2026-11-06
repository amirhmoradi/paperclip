import { randomUUID } from "node:crypto";
import { agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";

// Added by ubuntu-desktop-init patch 0015 (recorded suppressed-repair holds).
// Kept in its own file so the patch does not depend on upstream test layout.
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("holds already recorded for withdrawn disposition repairs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("suppressed-disposition-repair-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  /** The rows the dispatch gate and the automatic disposition left behind: a
   * claimed, prepared run with a released local lease and bookkeeping events
   * only, and a resolved hold whose replay verdict is still "blocked". */
  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Repair fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Repair agent", adapterType: "claude_local", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Repair task", status: "todo", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId, status: "cancelled", runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"), runtimeModeResolvedAt: new Date("2020-01-01T00:00:00Z"),
      finishedAt: new Date("2020-01-01T00:00:07Z"), controllerBootId: randomUUID(), executionStage: "settled",
      errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: recorded_disposition",
      contextSnapshot: { issueId, legacyDispositionEpisode: { id: randomUUID(), attempt: 1, maxAttempts: 2 } },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, chatControlRecoveryAdmission: {} },
      resultJson: { cancellation: { source: "unknown", expected: false } },
    }).returning();
    const [lease] = await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: run.id,
      provider: "local", status: "expired", releasedAt: new Date("2020-01-01T00:00:08Z") }).returning();
    await db.insert(heartbeatRunEvents).values([
      { companyId, runId: run.id, agentId, seq: 1, eventType: "legacy.case_handoff_cleanup_intent" },
      { companyId, runId: run.id, agentId, seq: 2, eventType: "lifecycle", message: "run started" },
    ]);
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${run.id}`,
      status: "resolved", outcome: "blocked", ownerType: "board", resolvedAt: new Date(),
      nextAction: "Automatic recovery stopped.",
      evidence: { runId: run.id, originalFailureCode: run.errorCode,
        automaticRecovery: { policy: "preserve_without_replay_v1", runId: run.id, replay: "blocked", actionOutcome: "unknown" } } });
    return { companyId, agentId, issueId, run, lease };
  }
  const blocker = (f: Awaited<ReturnType<typeof fixture>>) => getExecutionBlocker(db, f.companyId, f.issueId);

  it("stops holding the task once nothing shows that a provider was reached", async () => {
    expect(await blocker(await fixture())).toBeNull();
  });

  it.each([
    ["a recorded process", { processPid: 424242 }],
    ["a provider session", { sessionIdAfter: "session-1" }],
    ["another failure code", { errorCode: "adapter_failed" }],
    ["a run that is not a disposition repair", { contextSnapshot: {} }],
    ["a live controller lease", { controllerLeaseExpiresAt: new Date(Date.now() + 3_600_000) }],
    ["an unsafe workspace restore", { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } }],
  ] as Array<[string, Partial<typeof heartbeatRuns.$inferInsert>]>)("keeps the hold for %s", async (_name, patch) => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ ...patch,
      ...(patch.contextSnapshot ? { contextSnapshot: { issueId: f.issueId } } : {}) }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await blocker(f)).toMatchObject({ runId: f.run.id, cause: "legacy_execution_requires_reconciliation" });
  });

  it("keeps the hold while a lease is unreleased or remote, or an execution event exists", async () => {
    const leased = await fixture();
    await db.update(environmentLeases).set({ status: "active", releasedAt: null }).where(eq(environmentLeases.id, leased.lease.id));
    expect(await blocker(leased)).toMatchObject({ runId: leased.run.id });
    const remote = await fixture();
    await db.update(environmentLeases).set({ provider: "ssh" }).where(eq(environmentLeases.id, remote.lease.id));
    expect(await blocker(remote)).toMatchObject({ runId: remote.run.id });
    const invoked = await fixture();
    await db.insert(heartbeatRunEvents).values({ companyId: invoked.companyId, runId: invoked.run.id,
      agentId: invoked.agentId, seq: 3, eventType: "adapter.invoke" });
    expect(await blocker(invoked)).toMatchObject({ runId: invoked.run.id });
  });
});
