import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { onTestFinished, test, vi } from "vitest";

import {
  assessReview,
  failResearch,
  prepareRetrieval,
  prepareReview,
  startResearch,
} from "../agent/lib/research-steps.ts";
import { research } from "../agent/tools/research.ts";
import type { WorkflowToolContext } from "eve/tools";
import { openResearchStore } from "../src/autoresearch/store/sqlite.ts";

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "luup-workflow-"));
  vi.stubEnv("LUUP_DATABASE", join(directory, "research.db"));
  const store = openResearchStore();
  onTestFinished(() => {
    store.close();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

const supportive = { verdict: "supports" as const, rationale: "Supported.", gaps: [] };
const unresolved = {
  verdict: "insufficient" as const,
  rationale: "Incomplete.",
  gaps: ["Find independent measurements."],
};

test("产品绑定的题目和附件优先于模型参数，无来源时拒绝伪造的引用和赞同意见", async () => {
  const store = setup();
  const prepared = store.createResearchTicket("session", "Find the count.", [
    { name: "original.txt", pages: ["Samples"] },
  ]);
  const job = await startResearch("session", "call", "Forged topic", false);
  assert.equal(job.id, prepared.id);
  const task = await prepareRetrieval(job.id, 1, job.catalog);
  assert.deepEqual(task.targets, ["documents"]);
  assert.match(task.prompt, /Find the count\./);
  const prompt = await prepareReview(job.id, 1, [{ target: "documents", text: "42 [fabricated]" }]);
  assert.doesNotMatch(prompt, /fabricated/);
  const decision = await assessReview(job.id, 1, supportive);
  assert.equal(decision?.status, "rejected");
  assert.match(decision?.deliveryText ?? "", /no_evidence/);
  assert.equal((await startResearch("session", "call", "", false)).existing?.ticketId, job.id);
  assert.equal(store.getResearchTicket(job.id)?.decisions.length, 1);
});

test("检索允许单角色失败，后一轮没有新增来源时结束补查", async () => {
  const store = setup();
  const { id } = await startResearch("session", "call", "Question", true);
  for (const round of [1, 2]) {
    const task = await prepareRetrieval(id, round, "");
    assert.deepEqual(task.targets, ["literature", "web"]);
    if (round === 2) assert.match(task.prompt, /Find independent measurements/);
    const assignment = store.bindResearchAssignment("session", "call", "child" + round, "web");
    store.freezeEvidence(id, assignment.assignmentId, {
      evidenceId: "web_frozen",
      source: "web",
      locator: "https://example.org/data",
      query: "",
      url: "https://example.org/data",
      title: "Measurements",
      summary: "12 observations",
    });
    const prompt = await prepareReview(id, round, [
      { target: "literature", text: "", error: "retrieval unavailable" },
      { target: "web", text: "Found twelve [web_frozen]." },
    ]);
    assert.match(prompt, /12 observations/);
    const result = await assessReview(id, round, unresolved);
    assert.equal(result?.status ?? null, round === 1 ? null : "rejected");
  }
  const ticket = store.getResearchTicket(id)!;
  assert.equal(ticket.evidence.length, 1);
  assert.equal(ticket.decisions.length, 1);
  assert.equal(ticket.assignments.filter((a) => a.status === "failed").length, 2);
});

test("取消使正在检索的 assignment 及研究任务失败，迟到的执行不能重启任务", async () => {
  const store = setup();
  const { id } = await startResearch("session", "call", "Question", true);
  await prepareRetrieval(id, 1, "");
  await failResearch(id, "cancelled");
  const ticket = store.getResearchTicket(id)!;
  assert.equal(ticket.status, "failed");
  assert.ok(ticket.assignments.every((a) => a.status === "failed" && a.error === "cancelled"));
  await assert.rejects(prepareRetrieval(id, 2, ""), /已结束/);
});

function workflowContext(
  respond: (target: string, prompt: string) => { status: string; reply?: string; data?: unknown },
  intent = "research",
) {
  return {
    session: { id: "session", auth: { current: { attributes: { luupIntent: intent } } } },
    abortSignal: new AbortController().signal,
    callId: "call",
    agent: (target: string) => ({
      send: async (prompt: string) => ({ result: async () => respond(target, prompt) }),
    }),
  } as unknown as WorkflowToolContext;
}

test("全部子会话失败时把错误写回各自的任务并结束研究，聊天意图无法领取票据", async () => {
  const store = setup();
  const job = store.createResearchTicket("session", "Question", []);
  const respond = (target: string) => {
    if (target === "literature") throw new Error("Literature unavailable");
    if (target === "web") return { status: "cancelled" };
    throw new Error("Unexpected delegation");
  };
  await assert.rejects(
    async () => research.execute({ question: "Question" }, workflowContext(respond, "chat")),
    /未请求研究/,
  );
  assert.equal(store.getResearchByCall("session", "call"), null);
  await assert.rejects(
    async () => research.execute({ question: "Question" }, workflowContext(respond)),
    /Literature unavailable\ncancelled/,
  );
  const ticket = store.getResearchTicket(job.id)!;
  assert.equal(ticket.status, "failed");
  assert.deepEqual(
    ticket.assignments.map((a) => [a.role, a.status, a.error]),
    [
      ["literature", "failed", "Literature unavailable"],
      ["web", "failed", "cancelled"],
    ],
  );
});

test("评审持续要求补查时最多开三轮，每轮把新缺口传给 Eve 子会话", async () => {
  const store = setup();
  const ticket = store.createResearchTicket("session", "Question", [{ name: "data", pages: ["1", "2", "3"] }]);
  let round = 0;
  const ctx = workflowContext((target, prompt) => {
    if (target === "critic")
      return { status: "completed", data: { ...unresolved, gaps: ["  Find more.  ", "Find more."] } };
    assert.equal(target, "documents");
    round++;
    if (round > 1) assert.match(prompt, /Find more\./);
    const { assignmentId } = store.bindResearchAssignment("session", "call", "read-" + round, "documents");
    const evidenceId = "doc_" + round;
    store.freezeEvidence(ticket.id, assignmentId, {
      evidenceId,
      source: "document",
      locator: "page " + round,
      url: "",
      title: "Data",
      query: "",
      summary: "Observation " + round,
    });
    return { status: "completed", reply: "Found [" + evidenceId + "]." };
  });
  await research.execute({ question: "Question" }, ctx);
  const saved = store.getResearchTicket(ticket.id)!;
  assert.equal(round, 3);
  assert.equal(saved.status, "rejected");
  assert.equal(saved.decisions[0]?.reason, "critique_insufficient");
  assert.deepEqual(
    saved.critiques.map((c) => c.gaps),
    [["Find more."], ["Find more."], ["Find more."]],
  );
  await research.execute({ question: "Question" }, ctx);
  assert.equal(round, 3);
  assert.equal(store.getResearchTicket(ticket.id)?.decisions.length, 1);
});
