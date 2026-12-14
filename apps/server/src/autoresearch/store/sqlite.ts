import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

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

type SharedPoolEntry = {
  store: AutoresearchStore;
  ino: number | null;
  lastUsedAt: number;
  refCount: number;
};

const SHARED_POOL_MAX = 8;
const SHARED_POOL_IDLE_MS = 5_000;
const sharedPool = new Map<string, SharedPoolEntry>();
let sharedReaper: ReturnType<typeof setInterval> | null = null;

function fileInode(path: string): number | null {
  try {
    return statSync(path).ino;
  } catch {
    return null;
  }
}

function scheduleSharedReaper(): void {
  if (sharedReaper) return;
  sharedReaper = setInterval(() => {
    const cutoff = Date.now() - SHARED_POOL_IDLE_MS;
    for (const [key, entry] of sharedPool) {
      if (entry.refCount === 0 && entry.lastUsedAt <= cutoff) {
        sharedPool.delete(key);
        entry.store.close();
      }
    }
    if (sharedPool.size === 0 && sharedReaper) {
      clearInterval(sharedReaper);
      sharedReaper = null;
    }
  }, SHARED_POOL_IDLE_MS);
  sharedReaper.unref();
}

function acquireSharedStore(rawPath: string): { store: AutoresearchStore; release: () => void } {
  if (rawPath === ":memory:") {
    const store = new AutoresearchStore(rawPath);
    return { store, release: () => store.close() };
  }
  const key = resolve(rawPath);
  const now = Date.now();
  let entry = sharedPool.get(key);
  if (entry) {
    if (!entry.store.isReady()) {
      sharedPool.delete(key);
      entry = undefined;
    } else if (now - entry.lastUsedAt > 200) {
      const currentIno = fileInode(key);
      if (currentIno !== null && entry.ino !== null && entry.ino !== currentIno) {
        sharedPool.delete(key);
        if (entry.refCount === 0) entry.store.close();
        entry = undefined;
      }
    }
  }
  if (!entry) {
    // Evict oldest idle entry if pool is full
    if (sharedPool.size >= SHARED_POOL_MAX) {
      for (const [oldKey, oldEntry] of sharedPool) {
        if (oldEntry.refCount === 0) {
          sharedPool.delete(oldKey);
          oldEntry.store.close();
          break;
        }
      }
    }
    const store = new AutoresearchStore(key);
    entry = { store, ino: fileInode(key), lastUsedAt: now, refCount: 0 };
    sharedPool.set(key, entry);
    scheduleSharedReaper();
  }
  entry.refCount += 1;
  entry.lastUsedAt = now;
  const captured = entry;
  let released = false;
  return {
    store: captured.store,
    release() {
      if (released) return;
      released = true;
      captured.refCount = Math.max(0, captured.refCount - 1);
      captured.lastUsedAt = Date.now();
    },
  };
}

/** 复用进程内 SQLite 连接池执行工具或工作流步骤，避免每次调用反复开关连接与重编译语句。 */
export async function withSharedResearchStore<T>(
  operation: (store: AutoresearchStore) => Promise<T> | T,
  path: string = process.env.LUUP_DATABASE || "outputs/runtime/luup.db",
): Promise<T> {
  const { store, release } = acquireSharedStore(path);
  try {
    return await operation(store);
  } finally {
    release();
  }
}

export function withSharedResearchStoreSync<T>(
  operation: (store: AutoresearchStore) => T,
  path: string = process.env.LUUP_DATABASE || "outputs/runtime/luup.db",
): T {
  const { store, release } = acquireSharedStore(path);
  try {
    return operation(store);
  } finally {
    release();
  }
}

export function closeSharedResearchStores(): void {
  for (const [, entry] of sharedPool) {
    entry.store.close();
  }
  sharedPool.clear();
  if (sharedReaper) {
    clearInterval(sharedReaper);
    sharedReaper = null;
  }
}

type DocumentCatalog = { name: string; pageCount: number }[];

export type RetrievalAgent = "literature" | "web" | "documents";

type OrderedPage = {
  doc: number;
  page: number;
  lower: string;
};

type DocumentSearchIndex = {
  ordered: OrderedPage[];
  trigrams: Map<string, number[]>;
  totalChars: number;
};

type CachedTicketDocs = {
  catalog: DocumentCatalog;
  pages: Map<number, string>;
  searchIndex: DocumentSearchIndex | null;
  totalChars: number;
};

const MAX_LIST_CACHE_KEYS = 16;
const MAX_PAPER_CACHE = 256;
const MAX_TICKET_CACHE = 64;
const MAX_DOC_CACHE_TICKETS = 8;
const MAX_DOC_CACHE_CHARS = 16 * 1024 * 1024;
const BATCH_INSERT_PAGE_SIZE = 50;

function pageKey(documentNo: number, pageNo: number): number {
  return documentNo * 65536 + pageNo;
}

function buildSearchIndex(rawPages: Array<{ doc: number; page: number; text: string }>): DocumentSearchIndex {
  const ordered: OrderedPage[] = [];
  const trigrams = new Map<string, number[]>();
  let totalChars = 0;

  for (let i = 0; i < rawPages.length; i++) {
    const entry = rawPages[i]!;
    const lower = entry.text.toLowerCase();
    totalChars += lower.length;
    ordered.push({ doc: entry.doc, page: entry.page, lower });

    // Index unique 3-grams per page for O(1) candidate filtering on queries length >= 3.
    const len = lower.length;
    if (len >= 3) {
      const seen = new Set<string>();
      for (let pos = 0; pos <= len - 3; pos++) {
        const tri = lower.slice(pos, pos + 3);
        if (seen.has(tri)) continue;
        seen.add(tri);
        let list = trigrams.get(tri);
        if (!list) {
          list = [i];
          trigrams.set(tri, list);
        } else {
          list.push(i);
        }
      }
    }
  }
  return { ordered, trigrams, totalChars };
}

function intersectSorted(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const av = a[i]!;
    const bv = b[j]!;
    if (av === bv) {
      out.push(av);
      i++;
      j++;
    } else if (av < bv) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

export class AutoresearchStore {
  readonly #db: DatabaseSync;
  readonly #isMemory: boolean;
  #closed = false;
  readonly #stmts = new Map<string, StatementSync>();
  #dataVersionStmt: StatementSync | null = null;
  #localGen = 0;
  #cacheGen = -1;
  #cacheDataVersion = -1;

  // Cross-process coherent read caches (invalidated automatically when localGen or PRAGMA data_version changes)
  readonly #ticketsListCache = new Map<number, { list: TicketSummary[]; jsonBuf: Buffer }>();
  readonly #papersListCache = new Map<number, { list: PaperSummary[]; jsonBuf: Buffer }>();
  readonly #paperDetailCache = new Map<string, { paper: PaperDraft | null; jsonBuf: Buffer | null }>();
  readonly #catalogCache = new Map<string, DocumentCatalog>();
  readonly #pageCache = new Map<string, { name: string; text: string } | null>();
  readonly #docCache = new Map<string, CachedTicketDocs>();
  #docCacheChars = 0;
  readonly #activeTicketCache = new Map<string, { ticket: ResearchTicket; attached: boolean }>();
  readonly #callTicketIdCache = new Map<string, string | null>();

  constructor(path: string) {
    this.#isMemory = path === ":memory:";
    if (!this.#isMemory) {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      this.#db.exec("PRAGMA temp_store = MEMORY");
      this.#db.exec("PRAGMA cache_size = -64000");
      const version = this.#schemaVersion();
      if (!this.#isMemory) {
        try {
          this.#db.exec("PRAGMA journal_mode = WAL");
        } catch (error) {
          // Concurrent first opens can race the journal-mode switch. SQLite's
          // existing journal still provides the same transaction guarantees.
          if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
        }
        try {
          this.#db.exec("PRAGMA synchronous = NORMAL");
          this.#db.exec("PRAGMA mmap_size = 268435456");
        } catch {
          /* Ignore optional tuning failures on read-only or restricted filesystems */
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

  #stmt(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  #dataVersion(): number {
    if (this.#isMemory) return 0;
    this.#dataVersionStmt ??= this.#db.prepare("PRAGMA data_version");
    return Number(this.#dataVersionStmt.get()?.data_version ?? 0);
  }

  #syncCache(): void {
    const dv = this.#dataVersion();
    if (this.#cacheGen !== this.#localGen || this.#cacheDataVersion !== dv) {
      this.#clearCaches();
      this.#cacheGen = this.#localGen;
      this.#cacheDataVersion = dv;
    }
  }

  #clearCaches(): void {
    this.#ticketsListCache.clear();
    this.#papersListCache.clear();
    this.#paperDetailCache.clear();
    this.#catalogCache.clear();
    this.#pageCache.clear();
    this.#docCache.clear();
    this.#docCacheChars = 0;
    this.#activeTicketCache.clear();
    this.#callTicketIdCache.clear();
  }

  #bumpWrite(): void {
    this.#localGen += 1;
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
    this.#transaction(() => {
      const rows = this.#stmt("SELECT id, snapshot_json FROM mill_runs WHERE status = 'running'").all() as Array<{
        id: string;
        snapshot_json: string;
      }>;
      if (rows.length === 0) return;
      const now = new Date().toISOString();
      const update = this.#stmt(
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
      this.#bumpWrite();
    });
  }

  saveTicket(ticket: ResearchTicket): void {
    this.#stmt(
      `INSERT INTO tickets (id, question, status, delivery_text, payload_json, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         question = excluded.question,
         status = excluded.status,
         delivery_text = excluded.delivery_text,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at,
         finished_at = excluded.finished_at`,
    ).run(
      ticket.id,
      ticket.question,
      ticket.status,
      ticket.deliveryText,
      JSON.stringify(ticket),
      ticket.createdAt,
      ticket.finishedAt,
    );
    this.#bumpWrite();
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* SQLite may have already rolled back automatically; preserve original error. */
      }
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
    this.#stmt("INSERT INTO research_inputs VALUES (?, ?, ?, ?, ?)").run(
      ticket.id,
      sessionId,
      callId,
      Number(callId === null),
      null,
    );
    if (documents.length) this.#writeDocuments(ticket.id, documents);
    this.#bumpWrite();
    return ticket;
  }

  createResearchTicket(
    sessionId: string,
    question: string,
    documents: readonly ResearchDocument[] = [],
  ): ResearchTicket {
    return this.#transaction(() => this.#insertResearch(sessionId, question, null, documents));
  }

  #readTicketRaw(id: string): ResearchTicket | null {
    const payload = this.#stmt("SELECT payload_json FROM tickets WHERE id = ?").get(id)?.payload_json;
    return typeof payload === "string" ? (JSON.parse(payload) as ResearchTicket) : null;
  }

  getResearchTicket(id: string): ResearchTicket | null {
    return this.#readTicketRaw(id);
  }

  getResearchByCall(sessionId: string, callId: string): ResearchTicket | null {
    const id = this.#stmt("SELECT ticket_id FROM research_inputs WHERE session_id = ? AND call_id = ?").get(
      sessionId,
      callId,
    )?.ticket_id;
    return typeof id === "string" ? this.#readTicketRaw(id) : null;
  }

  claimResearchWorkflow(sessionId: string, callId: string, question: string, allowCreate: boolean): ResearchTicket {
    return this.#transaction(() => {
      const prior = this.getResearchByCall(sessionId, callId);
      if (prior) return prior;
      const prepared = this.#stmt(
        "SELECT ticket_id, call_id FROM research_inputs WHERE session_id = ? AND product = 1",
      ).get(sessionId);
      if (prepared && prepared.call_id === null) {
        const ticket = this.#readTicketRaw(String(prepared.ticket_id));
        if (!ticket || ticket.finishedAt) throw new Error("Research request is closed");
        this.#stmt("UPDATE research_inputs SET call_id = ? WHERE ticket_id = ?").run(callId, ticket.id);
        this.#bumpWrite();
        return ticket;
      }
      if (prepared || !allowCreate) throw new Error("No unclaimed research request for this session");
      return this.#insertResearch(sessionId, question, callId, []);
    });
  }

  #writeDocuments(id: string, documents: readonly ResearchDocument[]): void {
    const rows: Array<[string, number, number, string]> = [];
    const catalog = documents.map(({ name, pages }, doc) => {
      for (let page = 0; page < pages.length; page++) {
        rows.push([id, doc + 1, page + 1, JSON.stringify(pages[page])]);
      }
      return { name, pageCount: pages.length };
    });

    // Multi-row batch insert cuts JS->C++ SQLite call overhead dramatically for large attachments.
    let offset = 0;
    while (offset < rows.length) {
      const remaining = rows.length - offset;
      const count = remaining >= BATCH_INSERT_PAGE_SIZE ? BATCH_INSERT_PAGE_SIZE : remaining;
      const placeholders =
        count === BATCH_INSERT_PAGE_SIZE
          ? "(?,?,?,?),".repeat(BATCH_INSERT_PAGE_SIZE - 1) + "(?,?,?,?)"
          : "(?,?,?,?),".repeat(count - 1) + "(?,?,?,?)";
      const stmt = this.#stmt("INSERT INTO research_document_pages VALUES " + placeholders);
      const params: Array<string | number> = [];
      for (let i = 0; i < count; i++) {
        const r = rows[offset + i]!;
        params.push(r[0], r[1], r[2], r[3]);
      }
      stmt.run(...params);
      offset += count;
    }

    this.#stmt("UPDATE research_inputs SET documents_json = ? WHERE ticket_id = ?").run(JSON.stringify(catalog), id);
    this.#bumpWrite();
  }

  getResearchDocumentCatalog(id: string): DocumentCatalog {
    this.#syncCache();
    const cached = this.#catalogCache.get(id);
    if (cached) return cached;
    const data = this.#stmt("SELECT documents_json FROM research_inputs WHERE ticket_id = ?").get(id)?.documents_json;
    const catalog = typeof data === "string" ? (JSON.parse(data) as DocumentCatalog) : [];
    if (this.#catalogCache.size >= MAX_TICKET_CACHE) {
      const oldest = this.#catalogCache.keys().next().value;
      if (oldest !== undefined) this.#catalogCache.delete(oldest);
    }
    this.#catalogCache.set(id, catalog);
    return catalog;
  }

  #evictDocCacheIfNeeded(incomingChars: number): void {
    while (
      this.#docCache.size > 0 &&
      (this.#docCache.size >= MAX_DOC_CACHE_TICKETS || this.#docCacheChars + incomingChars > MAX_DOC_CACHE_CHARS)
    ) {
      const oldestKey = this.#docCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#docCache.get(oldestKey);
      this.#docCache.delete(oldestKey);
      if (oldest) this.#docCacheChars = Math.max(0, this.#docCacheChars - oldest.totalChars);
    }
  }

  #loadTicketDocs(id: string): CachedTicketDocs | null {
    this.#syncCache();
    const cached = this.#docCache.get(id);
    if (cached) return cached;
    const catalog = this.getResearchDocumentCatalog(id);
    if (catalog.length === 0) return null;

    const rows = this.#stmt(
      "SELECT document_no, page_no, text_json FROM research_document_pages WHERE ticket_id = ? ORDER BY document_no, page_no",
    ).all(id) as Array<{ document_no: number; page_no: number; text_json: string }>;
    const pages = new Map<number, string>();
    let totalChars = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const doc = Number(row.document_no);
      const page = Number(row.page_no);
      const text = JSON.parse(String(row.text_json)) as string;
      totalChars += text.length;
      pages.set(pageKey(doc, page), text);
    }

    const entry: CachedTicketDocs = {
      catalog,
      pages,
      searchIndex: null,
      totalChars,
    };
    if (totalChars <= MAX_DOC_CACHE_CHARS) {
      this.#evictDocCacheIfNeeded(totalChars);
      this.#docCache.set(id, entry);
      this.#docCacheChars += totalChars;
    }
    return entry;
  }

  getResearchDocumentPage(id: string, document: number, page: number): { name: string; text: string } | null {
    this.#syncCache();
    const cachedDocs = this.#docCache.get(id);
    if (cachedDocs) {
      const text = cachedDocs.pages.get(pageKey(document, page));
      if (text === undefined) return null;
      const meta = cachedDocs.catalog[document - 1];
      return meta ? { name: meta.name, text } : null;
    }

    const cacheKey = id + "\0" + document + "\0" + page;
    const hit = this.#pageCache.get(cacheKey);
    if (hit !== undefined) return hit;

    const row = this.#stmt(
      `SELECT i.documents_json, p.text_json FROM research_document_pages p
       JOIN research_inputs i ON i.ticket_id = p.ticket_id
       WHERE p.ticket_id = ? AND p.document_no = ? AND p.page_no = ?`,
    ).get(id, document, page);
    let result: { name: string; text: string } | null = null;
    if (row) {
      const catalog = JSON.parse(String(row.documents_json)) as DocumentCatalog;
      const meta = catalog[document - 1];
      if (meta) result = { name: meta.name, text: JSON.parse(String(row.text_json)) as string };
    }
    if (result) {
      if (this.#pageCache.size >= 512) {
        const oldest = this.#pageCache.keys().next().value;
        if (oldest !== undefined) this.#pageCache.delete(oldest);
      }
      this.#pageCache.set(cacheKey, result);
    }
    return result;
  }

  searchResearchDocumentPages(id: string, phrase: string) {
    const query = phrase.toLowerCase();
    const matches: { document: number; page: number; offset: number }[] = [];
    if (!query) return matches;

    const docs = this.#loadTicketDocs(id);
    if (!docs) return matches;

    if (!docs.searchIndex) {
      const rawPages: Array<{ doc: number; page: number; text: string }> = [];
      for (let d = 1; d <= docs.catalog.length; d++) {
        const pageCount = docs.catalog[d - 1]!.pageCount;
        for (let p = 1; p <= pageCount; p++) {
          const text = docs.pages.get(pageKey(d, p));
          if (text !== undefined) rawPages.push({ doc: d, page: p, text });
        }
      }
      docs.searchIndex = buildSearchIndex(rawPages);
    }

    const { ordered, trigrams } = docs.searchIndex;
    if (query.length >= 3) {
      // Probe up to 3 trigrams (start, middle, end) for exact candidate narrowing.
      const probes = [query.slice(0, 3)];
      if (query.length > 3) {
        const endTri = query.slice(query.length - 3);
        if (endTri !== probes[0]) probes.push(endTri);
      }
      if (query.length > 5) {
        const mid = (query.length - 3) >> 1;
        const midTri = query.slice(mid, mid + 3);
        if (midTri !== probes[0] && midTri !== probes[1]) probes.push(midTri);
      }

      const lists: number[][] = [];
      for (const tri of probes) {
        const list = trigrams.get(tri);
        if (!list || list.length === 0) return matches; // Guaranteed 0 matches in O(1)
        lists.push(list);
      }
      lists.sort((a, b) => a.length - b.length);
      let candidates = lists[0]!;
      for (let k = 1; k < lists.length; k++) {
        candidates = intersectSorted(candidates, lists[k]!);
        if (candidates.length === 0) return matches;
      }

      for (let c = 0; c < candidates.length; c++) {
        const entry = ordered[candidates[c]!]!;
        const index = entry.lower.indexOf(query);
        if (index >= 0) {
          matches.push({
            document: entry.doc,
            page: entry.page,
            offset: Math.max(0, index - 450),
          });
          if (matches.length === 30) break;
        }
      }
      return matches;
    }

    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i]!;
      const index = entry.lower.indexOf(query);
      if (index >= 0) {
        matches.push({
          document: entry.doc,
          page: entry.page,
          offset: Math.max(0, index - 450),
        });
        if (matches.length === 30) break;
      }
    }
    return matches;
  }

  updateResearchTicket(id: string, mutate: (ticket: ResearchTicket) => void): ResearchTicket {
    return this.#transaction(() => {
      const ticket = this.#readTicketRaw(id);
      if (!ticket) throw new Error("Unknown research ticket");
      if (ticket.finishedAt) return ticket;
      mutate(ticket);
      this.saveTicket(ticket);
      if (ticket.finishedAt) {
        this.#stmt("DELETE FROM research_document_pages WHERE ticket_id = ?").run(id);
        this.#stmt("UPDATE research_inputs SET documents_json = NULL WHERE ticket_id = ?").run(id);
        this.#bumpWrite();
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
    this.#syncCache();
    const callKey = rootSession + "\0" + call;
    let ticketId = this.#callTicketIdCache.get(callKey);
    if (ticketId === undefined) {
      const row = this.#stmt("SELECT ticket_id FROM research_inputs WHERE session_id = ? AND call_id = ?").get(
        rootSession,
        call,
      );
      ticketId = typeof row?.ticket_id === "string" ? row.ticket_id : null;
      if (this.#callTicketIdCache.size >= MAX_TICKET_CACHE) this.#callTicketIdCache.clear();
      this.#callTicketIdCache.set(callKey, ticketId);
    }
    if (!ticketId) throw new Error("Inactive research workflow");

    let active = this.#activeTicketCache.get(ticketId);
    if (!active) {
      const ticket = this.#readTicketRaw(ticketId);
      if (!ticket) throw new Error("Inactive research workflow");
      const attachedRow = this.#stmt(
        "SELECT 1 AS attached FROM research_inputs WHERE ticket_id = ? AND documents_json IS NOT NULL",
      ).get(ticket.id);
      active = { ticket, attached: Boolean(attachedRow) };
      if (this.#activeTicketCache.size >= MAX_TICKET_CACHE) {
        const oldest = this.#activeTicketCache.keys().next().value;
        if (oldest !== undefined) this.#activeTicketCache.delete(oldest);
      }
      this.#activeTicketCache.set(ticketId, active);
    }

    const { ticket, attached } = active;
    if (ticket.finishedAt) throw new Error("Inactive research workflow");
    if (attached !== (role === "documents")) throw new Error("Tool outside research source scope");
    const targetRole = role === "documents" ? "literature" : role;
    const assignment = ticket.assignments.find(
      (task) => task.sessionId === childSession && task.status === "running" && task.role === targetRole,
    );
    if (!childSession || !assignment) throw new Error("Inactive research assignment");
    return { ticketId: ticket.id, assignmentId: assignment.id };
  }

  getAssignmentEvidence(assignment: string): EvidenceHit[] {
    return this.#stmt("SELECT payload_json FROM research_evidence WHERE assignment_id = ? ORDER BY rowid")
      .all(assignment)
      .map((row) => JSON.parse(String(row.payload_json)) as EvidenceHit);
  }

  freezeEvidence(ticketId: string, assignmentId: string, hit: EvidenceHit): void {
    this.#transaction(() => {
      const ticket = this.#readTicketRaw(ticketId);
      if (
        !ticket ||
        ticket.finishedAt ||
        !ticket.assignments.some((a) => a.id === assignmentId && a.status === "running")
      ) {
        throw new Error("Research assignment closed before evidence was received");
      }
      this.#stmt("INSERT OR IGNORE INTO research_evidence VALUES (?, ?, ?)").run(
        assignmentId,
        hit.evidenceId,
        JSON.stringify(hit),
      );
      // Note: research_evidence writes do not mutate tickets/papers/documents caches.
    });
  }

  reserveWebFetch(assignment: string, callId: string, limit: number): boolean {
    return this.#transaction(() => {
      if (
        this.#stmt("SELECT 1 FROM research_web_fetches WHERE assignment_id = ? AND call_id = ?").get(assignment, callId)
      )
        return true;
      const count = this.#stmt("SELECT count(*) AS n FROM research_web_fetches WHERE assignment_id = ?").get(
        assignment,
      );
      if (Number(count?.n) >= limit) return false;
      this.#stmt("INSERT INTO research_web_fetches VALUES (?, ?)").run(assignment, callId);
      return true;
    });
  }

  #getTicketsListCached(limit: number): { list: TicketSummary[]; jsonBuf: Buffer } {
    this.#syncCache();
    let entry = this.#ticketsListCache.get(limit);
    if (entry) return entry;

    const rows = this.#stmt(
      "SELECT id, question, status, created_at, finished_at FROM tickets ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(limit) as Array<{
      id: string;
      question: string;
      status: string;
      created_at: string;
      finished_at: string | null;
    }>;
    const list: TicketSummary[] = rows.map((row) => ({
      id: row.id,
      question: row.question,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    }));
    entry = { list, jsonBuf: Buffer.from(JSON.stringify({ tickets: list })) };
    if (this.#ticketsListCache.size >= MAX_LIST_CACHE_KEYS) {
      const oldest = this.#ticketsListCache.keys().next().value;
      if (oldest !== undefined) this.#ticketsListCache.delete(oldest);
    }
    this.#ticketsListCache.set(limit, entry);
    return entry;
  }

  listTickets(limit = 50): TicketSummary[] {
    return this.#getTicketsListCached(limit).list.slice();
  }

  getTicketsListJson(limit = 50): Buffer {
    return this.#getTicketsListCached(limit).jsonBuf;
  }

  savePaper(paper: PaperDraft): void;
  savePaper<T>(paper: PaperDraft, saveFile: () => T): T;
  savePaper<T>(paper: PaperDraft, saveFile?: () => T): T | undefined {
    return this.#transaction(() => {
      this.#stmt(
        `INSERT INTO papers (id, ticket_id, title, abstract, body_markdown, evidence_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           ticket_id = excluded.ticket_id,
           title = excluded.title,
           abstract = excluded.abstract,
           body_markdown = excluded.body_markdown,
           evidence_ids_json = excluded.evidence_ids_json,
           created_at = excluded.created_at`,
      ).run(
        paper.id,
        paper.ticketId,
        paper.title,
        paper.abstract,
        paper.bodyMarkdown,
        JSON.stringify(paper.evidenceIds),
        paper.createdAt,
      );
      const out = saveFile?.();
      this.#bumpWrite();
      return out;
    });
  }

  #getPapersListCached(limit: number): { list: PaperSummary[]; jsonBuf: Buffer } {
    this.#syncCache();
    let entry = this.#papersListCache.get(limit);
    if (entry) return entry;

    const rows = this.#stmt(
      "SELECT id, ticket_id, title, abstract, evidence_ids_json, created_at FROM papers ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(limit) as Array<{
      id: string;
      ticket_id: string;
      title: string;
      abstract: string;
      evidence_ids_json: string;
      created_at: string;
    }>;
    const list: PaperSummary[] = rows.map((row) => ({
      id: row.id,
      ticketId: row.ticket_id,
      title: row.title,
      abstract: row.abstract,
      evidenceIds: JSON.parse(row.evidence_ids_json) as string[],
      createdAt: row.created_at,
    }));
    entry = { list, jsonBuf: Buffer.from(JSON.stringify({ papers: list })) };
    if (this.#papersListCache.size >= MAX_LIST_CACHE_KEYS) {
      const oldest = this.#papersListCache.keys().next().value;
      if (oldest !== undefined) this.#papersListCache.delete(oldest);
    }
    this.#papersListCache.set(limit, entry);
    return entry;
  }

  listPapers(limit = 100): PaperSummary[] {
    return this.#getPapersListCached(limit).list.slice();
  }

  getPapersListJson(limit = 100): Buffer {
    return this.#getPapersListCached(limit).jsonBuf;
  }

  #getPaperCached(id: string): { paper: PaperDraft | null; jsonBuf: Buffer | null } {
    this.#syncCache();
    const cached = this.#paperDetailCache.get(id);
    if (cached) return cached;

    const row = this.#stmt(
      "SELECT id, ticket_id, title, abstract, body_markdown, evidence_ids_json, created_at FROM papers WHERE id = ?",
    ).get(id) as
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
    const entry = row
      ? (() => {
          const paper: PaperDraft = {
            id: row.id,
            ticketId: row.ticket_id,
            title: row.title,
            abstract: row.abstract,
            bodyMarkdown: row.body_markdown,
            evidenceIds: JSON.parse(row.evidence_ids_json) as string[],
            createdAt: row.created_at,
          };
          return { paper, jsonBuf: Buffer.from(JSON.stringify(paper)) };
        })()
      : { paper: null, jsonBuf: null };

    // Only cache existing papers (don't let random 404 probes evict hot papers)
    if (entry.paper) {
      if (this.#paperDetailCache.size >= MAX_PAPER_CACHE) {
        const oldest = this.#paperDetailCache.keys().next().value;
        if (oldest !== undefined) this.#paperDetailCache.delete(oldest);
      }
      this.#paperDetailCache.set(id, entry);
    }
    return entry;
  }

  getPaper(id: string): PaperDraft | null {
    return this.#getPaperCached(id).paper;
  }

  getPaperJson(id: string): Buffer | null {
    return this.#getPaperCached(id).jsonBuf;
  }

  deletePaper(id: string, removeFile?: () => void): boolean {
    return this.#transaction(() => {
      const removed = this.#stmt("DELETE FROM papers WHERE id = ?").run(id).changes > 0;
      if (removed) {
        removeFile?.();
        this.#bumpWrite();
      }
      return removed;
    });
  }

  saveMillSnapshot(snapshot: MillSnapshot): void {
    this.#stmt(
      `INSERT INTO mill_runs (id, status, topic, snapshot_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         topic = excluded.topic,
         snapshot_json = excluded.snapshot_json,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
    ).run(
      snapshot.id,
      snapshot.status,
      snapshot.agenda.topic,
      JSON.stringify(snapshot),
      snapshot.createdAt,
      snapshot.updatedAt,
    );
    this.#bumpWrite();
  }

  latestMillSnapshot(): MillSnapshot | null {
    const row = this.#stmt("SELECT snapshot_json FROM mill_runs ORDER BY updated_at DESC, rowid DESC LIMIT 1").get() as
      | { snapshot_json: string }
      | undefined;
    if (!row) return null;
    return JSON.parse(row.snapshot_json) as MillSnapshot;
  }

  isReady(): boolean {
    if (this.#closed) return false;
    try {
      this.#stmt("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearCaches();
    this.#stmts.clear();
    this.#dataVersionStmt = null;
    this.#db.close();
  }
}
