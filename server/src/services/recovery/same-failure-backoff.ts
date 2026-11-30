import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { isSystemOwnedFailureCode } from "../continuation-cause.js";
import { keyValueRow, runLinkRow, systemNoticePresentation } from "./notice-format.js";

/**
 * Same-failure backoff (ODIAA-3003).
 *
 * The per-task hourly cap bounds the *rate* of automatic runs, not their total.
 * When the same system-owned failure (a provider 5xx, `acpx_turn_failed`)
 * repeats with no success in between, every automatic admission of the task,
 * fresh continuations and scheduler `transient_failure` retries alike, waits
 * longer: from a streak of 3, 15 min x 2^(streak-3), capped at 2 h. The hourly
 * cap stays the outer bound. Any successful run resets the streak.
 *
 * After 12 h of the same failure with no success, one informational notice is
 * posted on the task per streak. It does not block the task and does not
 * change the schedule.
 */
export const SAME_FAILURE_BACKOFF_MIN_STREAK = 3;
export const SAME_FAILURE_BACKOFF_BASE_MS = 15 * 60_000;
export const SAME_FAILURE_BACKOFF_MAX_MS = 2 * 60 * 60_000;
export const SAME_FAILURE_NOTICE_AFTER_MS = 12 * 60 * 60_000;
export const SAME_FAILURE_BACKOFF_REASON = "same_failure_streak" as const;
export const SAME_FAILURE_BACKOFF_ACTION = "issue.same_failure_backoff";
export const SAME_FAILURE_NOTICE_ACTION = "issue.same_failure_notice";
const SAME_FAILURE_ACTOR = "same-failure-backoff";
/** Enough history for a 12 h streak at the 2 h cap plus the retries in between. */
const STREAK_SCAN_LIMIT = 100;

export type SameFailureRun = {
  id: string;
  status: string;
  errorCode: string | null;
  invocationSource: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
};

export type SameFailureStreak = {
  errorCode: string;
  streak: number;
  /** Oldest failed run of the streak and when it ended. */
  firstRunId: string;
  firstFailedAt: Date;
  /** Newest failed run of the streak and when it ended. */
  lastRunId: string;
  lastFailedAt: Date;
};

export type SameFailureBackoff = SameFailureStreak & {
  reason: typeof SAME_FAILURE_BACKOFF_REASON;
  delayMs: number;
  nextEligibleAt: Date;
};

export type SameFailureLane = "fresh_continuation" | "transient_failure";

const FAILED_STATUSES = ["failed", "timed_out"];
const TERMINAL_STATUSES = ["succeeded", "failed", "timed_out", "interrupted", "cancelled"];

/**
 * The current same-failure streak, newest run first. Only automatic runs count;
 * a run that a person started neither counts nor breaks it, unless it
 * succeeded. Runs that never failed on their own (a restart interruption, a
 * cancellation) are skipped. A failure with a different code ends the streak.
 */
export function sameFailureStreakOf(runsNewestFirst: SameFailureRun[]): SameFailureStreak | null {
  let streak: SameFailureStreak | null = null;
  for (const run of runsNewestFirst) {
    if (run.status === "succeeded") break;
    if (!FAILED_STATUSES.includes(run.status) || run.invocationSource !== "automation") continue;
    const failedAt = run.finishedAt ?? run.startedAt;
    if (!failedAt) continue;
    if (!streak) {
      if (!isSystemOwnedFailureCode(run.errorCode)) return null;
      streak = { errorCode: run.errorCode!, streak: 1, firstRunId: run.id, firstFailedAt: failedAt,
        lastRunId: run.id, lastFailedAt: failedAt };
      continue;
    }
    if (run.errorCode !== streak.errorCode) break;
    streak.streak += 1;
    streak.firstRunId = run.id;
    streak.firstFailedAt = failedAt;
  }
  return streak;
}

/** 0 below the threshold, then 15 min x 2^(streak-3), capped at 2 h. */
export function sameFailureBackoffDelayMs(streak: number): number {
  if (streak < SAME_FAILURE_BACKOFF_MIN_STREAK) return 0;
  return Math.min(SAME_FAILURE_BACKOFF_BASE_MS * 2 ** (streak - SAME_FAILURE_BACKOFF_MIN_STREAK), SAME_FAILURE_BACKOFF_MAX_MS);
}

/** The backoff that applies to the next automatic admission, if any. */
export function sameFailureBackoffFor(streak: SameFailureStreak | null): SameFailureBackoff | null {
  if (!streak) return null;
  const delayMs = sameFailureBackoffDelayMs(streak.streak);
  if (delayMs <= 0) return null;
  return { ...streak, reason: SAME_FAILURE_BACKOFF_REASON, delayMs,
    nextEligibleAt: new Date(streak.lastFailedAt.getTime() + delayMs) };
}

function issueRunsWhere(companyId: string, issueId: string) {
  return and(eq(heartbeatRuns.companyId, companyId),
    or(eq(heartbeatRuns.issueId, issueId), eq(heartbeatRuns.nativeIssueId, issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`));
}

/**
 * Reads the task's streak. `include` adds a run the caller holds that may not
 * be terminal in the database yet (the run a retry is being scheduled for).
 */
export async function readSameFailureStreak(db: Db, input: { companyId: string; issueId: string;
  include?: SameFailureRun | null }): Promise<SameFailureStreak | null> {
  const rows = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
    invocationSource: heartbeatRuns.invocationSource, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt })
    .from(heartbeatRuns).where(and(issueRunsWhere(input.companyId, input.issueId),
      inArray(heartbeatRuns.status, TERMINAL_STATUSES), sql`${heartbeatRuns.finishedAt} is not null`))
    .orderBy(desc(heartbeatRuns.finishedAt), desc(heartbeatRuns.id)).limit(STREAK_SCAN_LIMIT);
  const runs: SameFailureRun[] = rows.filter(row => row.id !== input.include?.id);
  if (input.include && FAILED_STATUSES.includes(input.include.status)) {
    const at = (input.include.finishedAt ?? input.include.startedAt ?? new Date()).getTime();
    const index = runs.findIndex(run => (run.finishedAt?.getTime() ?? 0) <= at);
    runs.splice(index < 0 ? runs.length : index, 0,
      { ...input.include, finishedAt: input.include.finishedAt ?? new Date(at) });
  }
  return sameFailureStreakOf(runs);
}

export async function readSameFailureBackoff(db: Db, input: { companyId: string; issueId: string;
  include?: SameFailureRun | null }): Promise<SameFailureBackoff | null> {
  return sameFailureBackoffFor(await readSameFailureStreak(db, input));
}

/**
 * Makes a backoff that delays the admission observable (one activity row per
 * failed run and lane) and
 * posts the 12 h notice once per streak. Callers hold the task row lock, so
 * the existence checks and inserts do not race another admission of the task.
 */
export async function recordSameFailureBackoff(tx: Db, input: { companyId: string; issueId: string; agentId: string | null;
  sourceRunId: string; lane: SameFailureLane; backoff: SameFailureBackoff; now: Date }) {
  const { companyId, issueId, backoff, lane, now } = input;
  const details = { reason: backoff.reason, lane, errorCode: backoff.errorCode, streak: backoff.streak, delayMs: backoff.delayMs,
    nextEligibleAt: backoff.nextEligibleAt.toISOString(), lastFailedRunId: backoff.lastRunId, streakStartRunId: backoff.firstRunId,
    streakStartedAt: backoff.firstFailedAt.toISOString() };
  const [logged] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, companyId),
    eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId), eq(activityLog.action, SAME_FAILURE_BACKOFF_ACTION),
    sql`${activityLog.details}->>'lastFailedRunId' = ${backoff.lastRunId}`, sql`${activityLog.details}->>'lane' = ${lane}`)).limit(1);
  if (!logged && backoff.nextEligibleAt > now) {
    await logActivity(tx, { companyId, actorType: "system", actorId: SAME_FAILURE_ACTOR, action: SAME_FAILURE_BACKOFF_ACTION,
      entityType: "issue", entityId: issueId, agentId: input.agentId, runId: input.sourceRunId, details });
  }
  await maybePostSameFailureNotice(tx, input);
}

async function maybePostSameFailureNotice(tx: Db, input: { companyId: string; issueId: string; agentId: string | null;
  sourceRunId: string; backoff: SameFailureBackoff; now: Date }) {
  const { companyId, issueId, backoff, now } = input;
  if (now.getTime() - backoff.firstFailedAt.getTime() < SAME_FAILURE_NOTICE_AFTER_MS) return;
  // One per streak: skip while no run has succeeded since the last notice. A
  // success ends a streak, so a later streak gets its own notice. This does not
  // rely on `firstFailedAt`, which STREAK_SCAN_LIMIT can move forward on a very
  // long streak.
  const [lastNotice] = await tx.select({ createdAt: activityLog.createdAt }).from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      eq(activityLog.action, SAME_FAILURE_NOTICE_ACTION)))
    .orderBy(desc(activityLog.createdAt)).limit(1);
  if (lastNotice) {
    const [succeededSince] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(issueRunsWhere(companyId, issueId), eq(heartbeatRuns.status, "succeeded"),
        gt(heartbeatRuns.finishedAt, lastNotice.createdAt))).limit(1);
    if (!succeededSince) return;
  }
  const hours = Math.floor((now.getTime() - backoff.firstFailedAt.getTime()) / (60 * 60_000));
  const body = `Automatic runs of this task have failed with \`${backoff.errorCode}\` for ${hours} hours with no successful run `
    + `(${backoff.streak} failures in a row). This is a system failure, usually the AI provider, and nothing on the task needs `
    + `to change. Paperclip keeps retrying with growing delays, at most every 2 hours; the next attempt is not before `
    + `${backoff.nextEligibleAt.toISOString().slice(0, 16).replace("T", " ")} UTC. This notice is informational only.`;
  const { issueService } = await import("../issues.js");
  const comment = await issueService(tx).addComment(issueId, body, {}, {
    authorType: "system",
    presentation: systemNoticePresentation({ tone: "info", title: "Same failure keeps repeating" }),
    metadata: { version: 1, sourceRunId: backoff.lastRunId, sections: [{ title: "Automatic retries", rows: [
      keyValueRow("Failure", backoff.errorCode),
      keyValueRow("Failures in a row", String(backoff.streak)),
      keyValueRow("Failing since", backoff.firstFailedAt.toISOString()),
      keyValueRow("Next attempt not before", backoff.nextEligibleAt.toISOString()),
      runLinkRow("Latest failed run", { id: backoff.lastRunId, status: "failed", agentId: input.agentId }),
    ] }] },
  }, tx);
  await logActivity(tx, { companyId, actorType: "system", actorId: SAME_FAILURE_ACTOR, action: SAME_FAILURE_NOTICE_ACTION,
    entityType: "issue", entityId: issueId, agentId: input.agentId, runId: input.sourceRunId,
    details: { commentId: comment.id, errorCode: backoff.errorCode, streak: backoff.streak,
      streakStartRunId: backoff.firstRunId, streakStartedAt: backoff.firstFailedAt.toISOString() } });
}
