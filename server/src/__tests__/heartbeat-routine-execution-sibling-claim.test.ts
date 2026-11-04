import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Routine sibling claim test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres routine sibling claim tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// issues_open_routine_execution_uq lets one open issue per routine execution
// fingerprint hold an execution run. An instance that accumulated duplicate
// open issues for the same execution (older dispatches never closed) used to
// crash startup recovery: binding a queued run to the second issue violated
// the index, the DrizzleQueryError was neither a permanent nor a deferrable
// claim rejection, and the server exited before it finished booting.
describeEmbeddedPostgres("heartbeat routine execution sibling claim", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-routine-sibling-claim-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function insertCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Routine Sibling Co",
      status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    // An issue-bound run resolves its responsible user from the wake receipt,
    // so that user must be a member of the company for the run to execute.
    await db.insert(authUsers).values({
      id: "board-user", name: "Board user", email: "board-user@example.test",
      createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user",
      status: "active", membershipRole: "member",
    });
    return companyId;
  }

  async function insertAgent(companyId: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Routine Agent ${agentId.slice(0, 8)}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 },
      },
      permissions: {},
    });
    return agentId;
  }

  async function insertRoutineExecutionIssue(input: {
    companyId: string;
    agentId: string;
    originId: string;
    issueNumber: number;
    status: string;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Daily routine execution",
      status: input.status,
      priority: "medium",
      assigneeAgentId: input.agentId,
      issueNumber: input.issueNumber,
      identifier: `ROUT-${input.issueNumber}`,
      originKind: "routine_execution",
      originId: input.originId,
      originFingerprint: "fingerprint-1",
    });
    return issueId;
  }

  // A manual wake from a user, bound to an issue. Its identity resolves from
  // the receipt, so only the issue lock can keep it from being claimed.
  async function insertQueuedIssueRun(companyId: string, agentId: string, issueId: string) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
      createdAt: new Date(),
    });
    return runId;
  }

  async function runStatus(runId: string) {
    return db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`)
      .then((rows) => rows[0] ?? null);
  }

  it("keeps a routine run queued while a sibling issue of the same execution holds a run", async () => {
    const companyId = await insertCompany();
    const holderAgentId = await insertAgent(companyId);
    const claimantAgentId = await insertAgent(companyId);
    const originId = randomUUID();

    // The holder's issue is bound to a run that is still executing.
    const holderRunId = randomUUID();
    const holderIssueId = await insertRoutineExecutionIssue({
      companyId, agentId: holderAgentId, originId, issueNumber: 1, status: "in_progress",
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId,
      companyId,
      agentId: holderAgentId,
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
      startedAt: new Date(),
      contextSnapshot: { issueId: holderIssueId },
    });
    await db.update(issues).set({ executionRunId: holderRunId, executionLockedAt: new Date() })
      .where(sql`${issues.id} = ${holderIssueId}`);

    // A duplicate open issue for the same execution, with its own queued run.
    const claimantIssueId = await insertRoutineExecutionIssue({
      companyId, agentId: claimantAgentId, originId, issueNumber: 2, status: "todo",
    });
    const runId = await insertQueuedIssueRun(companyId, claimantAgentId, claimantIssueId);

    // Startup recovery must complete, and the run must stay queued untouched.
    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "queued", errorCode: null });
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    // Once the sibling's execution settles, the queued run claims normally.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(sql`${heartbeatRuns.id} = ${holderRunId}`);
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null, status: "done" })
      .where(sql`${issues.id} = ${holderIssueId}`);
    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "succeeded" });
    expect(mockAdapterExecute).toHaveBeenCalled();
  });
});
