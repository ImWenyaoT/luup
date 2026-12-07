// Run with Node >=24.20. Pass a second checkout's apps/server directory to measure its implementation.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const server = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../", import.meta.url));
const { AutoresearchStore } = await import(pathToFileURL(join(server, "src/autoresearch/store/sqlite.ts")));
const { readDocumentPage, searchDocumentPages } = await import(
  pathToFileURL(join(server, "src/autoresearch/tools/documents.ts"))
);
const dir = mkdtempSync(join(tmpdir(), "luup-store-benchmark-"));
const measurements = {};

// Time nine warmed batches. Hash the last result from every batch outside the timed region.
async function measure(name, repeats, run) {
  for (let i = 0; i < repeats; i++) await run(i);
  const ms = [];
  const digest = createHash("sha256");
  for (let batch = 0; batch < 9; batch++) {
    const begin = performance.now();
    let last;
    for (let i = 0; i < repeats; i++) last = await run(i);
    ms.push((performance.now() - begin) / repeats);
    digest.update(JSON.stringify(last));
  }
  ms.sort((a, b) => a - b);
  measurements[name] = {
    medianMs: +ms[4].toFixed(5),
    p90Ms: +ms[8].toFixed(5),
    digest: digest.digest("hex").slice(0, 12),
  };
}

async function history(count) {
  const filename = join(dir, "history-" + count + ".db");
  const store = new AutoresearchStore(filename);
  const db = new DatabaseSync(filename);
  db.exec("BEGIN");
  const putTicket = db.prepare("INSERT INTO tickets VALUES(?,?,?,?,?,?,?)");
  const putPaper = db.prepare("INSERT INTO papers VALUES(?,?,?,?,?,?,?)");
  const text = "Published primary sources confirm the observed behavior. ".repeat(25);
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.UTC(2020, 0, 1) + Math.floor(i / 3) * 3600000).toISOString();
    const question = "Which observations were confirmed for sample " + i + "?";
    const ticket = {
      id: "t" + i,
      question,
      status: "verified",
      deliveryText: text,
      createdAt: at,
      finishedAt: at,
      assignments: [],
      mainSessionId: "s" + i,
      evidence: [{ evidenceId: "e" + i, title: "source " + i, summary: text }],
      critiques: [],
      decisions: [],
    };
    putTicket.run(ticket.id, question, "verified", text, JSON.stringify(ticket), at, at);
    putPaper.run("p" + i, ticket.id, "Paper " + i, question, text + "\n" + text, '["one"]', at);
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  try {
    assert.equal(store.listTickets()[0].id, "t" + (count - 1));
    assert.equal(store.listPapers()[0].id, "p" + (count - 1));
    await measure("tickets_" + count, count === 1000 ? 25 : 7, () => store.listTickets());
    await measure("papers_" + count, count === 1000 ? 25 : 7, () => store.listPapers());
  } finally {
    store.close();
  }
}

async function attachments(label, pageCount, pageLength) {
  process.env.LUUP_DATABASE = join(dir, label + ".db");
  const store = new AutoresearchStore(process.env.LUUP_DATABASE);
  const paragraph = "α Beta 📄 Observations 试验. ".repeat(pageLength);
  const docs = ["试验.txt", "附录.txt"].map((name, d) => ({
    name,
    pages: Array.from(
      { length: pageCount },
      (_, p) => ("第" + (p + 1) + "页。 " + paragraph).slice(0, pageLength - 20) + " result-" + d + "-" + p,
    ),
  }));
  const data = store.createResearchTicket("root", "问题？", docs);
  store.claimResearchWorkflow("root", "workflow", "?", false);
  store.updateResearchTicket(data.id, (ticket) =>
    ticket.assignments.push({
      id: "assignment",
      role: "literature",
      ticketId: ticket.id,
      round: 1,
      status: "running",
      sessionId: "child",
      report: null,
      error: null,
      startedAt: ticket.createdAt,
      finishedAt: null,
    }),
  );
  const ctx = {
    callId: "tool",
    session: {
      id: "child",
      auth: { current: { attributes: { luupMode: "live" } } },
      parent: { rootSessionId: "root", sessionId: "root", callId: "workflow" },
    },
  };
  // Reproduce the original callers' directory projection and single-page access on older checkouts.
  const catalog = () =>
    store.getResearchDocumentCatalog
      ? store.getResearchDocumentCatalog(data.id)
      : store.getResearchDocuments(data.id).map((doc) => ({ name: doc.name, pageCount: doc.pages.length }));
  function page(i) {
    const d = (i % 2) + 1,
      p = ((i * 13) % pageCount) + 1;
    if (store.getResearchDocumentPage) return store.getResearchDocumentPage(data.id, d, p);
    const doc = store.getResearchDocuments(data.id)[d - 1];
    return { name: doc.name, text: doc.pages[p - 1] };
  }
  try {
    assert.deepEqual(
      catalog(),
      docs.map((doc) => ({ name: doc.name, pageCount })),
    );
    assert.deepEqual(page(17), { name: docs[1].name, text: docs[1].pages[(17 * 13) % pageCount] });
    await measure("catalog_" + label, 60, catalog);
    await measure("random_page_" + label, 60, page);
    await measure("read_tool_" + label, 16, (i) =>
      readDocumentPage.execute({ document: (i % 2) + 1, page: ((i * 13) % pageCount) + 1 }, ctx),
    );
    await measure("search_tool_" + label, 12, (i) =>
      searchDocumentPages.execute({ phrase: i % 2 ? "alpha bet" : "Beta" }, ctx),
    );
    await measure("persist_and_clear_" + label, 3, () => {
      const ticket = store.createResearchTicket(randomUUID(), "问题？", docs);
      store.abortResearchTicket(ticket.id);
      return store.getResearchTicket(ticket.id).status;
    });
  } finally {
    store.close();
  }
}

try {
  await history(1000);
  await history(10000);
  await attachments("small", 8, 1100);
  await attachments("medium", 80, 2450);
  await attachments("large", 120, 3000);
  console.log(JSON.stringify({ node: process.version, measurements }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
