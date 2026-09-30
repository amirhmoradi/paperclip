import { describe, expect, it } from "vitest";
import {
  buildContinuationSummaryMarkdown,
  readIssueConversationSummary,
} from "../services/issue-continuation-summary.js";

// Added by ubuntu-desktop-init patch 0005 (continuation history window). Kept
// in its own file so the patch does not depend on the upstream test layout.
describe("rolling conversation summary", () => {
  const cursor = "6d3b1a2e-0f6c-4b1e-9f0e-2c3d4e5f6a7b";
  const previous = [
    "# Continuation Summary", "",
    "## Objective", "", "Close the books.", "",
    "## Conversation Summary", "",
    `<!-- paperclip:conversation-summary-through ${cursor} -->`,
    "Decided to use the mileage workbook; remaining: VAT reconciliation.", "",
    "## Next Action", "", "- Reconcile VAT.",
  ].join("\n");

  it("reads the summary text and its coverage cursor", () => {
    expect(readIssueConversationSummary(previous)).toEqual({
      text: "Decided to use the mileage workbook; remaining: VAT reconciliation.",
      throughCommentId: cursor,
    });
    expect(readIssueConversationSummary("# Continuation Summary\n\n## Objective\n\nx")).toBeNull();
  });

  it("preserves the agent-authored section and cursor across a run refresh", () => {
    const body = buildContinuationSummaryMarkdown({
      issue: { id: "issue-1", identifier: "ODIAA-1699", title: "Close the books", description: null, status: "in_progress", priority: "high" },
      run: { id: "run-2", status: "completed", error: null, resultJson: { summary: "Uploaded workbook." } },
      agent: { id: "agent-1", name: "Administrative Director", adapterType: "claude_local" },
      previousSummaryBody: previous,
    });
    expect(body).toContain("## Conversation Summary");
    expect(body).toContain(`<!-- paperclip:conversation-summary-through ${cursor} -->`);
    expect(body).toContain("remaining: VAT reconciliation.");
    expect(body).toContain("## Recent Concrete Actions");
    expect(readIssueConversationSummary(body)?.throughCommentId).toBe(cursor);
  });
});
