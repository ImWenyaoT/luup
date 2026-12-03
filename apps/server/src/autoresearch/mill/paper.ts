import { newId, nowIso, type ResearchTicket } from "../domain.ts";
import type { PaperDraft } from "./types.ts";

/** 从 verified Ticket 铸结构化 Paper 草稿。 */
export function mintPaperDraft(ticket: ResearchTicket, clock: () => Date = () => new Date()): PaperDraft {
  const title = deriveTitle(ticket.question, ticket.deliveryText ?? "");
  const abstract = (ticket.deliveryText ?? "").slice(0, 600).trim() || ticket.question;
  const followUps = extractFollowUps(ticket.deliveryText ?? "", 3);
  const sections = [
    `# ${title}`,
    "",
    `> Autoresearch paper draft · ticket \`${ticket.id}\` · ${nowIso(clock)}`,
    "",
    "## Abstract",
    "",
    abstract,
    "",
    "## Research Question",
    "",
    ticket.question,
    "",
    "## Frozen Evidence",
    "",
    ...(ticket.evidence.length === 0
      ? ["_(no frozen evidence)_"]
      : ticket.evidence.map(
          (e) =>
            `- **${e.evidenceId}** [${e.source}] ${e.title}\n  - locator: \`${e.locator}\`${e.url ? ` (${e.url})` : ""}\n  - ${e.summary.slice(0, 400)}`,
        )),
    "",
    "## Worker Findings",
    "",
    ...ticket.assignments
      .filter((a) => a.role !== "critic")
      .map((a) => {
        const summary = a.report?.summary?.slice(0, 3000) ?? (a.error ? `(failed: ${a.error})` : "(no report)");
        return `### ${a.role}\n\n${summary}`;
      }),
    "",
    "## Independent Critique & Limitations",
    "",
    ...(ticket.critiques.length === 0
      ? ["_(none)_"]
      : ticket.critiques.map((c) => {
          const gapLines = c.gaps.length > 0 ? `\n  - gaps: ${c.gaps.join("; ")}` : "";
          return `- **${c.verdict}**: ${c.rationale.slice(0, 800)}${gapLines}`;
        })),
    "",
    "## Host Decision",
    "",
    ticket.decisions.map((d) => `- \`${d.outcome}\`: ${d.reason}`).join("\n") || "_(none)_",
    ...(followUps.length > 0 ? ["", "## Proposed Follow-ups", "", ...followUps.map((q) => `- ${q}`)] : []),
  ];
  return {
    id: newId("paper"),
    ticketId: ticket.id,
    title,
    abstract,
    bodyMarkdown: sections.join("\n"),
    evidenceIds: ticket.evidence.map((e) => e.evidenceId),
    createdAt: nowIso(clock),
  };
}

function deriveTitle(question: string, delivery: string): string {
  const heading = delivery.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading.slice(0, 160);
  const q = question.trim().replace(/\s+/g, " ");
  return q.length > 100 ? `${q.slice(0, 97)}...` : q || "Untitled draft";
}

/** 从交付文本提取 follow-up 问题（支持 Follow-ups 区块与带 ? 列表行）。 */
export function extractFollowUps(deliveryText: string, limit = 2): string[] {
  const out: string[] = [];
  let inFollowSection = false;
  for (const line of deliveryText.split(/\n+/)) {
    const trimmed = line.trim();
    if (/^#{1,6}\s*follow[- ]?ups?/i.test(trimmed) || /^follow[- ]?ups?\s*:/i.test(trimmed)) {
      inFollowSection = true;
    } else if (/^#{1,6}\s+/.test(trimmed)) {
      inFollowSection = false;
    }
    const m =
      trimmed.match(/^(?:[-*•]|\d+[.)])\s*(?:follow[- ]?ups?:?\s*)?(.+\?)\s*$/i) ??
      trimmed.match(/^follow[- ]?ups?:?\s*(.+\?)\s*$/i) ??
      (inFollowSection ? trimmed.match(/^[-*•]?\s*(.+\?)\s*$/) : null);
    if (m?.[1]) {
      const q = m[1].trim();
      if (q.length >= 12 && !out.includes(q)) out.push(q);
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}
