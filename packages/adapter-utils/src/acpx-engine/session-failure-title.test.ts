import { describe, expect, it } from "vitest";
import {
  ACPX_SESSION_FAILURE_TITLE_MAX_CHARS,
  summarizeAcpxTerminalSessionFailure,
} from "./execute.js";

// Added by ubuntu-desktop-init patch 0007 (log the ACP failure title). Upstream
// now carries the redacted title/details into the run result itself
// (terminal-session-failure.ts); the summary remains for session rotation's
// prompt-too-long detection. Kept in its own file so the patch does not depend
// on the upstream test layout.
describe("ACP terminal session failure summary", () => {
  it("keeps the category, title, and details", () => {
    const summary = summarizeAcpxTerminalSessionFailure({
      category: "limit",
      title: "Claude is temporarily rate limited.",
      details: "429 rate_limit_error: This request would exceed your organization's rate limit.",
    });
    expect(summary).toEqual({
      category: "limit",
      title: "Claude is temporarily rate limited.",
      details: "429 rate_limit_error: This request would exceed your organization's rate limit.",
    });
  });

  it("returns null without a category and nulls missing fields", () => {
    expect(summarizeAcpxTerminalSessionFailure(null)).toBeNull();
    expect(summarizeAcpxTerminalSessionFailure({ category: " " })).toBeNull();
    const untitled = summarizeAcpxTerminalSessionFailure({ category: "service" });
    expect(untitled).toEqual({ category: "service", title: null, details: null });
  });

  it("strips control characters, folds whitespace, and bounds the length", () => {
    const summary = summarizeAcpxTerminalSessionFailure({
      category: "limit",
      title: `usage\u0000 limit\n  reached ${"x".repeat(ACPX_SESSION_FAILURE_TITLE_MAX_CHARS)}`,
      details: "\u001b[31mdetails\u001b[0m",
    });
    expect(summary?.title?.startsWith("usage limit reached x")).toBe(true);
    expect(summary?.title?.length).toBe(ACPX_SESSION_FAILURE_TITLE_MAX_CHARS);
    expect(summary?.title?.endsWith("…")).toBe(true);
    expect(summary?.details).toBe("[31mdetails[0m");
  });
});
