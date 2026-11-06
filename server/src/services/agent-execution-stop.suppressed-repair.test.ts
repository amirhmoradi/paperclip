import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { agentExecutionsHaveStopped } from "./agent-execution-stop.js";

// Added by ubuntu-desktop-init patch 0016 (withdrawn repairs carry stop proof).
// Kept in its own file so the patch does not depend on upstream test layout.
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("stop proof for disposition repairs withdrawn at the dispatch gate", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-execution-stop-repair-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  /** A claimed conversation-adapter run the gate cancelled before any process
   * started: no pid, no session, stage already settled. */
  async function cancelledRun(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stop proof fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "CEO", adapterType: "claude_local", status: "paused" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Repair task", status: "in_review", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ companyId, agentId, issueId, status: "cancelled", runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"), finishedAt: new Date("2020-01-01T00:00:25Z"), executionStage: "settled",
      errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: recorded_disposition",
      contextSnapshot: { issueId, legacyDispositionEpisode: { id: randomUUID(), attempt: 1, maxAttempts: 2 } },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: { cancellation: { source: "unknown", expected: false } }, ...patch });
    return agentId;
  }

  it("treats a withdrawn repair recorded without stop proof as stopped", async () => {
    expect(await agentExecutionsHaveStopped(db, [await cancelledRun()])).toBe(true);
  });

  it("accepts the proof the gate now records", async () => {
    expect(await agentExecutionsHaveStopped(db, [await cancelledRun({ errorCode: "cancelled",
      resultJson: { executionCancellation: { state: "acknowledged", proof: "dispatch_gate_no_process" } } })])).toBe(true);
  });

  it("still waits for other cancelled conversation runs without stop proof", async () => {
    expect(await agentExecutionsHaveStopped(db, [await cancelledRun({ errorCode: "cancelled" })])).toBe(false);
  });

  it("still waits while a process recorded on the withdrawn repair is alive", async () => {
    expect(await agentExecutionsHaveStopped(db, [await cancelledRun({ processPid: process.pid })])).toBe(false);
  });
});
