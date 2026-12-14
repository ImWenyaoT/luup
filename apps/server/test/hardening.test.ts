import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";

import { createRateLimiter } from "../src/agent/rate-limit.ts";
import { extractDocument } from "../src/api/documents.ts";
import { ResearchMill } from "../src/autoresearch/mill/mill.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { extractTitleAndText, validatePublicHttpUrl, webFetch } from "../src/autoresearch/tools/web.ts";
import { clearMcpServers, configureMcpStore } from "../src/seams/mcp.ts";
import { clearProviderOverride, configureProviderStore } from "../src/seams/providers.ts";
import { createApp } from "../src/server.ts";
import { delegatedResearch } from "./research-tool-context.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  configureMcpStore({ path: null });
  clearMcpServers();
  configureProviderStore({ path: null });
  clearProviderOverride();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

test("validatePublicHttpUrl 阻断 IPv6/映射 IPv4/通配 DNS 绕过，同时放行 fc*/fd* 公网域名", () => {
  for (const blocked of [
    "http://[::ffff:127.0.0.1]/api/config",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::]/api/config",
    "http://[0:0:0:0:0:0:0:1]/api/config",
    "http://[::ffff:10.0.0.1]/secret",
    "http://[::ffff:192.168.1.1]/admin",
    "http://[64:ff9b::127.0.0.1]/secret",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://127.0.0.1.nip.io/",
    "http://metadata.google.internal/",
  ]) {
    assert.equal(validatePublicHttpUrl(blocked).ok, false, `Expected blocked: ${blocked}`);
  }
  for (const allowed of ["https://fdic.gov/data", "https://fcbarcelona.com/news", "https://fc2.com/"]) {
    assert.equal(validatePublicHttpUrl(allowed).ok, true, `Expected allowed: ${allowed}`);
  }
});

test("webFetch 拦截 302 内网重定向、流式截断大响应体并线性解析畸形 HTML", async () => {
  const { ctx } = delegatedResearch("web");
  let redirectedToInternal = false;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://93.184.216.34/redirect")) {
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8000/api/config" } });
    }
    if (url.startsWith("http://127.0.0.1")) {
      redirectedToInternal = true;
      return new Response("SECRET", { status: 200 });
    }
    return new Response("ok", { status: 200 });
  });

  const redirectRes = (await webFetch.execute({ url: "https://93.184.216.34/redirect" }, ctx("r1"))) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(redirectRes.ok, false);
  assert.equal(redirectRes.error, "private_host_blocked");
  assert.equal(redirectedToInternal, false);

  let pulledBytes = 0;
  vi.stubGlobal("fetch", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledBytes += chunk.byteLength;
        if (pulledBytes > 4 * 1024 * 1024) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
  });
  const bigRes = (await webFetch.execute({ url: "https://93.184.216.34/big" }, ctx("r2"))) as {
    ok: boolean;
    truncated?: boolean;
  };
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.truncated, true);
  assert.ok(pulledBytes <= 512 * 1024, `Expected <=512KB pulled, got ${pulledBytes}`);

  const evilHtml =
    "<html><head><title>Safe</title></head><body>" +
    "<!-- ".repeat(10000) +
    "<script>".repeat(10000) +
    "</body></html>";
  const t0 = performance.now();
  const parsed = extractTitleAndText(evilHtml, "text/html");
  assert.equal(parsed.title, "Safe");
  assert.ok(performance.now() - t0 < 50);
});

test("createRateLimiter 取消等待者立即释放，不阻塞在队尾", async () => {
  const acquire = createRateLimiter(300);
  await acquire(300);
  const firstAc = new AbortController();
  const secondAc = new AbortController();
  const p1 = acquire(300, firstAc.signal);
  const t0 = performance.now();
  const p2 = acquire(300, secondAc.signal);
  setTimeout(() => secondAc.abort(), 15);
  await assert.rejects(() => p2);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `Aborted waiter waited ${elapsed}ms`);
  firstAc.abort();
  await assert.rejects(() => p1);
});

test("SQLite 更新旧票据保留 rowid 排序，跨连接写入实时刷新读缓存", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-hardening-db-"));
  const dbPath = join(dir, "luup.db");
  const s1 = new AutoresearchStore(dbPath);
  const s2 = new AutoresearchStore(dbPath);
  cleanups.push(() => {
    s2.close();
    s1.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ts = "2026-01-01T00:00:00.000Z";
  const mk = (id: string) => ({
    id,
    question: id,
    status: "open" as const,
    mainSessionId: "s_" + id,
    assignments: [],
    decisions: [],
    evidence: [],
    critiques: [],
    deliveryText: null,
    createdAt: ts,
    finishedAt: null,
  });
  s1.saveTicket(mk("first"));
  s1.saveTicket(mk("second"));
  s1.saveTicket({ ...mk("first"), status: "verified" });
  assert.deepEqual(
    s1.listTickets(10).map((t) => t.id),
    ["second", "first"],
  );

  // Prime s1 cache, then write from s2 and verify immediate visibility via PRAGMA data_version
  assert.equal(s1.listTickets(10).length, 2);
  const created = s2.createResearchTicket("sess_x", "cross-conn");
  assert.equal(s1.listTickets(10)[0]?.id, created.id);
});

test("HTTP 边界防护：超大 JSON 413、字段超限/元数据 SSRF 422、multipart 字段洪泛拦截、静态 ETag 304", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-hardening-http-"));
  const staticDir = join(dir, "web");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<html><body>" + "hello ".repeat(400) + "</body></html>");
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic", hostname: "127.0.0.1", staticDir });
  await server.ready;
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Oversized JSON body -> 413
  const bigCfg = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model_id: "A".repeat(300 * 1024) }),
  });
  assert.equal(bigCfg.status, 413);

  // Metadata base_url & huge model_id -> 422
  const metaCfg = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ base_url: "http://169.254.169.254/latest" }),
  });
  assert.equal(metaCfg.status, 422);

  // MCP metadata SSRF -> 422
  const metaMcp = await fetch(`${server.url.origin}/api/mcp/servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Meta", transport: "http", url: "http://169.254.169.254/latest/meta-data" }),
  });
  assert.equal(metaMcp.status, 422);

  // Mill non-object body -> 400; excessive budget -> 422
  const millArr = await fetch(`${server.url.origin}/api/autoresearch/mill/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "[]",
  });
  assert.equal(millArr.status, 400);
  const millHuge = await fetch(`${server.url.origin}/api/autoresearch/mill/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic: "t", seedQuestions: ["q?"], maxTickets: 999999 }),
  });
  assert.equal(millHuge.status, 422);

  // Chat unbounded messages -> 422
  const chatMany = await fetch(`${server.url.origin}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: Array.from({ length: 120 }, () => ({ role: "user", parts: [{ type: "text", text: "hi" }] })),
    }),
  });
  assert.equal(chatMany.status, 422);

  // Multipart field flood -> 422
  const boundary = "----Flood";
  const floodBody =
    Array.from(
      { length: 40 },
      (_, i) => `--${boundary}\r\nContent-Disposition: form-data; name="k${i}"\r\n\r\nv\r\n`,
    ).join("") +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--${boundary}--\r\n`;
  const floodRes = await fetch(`${server.url.origin}/api/autoresearch/documents`, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: floodBody,
  });
  assert.equal(floodRes.status, 422);

  // Control characters in filename -> 422
  const badName = await extractDocument({ file: new File(["ok"], "bad\nname.txt") });
  assert.equal(badName.status, 422);

  // Static ETag + 304 Not Modified
  const r1 = await fetch(`${server.url.origin}/`);
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("etag");
  assert.ok(etag);
  const r2 = await fetch(`${server.url.origin}/`, { headers: { "if-none-match": etag } });
  assert.equal(r2.status, 304);
});

test("ResearchMill 同步异常时让出事件循环，不阻塞 HTTP 健康检查", async () => {
  const mill = new ResearchMill({
    runResearch: async () => {
      throw new Error("sync boom");
    },
  });
  mill.start({ topic: "t", seedQuestions: ["q1?"], targetPapers: 1, maxTickets: 5 });
  let macrotaskRan = false;
  setImmediate(() => {
    macrotaskRan = true;
  });
  const snap = await mill.waitUntilSettled();
  assert.equal(snap.status, "exhausted");
  assert.equal(macrotaskRan, true);
});
