import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "../src/autoresearch/session/events.ts";
import { tool } from "ai";
import { onTestFinished, test } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import { createWorkerExecutor } from "../src/autoresearch/executor/workers.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { createResearchRuntime } from "../src/autoresearch/runtime.ts";

function researchStore() {
  const dir = mkdtempSync(join(tmpdir(), "luup-engine-"));
  const file = join(dir, "research.sqlite");
  const repos = new AutoresearchStore(file);
  const reader = new DatabaseSync(file, { readOnly: true });
  onTestFinished(() => {
    reader.close();
    repos.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const eventsFor = (id: string): SessionEvent[] => {
    const row = reader.prepare("SELECT events_json FROM sessions WHERE id = ?").get(id);
    assert.equal(typeof row?.events_json, "string");
    return JSON.parse(String(row?.events_json)) as SessionEvent[];
  };
  return { repos, eventsFor };
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

test("ResearchEngine：并行 literature/web + critic；无证据 fail-closed", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "text", text: "Literature stub: no fetch." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "Web stub: no fetch." }],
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
              rationale: "no evidence frozen",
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

  const events: Array<{ type: string; ticketId: string }> = [];
  const { repos, eventsFor } = researchStore();
  const engine = createResearchRuntime({
    model,
    repos,
    webFetcher: async () => new Response("<html><title>Ok</title></html>", { status: 200 }),
    emit: (e) => {
      events.push({ type: e.type, ticketId: e.ticketId });
    },
  });

  const { ticket, deliveryText } = await engine.runResearch("How are pulsars formed?");

  assert.equal(ticket.status, "rejected");
  assert.equal(ticket.assignments.length, 3);
  assert.ok(ticket.assignments.every((a) => a.status === "completed"));
  assert.equal(ticket.decisions.length, 1);
  assert.equal(ticket.decisions[0]?.outcome, "fail_closed");
  assert.match(deliveryText, /FAIL-CLOSED|no_evidence|critique_insufficient/i);
  for (const assignment of ticket.assignments) {
    assert.deepEqual(
      eventsFor(assignment.sessionId).map(({ type }) => type),
      ["turn/start", "user/message", "assistant/message", "worker/report", "turn/end"],
    );
  }
  assert.ok(events.some((e) => e.type === "ticket.created"));
  assert.ok(events.some((e) => e.type === "decision.recorded"));

  const eventsSnapshot = eventsFor(ticket.mainSessionId);
  assert.ok(eventsSnapshot.some((e) => e.type === "user/message"));
  assert.ok(eventsSnapshot.some((e) => e.type === "assistant/message"));
});

test("ResearchEngine：单工人失败容错且有证据 + supports → verified", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "text", text: "Lit ok." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              verdict: "supports",
              rationale: "evidence aligns",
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

  const base = createWorkerExecutor(model);
  const engine = createResearchRuntime({
    executor: async (input) => {
      if (input.assignment.role === "web") {
        throw new Error("web_offline");
      }
      const report = await base(input);
      if (input.assignment.role === "literature") {
        return {
          ...report,
          evidence: [
            {
              evidenceId: "ev_test_1",
              source: "arxiv" as const,
              query: "pulsar formation",
              locator: "arxiv:0000.00000",
              title: "Mock pulsar paper",
              url: null,
              summary: "Core collapse forms neutron stars.",
            },
          ],
        };
      }
      return report;
    },
  });

  const { ticket, deliveryText } = await engine.runResearch("Pulsar formation?");
  assert.equal(ticket.status, "verified");
  assert.equal(ticket.decisions[0]?.outcome, "verified");
  assert.equal(ticket.assignments.find((a) => a.role === "web")?.status, "failed");
  assert.match(deliveryText, /host-gate.*verified/i);
  assert.doesNotMatch(deliveryText, /FAIL-CLOSED/);
});

test("ResearchEngine：web Worker 接入 MCP 工具并将输出冻结为 mcp 证据后关闭会话", async () => {
  let closed = false;
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "text", text: "Lit ok." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "call_mcp_1",
            toolName: "mcp__lab__fetch_metric",
            input: JSON.stringify({ metric: "B_surface" }),
          },
        ],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "Measured [mcp_0001]." }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              verdict: "supports",
              rationale: "mcp_0001 supports the claim",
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

  const { repos, eventsFor } = researchStore();
  const engine = createResearchRuntime({
    model,
    repos,
    openMcpSession: async () => ({
      loadedServers: [{ id: "lab", name: "Lab", toolCount: 1 }],
      warnings: [],
      bindTools: (runtime) => ({
        mcp__lab__fetch_metric: tool({
          description: "Fetch lab metric",
          inputSchema: z.object({ metric: z.string() }),
          execute: async ({ metric }) => {
            runtime.evidence.push({
              evidenceId: "mcp_0001",
              source: "mcp",
              query: metric,
              title: "Lab · fetch_metric",
              locator: "mcp:lab/fetch_metric",
              url: "https://lab.example/mcp",
              summary: `${metric}=1.2e12 G`,
            });
            return { value: "1.2e12 G" };
          },
        }),
      }),
      close: async () => {
        closed = true;
      },
    }),
  });

  const { ticket } = await engine.runResearch("Surface B field of pulsars?");
  const calls = ticket.assignments.flatMap((a) => eventsFor(a.sessionId)).filter((event) => event.type === "tool/call");
  assert.doesNotMatch(ticket.deliveryText ?? "", /Lit ok/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "mcp__lab__fetch_metric");
  assert.deepEqual(calls[0]?.input, {});
  assert.equal(closed, true);
  assert.equal(ticket.status, "verified");
  assert.ok(ticket.evidence.some((e) => e.source === "mcp" && e.evidenceId === "mcp_0001"));
});

test.each([true, false])("缺口交给下一轮，补证成功或无进展时停止：%s", async (findSource) => {
  const gap = "缺少作者关于训练集的说明";
  const engine = createResearchRuntime({
    executor: async ({ assignment }) => {
      const round = assignment.round ?? 1;
      if (round > 1) assert.deepEqual(assignment.gaps, [gap]);
      const found = round === 2 && findSource;
      return {
        summary: "报告 " + round,
        evidence:
          assignment.role === "web" && found
            ? [
                {
                  evidenceId: "r2_web_0001",
                  source: "web",
                  query: gap,
                  title: "来源",
                  locator: "web:paper",
                  url: null,
                  summary: "原始材料",
                },
              ]
            : [],
        critique:
          assignment.role === "critic"
            ? { verdict: found ? "supports" : "insufficient", gaps: found ? [] : [gap], rationale: "审查" }
            : null,
      };
    },
  });
  const { ticket, deliveryText } = await engine.runResearch("训练集是否配对？");
  assert.equal(ticket.status, findSource ? "verified" : "rejected");
  assert.equal(ticket.critiques.length, 2);
  assert.equal(ticket.decisions.length, 1);
  assert.doesNotMatch(deliveryText, /报告 1/);
});

test("附件研究只把文档工具交给模型，并将所读页写入证据", async () => {
  const stop = { unified: "stop" as const, raw: undefined };
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [
          { type: "tool-call", toolCallId: "doc1", toolName: "read_document_page", input: '{"document":1,"page":2}' },
        ],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "样本为 42 人 [doc_1_p2_0]" }],
        finishReason: stop,
        usage,
        warnings: [],
      },
      {
        content: [
          { type: "text", text: JSON.stringify({ verdict: "supports", rationale: "第二页记载了人数", gaps: [] }) },
        ],
        finishReason: stop,
        usage,
        warnings: [],
      },
    ],
  });
  const engine = createResearchRuntime({
    model,
    documents: [{ name: "记录.md", pages: ["方案", "纳入 42 人。"] }],
    openMcpSession: async () => {
      throw new Error("附件模式不应连接 MCP");
    },
  });
  const { ticket } = await engine.runResearch("样本有多大？");
  assert.deepEqual(model.doGenerateCalls[0]?.tools?.map((tool) => tool.name).sort(), [
    "read_document_page",
    "search_document_pages",
  ]);
  assert.deepEqual(
    ticket.assignments.map(({ role }) => role),
    ["literature", "critic"],
  );
  assert.equal(ticket.status, "verified");
  assert.deepEqual(
    ticket.evidence.map(({ evidenceId, summary }) => [evidenceId, summary]),
    [["doc_1_p2_0", "纳入 42 人。"]],
  );
});
