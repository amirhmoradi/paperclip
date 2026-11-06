import { and, eq, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

/** A disposition repair the final dispatch gate withdrew is not an interrupted
 * provider attempt. The run was already claimed by a controller and prepared
 * its workspace, so unlike a stale queued run it keeps a start time, a
 * controller and a lease. It is proven by what it retains instead: no process,
 * session, native finalization or execution event, and every lease local and
 * released. */
function suppressedDispositionRepairPredicate() {
  return sql`coalesce(
    ${heartbeatRuns.runtimeMode} = 'legacy' AND ${heartbeatRuns.status} = 'cancelled'
    AND ${heartbeatRuns.finishedAt} IS NOT NULL
    AND ${heartbeatRuns.errorCode} = 'legacy_disposition_repair_suppressed'
    AND ${heartbeatRuns.contextSnapshot}->'legacyDispositionEpisode'->>'id' IS NOT NULL
    AND ${heartbeatRuns.processPid} IS NULL AND ${heartbeatRuns.processGroupId} IS NULL
    AND ${heartbeatRuns.processStartedAt} IS NULL
    AND ${heartbeatRuns.nativeIssueId} IS NULL AND ${heartbeatRuns.nativeSessionId} IS NULL
    AND ${heartbeatRuns.sessionIdAfter} IS NULL
    AND (${heartbeatRuns.controllerLeaseExpiresAt} IS NULL OR ${heartbeatRuns.controllerLeaseExpiresAt} <= now())
    AND coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
    AND coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}
    AND NOT (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])
    AND NOT EXISTS (SELECT 1 FROM ${nativeRunFinalizations}
      WHERE ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} AND ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})
    AND NOT EXISTS (SELECT 1 FROM ${environmentLeases}
      WHERE ${environmentLeases.companyId} = ${heartbeatRuns.companyId} AND ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
        AND NOT coalesce(${environmentLeases.provider} = 'local' AND ${environmentLeases.releasedAt} IS NOT NULL
          AND ${environmentLeases.status} NOT IN ('active', 'pending_cleanup')
          AND ${environmentLeases.cleanupStatus} IS DISTINCT FROM 'failed', false))
    AND NOT EXISTS (SELECT 1 FROM ${heartbeatRunEvents}
      WHERE ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())}), false)`;
}

/** Holds recorded for such runs before the classifier stopped opening them
 * (legacyExecutionNeedsReconciliation) still carry replay = "blocked".
 * Re-evaluate them with the proof above. Their audit rows stay; a workspace
 * hold is left to its own recovery policy. */
export function suppressedDispositionRepairRecoveryActionPredicate() {
  return sql`(${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation'
    AND coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
    AND coalesce(${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}
    AND EXISTS (SELECT 1 FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
        AND ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
        AND ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
        AND (${heartbeatRuns.issueId} IS NULL OR ${heartbeatRuns.issueId} = ${issueRecoveryActions.sourceIssueId})
        AND ${suppressedDispositionRepairPredicate()}))`;
}
