import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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

test("AutoresearchStore 读写历史 tickets、papers，显式恢复中断的 Mill", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-ar-store-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "runtime", "luup.db");

  const store1 = new AutoresearchStore(dbPath);
  assert.equal(store1.isReady(), true);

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
  assert.throws(
    () =>
      store1.savePaper(paper, () => {
        throw new Error("could not write paper");
      }),
    /could not write/,
  );
  assert.equal(store1.getPaper(paper.id), null);
  assert.equal(
    store1.savePaper(paper, () => "paper.md"),
    "paper.md",
  );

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
  } finally {
    persisted.close();
  }

  assert.equal(store2.getPaper("missing"), null);
  assert.equal(store2.listPapers().length, 1);
  assert.equal(store2.getPaper("paper_1")?.bodyMarkdown, "# Paper One\n\nBody.");

  assert.equal(store2.latestMillSnapshot()?.status, "running");
  store2.reconcileInterruptedMills();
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

test("Eve 工具重放使用同一张权威票据，跨连接读取附件，终态清理并阻止迟到执行", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-eve-sources-"));
  const filename = join(dir, "db");
  const api = new AutoresearchStore(filename);
  const worker = new AutoresearchStore(filename);
  cleanups.push(() => {
    worker.close();
    api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const documents = [{ name: "note.md", pages: ["a page"] }];
  const ticket = api.createResearchTicket("root", "original question", documents);
  assert.equal(worker.claimResearchWorkflow("root", "first", "injected", false).question, "original question");
  assert.equal(worker.claimResearchWorkflow("root", "first", "changed", false).id, ticket.id);
  assert.deepEqual(worker.getResearchDocumentCatalog(ticket.id), [{ name: "note.md", pageCount: 1 }]);
  assert.deepEqual(worker.getResearchDocumentPage(ticket.id, 1, 1), { name: "note.md", text: "a page" });
  assert.throws(() => worker.claimResearchWorkflow("root", "second", "question", false), /No unclaimed/);
  assert.throws(() => worker.claimResearchWorkflow("unknown", "first", "question", false), /No unclaimed/);
  api.abortResearchTicket(ticket.id);
  assert.deepEqual(worker.getResearchDocumentCatalog(ticket.id), []);
  assert.equal(worker.getResearchDocumentPage(ticket.id, 1, 1), null);
  assert.equal(
    worker.updateResearchTicket(ticket.id, (t) => {
      t.status = "verified";
    }).status,
    "failed",
  );
  assert.throws(() => worker.getActiveResearchAssignment("root", "first", "child", "web"), /Inactive/);
  assert.equal(api.getResearchByCall("other", "first"), null);
  const cli = api.claimResearchWorkflow("terminal", "first", "one", true);
  assert.equal(worker.claimResearchWorkflow("terminal", "first", "different", true).id, cli.id);
  assert.notEqual(api.claimResearchWorkflow("terminal", "second", "two", true).id, cli.id);
});

test("多进程首次打开既有库保留附件物理页序、原始 Unicode 和历史时间并列排序", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-eve-migrate-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "luup.db");
  const old = new DatabaseSync(filename);
  const input = [
    { name: "同名.txt", pages: ["", "页📄", String.fromCharCode(0xd800, 0, 0x41)] },
    { name: "同名.txt", pages: ["另一份"] },
  ];
  old.exec(`
    CREATE TABLE research_inputs (ticket_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, call_id TEXT,
      product INTEGER NOT NULL, documents_json TEXT, UNIQUE(session_id, call_id));
    CREATE TABLE tickets (id TEXT PRIMARY KEY, question TEXT NOT NULL, status TEXT NOT NULL, delivery_text TEXT,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT);
  `);
  old.prepare("INSERT INTO research_inputs VALUES ('ticket', 'root', 'call', 1, ?)").run(JSON.stringify(input));
  const history = old.prepare("INSERT INTO tickets VALUES (?, 'question', 'verified', '', '{}', ?, ?)");
  for (const [id, at] of [
    ["third", "01"],
    ["middle", "02"],
    ["first", "02"],
    ["oldest", "00"],
  ])
    history.run(id!, at!, at!);
  old.close();
  const worker = `import { AutoresearchStore } from ${JSON.stringify(new URL("../src/autoresearch/store/sqlite.ts", import.meta.url).href)};
    const store = new AutoresearchStore(process.argv[1]);
    console.log(store.getResearchDocumentPage("ticket", 2, 1).text);
    store.close();`;
  const reads = await Promise.allSettled(
    Array.from({ length: 4 }, () =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, filename]),
    ),
  );
  for (const read of reads) {
    if (read.status === "rejected") throw read.reason;
    assert.equal(read.value.stdout.trim(), "另一份");
  }
  const upgraded = new AutoresearchStore(filename);
  cleanups.push(() => upgraded.close());
  assert.deepEqual(upgraded.getResearchDocumentCatalog("ticket"), [
    { name: "同名.txt", pageCount: 3 },
    { name: "同名.txt", pageCount: 1 },
  ]);
  for (const [d, doc] of input.entries())
    for (const [p, text] of doc.pages.entries())
      assert.deepEqual(upgraded.getResearchDocumentPage("ticket", d + 1, p + 1), { name: doc.name, text });
  assert.equal(upgraded.getResearchDocumentPage("missing", 1, 1), null);
  assert.deepEqual(
    upgraded.listTickets(3).map((t) => t.id),
    ["first", "middle", "third"],
  );
  const reopened = new AutoresearchStore(filename);
  try {
    assert.deepEqual(reopened.getResearchDocumentCatalog("ticket"), upgraded.getResearchDocumentCatalog("ticket"));
  } finally {
    reopened.close();
  }
});

test("较新数据库版本拒绝打开；旧附件异常时原子回滚整个迁移", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-eve-schema-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "db");
  const db = new DatabaseSync(filename);
  cleanups.push(() => db.close());
  db.exec("PRAGMA user_version=2");
  assert.throws(() => new AutoresearchStore(filename), /Unsupported research database schema version: 2/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n, 0);
  db.exec(`
    PRAGMA user_version=0;
    CREATE TABLE research_inputs (ticket_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, call_id TEXT,
       product INTEGER NOT NULL, documents_json TEXT, UNIQUE(session_id, call_id));
    INSERT INTO research_inputs VALUES ('t', 's', NULL, 1, 'malformed');
  `);
  assert.throws(() => new AutoresearchStore(filename), SyntaxError);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
  assert.equal(db.prepare("SELECT documents_json FROM research_inputs").get()?.documents_json, "malformed");
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'research_document_pages'").get()?.n,
    0,
  );
});
