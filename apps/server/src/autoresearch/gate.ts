import type { ResearchTicket } from "./domain.ts";
import type { AutoresearchGate } from "./types.ts";

/** 森林硬闸：无证据或 critique 否决则 fail-closed。 */
export function evaluateAutoresearchGate({
  evidence,
  critiques,
}: Pick<ResearchTicket, "evidence" | "critiques">): AutoresearchGate {
  const critique = critiques.at(-1) ?? null;
  let reason = "verified";
  if (!evidence.length) reason = "no_evidence";
  else if (!critique) reason = "missing_critique";
  else if (critique.verdict !== "supports") reason = `critique_${critique.verdict}`;
  return { ok: reason === "verified", reason, critique, evidenceCount: evidence.length };
}

/** 宿主拥有的交付文本：gate 不过则不交出 coordinator draft。 */
export function formatGateDelivery(gate: AutoresearchGate, draftText: string): string {
  if (gate.ok) {
    return [
      draftText.trim(),
      "",
      "---",
      `[host-gate] verified · evidence=${gate.evidenceCount} · verdict=${gate.critique?.verdict ?? "n/a"}`,
    ].join("\n");
  }
  return [
    "[host-gate] FAIL-CLOSED",
    `reason: ${gate.reason}`,
    `evidence_count: ${gate.evidenceCount}`,
    gate.critique ? `critique: ${gate.critique.verdict}` : "critique: (missing)",
    gate.critique?.rationale ? `rationale: ${gate.critique.rationale.slice(0, 800)}` : null,
    gate.critique?.gaps?.length ? `gaps: ${gate.critique.gaps.join("; ")}` : null,
    "",
    "Coordinator draft was not delivered. Forest hard gate rejected merge.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}
