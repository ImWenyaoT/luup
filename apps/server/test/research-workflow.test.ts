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
import { researchSessionHook } from "../agent/lib/research-session.ts";
import type { HookContext } from "eve/hooks";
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

async function openChild(
  agent: Parameters<typeof researchSessionHook>[0],
  assignmentId: string,
  child = assignmentId + "/child",
) {
  const opened = researchSessionHook(agent).events["turn.started"];
  assert.ok(opened);
  await opened({ type: "turn.started", data: { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null } }, {
    session: { id: child, parent: { rootSessionId: "session", sessionId: "session", callId: "call" } },
    turn: { input: [{ kind: "text", text: JSON.stringify({ assignmentId, prompt: "Task" }) }] },
  } as unknown as HookContext<"turn.started">);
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
  assert.deepEqual(
    task.targets.map((t) => t.name),
    ["documents"],
  );
  await openChild("documents", task.targets[0]!.assignmentId);
  assert.match(task.prompt, /Find the count\./);
  const prompt = await prepareReview(job.id, 1, [{ target: "documents", text: "42 [fabricated]" }]);
  assert.equal(prompt.kind, "ready");
  assert.doesNotMatch(prompt.prompt, /fabricated/);
  await openChild("critic", prompt.assignmentId);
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
    assert.deepEqual(
      task.targets.map((t) => t.name),
      ["literature", "web"],
    );
    if (round === 2) assert.match(task.prompt, /Find independent measurements/);
    const web = task.targets.find((t) => t.name === "web")!;
    await openChild("web", web.assignmentId, "child" + round);
    const assignment = web;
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
    assert.equal(prompt.kind, "ready");
    assert.match(prompt.prompt, /12 observations/);
    await openChild("critic", prompt.assignmentId);
    const result = await assessReview(id, round, unresolved);
    assert.equal(result?.status ?? null, round === 1 ? null : "rejected");
  }
  const ticket = store.getResearchTicket(id)!;
  assert.equal(ticket.evidence.length, 1);
  assert.match(ticket.deliveryText ?? "", /FAIL-CLOSED/);
  assert.doesNotMatch(ticket.deliveryText ?? "", /Found twelve/);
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
  abortSignal = new AbortController().signal,
) {
  return {
    session: { id: "session", auth: { current: { attributes: { luupIntent: intent } } } },
    abortSignal,
    callId: "call",
    agent: (target: Parameters<typeof researchSessionHook>[0]) => ({
      send: async (input: [{ text: string }]) => {
        const { assignmentId, prompt } = JSON.parse(input[0].text) as { assignmentId: string; prompt: string };
        const store = openResearchStore();
        try {
          const assignment = store.getResearchByCall("session", "call")?.assignments.find((a) => a.id === assignmentId);
          await openChild(target, assignmentId, assignment?.sessionId || undefined);
        } finally {
          store.close();
        }
        return { result: async () => respond(target, prompt) };
      },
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
    const assignmentId = store
      .getResearchTicket(ticket.id)!
      .assignments.find((a) => a.round === round && a.role === "literature")!.id;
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

async function documentJob() {
  const store = setup();
  const ticket = store.createResearchTicket("session", "Count the participants.", [
    { name: "data.txt", pages: ["Twelve."] },
  ]);
  const job = await startResearch("session", "call", "", false);
  const task = await prepareRetrieval(job.id, 1, job.catalog);
  const { assignmentId } = task.targets[0]!;
  await openChild("documents", assignmentId, "child-1");
  store.freezeEvidence(ticket.id, assignmentId, {
    evidenceId: "doc_1_p1_0",
    source: "document",
    locator: "page 1",
    title: "data.txt",
    summary: "Twelve.",
    query: "",
    url: null,
  });
  return { store, job };
}

test("已检索真实页面仍不能通过含虚构引用的草稿", async () => {
  const { job } = await documentJob();
  const prompt = await prepareReview(job.id, 1, [
    { target: "documents", text: "Twelve [doc_1_p1_0] and twenty [doc_fabricated]." },
  ]);
  assert.equal(prompt.kind, "ready");
  assert.doesNotMatch(prompt.prompt, /doc_fabricated/);
  await openChild("critic", prompt.assignmentId);
  const result = await assessReview(job.id, 1, supportive);
  assert.equal(result?.status, "rejected");
  assert.match(result?.deliveryText ?? "", /missing_grounded_draft/);
});

test("重放等待评审的工作流只启动评审，迟到的检索消息不覆盖先前的草稿", async () => {
  const { store, job } = await documentJob();
  await prepareReview(job.id, 1, [{ target: "documents", text: "Twelve [doc_1_p1_0]." }]);
  await prepareReview(job.id, 1, [{ target: "documents", text: "Stale [doc_1_p1_0]." }]);
  const calls: string[] = [];
  const ctx = workflowContext((target) => {
    calls.push(target);
    return { status: "completed", data: supportive };
  });
  await research.execute({ question: "Question" }, ctx);
  const ticket = store.getResearchTicket(job.id)!;
  assert.deepEqual(calls, ["critic"]);
  assert.match(ticket.deliveryText ?? "", /Twelve/);
  assert.doesNotMatch(ticket.deliveryText ?? "", /Stale/);
});

test("评审返回时已取消，支持结论也不能写入交付", async () => {
  const { store, job } = await documentJob();
  const controller = new AbortController();
  const ctx = workflowContext(
    (target) => {
      if (target === "documents") return { status: "completed", reply: "Twelve [doc_1_p1_0]." };
      controller.abort(new Error("Caller cancelled"));
      return { status: "completed", data: supportive };
    },
    "research",
    controller.signal,
  );
  await assert.rejects(async () => research.execute({ question: "Question" }, ctx), /Caller cancelled/);
  const ticket = store.getResearchTicket(job.id)!;
  assert.equal(ticket.status, "failed");
  assert.deepEqual(ticket.decisions, []);
  assert.equal(ticket.deliveryText, null);
});

test("单个来源在取证后失败仍保留已冻结材料，其未完成草稿不进入评审", async () => {
  const store = setup();
  const { id } = await startResearch("session", "call", "Question", true);
  const task = await prepareRetrieval(id, 1, "");
  const { assignmentId } = task.targets.find((t) => t.name === "web")!;
  await openChild("web", assignmentId, "child");
  store.freezeEvidence(id, assignmentId, {
    evidenceId: "web_record",
    source: "web",
    query: "data",
    title: "Original study",
    locator: "https://example.org/data",
    summary: "Original result",
    url: null,
  });
  await openChild("literature", store.getResearchTicket(id)!.assignments.find((a) => a.role === "literature")!.id);
  const review = await prepareReview(id, 1, [
    { target: "web", text: "Rejected unfinished manuscript", error: "Lost model connection" },
    { target: "literature", text: "No additional sources." },
  ]);
  assert.equal(review.kind, "ready");
  assert.match(review.prompt, /Original result/);
  assert.doesNotMatch(review.prompt, /Rejected unfinished manuscript/);
  await openChild("critic", review.assignmentId);
  const closed = await assessReview(id, 1, supportive);
  assert.equal(closed?.status, "rejected");
  assert.match(closed.deliveryText ?? "", /missing_grounded_draft/);
  assert.deepEqual(
    store.getResearchTicket(id)?.evidence.map((e) => e.evidenceId),
    ["web_record"],
  );
});

test("评审后重放从未完成轮次继续，迟到的第 1 轮不能改写第 2 轮", async () => {
  const { store, job } = await documentJob();
  const first = await prepareReview(job.id, 1, [{ target: "documents", text: "Twelve [doc_1_p1_0]." }]);
  assert.equal(first.kind, "ready");
  await openChild("critic", first.assignmentId);
  await assessReview(job.id, 1, unresolved);
  const next = await startResearch("session", "call", "", false);
  assert.equal(next.nextRound, 2);
  await prepareRetrieval(job.id, 2, job.catalog);
  const oldSource = store.getResearchTicket(job.id)!.assignments.find((a) => a.sessionId === "child-1")!;
  await assert.rejects(openChild("documents", oldSource.id, "child-1"), /分派已结束/);
  assert.equal(store.getResearchTicket(job.id)?.assignments.find((a) => a.round === 2)?.sessionId, "");
  const stale = await prepareReview(job.id, 1, [{ target: "documents", text: "Stale [doc_1_p1_0]." }]);
  assert.equal(stale.kind, "reviewed");
  await assessReview(job.id, 1, supportive);
  assert.equal(store.getResearchTicket(job.id)?.status, "open");
  const seen: string[] = [];
  await research.execute(
    { question: "Question" },
    workflowContext((target) => {
      seen.push(target);
      return target === "critic"
        ? { status: "completed", data: supportive }
        : { status: "completed", reply: "Confirmed twelve [doc_1_p1_0]." };
    }),
  );
  const ticket = store.getResearchTicket(job.id)!;
  assert.deepEqual(seen, ["documents", "critic"]);
  assert.deepEqual(
    ticket.critiques.map((c) => c.verdict),
    ["insufficient", "supports"],
  );
  assert.equal(ticket.decisions.length, 1);
  assert.match(ticket.deliveryText ?? "", /Confirmed twelve/);
});

test("支持意见先于子会话绑定到达时不能提交 verified，绑定按精确分派且不可替换", async () => {
  const { store, job } = await documentJob();
  const input = await prepareReview(job.id, 1, [{ target: "documents", text: "Twelve [doc_1_p1_0]." }]);
  assert.equal(input.kind, "ready");
  await assert.rejects(assessReview(job.id, 1, supportive), /子会话未绑定/);
  assert.equal(store.getResearchTicket(job.id)?.decisions.length, 0);
  await assert.rejects(openChild("documents", input.assignmentId, "wrong-role"), /角色不匹配/);
  await assert.rejects(openChild("critic", input.assignmentId, "child-1"), /其他子会话/);
  await openChild("critic", input.assignmentId, "real-critic");
  await openChild("critic", input.assignmentId, "real-critic");
  await assert.rejects(openChild("critic", input.assignmentId, "another-child"), /其他子会话/);
  const result = await assessReview(job.id, 1, supportive);
  assert.equal(result?.status, "verified");
  assert.equal(
    store.getResearchTicket(job.id)?.assignments.find((a) => a.id === input.assignmentId)?.sessionId,
    "real-critic",
  );
});
