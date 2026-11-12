import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { agents } from "@paperclipai/db";
import { createHeartbeatRunState } from "./run-state.js";

// A pool that refuses every use: the dispatch admission transaction must read
// the task session through the transaction it already holds. Reading through
// the pool from inside that transaction asks for a second pooled connection
// while holding one; with the pool full of dispatches doing the same, none of
// them ever gets it and every transaction sits idle in transaction for good
// (observed 2026-11-10: eleven dispatches wedged an instance for twenty hours).
function refusingPool(): Db {
  return new Proxy({} as Db, {
    get(_target, property) {
      throw new Error(`pool must not be used here (accessed ${String(property)})`);
    },
  });
}

function recordingClient(rows: unknown[]) {
  const where = vi.fn(() => Promise.resolve(rows));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { client: { select } as unknown as Db, select, from, where };
}

const agent = {
  id: "agent-1",
  companyId: "company-1",
  adapterType: "claude_local",
} as unknown as typeof agents.$inferSelect;

describe("hasResolvablePriorSessionWorkspaceForWake", () => {
  it("reads the task session through the caller's transaction, not the pool", async () => {
    const { client, select, where } = recordingClient([]);
    const runState = createHeartbeatRunState(refusingPool());

    await expect(
      runState.hasResolvablePriorSessionWorkspaceForWake({
        agent,
        contextSnapshot: { issueId: "issue-1" },
        taskKey: "issue:issue-1",
        explicitResumeSession: null,
        client,
      }),
    ).resolves.toBe(false);

    expect(select).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1);
  });

  it("still answers from the pool when no transaction is supplied", async () => {
    const { client, select } = recordingClient([]);
    const runState = createHeartbeatRunState(client);

    await expect(
      runState.hasResolvablePriorSessionWorkspaceForWake({
        agent,
        contextSnapshot: { issueId: "issue-1" },
        taskKey: "issue:issue-1",
        explicitResumeSession: null,
      }),
    ).resolves.toBe(false);

    expect(select).toHaveBeenCalledTimes(1);
  });
});
