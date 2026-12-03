import assert from "node:assert/strict";
import { afterEach, beforeEach, onTestFinished, test } from "vitest";
import { MockLanguageModelV4 } from "ai/test";

import { createResearchRuntime } from "../src/autoresearch/runtime.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { clearProviderOverride, configureProviderStore } from "../src/seams/providers.ts";
import { createApp } from "../src/server.ts";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

beforeEach(() => {
  configureProviderStore({ path: null });
  clearProviderOverride();
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.LUUP_API_KEY;
});

afterEach(() => {
  configureProviderStore({ path: null });
  clearProviderOverride();
});

test("POST /api/autoresearch/chat 推流 reasoning 进度帧并落库 Ticket；无证据 FAIL-CLOSED", async () => {
  const store = new AutoresearchStore(":memory:");
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "text", text: "Lit mock." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "Web mock." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              verdict: "insufficient",
              rationale: "no evidence",
              gaps: [],
            }),
          },
        ],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
    ],
  });
  const server = createApp({
    store,
    runtime: "deterministic",
    autoresearch: {
      resolveModel: () => model,
      createEngine: ({ model: m, webFetcher, emit, repos }) =>
        createResearchRuntime({
          model: m,
          webFetcher: webFetcher ?? (async () => new Response("", { status: 200 })),
          emit,
          repos,
        }),
      webFetcher: async () => new Response("", { status: 200 }),
    },
  });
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

test("默认 deterministic chat 走 DeterministicWorkerExecutor 且校验坏输入与缺凭据", async () => {
  const store = new AutoresearchStore(":memory:");
  const detServer = createApp({ store, runtime: "deterministic" });
  await detServer.ready;
  onTestFinished(async () => {
    await detServer.stop(true);
    store.close();
  });

  const okRes = await fetch(`${detServer.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Deterministic test?" }] }],
    }),
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.text();
  assert.match(body, /FAIL-CLOSED/);
  assert.equal(store.listTickets().length, 1);

  const emptyMsgRes = await fetch(`${detServer.url.origin}/api/autoresearch/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(emptyMsgRes.status, 422);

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
    autoresearch: {
      createEngine: () => ({
        runResearch: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      }),
    },
  });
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
