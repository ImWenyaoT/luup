import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, onTestFinished, test, vi } from "vitest";

import * as eve from "../src/autoresearch/eve-client.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { clearProviderOverride, configureProviderStore } from "../src/seams/providers.ts";
import { createApp } from "../src/server.ts";

const cleanups: Array<() => Promise<void> | void> = [];
let savedToken: string | undefined;
let savedOpenai: string | undefined;

beforeEach(() => {
  savedToken = process.env.LUUP_API_TOKEN;
  savedOpenai = process.env.OPENAI_API_KEY;
  delete process.env.LUUP_API_TOKEN;
  delete process.env.OPENAI_API_KEY;
  configureProviderStore({ path: null });
  clearProviderOverride();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  configureProviderStore({ path: null });
  clearProviderOverride();
  if (savedToken === undefined) delete process.env.LUUP_API_TOKEN;
  else process.env.LUUP_API_TOKEN = savedToken;
  if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenai;
});

test("本机 loopback live 模式免 token 可读写 /api/config 且持久化跨重启恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-srv-persist-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "provider-config.json");
  configureProviderStore({ path: configPath });

  const store1 = new AutoresearchStore(":memory:");
  const server1 = createApp({ store: store1, runtime: "live", hostname: "127.0.0.1" });
  await server1.ready;

  // live 缺模型凭据时 readyz 返回 503
  const r1 = await fetch(`${server1.url.origin}/readyz`);
  assert.equal(r1.status, 503);

  const putRes = await fetch(`${server1.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "deepseek",
      model_id: "deepseek-v4-flash",
      api_key: "sk-local-secret-123",
      api_surface: "responses",
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as Record<string, unknown>;
  assert.equal(putBody.provider, "deepseek");
  assert.equal(putBody.provider_credential, "override");
  assert.equal(JSON.stringify(putBody).includes("sk-local-secret-123"), false);

  const r2 = await fetch(`${server1.url.origin}/api/readyz`);
  assert.equal(r2.status, 200);

  await server1.stop(true);
  store1.close();

  // 模拟进程重启：清空内存态，只保留磁盘文件
  configureProviderStore({ path: configPath });
  const store2 = new AutoresearchStore(":memory:");
  const server2 = createApp({ store: store2, runtime: "live", hostname: "127.0.0.1" });
  await server2.ready;
  onTestFinished(async () => {
    await server2.stop(true);
    store2.close();
  });

  const getRes = await fetch(`${server2.url.origin}/api/config`);
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as Record<string, unknown>;
  assert.equal(getBody.provider, "deepseek");
  assert.equal(getBody.provider_credential, "override");
  assert.equal(getBody.provider_model_id, "deepseek-v4-flash");
});

test("配置 LUUP_API_TOKEN 或非 loopback live 时强制鉴权（fail-closed）", async () => {
  process.env.LUUP_API_TOKEN = "top-secret-token";
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "live", hostname: "127.0.0.1" });
  await server.ready;
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
  });

  const denied = await fetch(`${server.url.origin}/api/autoresearch/papers`);
  assert.equal(denied.status, 401);

  const allowed = await fetch(`${server.url.origin}/api/autoresearch/papers`, {
    headers: { authorization: "Bearer top-secret-token" },
  });
  assert.equal(allowed.status, 200);

  assert.equal((await fetch(server.url.origin + "/api/config")).status, 401);

  // 非 loopback 且未设置 token 的 live 模式仍拒绝未鉴权写入
  delete process.env.LUUP_API_TOKEN;
  const remoteServer = createApp({ store, runtime: "live", hostname: "0.0.0.0" });
  await remoteServer.ready;
  const remoteDenied = await remoteServer.fetch(
    new Request("http://example.test/api/autoresearch/mill", { method: "GET" }),
  );
  assert.equal(remoteDenied.status, 401);
  await remoteServer.stop(true);
});

test("PUT /api/config 校验非法输入并返回准确错误码", async () => {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic" });
  await server.ready;
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
  });

  const badType = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal(badType.status, 415);

  const badKey = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: "OPENAI_API_KEY=sk-oops" }),
  });
  assert.equal(badKey.status, 422);

  const badUrl = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ base_url: "ftp://invalid" }),
  });
  assert.equal(badUrl.status, 422);

  const badProvider = await fetch(`${server.url.origin}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "unknown" }),
  });
  assert.equal(badProvider.status, 422);
});

test("Papers 与 Tickets API 支持列表、详情、删除及 Markdown 清理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-papers-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AutoresearchStore(":memory:");
  store.savePaper({
    id: "paper_abc",
    ticketId: "ticket_1",
    title: "Saved Draft",
    abstract: "Abs",
    bodyMarkdown: "# Saved Draft\n\nContent",
    evidenceIds: ["lit_0001"],
    createdAt: "2026-11-26T00:00:00.000Z",
  });
  writeFileSync(join(dir, "paper_abc.md"), "# Saved Draft", "utf8");

  const server = createApp({ store, runtime: "deterministic", papersDir: dir });
  await server.ready;
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
  });

  const listRes = await fetch(`${server.url.origin}/api/autoresearch/papers`);
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as { papers: Array<{ id: string }> };
  assert.equal(listJson.papers.length, 1);

  const getRes = await fetch(`${server.url.origin}/api/autoresearch/papers/paper_abc`);
  assert.equal(getRes.status, 200);
  const detail = (await getRes.json()) as { bodyMarkdown: string };
  assert.match(detail.bodyMarkdown, /Saved Draft/);

  const delRes = await fetch(`${server.url.origin}/api/autoresearch/papers/paper_abc`, { method: "DELETE" });
  assert.equal(delRes.status, 200);

  const afterMissing = await fetch(`${server.url.origin}/api/autoresearch/papers/paper_abc`);
  assert.equal(afterMissing.status, 404);

  const ticketsRes = await fetch(`${server.url.origin}/api/autoresearch/tickets`);
  assert.equal(ticketsRes.status, 200);

  // Problem Details (RFC 9457) + SIWC status/logout + Mill error paths
  const problem404 = await fetch(`${server.url.origin}/api/autoresearch/papers/missing`, {
    headers: { accept: "application/problem+json" },
  });
  assert.equal(problem404.status, 404);
  assert.match(problem404.headers.get("content-type") ?? "", /problem\+json/);

  const siwcStatusRes = await fetch(`${server.url.origin}/api/auth/siwc/status`);
  assert.equal(siwcStatusRes.status, 200);
  const siwcLogoutRes = await fetch(`${server.url.origin}/api/auth/siwc/logout`, { method: "POST" });
  assert.equal(siwcLogoutRes.status, 200);

  const badMill = await fetch(`${server.url.origin}/api/autoresearch/mill/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic: "", seedQuestions: [], targetPapers: 1, maxTickets: 1 }),
  });
  assert.equal(badMill.status, 422);

  for (const invalid of [[2], true, {}, null, -1, 1.2, "invalid", Number.MAX_SAFE_INTEGER + 1]) {
    const response = await fetch(server.url.origin + "/api/autoresearch/mill/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "topic", seedQuestions: ["question?"], maxTickets: invalid }),
    });
    assert.equal(response.status, 422, JSON.stringify(invalid));
  }
  const stopIdleMill = await fetch(`${server.url.origin}/api/autoresearch/mill/stop`, { method: "POST" });
  assert.equal(stopIdleMill.status, 200);
});

test("本机开发服务能切换运行模式，后续聊天使用选中的模式", async () => {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic", hostname: "127.0.0.1" });
  onTestFinished(async () => {
    await server.stop(true);
    store.close();
  });
  await server.ready;
  const setMode = (runtime: string) =>
    fetch(server.url.origin + "/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtime }),
    });
  assert.equal((await setMode("other")).status, 422);
  assert.equal((await (await setMode("live")).json()).runtime, "live");
  const chat = () =>
    fetch(server.url.origin + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text: "你好" }] }] }),
    });
  assert.equal((await chat()).status, 503);
  assert.equal((await (await setMode("deterministic")).json()).runtime, "deterministic");
  const send = vi.spyOn(eve, "sendEveTurn").mockResolvedValue({
    reply: "通过 Eve 回复",
    data: undefined,
  });
  onTestFinished(() => {
    send.mockRestore();
  });
  assert.match(await (await chat()).text(), /通过 Eve 回复/);
  assert.equal(send.mock.calls[0]?.[1].mode, "deterministic");
});

test("文档上传接口只解析一次 multipart，保留物理分页，拒绝同次上传多个文件", async () => {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic" });
  await server.ready;
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
  });
  const url = new URL("/api/autoresearch/documents", server.url);
  const body = new FormData();
  body.append("file", new File(["方法\f结果"], "笔记.md"));
  const result = await fetch(url, { method: "POST", body });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { name: "笔记.md", pages: ["方法", "结果"] });
  body.append("file", new File(["附件"], "附件.txt"));
  const duplicate = await fetch(url, { method: "POST", body, headers: { accept: "application/problem+json" } });
  assert.equal(duplicate.status, 422);
  assert.equal((await duplicate.json()).code, "invalid_document");
});

test("同端口再次启动会拒绝 ready，失败和重复关闭均能收尾", async () => {
  const store = new AutoresearchStore(":memory:");
  const first = createApp({ store });
  await first.ready;
  const second = createApp({ store, port: first.port });
  try {
    await assert.rejects(second.ready, { code: "EADDRINUSE" });
  } finally {
    await second.stop(true);
    await Promise.all([first.stop(), first.stop(true)]);
    store.close();
  }
});
