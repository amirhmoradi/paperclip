import { describe, expect, it } from "vitest";
import {
  ACPX_SESSION_FAILURE_TITLE_MAX_CHARS,
  summarizeAcpxTerminalSessionFailure,
  withAcpxTerminalSessionFailureTitle,
} from "./execute.js";

// Added by ubuntu-desktop-init patch 0007 (log the ACP failure title). Kept in
// its own file so the patch does not depend on the upstream test layout.
describe("ACP terminal session failure title", () => {
  it("appends the provider title to the runtime's generic category message", () => {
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
    expect(withAcpxTerminalSessionFailureTitle("ACP agent reported a terminal limit failure.", summary))
      .toBe("ACP agent reported a terminal limit failure: Claude is temporarily rate limited.");
  });

  it("leaves the message alone without a title and never duplicates one", () => {
    expect(summarizeAcpxTerminalSessionFailure(null)).toBeNull();
    expect(summarizeAcpxTerminalSessionFailure({ category: " " })).toBeNull();
    const untitled = summarizeAcpxTerminalSessionFailure({ category: "service" });
    expect(untitled).toEqual({ category: "service", title: null, details: null });
    expect(withAcpxTerminalSessionFailureTitle("ACP agent reported a terminal service failure.", untitled))
      .toBe("ACP agent reported a terminal service failure.");
    const titled = summarizeAcpxTerminalSessionFailure({ category: "access", title: "Sign in to continue." });
    expect(withAcpxTerminalSessionFailureTitle("Session failed: Sign in to continue.", titled))
      .toBe("Session failed: Sign in to continue.");
    expect(withAcpxTerminalSessionFailureTitle(null, titled)).toBe("Sign in to continue.");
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
