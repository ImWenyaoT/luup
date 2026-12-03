import assert from "node:assert/strict";
import { tool } from "ai";
import { test } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import { createWorkerExecutor } from "../src/autoresearch/executor/workers.ts";
import { createResearchRuntime } from "../src/autoresearch/runtime.ts";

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
  const engine = createResearchRuntime({
    model,
    webFetcher: async () => new Response("<html><title>Ok</title></html>", { status: 200 }),
    emit: (e) => {
      events.push({ type: e.type, ticketId: e.ticketId });
    },
  });

  const { ticket, deliveryText, sessions } = await engine.runResearch("How are pulsars formed?");

  assert.equal(ticket.status, "rejected");
  assert.equal(ticket.assignments.length, 3);
  assert.ok(ticket.assignments.every((a) => a.status === "completed"));
  assert.equal(ticket.decisions.length, 1);
  assert.equal(ticket.decisions[0]?.outcome, "fail_closed");
  assert.match(deliveryText, /FAIL-CLOSED|no_evidence|critique_insufficient/i);
  assert.ok(sessions.length >= 4);
  assert.ok(events.some((e) => e.type === "ticket.created"));
  assert.ok(events.some((e) => e.type === "decision.recorded"));

  const main = sessions.find((s) => s.record.role === "main");
  assert.ok(main);
  const eventsSnapshot = main!.snapshot().events;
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

  const base = createWorkerExecutor();
  const engine = createResearchRuntime({
    model,
    executor: {
      async run(input) {
        if (input.assignment.role === "web") {
          throw new Error("web_offline");
        }
        const report = await base.run(input);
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

  const engine = createResearchRuntime({
    model,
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

  const { ticket, sessions } = await engine.runResearch("Surface B field of pulsars?");
  const calls = sessions.flatMap((session) => session.snapshot().events).filter((event) => event.type === "tool/call");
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
  const model = new MockLanguageModelV4();
  const engine = createResearchRuntime({
    model,
    executor: {
      async run({ assignment }) {
        const round = assignment.round ?? 1;
        if (round > 1) assert.deepEqual(assignment.gaps, [gap]);
        const found = round === 2 && findSource;
        return {
          assignmentId: assignment.id,
          role: assignment.role,
          at: new Date().toISOString(),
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
    },
  });
  const { ticket, deliveryText } = await engine.runResearch("训练集是否配对？");
  assert.equal(ticket.status, findSource ? "verified" : "rejected");
  assert.equal(ticket.critiques.length, 2);
  assert.equal(ticket.decisions.length, 1);
  assert.doesNotMatch(deliveryText, /报告 1/);
});
