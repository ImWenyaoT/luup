import type { Assignment, ResearchTicket } from "../../src/autoresearch/domain.ts";
import { groundedDrafts } from "../../src/autoresearch/domain.ts";
import { evaluateAutoresearchGate, formatGateDelivery } from "../../src/autoresearch/gate.ts";
import { openResearchStore } from "../../src/autoresearch/store/sqlite.ts";
import type { CritiqueResult } from "../../src/autoresearch/types.ts";

export type SourceAgent = "literature" | "documents" | "web";
export type SourceReply = { target: SourceAgent; text: string; error?: string };

function sourceRole(target: SourceAgent) {
  return target === "documents" ? "literature" : target;
}

function delivery(ticket: ResearchTicket) {
  return { ticketId: ticket.id, status: ticket.status, deliveryText: ticket.deliveryText };
}

function addAssignment(ticket: ResearchTicket, role: Assignment["role"], round: number) {
  const existing = ticket.assignments.find((a) => a.role === role && (a.round ?? 1) === round);
  if (existing) return existing;
  const assignment: Assignment = {
    id: `${ticket.id}:${round}:${role}`,
    ticketId: ticket.id,
    role,
    round,
    gaps: ticket.critiques.at(-1)?.gaps ?? [],
    sessionId: "",
    status: "running",
    report: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  ticket.assignments.push(assignment);
  return assignment;
}

export async function startResearch(sessionId: string, callId: string, question: string, allowCreate: boolean) {
  "use step";
  const store = openResearchStore();
  try {
    const ticket = store.claimResearchWorkflow(sessionId, callId, question, allowCreate);
    if (ticket.status === "failed") throw new Error("研究任务已结束。");
    const catalog = store
      .getResearchDocumentCatalog(ticket.id)
      .map((doc, i) => `${i + 1}. ${doc.name} (${doc.pageCount} pages)`)
      .join("\n");
    return {
      id: ticket.id,
      catalog,
      nextRound: ticket.critiques.length + 1,
      existing: ticket.deliveryText ? delivery(ticket) : null,
    };
  } finally {
    store.close();
  }
}

export async function prepareRetrieval(id: string, round: number, catalog: string) {
  "use step";
  const store = openResearchStore();
  try {
    const targets: SourceAgent[] = catalog ? ["documents"] : ["literature", "web"];
    const ticket = store.updateResearchTicket(id, (ticket) => {
      if (round > ticket.critiques.length + 1) throw new Error("上一轮评审尚未结束。");
      if (round <= ticket.critiques.length || ticket.status === "awaiting_assess") return;
      for (const target of targets) addAssignment(ticket, sourceRole(target), round);
    });
    if (ticket.finishedAt) throw new Error("研究任务已结束。");
    const gaps = ticket.critiques.at(-1)?.gaps ?? [];
    const prompt = [
      ticket.question,
      catalog ? "Attached documents:\n" + catalog : "",
      gaps.length ? "Follow up on these evidence gaps:\n" + gaps.join("\n") : "",
      round > 1
        ? "Prior sources:\n" +
          ticket.evidence
            .slice(-24)
            .map((hit) => `[${hit.evidenceId}] ${hit.locator}: ${hit.summary.slice(0, 400)}`)
            .join("\n")
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const pending = targets.flatMap((name) => {
      const assignment = ticket.assignments.find(
        (a) => (a.round ?? 1) === round && a.role === sourceRole(name) && a.status === "running",
      );
      return assignment ? [{ name, assignmentId: assignment.id }] : [];
    });
    return { targets: pending, prompt };
  } finally {
    store.close();
  }
}

export async function prepareReview(
  id: string,
  round: number,
  replies: SourceReply[],
): Promise<
  { kind: "ready"; prompt: string; assignmentId: string } | { kind: "failed"; error: string } | { kind: "reviewed" }
> {
  "use step";
  const store = openResearchStore();
  try {
    const ticket = store.updateResearchTicket(id, (ticket) => {
      if (round > ticket.critiques.length + 1) throw new Error("上一轮评审尚未结束。");
      if (round <= ticket.critiques.length || ticket.status === "awaiting_assess") return;
      const sources = ticket.assignments.filter((a) => (a.round ?? 1) === round && a.role !== "critic");
      for (const reply of replies) {
        const assignment = sources.find((a) => a.role === sourceRole(reply.target));
        if (!assignment) throw new Error("检索来源与本轮分派不符。");
        if (assignment.status !== "running") continue;
        assignment.finishedAt ??= new Date().toISOString();
        const evidence = store.getAssignmentEvidence(assignment.id);
        assignment.error = reply.error ?? (assignment.sessionId ? null : "检索子会话未绑定。");
        assignment.status = assignment.error === null ? "completed" : "failed";
        if (assignment.status === "failed" && !evidence.length) continue;
        assignment.report = {
          assignmentId: assignment.id,
          role: assignment.role,
          summary: assignment.status === "completed" ? reply.text : "",
          evidence,
          critique: null,
          at: assignment.finishedAt,
        };
        for (const hit of evidence) {
          if (!ticket.evidence.some((prior) => prior.evidenceId === hit.evidenceId)) ticket.evidence.push(hit);
        }
      }
      if (!sources.length || sources.some((a) => a.status === "running" || a.status === "pending"))
        throw new Error("检索尚未完成。");
      if (sources.some((a) => a.status === "completed")) {
        addAssignment(ticket, "critic", round);
        ticket.status = "awaiting_assess";
      }
    });
    if (ticket.finishedAt) throw new Error("研究任务已结束。");
    if (round <= ticket.critiques.length) return { kind: "reviewed" };
    if (ticket.status !== "awaiting_assess") {
      const failures = ticket.assignments.filter((a) => (a.round ?? 1) === round && a.status === "failed");
      return { kind: "failed", error: failures.map((a) => a.error || "检索失败。").join("\n") };
    }
    const chars = Math.max(400, Math.min(3000, Math.floor(24000 / Math.max(1, ticket.evidence.length))));
    const evidence = ticket.evidence.map(
      (hit) => `[${hit.evidenceId}] ${hit.title} (${hit.locator})\n${hit.summary.slice(0, chars)}`,
    );
    const prompt = [
      "Question: " + ticket.question,
      "Frozen tool evidence:\n" + (evidence.join("\n\n") || "(none)"),
      "Proposed drafts to verify:\n" +
        (groundedDrafts(ticket, round)
          .map((r) => r.summary)
          .join("\n\n") || "(none)"),
      "Previous gaps:\n" + (ticket.critiques.at(-1)?.gaps.join("\n") || "(none)"),
      "If insufficient, list specific evidence gaps a follow-up retrieval can resolve. Write in the language of the question.",
    ].join("\n\n");
    const reviewer = ticket.assignments.find(
      (a) => (a.round ?? 1) === round && a.role === "critic" && a.status === "running",
    );
    if (!reviewer) throw new Error("本轮尚未开始评审。");
    return { kind: "ready", prompt, assignmentId: reviewer.id };
  } finally {
    store.close();
  }
}

export async function assessReview(id: string, round: number, critique: CritiqueResult) {
  "use step";
  const store = openResearchStore();
  try {
    const ticket = store.updateResearchTicket(id, (ticket) => {
      if (round <= ticket.critiques.length) return;
      const review = ticket.assignments.find(
        (a) => (a.round ?? 1) === round && a.role === "critic" && a.status === "running",
      );
      if (round !== ticket.critiques.length + 1 || ticket.status !== "awaiting_assess" || !review)
        throw new Error("本轮尚未开始评审。");
      if (!review.sessionId) throw new Error("评审子会话未绑定。");
      const at = new Date().toISOString();
      review.status = "completed";
      review.finishedAt = at;
      review.report = {
        assignmentId: review.id,
        role: "critic",
        summary: critique.rationale,
        evidence: [],
        critique,
        at,
      };
      ticket.critiques.push(critique);
      const drafts = groundedDrafts(ticket, round);
      let gate = evaluateAutoresearchGate(ticket);
      if (gate.ok && !drafts.length) gate = { ...gate, ok: false, reason: "missing_grounded_draft" };
      const priorSources = new Set(
        ticket.assignments
          .filter((a) => (a.round ?? 1) < round)
          .flatMap((a) => a.report?.evidence ?? [])
          .map((hit) => hit.locator + "\n" + hit.summary),
      );
      const progress =
        round === 1 || ticket.evidence.some((hit) => !priorSources.has(hit.locator + "\n" + hit.summary));
      if (critique.verdict === "insufficient" && critique.gaps.length && round < 3 && progress) {
        ticket.status = "open";
        return;
      }
      ticket.decisions.push({
        id: `${id}:decision`,
        ticketId: id,
        outcome: gate.ok ? "verified" : "fail_closed",
        reason: gate.reason,
        gate,
        at,
      });
      ticket.status = gate.ok ? "verified" : "rejected";
      ticket.finishedAt = at;
      ticket.deliveryText = formatGateDelivery(gate, drafts.map((r) => r.summary).join("\n\n---\n\n"));
    });
    if (ticket.status === "failed") throw new Error("研究任务已停止。");
    return ticket.deliveryText ? delivery(ticket) : null;
  } finally {
    store.close();
  }
}

export async function failResearch(id: string, error: string) {
  "use step";
  const store = openResearchStore();
  try {
    store.updateResearchTicket(id, (ticket) => {
      if (ticket.finishedAt) return;
      const at = new Date().toISOString();
      ticket.status = "failed";
      ticket.finishedAt = at;
      for (const assignment of ticket.assignments.filter((a) => a.status === "running")) {
        assignment.status = "failed";
        assignment.error = error;
        assignment.finishedAt = at;
      }
    });
  } finally {
    store.close();
  }
}
