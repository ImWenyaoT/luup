import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";

import type { ResearchTicket } from "../src/autoresearch/domain.ts";
import type { MillSnapshot, PaperDraft } from "../src/autoresearch/mill/types.ts";
import { DatabaseSync } from "node:sqlite";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

test("AutoresearchStore 读写 tickets / sessions / papers / mill_runs 并支持文件重启恢复", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-ar-store-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "runtime", "luup.db");

  const store1 = new AutoresearchStore(dbPath);
  assert.equal(store1.isReady(), true);

  store1.saveSession({
    id: "sess_1",
    role: "main",
    parentSessionId: null,
    createdAt: "2026-11-26T00:00:00.000Z",
    events: [{ type: "user/message", text: "What is X?", at: "2026-11-26T00:00:01.000Z" }],
  });

  const ticket: ResearchTicket = {
    id: "ticket_1",
    question: "What is X?",
    status: "verified",
    mainSessionId: "sess_1",
    assignments: [],
    decisions: [],
    evidence: [],
    critiques: [],
    deliveryText: "Verified answer",
    createdAt: "2026-11-26T00:00:00.000Z",
    finishedAt: "2026-11-26T00:00:02.000Z",
  };
  store1.saveTicket(ticket);

  const paper: PaperDraft = {
    id: "paper_1",
    ticketId: "ticket_1",
    title: "Paper One",
    abstract: "Short abstract",
    bodyMarkdown: "# Paper One\n\nBody.",
    evidenceIds: ["lit_0001"],
    createdAt: "2026-11-26T00:00:03.000Z",
  };
  store1.savePaper(paper);

  const runningMill: MillSnapshot = {
    id: "mill_1",
    status: "running",
    agenda: { topic: "physics", items: [] },
    papers: [paper],
    tickets: [],
    quantity: { targetPapers: 3, papersProduced: 1, ok: false },
    maxTickets: 10,
    ticketsStarted: 1,
    currentActivity: "Running ticket 1",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:03.000Z",
    finishedAt: null,
    lastError: null,
  };
  store1.saveMillSnapshot(runningMill);
  store1.close();
  assert.equal(store1.isReady(), false);

  // 重启后：running 战役自动收口为 stopped，其他实体可完整读出
  const store2 = new AutoresearchStore(dbPath);
  cleanups.push(() => store2.close());

  assert.equal(store2.listTickets().length, 1);
  const persisted = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      persisted.prepare("SELECT delivery_text FROM tickets WHERE id = ?").get(ticket.id)?.delivery_text,
      ticket.deliveryText,
    );
    assert.equal(
      persisted
        .prepare("SELECT json_extract(events_json, '$[0].text') AS text FROM sessions WHERE id = ?")
        .get(ticket.mainSessionId)?.text,
      ticket.question,
    );
  } finally {
    persisted.close();
  }

  assert.equal(store2.getPaper("missing"), null);
  assert.equal(store2.listPapers().length, 1);
  assert.equal(store2.getPaper("paper_1")?.bodyMarkdown, "# Paper One\n\nBody.");

  const restoredMill = store2.latestMillSnapshot();
  assert.equal(restoredMill?.status, "stopped");
  assert.equal(restoredMill?.currentActivity, null);
  assert.equal(restoredMill?.papers.length, 1);

  assert.throws(
    () =>
      store2.deletePaper("paper_1", () => {
        throw new Error("file removal failed");
      }),
    /file removal failed/,
  );
  assert.equal(store2.getPaper("paper_1")?.id, "paper_1");
  assert.equal(store2.deletePaper("paper_1"), true);
  assert.equal(store2.deletePaper("paper_1"), false);
  assert.equal(store2.listPapers().length, 0);
});
