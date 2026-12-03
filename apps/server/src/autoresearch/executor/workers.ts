import { type LanguageModel, Output, ToolLoopAgent, generateText, isStepCount } from "ai";
import { z } from "zod";

import { groundedDrafts, nowIso } from "../domain.ts";
import type { WorkerExecutor } from "../engine/ports.ts";
import {
  CRITIC_INSTRUCTIONS,
  LITERATURE_INSTRUCTIONS,
  WEB_INSTRUCTIONS,
} from "../../../agent/lib/research-instructions.ts";
import { documentResearch, type ResearchDocument } from "../tools/documents.ts";
import { createLiteratureTools } from "../tools/literature.ts";
import { createWebTools } from "../tools/web.ts";
import type { AutoresearchRuntime } from "../types.ts";

const critiqueSchema = z.object({
  verdict: z.enum(["supports", "contradicts", "insufficient"]),
  rationale: z.string().min(1),
  gaps: z.array(z.string()).default([]),
});

export function createWorkerExecutor(
  model: LanguageModel,
  documents: readonly ResearchDocument[] = [],
): WorkerExecutor {
  return async (input) => {
    const { assignment, session, abortSignal, ticket } = input;
    const promptForRetrieval = assignment.gaps?.length
      ? [
          ticket.question,
          "Follow up on these specific evidence gaps from the independent review:",
          ...assignment.gaps,
          "Already collected sources (use these to find the missing material or seek independent sources):",
          ...ticket.evidence
            .slice(-24)
            .map((hit) => `[${hit.evidenceId}] ${hit.locator}: ${hit.summary.slice(0, 400)}`),
          "Return an updated answer to the original question, incorporating prior evidence that still holds.",
        ].join("\n")
      : ticket.question;
    session.events.push({
      type: "user/message",
      text: [
        `Research question: ${promptForRetrieval}`,
        `Assignment role: ${assignment.role}`,
        "Complete your specialized work. Cite only tool-returned evidence ids.",
      ].join("\n"),
      at: nowIso(),
    });

    if (assignment.role === "critic") {
      const charsPerSource = Math.max(400, Math.min(3000, Math.floor(24000 / Math.max(1, ticket.evidence.length))));
      const evidenceBlock =
        ticket.evidence.length === 0
          ? "(no frozen evidence)"
          : ticket.evidence
              .map(
                (e) =>
                  `- ${e.evidenceId} [${e.source}] ${e.locator}: ${e.title}\n  ${e.summary.slice(0, charsPerSource)}`,
              )
              .join("\n");
      const proposedDraft =
        groundedDrafts(ticket, assignment.round ?? 1)
          .map((report) => "### " + report.role + "\n" + report.summary)
          .join("\n\n") || "(no worker drafts yet)";
      const prompt = [
        "Frozen evidence (authoritative; do not invent more):",
        evidenceBlock,
        "",
        "Proposed worker drafts to critique (do not trust; verify against evidence):",
        proposedDraft,
        "Unresolved points from the preceding review:",
        ...(assignment.gaps ?? []),
        "",
        `Original research question: ${ticket.question}`,
        "",
        "If insufficient, name concrete missing sources, comparisons or measurements the next retrieval can seek. Write rationale and gaps in the language of the research question.",
        "Return structured output only: verdict ∈ supports|contradicts|insufficient, rationale, gaps[].",
      ].join("\n");
      const result = await generateText({
        model,
        system: CRITIC_INSTRUCTIONS,
        prompt,
        output: Output.object({ schema: critiqueSchema }),
        abortSignal,
      });
      const critique = result.output;
      return { summary: `verdict=${critique.verdict}\n${critique.rationale}`, evidence: [], critique };
    }

    const runtime: AutoresearchRuntime = { evidence: [] };
    if ((assignment.round ?? 1) > 1) runtime.evidencePrefix = "r" + assignment.round + "_";
    const { instructions, tools } = documents.length
      ? documentResearch(documents, runtime)
      : assignment.role === "literature"
        ? { instructions: LITERATURE_INSTRUCTIONS, tools: createLiteratureTools(runtime) }
        : {
            instructions: WEB_INSTRUCTIONS,
            tools: { ...createWebTools(runtime, input.webFetcher), ...input.bindMcpTools?.(runtime) },
          };
    const agent = new ToolLoopAgent({
      model,
      instructions,
      tools,
      stopWhen: isStepCount(8),
      onToolExecutionStart: ({ toolCall }) => {
        const { toolCallId: callId, toolName: name } = toolCall;
        const args = toolCall.input as Record<string, unknown> | undefined;
        // Only persist public retrieval fields. Plugin payloads can contain private material.
        const input = Object.fromEntries(
          ["url", "query"]
            .filter(
              (key) =>
                ["web_fetch", "web_record_finding", "arxiv_search", "crossref_search"].includes(name) &&
                typeof args?.[key] === "string",
            )
            .map((key) => [key, String(args?.[key]).slice(0, 1024)]),
        );
        if (name === "read_document_page") {
          for (const key of ["document", "page", "offset"]) {
            if (typeof args?.[key] === "number") input[key] = String(args[key]);
          }
        }
        session.events.push({ type: "tool/call", callId, name, input, at: nowIso() });
      },
      onToolExecutionEnd: ({ toolCall, toolOutput }) => {
        const result = toolOutput.type === "tool-result" ? toolOutput.output : null;
        const summary =
          result && typeof result === "object"
            ? Object.fromEntries(
                Object.entries(result).filter(
                  ([key, value]) =>
                    ["ok", "status", "evidence_id"].includes(key) &&
                    ["string", "number", "boolean"].includes(typeof value),
                ),
              )
            : {};
        session.events.push({
          type: "tool/result",
          callId: toolCall.toolCallId,
          name: toolCall.toolName,
          output: { type: toolOutput.type, ...summary },
          at: nowIso(),
        });
      },
    });
    const result = await agent.generate({
      prompt: promptForRetrieval,
      abortSignal,
    });
    return { summary: result.text, evidence: runtime.evidence, critique: null };
  };
}
