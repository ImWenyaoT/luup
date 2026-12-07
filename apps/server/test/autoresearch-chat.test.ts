import assert from "node:assert/strict";
import { afterEach, beforeEach, onTestFinished, test, vi } from "vitest";

import * as eve from "../src/autoresearch/eve-client.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { clearProviderOverride, configureProviderStore } from "../src/seams/providers.ts";
import { createApp } from "../src/server.ts";

beforeEach(() => {
  configureProviderStore({ path: null });
  clearProviderOverride();
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.LUUP_API_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  configureProviderStore({ path: null });
  clearProviderOverride();
});

test("研究路由只输出经过证据审查的结果和进度", async () => {
  const store = new AutoresearchStore(":memory:");
  vi.spyOn(eve, "runEveResearch").mockImplementation(async (q, options) => {
    const ticket = store.createResearchTicket("eve-session", q);
    options.onProgress?.("独立审查完成。");
    return { ticket: { ...ticket, status: "rejected" }, deliveryText: "[host-gate] FAIL-CLOSED" };
  });
  const server = createApp({ store, runtime: "deterministic" });
  await server.ready;
  onTestFinished(async () => {
    await server.stop(true);
    store.close();
  });
  const res = await fetch(`${server.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "ping" }] }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /reasoning-start/);
  assert.match(text, /reasoning-delta/);
  assert.match(text, /host-gate|FAIL-CLOSED|no_evidence|critique_insufficient/i);
  assert.match(text, /engine-gated-delivery/);
  assert.equal(store.listTickets().length, 1);
});

test("独立研究入口校验空问题与实时凭据", async () => {
  const store = new AutoresearchStore(":memory:");
  const detServer = createApp({ store, runtime: "deterministic" });
  await detServer.ready;
  onTestFinished(async () => {
    await detServer.stop(true);
    store.close();
  });

  const emptyMsgRes = await fetch(`${detServer.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(emptyMsgRes.status, 422);
  for (const messages of [[null], [{ role: "user", parts: [null] }], [{ role: "user", parts: "not an array" }]]) {
    const res = await fetch(`${detServer.url.origin}/api/autoresearch/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    assert.equal(res.status, 422);
  }

  const liveServer = createApp({ store, runtime: "live" });
  await liveServer.ready;
  onTestFinished(() => liveServer.stop(true));

  const missingCredRes = await fetch(`${liveServer.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "u2", role: "user", parts: [{ type: "text", text: "hi" }] }],
    }),
  });
  assert.equal(missingCredRes.status, 503);
});

test("AbortError 中止时收尾 reasoning-end 且不写入伪造 FAIL-CLOSED 文本", async () => {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({
    store,
    runtime: "deterministic",
  });
  vi.spyOn(eve, "runEveResearch").mockRejectedValue(new DOMException("aborted", "AbortError"));
  await server.ready;
  onTestFinished(async () => {
    await server.stop(true);
    store.close();
  });

  const res = await fetch(`${server.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "u3", role: "user", parts: [{ type: "text", text: "abort me" }] }],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /reasoning-end/);
  assert.doesNotMatch(body, /engine_error|FAIL-CLOSED/);
});
