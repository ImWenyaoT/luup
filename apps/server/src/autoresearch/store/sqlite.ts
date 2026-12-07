import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ResearchTicket } from "../domain.ts";
import type { EvidenceHit } from "../types.ts";
import type { ResearchDocument } from "../tools/documents.ts";
import type { MillSnapshot, PaperDraft } from "../mill/types.ts";

export type TicketSummary = {
  id: string;
  question: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
};

export type PaperSummary = {
  id: string;
  ticketId: string;
  title: string;
  abstract: string;
  evidenceIds: string[];
  createdAt: string;
};

/** Autoresearch SQLite 持久化层（Tickets / Sessions / Papers / Mill 战役）。 */
export function openResearchStore(): AutoresearchStore {
  return new AutoresearchStore(process.env.LUUP_DATABASE || "outputs/runtime/luup.db");
}

type DocumentCatalog = { name: string; pageCount: number }[];

export type RetrievalAgent = "literature" | "web" | "documents";

export class AutoresearchStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      const version = this.#schemaVersion();
      if (path !== ":memory:") {
        try {
          this.#db.exec("PRAGMA journal_mode = WAL");
        } catch (error) {
          // Concurrent first opens can race the journal-mode switch. SQLite's
          // existing journal still provides the same transaction guarantees.
          if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
        }
      }
      // Tool calls open independent connections. Recheck after acquiring the migration lock.
      if (version === 0)
        this.#transaction(() => {
          if (this.#schemaVersion() === 0) this.#installSchema();
        });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #schemaVersion(): number {
    const version = Number(this.#db.prepare("PRAGMA user_version").get()?.user_version);
    if (version !== 0 && version !== 1) throw new Error("Unsupported research database schema version: " + version);
    return version;
  }

  #installSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        delivery_text TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS tickets_created_at ON tickets(created_at);
      CREATE TABLE IF NOT EXISTS research_inputs (
        ticket_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        call_id TEXT,
        product INTEGER NOT NULL,
        documents_json TEXT,
        UNIQUE(session_id, call_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS research_product_session ON research_inputs(session_id) WHERE product = 1;
      CREATE TABLE IF NOT EXISTS research_document_pages (
        ticket_id TEXT NOT NULL,
        document_no INTEGER NOT NULL,
        page_no INTEGER NOT NULL,
        text_json TEXT NOT NULL,
        PRIMARY KEY(ticket_id, document_no, page_no)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS research_evidence (
        assignment_id TEXT NOT NULL,
        evidence_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(assignment_id, evidence_id)
      );
      CREATE TABLE IF NOT EXISTS research_web_fetches (
        assignment_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        PRIMARY KEY(assignment_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS papers (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT NOT NULL,
        body_markdown TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS papers_created_at ON papers(created_at);
      CREATE TABLE IF NOT EXISTS mill_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        topic TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mill_runs_updated_at ON mill_runs(updated_at);
    `);
    const legacyIds = this.#db.prepare("SELECT ticket_id FROM research_inputs WHERE documents_json IS NOT NULL").all();
    const oldDocuments = this.#db.prepare("SELECT documents_json FROM research_inputs WHERE ticket_id = ?");
    for (const row of legacyIds) {
      const id = String(row.ticket_id);
      const docs = JSON.parse(String(oldDocuments.get(id)?.documents_json)) as ResearchDocument[];
      this.#writeDocuments(id, docs);
    }
    this.#db.exec("PRAGMA user_version = 1");
  }

  reconcileInterruptedMills(): void {
    const rows = this.#db.prepare("SELECT id, snapshot_json FROM mill_runs WHERE status = 'running'").all() as Array<{
      id: string;
      snapshot_json: string;
    }>;
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const update = this.#db.prepare(
      "UPDATE mill_runs SET status = 'stopped', snapshot_json = ?, updated_at = ? WHERE id = ?",
    );
    for (const row of rows) {
      let nextJson = row.snapshot_json;
      try {
        const snap = JSON.parse(row.snapshot_json) as MillSnapshot;
        snap.status = "stopped";
        snap.currentActivity = null;
        snap.updatedAt = now;
        snap.finishedAt = snap.finishedAt ?? now;
        nextJson = JSON.stringify(snap);
      } catch {
        /* preserve raw json if malformed */
      }
      update.run(nextJson, now, row.id);
    }
  }

  saveTicket(ticket: ResearchTicket): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO tickets (id, question, status, delivery_text, payload_json, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ticket.id,
        ticket.question,
        ticket.status,
        ticket.deliveryText,
        JSON.stringify(ticket),
        ticket.createdAt,
        ticket.finishedAt,
      );
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #insertResearch(
    sessionId: string,
    question: string,
    callId: string | null,
    documents: readonly ResearchDocument[],
  ): ResearchTicket {
    const ticket: ResearchTicket = {
      id: "ticket_" + crypto.randomUUID(),
      mainSessionId: sessionId,
      question,
      status: "open",
      assignments: [],
      decisions: [],
      evidence: [],
      critiques: [],
      deliveryText: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.saveTicket(ticket);
    this.#db
      .prepare("INSERT INTO research_inputs VALUES (?, ?, ?, ?, ?)")
      .run(ticket.id, sessionId, callId, Number(callId === null), null);
    if (documents.length) this.#writeDocuments(ticket.id, documents);
    return ticket;
  }

  createResearchTicket(
    sessionId: string,
    question: string,
    documents: readonly ResearchDocument[] = [],
  ): ResearchTicket {
    return this.#transaction(() => this.#insertResearch(sessionId, question, null, documents));
  }

  getResearchTicket(id: string): ResearchTicket | null {
    const payload = this.#db.prepare("SELECT payload_json FROM tickets WHERE id = ?").get(id)?.payload_json;
    return typeof payload === "string" ? (JSON.parse(payload) as ResearchTicket) : null;
  }

  getResearchByCall(sessionId: string, callId: string): ResearchTicket | null {
    const id = this.#db
      .prepare("SELECT ticket_id FROM research_inputs WHERE session_id = ? AND call_id = ?")
      .get(sessionId, callId)?.ticket_id;
    return typeof id === "string" ? this.getResearchTicket(id) : null;
  }

  claimResearchWorkflow(sessionId: string, callId: string, question: string, allowCreate: boolean): ResearchTicket {
    return this.#transaction(() => {
      const prior = this.getResearchByCall(sessionId, callId);
      if (prior) return prior;
      const prepared = this.#db
        .prepare("SELECT ticket_id, call_id FROM research_inputs WHERE session_id = ? AND product = 1")
        .get(sessionId);
      if (prepared && prepared.call_id === null) {
        const ticket = this.getResearchTicket(String(prepared.ticket_id));
        if (!ticket || ticket.finishedAt) throw new Error("Research request is closed");
        this.#db.prepare("UPDATE research_inputs SET call_id = ? WHERE ticket_id = ?").run(callId, ticket.id);
        return ticket;
      }
      if (prepared || !allowCreate) throw new Error("No unclaimed research request for this session");
      return this.#insertResearch(sessionId, question, callId, []);
    });
  }

  #writeDocuments(id: string, documents: readonly ResearchDocument[]): void {
    const insert = this.#db.prepare("INSERT INTO research_document_pages VALUES (?, ?, ?, ?)");
    const catalog = documents.map(({ name, pages }, doc) => {
      pages.forEach((text, page) => insert.run(id, doc + 1, page + 1, JSON.stringify(text)));
      return { name, pageCount: pages.length };
    });
    this.#db
      .prepare("UPDATE research_inputs SET documents_json = ? WHERE ticket_id = ?")
      .run(JSON.stringify(catalog), id);
  }

  getResearchDocumentCatalog(id: string): DocumentCatalog {
    const data = this.#db
      .prepare("SELECT documents_json FROM research_inputs WHERE ticket_id = ?")
      .get(id)?.documents_json;
    return typeof data === "string" ? (JSON.parse(data) as DocumentCatalog) : [];
  }

  getResearchDocumentPage(id: string, document: number, page: number): { name: string; text: string } | null {
    const row = this.#db
      .prepare(`
      SELECT i.documents_json, p.text_json FROM research_document_pages p
      JOIN research_inputs i ON i.ticket_id = p.ticket_id
      WHERE p.ticket_id = ? AND p.document_no = ? AND p.page_no = ?
    `)
      .get(id, document, page);
    if (!row) return null;
    const catalog = JSON.parse(String(row.documents_json)) as DocumentCatalog;
    return { name: catalog[document - 1]!.name, text: JSON.parse(String(row.text_json)) as string };
  }

  searchResearchDocumentPages(id: string, phrase: string) {
    const query = phrase.toLowerCase();
    const matches: { document: number; page: number; offset: number }[] = [];
    const pages = this.#db.prepare(`
      SELECT document_no, page_no, text_json FROM research_document_pages
       WHERE ticket_id = ? ORDER BY document_no, page_no
    `);
    for (const row of pages.iterate(id)) {
      const index = (JSON.parse(String(row.text_json)) as string).toLowerCase().indexOf(query);
      if (index >= 0) {
        matches.push({
          document: Number(row.document_no),
          page: Number(row.page_no),
          offset: Math.max(0, index - 450),
        });
        if (matches.length === 30) break;
      }
    }
    return matches;
  }

  updateResearchTicket(id: string, mutate: (ticket: ResearchTicket) => void): ResearchTicket {
    return this.#transaction(() => {
      const ticket = this.getResearchTicket(id);
      if (!ticket) throw new Error("Unknown research ticket");
      if (ticket.finishedAt) return ticket;
      mutate(ticket);
      this.saveTicket(ticket);
      if (ticket.finishedAt) {
        this.#db.prepare("DELETE FROM research_document_pages WHERE ticket_id = ?").run(id);
        this.#db.prepare("UPDATE research_inputs SET documents_json = NULL WHERE ticket_id = ?").run(id);
      }
      return ticket;
    });
  }

  abortResearchTicket(id: string): void {
    this.updateResearchTicket(id, (ticket) => {
      ticket.status = "failed";
      ticket.finishedAt = new Date().toISOString();
      for (const task of ticket.assignments) {
        if (task.status === "pending" || task.status === "running") {
          task.status = "failed";
          task.error = "Research interrupted";
          task.finishedAt = ticket.finishedAt;
        }
      }
    });
  }

  getActiveResearchAssignment(rootSession: string, call: string, childSession: string, role: RetrievalAgent) {
    const ticket = this.getResearchByCall(rootSession, call);
    if (!ticket || ticket.finishedAt) throw new Error("Inactive research workflow");
    const attached = this.#db
      .prepare("SELECT 1 AS attached FROM research_inputs WHERE ticket_id = ? AND documents_json IS NOT NULL")
      .get(ticket.id);
    if (Boolean(attached) !== (role === "documents")) throw new Error("Tool outside research source scope");
    const assignment = ticket.assignments.find(
      (task) =>
        task.sessionId === childSession &&
        task.status === "running" &&
        task.role === (role === "documents" ? "literature" : role),
    );
    if (!childSession || !assignment) throw new Error("Inactive research assignment");
    return { ticketId: ticket.id, assignmentId: assignment.id };
  }

  getAssignmentEvidence(assignment: string): EvidenceHit[] {
    return this.#db
      .prepare("SELECT payload_json FROM research_evidence WHERE assignment_id = ? ORDER BY rowid")
      .all(assignment)
      .map((row) => JSON.parse(String(row.payload_json)) as EvidenceHit);
  }

  freezeEvidence(ticketId: string, assignmentId: string, hit: EvidenceHit): void {
    this.#transaction(() => {
      const ticket = this.getResearchTicket(ticketId);
      if (
        !ticket ||
        ticket.finishedAt ||
        !ticket.assignments.some((a) => a.id === assignmentId && a.status === "running")
      ) {
        throw new Error("Research assignment closed before evidence was received");
      }
      this.#db
        .prepare("INSERT OR IGNORE INTO research_evidence VALUES (?, ?, ?)")
        .run(assignmentId, hit.evidenceId, JSON.stringify(hit));
    });
  }

  reserveWebFetch(assignment: string, callId: string, limit: number): boolean {
    return this.#transaction(() => {
      if (
        this.#db
          .prepare("SELECT 1 FROM research_web_fetches WHERE assignment_id = ? AND call_id = ?")
          .get(assignment, callId)
      )
        return true;
      const count = this.#db
        .prepare("SELECT count(*) AS n FROM research_web_fetches WHERE assignment_id = ?")
        .get(assignment);
      if (Number(count?.n) >= limit) return false;
      this.#db.prepare("INSERT INTO research_web_fetches VALUES (?, ?)").run(assignment, callId);
      return true;
    });
  }

  listTickets(limit = 50): TicketSummary[] {
    const rows = this.#db
      .prepare(
        "SELECT id, question, status, created_at, finished_at FROM tickets ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(limit) as Array<{
      id: string;
      question: string;
      status: string;
      created_at: string;
      finished_at: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      question: row.question,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    }));
  }

  savePaper(paper: PaperDraft): void;
  savePaper<T>(paper: PaperDraft, saveFile: () => T): T;
  savePaper<T>(paper: PaperDraft, saveFile?: () => T): T | undefined {
    return this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO papers (id, ticket_id, title, abstract, body_markdown, evidence_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          paper.id,
          paper.ticketId,
          paper.title,
          paper.abstract,
          paper.bodyMarkdown,
          JSON.stringify(paper.evidenceIds),
          paper.createdAt,
        );
      return saveFile?.();
    });
  }

  listPapers(limit = 100): PaperSummary[] {
    const rows = this.#db
      .prepare(
        "SELECT id, ticket_id, title, abstract, evidence_ids_json, created_at FROM papers ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(limit) as Array<{
      id: string;
      ticket_id: string;
      title: string;
      abstract: string;
      evidence_ids_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      ticketId: row.ticket_id,
      title: row.title,
      abstract: row.abstract,
      evidenceIds: JSON.parse(row.evidence_ids_json) as string[],
      createdAt: row.created_at,
    }));
  }

  getPaper(id: string): PaperDraft | null {
    const row = this.#db
      .prepare(
        "SELECT id, ticket_id, title, abstract, body_markdown, evidence_ids_json, created_at FROM papers WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          ticket_id: string;
          title: string;
          abstract: string;
          body_markdown: string;
          evidence_ids_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      ticketId: row.ticket_id,
      title: row.title,
      abstract: row.abstract,
      bodyMarkdown: row.body_markdown,
      evidenceIds: JSON.parse(row.evidence_ids_json) as string[],
      createdAt: row.created_at,
    };
  }

  deletePaper(id: string, removeFile?: () => void): boolean {
    return this.#transaction(() => {
      const removed = this.#db.prepare("DELETE FROM papers WHERE id = ?").run(id).changes > 0;
      if (removed) removeFile?.();
      return removed;
    });
  }

  saveMillSnapshot(snapshot: MillSnapshot): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO mill_runs (id, status, topic, snapshot_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.id,
        snapshot.status,
        snapshot.agenda.topic,
        JSON.stringify(snapshot),
        snapshot.createdAt,
        snapshot.updatedAt,
      );
  }

  latestMillSnapshot(): MillSnapshot | null {
    const row = this.#db
      .prepare("SELECT snapshot_json FROM mill_runs ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get() as { snapshot_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.snapshot_json) as MillSnapshot;
  }

  isReady(): boolean {
    if (this.#closed) return false;
    try {
      this.#db.prepare("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
