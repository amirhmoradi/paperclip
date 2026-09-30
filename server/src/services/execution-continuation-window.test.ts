import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { buildExecutionContinuation, CONTINUATION_WINDOW_MAX_MESSAGES } from "./execution-continuation.js";
import { getIssueContinuationSummaryDocument, setIssueConversationSummary } from "./issue-continuation-summary.js";

// Added by ubuntu-desktop-init patch 0005 (continuation history window). Kept
// in its own file so the patch does not depend on the upstream test layout.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("windowed continuation history", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = "history-user";
  const originId = randomUUID();
  const ids: string[] = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-continuation-window-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Window", issuePrefix: "WIN" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Executor", role: "engineer", adapterType: "claude_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Close the books", status: "in_progress", assigneeAgentId: agentId });
    const base = Date.parse("2026-09-01T00:00:00.000Z");
    const rows = [];
    for (let i = 0; i < 60; i++) {
      const id = i === 0 ? originId : randomUUID();
      ids.push(id);
      rows.push({
        id, companyId, issueId,
        authorType: (i % 10 === 5 ? "user" : "agent") as "user" | "agent",
        authorAgentId: i % 10 === 5 ? null : agentId,
        authorUserId: i % 10 === 5 ? userId : null,
        body: `m${i} ${"x".repeat(500)}`,
        createdAt: new Date(base + i * 60_000), updatedAt: new Date(base + i * 60_000),
      });
    }
    await db.insert(issueComments).values(rows);
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });
  const build = (summary: string | null) => buildExecutionContinuation({
    db, companyId, issueId, agentId, summary, exposeLowTrustRaw: false,
    context: { wakeReason: "issue_assigned", commentId: originId },
  });

  it("delivers a bounded recent window, pins the origin and latest request, and indexes the rest", async () => {
    const envelope = await build(null);
    const latestUser = ids[55]!;
    expect(envelope.coverage.kind).toBe("summary_plus_recent");
    expect(envelope.coverage.summaryThroughCommentId).toBeNull();
    expect(envelope.coverage.windowStartCommentId).toBe(ids[60 - CONTINUATION_WINDOW_MAX_MESSAGES]);
    const delivered = envelope.messages.map((m) => m.id);
    expect(delivered).toContain(originId);
    expect(delivered).toContain(latestUser);
    expect(delivered.at(-1)).toBe(ids[59]);
    expect(envelope.messages.length).toBe(CONTINUATION_WINDOW_MAX_MESSAGES + 1);
    expect(envelope.history?.omittedMessageCount).toBe(60 - CONTINUATION_WINDOW_MAX_MESSAGES - 1);
    expect(envelope.history?.index.at(-1)?.id).toBe(ids[39]);
    expect(envelope.history?.index[0]?.preview.startsWith("m1 ")).toBe(true);
    expect(envelope.coverage.throughCommentId).toBe(ids[59]);
    // The history is ordered chronologically even with pinned early messages.
    expect(delivered.indexOf(originId)).toBe(0);
  });

  it("delivers only what the rolling summary does not cover once the agent has written one", async () => {
    const written = await setIssueConversationSummary({ db, companyId, issueId, text: "Books closed through August; VAT pending.", createdByAgentId: agentId });
    expect(written.throughCommentId).toBe(ids[59]);
    const doc = await getIssueContinuationSummaryDocument(db, issueId);
    expect(doc?.body).toContain(`paperclip:conversation-summary-through ${ids[59]}`);
    const fresh = [randomUUID(), randomUUID(), randomUUID()];
    const base = Date.parse("2026-09-02T00:00:00.000Z");
    await db.insert(issueComments).values(fresh.map((id, i) => ({
      id, companyId, issueId, authorType: (i === 2 ? "user" : "agent") as "user" | "agent",
      authorAgentId: i === 2 ? null : agentId, authorUserId: i === 2 ? userId : null,
      body: `new${i}`, createdAt: new Date(base + i * 60_000), updatedAt: new Date(base + i * 60_000),
    })));
    const envelope = await build(doc!.body);
    expect(envelope.coverage).toMatchObject({ kind: "summary_plus_recent", summaryThroughCommentId: ids[59], windowStartCommentId: fresh[0] });
    expect(envelope.messages.map((m) => m.id)).toEqual([originId, ...fresh]);
    expect(envelope.history?.omittedMessageCount).toBe(59);
    // A refreshed document after a run keeps the section and cursor.
    const rendered = renderPaperclipWakePrompt({ reason: "issue_assigned", issue: { id: issueId, identifier: "WIN-1", title: "Close the books", description: null, descriptionTruncated: false, status: "in_progress" }, commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, comments: [], fallbackFetchNeeded: false, executionContinuation: envelope });
    expect(rendered).toContain("Older history is compacted: 59 earlier message(s)");
    expect(rendered).toContain(`PUT /api/issues/${issueId}/continuation-summary/conversation`);
  });
});
