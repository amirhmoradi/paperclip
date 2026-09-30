import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACPX_SESSION_ROTATE_AT_CONTEXT_PERCENT,
  isAcpxPromptTooLongFailure,
  normalizeSessionRotateAtContextPercent,
  shouldRotateAcpxSession,
  summarizeAcpxTerminalSessionFailure,
} from "./execute.js";

// Added by ubuntu-desktop-init patch 0008 (session rotation). Kept in its own
// file so the patch does not depend on the upstream test layout.
describe("ACP session rotation", () => {
  it("recognizes the provider's prompt-too-long wording, with or without a failed compaction", () => {
    const failure = summarizeAcpxTerminalSessionFailure({
      category: "request",
      title: "Prompt is too long · automatic compaction failed: API Error: Server is temporarily limiting requests (not your usage limit) · {\"detail\":\"Token rate limited. Retry after 45.1s\"}",
    });
    expect(isAcpxPromptTooLongFailure(failure)).toBe(true);
    expect(isAcpxPromptTooLongFailure(summarizeAcpxTerminalSessionFailure({ category: "request", title: "prompt is too long" }))).toBe(true);
    expect(isAcpxPromptTooLongFailure(summarizeAcpxTerminalSessionFailure({ category: "limit", title: "Claude is temporarily rate limited." }))).toBe(false);
    expect(isAcpxPromptTooLongFailure(summarizeAcpxTerminalSessionFailure({ category: "limit", title: "This Claude turn reached its configured limit." }))).toBe(false);
    expect(isAcpxPromptTooLongFailure(null)).toBe(false);
  });

  it("rotates at or above the threshold and never without both usage numbers", () => {
    expect(shouldRotateAcpxSession({ used: 140_000, size: 200_000, thresholdPercent: 70 })).toEqual({ rotate: true, percent: 70 });
    expect(shouldRotateAcpxSession({ used: 139_000, size: 200_000, thresholdPercent: 70 })).toEqual({ rotate: false, percent: 70 });
    expect(shouldRotateAcpxSession({ used: 138_000, size: 200_000, thresholdPercent: 70 })).toEqual({ rotate: false, percent: 69 });
    expect(shouldRotateAcpxSession({ used: 199_000, size: 200_000, thresholdPercent: 0 })).toEqual({ rotate: false, percent: 100 });
    expect(shouldRotateAcpxSession({ used: null, size: 200_000, thresholdPercent: 70 })).toEqual({ rotate: false, percent: null });
    expect(shouldRotateAcpxSession({ used: 1, size: 0, thresholdPercent: 70 })).toEqual({ rotate: false, percent: null });
  });

  it("normalizes the adapterConfig knob", () => {
    expect(normalizeSessionRotateAtContextPercent(undefined)).toBe(DEFAULT_ACPX_SESSION_ROTATE_AT_CONTEXT_PERCENT);
    expect(normalizeSessionRotateAtContextPercent("abc")).toBe(DEFAULT_ACPX_SESSION_ROTATE_AT_CONTEXT_PERCENT);
    expect(normalizeSessionRotateAtContextPercent(0)).toBe(0);
    expect(normalizeSessionRotateAtContextPercent(-5)).toBe(0);
    expect(normalizeSessionRotateAtContextPercent("55")).toBe(55);
    expect(normalizeSessionRotateAtContextPercent(64.6)).toBe(65);
    expect(normalizeSessionRotateAtContextPercent(250)).toBe(100);
  });
});
