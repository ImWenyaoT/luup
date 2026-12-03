import type { ToolSet } from "ai";

import type { McpToolSession } from "../../seams/mcp.ts";
import { MAIN_INSTRUCTIONS } from "../../../agent/lib/research-instructions.ts";
import { evaluateAutoresearchGate, formatGateDelivery } from "../gate.ts";
import {
  groundedDrafts,
  newId,
  nowIso,
  type Assignment,
  type Decision,
  type ResearchTicket,
  type WorkerReport,
} from "../domain.ts";
import { createSession, type SessionRecord } from "../session/events.ts";
import type { AutoresearchRuntime } from "../types.ts";
import type { EnginePorts } from "./ports.ts";

export type RunResearchResult = {
  ticket: ResearchTicket;
  deliveryText: string;
};

/**
 * ResearchEngine：Ticket / Assignment / Report / Decision 的唯一写者
 *（形制学 dsh-superagent Engine；并行提案 + 独立批判 + 宿主硬闸）。
 */
export class ResearchEngine {
  readonly #ports: EnginePorts;

  constructor(ports: EnginePorts) {
    this.#ports = ports;
  }

  /** 主入口：开 Ticket → 并行 literature/web → critic → Assessor Decision → 交付文本。 */
  async runResearch(question: string, options: { abortSignal?: AbortSignal } = {}): Promise<RunResearchResult> {
    const clock = this.#ports.clock ?? (() => new Date());
    const trimmed = question.trim();
    if (!trimmed) throw new Error("empty_question");

    const mainSession = createSession("main", clock);
    const ticket: ResearchTicket = {
      id: newId("ticket"),
      question: trimmed,
      status: "open",
      mainSessionId: mainSession.id,
      assignments: [],
      decisions: [],
      evidence: [],
      critiques: [],
      deliveryText: null,
      createdAt: nowIso(clock),
      finishedAt: null,
    };

    mainSession.events.push({
      type: "system/message",
      text: MAIN_INSTRUCTIONS,
      at: nowIso(clock),
    });
    mainSession.events.push({ type: "user/message", text: trimmed, at: nowIso(clock) });
    this.#ports.repos?.saveSession(mainSession);
    this.#ports.repos?.saveTicket(ticket);
    this.#ports.emit?.({ type: "ticket.created", ticketId: ticket.id });

    let mcpSession: McpToolSession | undefined;
    try {
      mcpSession = await this.#ports.openMcpSession?.();
      const bindMcpTools = mcpSession?.bindTools.bind(mcpSession);
      let round = 1;
      let gaps: string[] = [];
      let previousEvidence = new Set<string>();
      let gate;
      while (true) {
        options.abortSignal?.throwIfAborted();
        // 文献与网页工人并行检索；任一成功即进入独立 Critic 审查。
        const roles = this.#ports.retrievalRoles ?? ["literature", "web"];
        const parallelResults = await Promise.allSettled(
          roles.map((role) =>
            this.#runAssignment(
              ticket,
              mainSession,
              role,
              round,
              gaps,
              options.abortSignal,
              role === "web" ? bindMcpTools : undefined,
            ),
          ),
        );

        if (options.abortSignal?.aborted) {
          const firstRejected = parallelResults.find((r): r is PromiseRejectedResult => r.status === "rejected");
          if (firstRejected) throw firstRejected.reason;
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }

        if (parallelResults.every((r) => r.status === "rejected")) {
          const reason =
            parallelResults[0]?.status === "rejected" ? parallelResults[0].reason : new Error("workers_failed");
          throw reason;
        }

        await this.#runAssignment(ticket, mainSession, "critic", round, gaps, options.abortSignal);

        ticket.status = "awaiting_assess";
        this.#ports.repos?.saveTicket(ticket);

        options.abortSignal?.throwIfAborted();
        gate = evaluateAutoresearchGate(ticket);
        if (gate.ok && groundedDrafts(ticket, round).length === 0) {
          gate = { ...gate, ok: false, reason: "missing_grounded_draft" };
        }
        gaps = [...new Set(gate.critique?.gaps.map((gap) => gap.trim()).filter(Boolean))].slice(0, 5);
        if (gate.ok || gate.critique?.verdict !== "insufficient" || gaps.length === 0 || round >= 3) break;
        const evidence = new Set(ticket.evidence.map((hit) => hit.locator + "\n" + hit.summary));
        if (round > 1 && ![...evidence].some((key) => !previousEvidence.has(key))) break;
        previousEvidence = evidence;
        round++;
        ticket.status = "open";
        this.#ports.emit?.({ type: "research.followup", ticketId: ticket.id, detail: { round, gaps } });
      }
      const decision: Decision = {
        id: newId("decision"),
        ticketId: ticket.id,
        outcome: gate.ok ? "verified" : "fail_closed",
        reason: gate.reason,
        gate,
        at: nowIso(clock),
      };
      ticket.decisions.push(decision);
      ticket.status = gate.ok ? "verified" : "rejected";
      ticket.finishedAt = nowIso(clock);

      const draft =
        groundedDrafts(ticket, round)
          .map((report) => report.summary)
          .join("\n\n---\n\n") || "(no worker summaries)";
      const deliveryText = formatGateDelivery(gate, draft);
      ticket.deliveryText = deliveryText;

      mainSession.events.push({
        type: "decision",
        outcome: decision.outcome,
        reason: decision.reason,
        at: decision.at,
      });
      mainSession.events.push({ type: "assistant/message", text: deliveryText, at: nowIso(clock) });
      this.#ports.repos?.saveSession(mainSession);
      this.#ports.repos?.saveTicket(ticket);
      this.#ports.emit?.({
        type: "decision.recorded",
        ticketId: ticket.id,
        detail: { outcome: decision.outcome, reason: decision.reason },
      });

      return { ticket, deliveryText };
    } catch (error) {
      ticket.status = "failed";
      ticket.finishedAt = nowIso(clock);
      this.#ports.repos?.saveTicket(ticket);
      throw error;
    } finally {
      await mcpSession?.close();
    }
  }

  async #runAssignment(
    ticket: ResearchTicket,
    mainSession: SessionRecord,
    role: Assignment["role"],
    round: number,
    gaps: string[],
    abortSignal?: AbortSignal,
    bindMcpTools?: (runtime: AutoresearchRuntime) => ToolSet,
  ): Promise<void> {
    const clock = this.#ports.clock ?? (() => new Date());
    const workerSession = createSession(role, clock, mainSession.id);
    const assignment: Assignment = {
      id: newId(`asg_${role}`),
      ticketId: ticket.id,
      role,
      round,
      gaps,
      status: "pending",
      sessionId: workerSession.id,
      report: null,
      error: null,
      startedAt: null,
      finishedAt: null,
    };
    ticket.assignments.push(assignment);
    this.#ports.repos?.saveSession(workerSession);
    this.#ports.repos?.saveTicket(ticket);
    this.#ports.emit?.({
      type: "assignment.started",
      ticketId: ticket.id,
      detail: { assignmentId: assignment.id, role },
    });

    assignment.status = "running";
    assignment.startedAt = nowIso(clock);
    this.#ports.repos?.saveTicket(ticket);

    try {
      const turnId = `turn_${assignment.id}`;
      workerSession.events.push({ type: "turn/start", turnId, at: assignment.startedAt });
      const result = await this.#ports.executor({
        ticket,
        assignment,
        session: workerSession,
        webFetcher: this.#ports.webFetcher,
        bindMcpTools,
        abortSignal,
      });
      const at = nowIso(clock);
      const report: WorkerReport = { ...result, assignmentId: assignment.id, role, at };
      const event = {
        type: "worker/report",
        role,
        summary: report.summary,
        evidence: report.evidence,
        critique: report.critique,
        at,
      } as const;
      workerSession.events.push({ type: "assistant/message", text: report.summary, at });
      workerSession.events.push(event);
      workerSession.events.push({ type: "turn/end", turnId, at });
      assignment.report = report;
      assignment.status = "completed";
      assignment.finishedAt = at;
      // Engine 合并冻结面：工人只能 propose
      for (const hit of report.evidence) {
        if (!ticket.evidence.some((e) => e.evidenceId === hit.evidenceId)) ticket.evidence.push(hit);
      }
      if (report.critique) ticket.critiques.push(report.critique);
      mainSession.events.push(event);
      this.#ports.repos?.saveSession(workerSession);
      this.#ports.repos?.saveTicket(ticket);
      this.#ports.emit?.({
        type: "assignment.ended",
        ticketId: ticket.id,
        detail: {
          assignmentId: assignment.id,
          role,
          status: "completed",
          evidenceCount: report.evidence.length,
        },
      });
    } catch (error) {
      this.#ports.repos?.saveSession(workerSession);
      assignment.status = "failed";
      assignment.error = error instanceof Error ? error.message : String(error);
      assignment.finishedAt = nowIso(clock);
      if (role === "critic") {
        ticket.status = "failed";
        ticket.finishedAt = nowIso(clock);
      }
      this.#ports.repos?.saveTicket(ticket);
      this.#ports.emit?.({
        type: "assignment.ended",
        ticketId: ticket.id,
        detail: { assignmentId: assignment.id, role, status: "failed", error: assignment.error },
      });
      throw error;
    }
  }
}
