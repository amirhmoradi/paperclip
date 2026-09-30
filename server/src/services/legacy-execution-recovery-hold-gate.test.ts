import { expect, it } from "vitest";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

// Added by ubuntu-desktop-init patch 0003 (execution hold loop). Kept in its
// own file so the patch does not depend on the layout of the upstream test file.
it("does not open a second hold for a run the admission gate refused on an already-held task", () => {
  const refused = {
    runtimeMode: "legacy", status: "cancelled", errorCode: "execution_reconciliation_required",
    resultJson: { stopReason: "execution_reconciliation_required", timeoutSource: "stale_queued_run_gate" },
  };
  expect(legacyExecutionNeedsReconciliation(refused)).toBe(false);
  expect(legacyExecutionNeedsReconciliation({ ...refused, scheduledRetryAttempt: 3 })).toBe(false);
  // A run that reached a provider and then failed still needs reconciliation.
  expect(legacyExecutionNeedsReconciliation({ ...refused, status: "failed", errorCode: "process_lost" })).toBe(true);
});
