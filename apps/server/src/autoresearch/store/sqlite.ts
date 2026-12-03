import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ResearchTicket } from "../domain.ts";
import type { ResearchRepositories } from "../engine/ports.ts";
import type { MillSnapshot, PaperDraft } from "../mill/types.ts";
import type { SessionRecord } from "../session/events.ts";
import { SessionLog } from "../session/log.ts";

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
export class AutoresearchStore implements ResearchRepositories {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL;");
    }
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
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        parent_session_id TEXT,
        events_json TEXT NOT NULL,
        created_at TEXT NOT NULL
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
      CREATE TABLE IF NOT EXISTS mill_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        topic TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.#reconcileInterruptedMills();
  }

  #reconcileInterruptedMills(): void {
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

  getTicket(id: string): ResearchTicket | null {
    const row = this.#db.prepare("SELECT payload_json FROM tickets WHERE id = ?").get(id) as
      | { payload_json: string }
      | undefined;
    if (!row) return null;
    return JSON.parse(row.payload_json) as ResearchTicket;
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

  saveSession(session: SessionLog): void {
    const snap = session.snapshot();
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO sessions (id, role, parent_session_id, events_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(snap.id, snap.role, snap.parentSessionId, JSON.stringify(snap.events), snap.createdAt);
  }

  getSession(id: string): SessionLog | null {
    const row = this.#db
      .prepare("SELECT id, role, parent_session_id, events_json, created_at FROM sessions WHERE id = ?")
      .get(id) as
      | {
          id: string;
          role: SessionRecord["role"];
          parent_session_id: string | null;
          events_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return SessionLog.fromRecord({
      id: row.id,
      role: row.role,
      parentSessionId: row.parent_session_id,
      events: JSON.parse(row.events_json) as SessionRecord["events"],
      createdAt: row.created_at,
    });
  }

  savePaper(paper: PaperDraft): void {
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
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.#db.prepare("DELETE FROM papers WHERE id = ?").run(id).changes > 0;
      if (removed) removeFile?.();
      this.#db.exec("COMMIT");
      return removed;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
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
