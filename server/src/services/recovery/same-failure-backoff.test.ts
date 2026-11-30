import { describe, expect, it } from "vitest";
import {
  SAME_FAILURE_BACKOFF_MAX_MS, sameFailureBackoffDelayMs, sameFailureBackoffFor, sameFailureStreakOf, type SameFailureRun,
} from "./same-failure-backoff.js";

const MIN = 60_000;
const at = (hhmm: string) => new Date(`2026-11-24T${hhmm}:00.000Z`);
let seq = 0;
const run = (status: string, finishedAt: Date, errorCode: string | null = "acpx_turn_failed",
  invocationSource = "automation"): SameFailureRun =>
  ({ id: `run-${++seq}`, status, errorCode, invocationSource, startedAt: new Date(finishedAt.getTime() - 4 * MIN), finishedAt });

describe("same-failure backoff", () => {
  it("waits 15 min x 2^(streak-3) from a streak of 3, capped at 2 h", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 12].map(sameFailureBackoffDelayMs))
      .toEqual([0, 0, 15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN, 120 * MIN, SAME_FAILURE_BACKOFF_MAX_MS]);
  });

  it("counts consecutive automatic failures with the same system-owned code", () => {
    const streak = sameFailureStreakOf([
      run("failed", at("10:20")), run("interrupted", at("10:15"), "process_lost"), run("failed", at("10:10")),
      run("failed", at("10:05"), "acpx_turn_failed", "on_demand"), run("failed", at("10:00")),
    ]);
    // The interruption and the person's run are skipped, not counted.
    expect(streak).toMatchObject({ errorCode: "acpx_turn_failed", streak: 3, firstFailedAt: at("10:00"), lastFailedAt: at("10:20") });
    expect(sameFailureBackoffFor(streak)).toMatchObject({ delayMs: 15 * MIN, nextEligibleAt: at("10:35") });
  });

  it("resets on any successful run, including one a person started", () => {
    expect(sameFailureStreakOf([run("failed", at("11:00")), run("succeeded", at("10:50"), null, "on_demand"),
      run("failed", at("10:40")), run("failed", at("10:30")), run("failed", at("10:20"))])).toMatchObject({ streak: 1 });
    expect(sameFailureBackoffFor(sameFailureStreakOf([run("succeeded", at("11:00"), null),
      run("failed", at("10:40")), run("failed", at("10:30")), run("failed", at("10:20"))]))).toBeNull();
  });

  it("ends the streak at a different code and ignores person-owned failures", () => {
    expect(sameFailureStreakOf([run("failed", at("11:00")), run("failed", at("10:50")),
      run("failed", at("10:40"), "provider_5xx"), run("failed", at("10:30"))])).toMatchObject({ streak: 2 });
    expect(sameFailureStreakOf([run("failed", at("11:00"), "budget_hard_stop")])).toBeNull();
  });

  /**
   * Replays the ODIAA-2336 incident of 2026-11-24: the provider returned 5xx
   * from 09:00 until about 14:37, and each run took ~4.5 min to fail. Today a
   * failed run gets up to 2 scheduler `transient_failure` retries (30 s, 60 s),
   * then the fresh-continuation fallback starts a new chain; both share the
   * 6/h ledger (RRFRF). That produced 33 failed runs. With the backoff on both
   * lanes the same outage fails at most ~10 times and still recovers.
   */
  function replay(options: { backoff: boolean }) {
    const outageEnd = at("14:37").getTime();
    const runMs = 4.5 * MIN;
    const ledger: number[] = [];
    const history: SameFailureRun[] = [];
    let start = at("09:00").getTime();
    let chainRetries = 0;
    let failures = 0;
    for (let guard = 0; guard < 200; guard++) {
      ledger.push(start);
      const end = start + runMs;
      if (start >= outageEnd) return { failures, recoveredAt: new Date(end) };
      failures++;
      history.unshift(run("failed", new Date(end)));
      const lane = chainRetries < 2 ? "transient_failure" : "fresh_continuation";
      let next = lane === "transient_failure" ? end + (chainRetries === 0 ? 30_000 : 60_000) : end + 2 * MIN;
      chainRetries = lane === "transient_failure" ? chainRetries + 1 : 0;
      // The 6/h ledger stays the outer bound.
      const window = ledger.filter(time => time > next - 60 * MIN);
      if (window.length >= 6) next = Math.max(next, window[0]! + 60 * MIN);
      if (options.backoff) {
        const backoff = sameFailureBackoffFor(sameFailureStreakOf(history));
        if (backoff) next = Math.max(next, backoff.nextEligibleAt.getTime());
      }
      start = next;
    }
    throw new Error("replay did not recover");
  }

  it("cuts the 11-24 ODIAA-2336 incident to at most ~10 failed runs", () => {
    const without = replay({ backoff: false });
    expect(without.failures).toBeGreaterThanOrEqual(25);
    const withBackoff = replay({ backoff: true });
    expect(withBackoff.failures).toBeLessThanOrEqual(10);
    // Still recovers on its own, at most the 2 h cap after the provider did.
    expect(withBackoff.recoveredAt.getTime() - at("14:37").getTime()).toBeLessThanOrEqual(SAME_FAILURE_BACKOFF_MAX_MS + 5 * MIN);
  });
});
