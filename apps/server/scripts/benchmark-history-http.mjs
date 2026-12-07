// Usage: node apps/server/scripts/benchmark-history-http.mjs <before/server.mjs> <after/server.mjs>
// Keep each built API's .output directory beside dist/. No model credentials are needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const entries = process.argv.slice(2).map((path) => resolve(path));
assert.equal(entries.length, 2, "Pass two built API entry points");
const batchSize = 12;
const samples = 9;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

// Seed the schema common to both versions. Each API performs its normal migrations
// on its own copy at startup. Equal timestamps exercise the rowid tie breaker.
function seed(path, size) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE tickets(id TEXT PRIMARY KEY, question TEXT NOT NULL, status TEXT NOT NULL,
      delivery_text TEXT, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT);
      CREATE TABLE papers(id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, title TEXT NOT NULL, abstract TEXT NOT NULL,
      body_markdown TEXT NOT NULL, evidence_ids_json TEXT NOT NULL, created_at TEXT NOT NULL);
      BEGIN`);
    const ticket = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?)");
    const paper = db.prepare("INSERT INTO papers VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < size; i++) {
      const created = new Date(1700000000000 + Math.floor(i / 3) * 1000).toISOString();
      const id = "t" + i;
      const question = "Question " + i;
      const abstract = "Observed source result for " + i;
      const body = abstract + "\n" + "This paragraph describes observations on a primary source. ".repeat(18);
      const evidence = [{ evidenceId: "ev" + i, locator: "document " + i, summary: body }];
      const payload = {
        id,
        question,
        status: "verified",
        mainSessionId: "s" + i,
        assignments: [],
        critiques: [],
        decisions: [],
        evidence,
        deliveryText: body,
        createdAt: created,
        finishedAt: created,
      };
      ticket.run(id, question, "verified", body, JSON.stringify(payload), created, created);
      paper.run("p" + i, id, question, abstract, body, JSON.stringify(["ev" + i]), created);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

async function start(entry, db, directory, processes) {
  const proc = spawn(process.execPath, [entry, "--preview"], {
    cwd: directory,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PORT: "0",
      LUUP_DATABASE: db,
      EVE_TELEMETRY_DISABLED: "1",
    },
  });
  const exited = once(proc, "exit");
  processes.push(async () => {
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 5000).unref();
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  });
  for await (const line of createInterface({ input: proc.stdout, signal: AbortSignal.timeout(30_000) })) {
    const origin = /^luup api (http:\/\/\S+)/.exec(line)?.[1];
    if (origin) return origin;
  }
  throw new Error("API exited before listening");
}

async function compare(origins, size, kind, limit) {
  const prefix = kind === "tickets" ? "t" : "p";
  const expected = Array.from({ length: limit }, (_, i) => prefix + (size - i - 1));
  const times = [[], []];
  let digest;
  for (let round = 0; round <= samples; round++) {
    for (const side of round % 2 ? [1, 0] : [0, 1]) {
      const bodies = [];
      const start = performance.now();
      for (let i = 0; i < batchSize; i++) {
        const response = await fetch(origins[side] + "/api/autoresearch/" + kind, {
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.status, 200);
        bodies.push(await response.text());
      }
      const ms = (performance.now() - start) / batchSize;
      for (const body of bodies) {
        assert.deepEqual(
          JSON.parse(body)[kind].map((row) => row.id),
          expected,
        );
        const hash = createHash("sha256").update(body).digest("hex");
        digest ??= hash;
        assert.equal(hash, digest);
      }
      if (round > 0) times[side].push(ms);
    }
  }
  console.log(
    JSON.stringify({
      size,
      kind,
      batchSize,
      samples,
      msBefore: times[0],
      msAfter: times[1],
      speedup: median(times[0]) / median(times[1]),
      sha256: digest,
    }),
  );
}

for (const size of [1000, 10000, 50000]) {
  const directory = await mkdtemp(join(tmpdir(), "luup-history-bench-"));
  const processes = [];
  try {
    const paths = [join(directory, "before.db"), join(directory, "after.db")];
    seed(paths[0], size);
    await copyFile(paths[0], paths[1]);
    const origins = [];
    for (const [i, entry] of entries.entries()) origins.push(await start(entry, paths[i], directory, processes));
    await compare(origins, size, "tickets", 50);
    await compare(origins, size, "papers", 100);
  } finally {
    try {
      await Promise.all(processes.map((stop) => stop()));
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }
}
