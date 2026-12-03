import { nowIso } from "../domain.ts";
import type { WorkerExecutor } from "../engine/ports.ts";

export const runPreviewAssignment: WorkerExecutor = async ({ assignment, session, ticket }) => {
  session.events.push({
    type: "user/message",
    text: `[deterministic] ${assignment.role}: ${ticket.question}`,
    at: nowIso(),
  });
  if (assignment.role === "critic") {
    const drafts = ticket.assignments
      .filter((a) => a.role !== "critic" && a.report?.summary)
      .map((a) => a.report!.summary.slice(0, 200))
      .join(" | ");
    const critique = {
      verdict: "insufficient" as const,
      rationale: `[deterministic] Critic saw drafts (${drafts.length} chars) but runtime forbids live tools/evidence.`,
      gaps: [],
    };
    const summary = `verdict=${critique.verdict}\n${critique.rationale}`;
    return { summary, evidence: [], critique };
  }
  return {
    summary: `[deterministic] ${assignment.role} stub — no live tools. Question: ${ticket.question.slice(0, 240)}`,
    evidence: [],
    critique: null,
  };
};
