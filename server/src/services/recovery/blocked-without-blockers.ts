import { ISSUE_BLOCKED_WITHOUT_BLOCKERS_WAKE_REASON } from "@paperclipai/shared";

/**
 * How long an issue may sit `blocked` with nothing recorded to wait on before
 * its assignee agent is asked to record the wait or move the issue. ODIAA-2134
 * sat three days in this state because no sweep looked at it.
 */
export const BLOCKED_WITHOUT_BLOCKERS_QUIET_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/** Activity action of the one board notice per blocked cycle that replaces a repeat wake. */
export const BLOCKED_WITHOUT_BLOCKERS_ATTENTION_ACTION = "issue.blocked_without_blockers_attention_needed";

/** At most one wake per blocked cycle: a new `blockedTransitionAt` is a new cycle. */
export function blockedWithoutBlockersWakeKey(issueId: string, blockedTransitionAt: Date): string {
  return [ISSUE_BLOCKED_WITHOUT_BLOCKERS_WAKE_REASON, issueId, blockedTransitionAt.toISOString()].join(":");
}

/**
 * Wake context of `issue_blocked_without_blockers`, rendered into the agent's wake prompt.
 * `originKind` lets the prompt tell a routine run's issue to close rather than move to todo.
 */
export function blockedWithoutBlockersWakeContext(blockedTransitionAt: Date, originKind: string | null = null) {
  return {
    blockedSince: blockedTransitionAt.toISOString(),
    quietThresholdHours: BLOCKED_WITHOUT_BLOCKERS_QUIET_THRESHOLD_MS / (60 * 60 * 1000),
    originKind,
  };
}

/**
 * The routine creates a new issue on every run, so a routine run's issue moved
 * to `todo` to wait for the next run is never picked up again.
 */
const ROUTINE_EXECUTION_NEXT_ACTION =
  "Next action: add the blocking issue, answer or open the question the task waits on, reassign it, or mark it done or cancelled. Do not move it to todo to wait for the next routine run: the routine creates a new issue each run.";

export function blockedWithoutBlockersAttentionBody(originKind: string | null) {
  return [
    "This task is still blocked with nothing recorded to wait on: no blocking issue, open question or approval.",
    "",
    "Paperclip already asked its assignee to record what it waits on or to move the task, and the assignee blocked it again the same way. Paperclip will not wake the assignee again for this blocked period.",
    "",
    originKind === "routine_execution"
      ? ROUTINE_EXECUTION_NEXT_ACTION
      : "Next action: add the blocking issue, answer or open the question the task waits on, reassign it, or move it to todo or done.",
  ].join("\n");
}
