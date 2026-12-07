import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { json } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const question = "How many participants completed the pilot and how many were screened?";
const gap = "Read the second page for the screened count.";
const answer = "Twelve completed [doc_1_p1_0] out of eighteen screened [doc_1_p2_0].";

// Only the model is scripted. Eve owns delegation, tool calls and structured replies.
function modelTurn(body, track) {
  const tools = body.tools?.map(({ function: fn }) => fn.name) ?? [];
  const previous = body.messages.findLast((message) => message.role === "tool");
  const prompt = body.messages
    .filter((m) => m.role === "user")
    .map((m) => JSON.stringify(m.content))
    .join(" ");
  if (tools.includes("research")) {
    track.rootCalls++;
    if (previous) return "UNTRUSTED_ROOT_REPLY";
    return { name: "research", input: { question: "UNTRUSTED_ROOT_QUESTION" } };
  }
  if (tools.includes("read_document_page")) {
    assert.deepEqual(tools.toSorted(), ["read_document_page", "search_document_pages"]);
    if (prompt.includes("repeated-read.txt")) {
      track.repeatedReads++;
      if (track.repeatedReads > 8) throw new Error("Retrieval exceeded its model call budget");
      return { name: "read_document_page", input: { document: 1, page: 1 } };
    }
    const second = prompt.includes(gap);
    if (!previous) return { name: "read_document_page", input: { document: 1, page: second ? 2 : 1 } };
    assert.match(JSON.stringify(previous.content), second ? /doc_1_p2_0/ : /doc_1_p1_0/);
    return second ? answer : "Twelve completed [doc_1_p1_0].";
  }
  assert.ok(tools.includes("eve__reply"), "Expected structured critic");
  assert.match(prompt, /doc_1_p1_0/);
  const enough = prompt.includes("doc_1_p2_0");
  return {
    name: "eve__reply",
    input: {
      verdict: enough ? "supports" : "insufficient",
      rationale: enough ? "Both counts are supported." : "Only one count is known.",
      gaps: enough ? [] : [gap],
    },
  };
}

function modelResponse(res, turn, stream) {
  const tool =
    typeof turn === "string"
      ? undefined
      : {
          id: "call_" + crypto.randomUUID().replaceAll("-", ""),
          type: "function",
          function: { name: turn.name, arguments: JSON.stringify(turn.input) },
        };
  const reason = tool ? "tool_calls" : "stop";
  const envelope = { id: "chatcmpl-fixture", model: "luup-fixture", created: 1 };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        ...envelope,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            finish_reason: reason,
            message: { role: "assistant", ...(tool ? { content: null, tool_calls: [tool] } : { content: turn }) },
          },
        ],
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish_reason) =>
    res.write(
      "data: " +
        JSON.stringify({
          ...envelope,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  chunk({ role: "assistant", ...(tool ? { tool_calls: [{ ...tool, index: 0 }] } : { content: turn }) }, null);
  chunk({}, reason);
  res.end("data: [DONE]\n\n");
}

await test("真实 Eve 产品 HTTP", { timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "luup-eve-product-"));
  const database = join(dir, "research.sqlite");
  const modelErrors = [];
  const track = { repeatedReads: 0, rootCalls: 0 };
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const model = createServer((req, res) => {
    void json(req)
      .then(async (body) => {
        if (
          body.tools?.some((tool) => tool.function.name === "read_document_page") &&
          JSON.stringify(body.messages).includes("cancel-while-reading.txt")
        ) {
          blocked.resolve();
          await release.promise;
          if (!res.destroyed) modelResponse(res, "Interrupted", body.stream);
          return;
        }
        assert.equal(req.url, "/v1/chat/completions");
        modelResponse(res, modelTurn(body, track), body.stream);
      })
      .catch((error) => {
        modelErrors.push(String(error));
        res.writeHead(500).end("Unexpected model call");
      });
  }).listen(0, "127.0.0.1");
  await once(model, "listening");
  const entry = process.env.LUUP_TEST_SERVER_ENTRY ?? fileURLToPath(new URL("../dist/server.mjs", import.meta.url));
  const app = spawn(process.execPath, [entry, "--live"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      PORT: "0",
      LUUP_HOSTNAME: "127.0.0.1",
      LUUP_DATABASE: database,
      LUUP_PROVIDER: "openai-compatible",
      LUUP_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`,
      LUUP_API_KEY: "fixture-only",
      LUUP_MODEL_ID: "luup-fixture",
      LUUP_MODEL_CONTEXT_WINDOW: "65536",
      EVE_TELEMETRY_DISABLED: "1",
    },
  });
  const exited = once(app, "exit");
  let diagnostic = "";
  app.stderr.on("data", (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-4000);
  });
  t.after(async () => {
    release.resolve();
    app.kill("SIGTERM");
    const timer = setTimeout(() => app.kill("SIGKILL"), 5000).unref();
    await exited;
    clearTimeout(timer);
    model.closeAllConnections();
    await new Promise((done) => model.close(done));
    await rm(dir, { recursive: true, force: true });
  });
  let origin;
  for await (const line of createInterface({ input: app.stdout, signal: AbortSignal.timeout(20_000) })) {
    origin = /^luup api (http:\/\/\S+)/.exec(line)?.[1];
    if (origin) break;
  }
  assert.ok(origin, diagnostic);
  function ask(question, documents, signal = AbortSignal.timeout(55_000)) {
    return fetch(origin + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text: question }] }], documents }),
    });
  }
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    await t.test("两轮研究交付和四个独立子会话", async (t) => {
      const start = performance.now();
      const res = await ask(question, [
        {
          name: "pilot.txt",
          pages: ["Twelve participants completed the pilot.", "Eighteen participants were screened."],
        },
      ]);
      const stream = await res.text();
      const elapsed = performance.now() - start;
      assert.equal(res.status, 200);
      assert.deepEqual(modelErrors, [], diagnostic);
      assert.equal(track.rootCalls, 1, "A completed research workflow must finish without a second root model call");
      assert.ok(stream.includes(answer), stream + "\n" + diagnostic);
      assert.doesNotMatch(stream, /UNTRUSTED_ROOT/);
      const ticket = JSON.parse(
        db.prepare("SELECT payload_json FROM tickets WHERE question = ?").get(question).payload_json,
      );
      assert.equal(ticket.status, "verified");
      assert.equal(ticket.question, question);
      assert.deepEqual(
        ticket.evidence.map((hit) => hit.evidenceId),
        ["doc_1_p1_0", "doc_1_p2_0"],
      );
      assert.deepEqual(
        ticket.assignments.map((a) => [a.role, a.round]),
        [
          ["literature", 1],
          ["critic", 1],
          ["literature", 2],
          ["critic", 2],
        ],
      );
      const children = ticket.assignments.map((a) => a.sessionId);
      assert.ok(children.every(Boolean));
      assert.equal(new Set(children).size, 4);
      assert.deepEqual(
        ticket.critiques.map((c) => c.verdict),
        ["insufficient", "supports"],
      );

      t.diagnostic("Verified two-round research over HTTP: " + elapsed.toFixed(1) + " ms");
    });
    await t.test("重复读取受到模型预算限制", async () => {
      const repeatQuestion = "How many samples does this file contain?";
      const repeated = await ask(repeatQuestion, [{ name: "repeated-read.txt", pages: ["12"] }]);
      const interrupted = await repeated.text();
      assert.equal(track.repeatedReads, 8, diagnostic);
      assert.deepEqual(modelErrors, [], diagnostic);
      assert.doesNotMatch(interrupted, /host-gate.*verified/);
      const failed = db.prepare("SELECT payload_json FROM tickets WHERE question = ?").get(repeatQuestion);
      const stopped = JSON.parse(failed.payload_json);
      assert.equal(stopped.question, repeatQuestion);
      assert.equal(stopped.status, "failed");
      assert.equal(stopped.decisions.length, 0);
      assert.equal(stopped.assignments[0].status, "failed");
      assert.match(stopped.assignments[0].error, /八次模型调用上限/);
    });
    await t.test("断开 HTTP 取消执行中的研究", async () => {
      const controller = new AbortController();
      const cancelQuestion = "Which samples were included?";
      const pending = ask(
        cancelQuestion,
        [{ name: "cancel-while-reading.txt", pages: ["A sample"] }],
        controller.signal,
      )
        .then((response) => response.text())
        .catch(() => undefined);
      try {
        await Promise.race([
          blocked.promise,
          delay(8000, undefined, { ref: false }).then(() => {
            throw Error("Model did not receive the document task");
          }),
        ]);
        controller.abort();
        const row = db.prepare("SELECT status FROM tickets WHERE question = ?");
        const deadline = AbortSignal.timeout(5000);
        while (row.get(cancelQuestion)?.status !== "failed") {
          deadline.throwIfAborted();
          await delay(20);
        }
      } finally {
        controller.abort();
        release.resolve();
        await pending;
      }
    });
  } finally {
    db.close();
  }
});
