import { Output, ToolLoopAgent, generateText, isStepCount } from "ai";
import { z } from "zod";

import { groundedDrafts, nowIso, type WorkerReport } from "../domain.ts";
import type { ExecutorLaunchInput, WorkerExecutor } from "../engine/ports.ts";
import { CRITIC_INSTRUCTIONS, LITERATURE_INSTRUCTIONS, WEB_INSTRUCTIONS } from "../prompts.ts";
import { bindResearchPlugins, defaultResearchPlugins, type ResearchToolPlugin } from "../tools/plugins.ts";
import type { AutoresearchRuntime, CritiqueResult } from "../types.ts";

const critiqueSchema = z.object({
  verdict: z.enum(["supports", "contradicts", "insufficient"]),
  rationale: z.string().min(1),
  gaps: z.array(z.string()).default([]),
});

function emptyRuntime(): AutoresearchRuntime {
  return { evidence: [], critiques: [], webFetches: [] };
}

/** WorkerExecutor：每个 Assignment 独占 Session + 工具面（形制学 superagent DshExecutor）。 */
export function createWorkerExecutor(plugins: readonly ResearchToolPlugin[] = defaultResearchPlugins): WorkerExecutor {
  return {
    async run(input: ExecutorLaunchInput): Promise<WorkerReport> {
      const { assignment, session, model, abortSignal, ticket } = input;
      const turnId = `turn_${assignment.id}`;
      const atStart = nowIso();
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
      session.append({ type: "turn/start", turnId, at: atStart });
      session.append({
        type: "user/message",
        text: [
          `Research question: ${promptForRetrieval}`,
          `Assignment role: ${assignment.role}`,
          "Complete your specialized work. Cite only tool-returned evidence ids.",
        ].join("\n"),
        at: atStart,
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
        const critique: CritiqueResult = {
          verdict: result.output.verdict,
          rationale: result.output.rationale,
          gaps: result.output.gaps ?? [],
        };
        const summary = `verdict=${critique.verdict}\n${critique.rationale}`;
        session.append({ type: "assistant/message", text: summary, at: nowIso() });
        session.append({
          type: "worker/report",
          role: "critic",
          summary,
          evidence: [],
          critique,
          at: nowIso(),
        });
        session.append({ type: "turn/end", turnId, at: nowIso() });
        return {
          assignmentId: assignment.id,
          role: "critic",
          summary,
          evidence: [],
          critique,
          at: nowIso(),
        };
      }

      const runtime = emptyRuntime();
      if ((assignment.round ?? 1) > 1) runtime.evidencePrefix = "r" + assignment.round + "_";
      const tools = bindResearchPlugins(plugins, runtime, input);
      const roleInstructions = plugins
        .filter((p) => p.role === assignment.role)
        .map((p) => p.instructions)
        .filter(Boolean);
      const instructions = roleInstructions.length
        ? roleInstructions.join("\n")
        : assignment.role === "literature"
          ? LITERATURE_INSTRUCTIONS
          : WEB_INSTRUCTIONS;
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
          session.append({ type: "tool/call", callId, name, input, at: nowIso() });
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
          session.append({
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
      session.append({ type: "assistant/message", text: result.text, at: nowIso() });
      session.append({
        type: "worker/report",
        role: assignment.role,
        summary: result.text,
        evidence: [...runtime.evidence],
        critique: null,
        at: nowIso(),
      });
      session.append({ type: "turn/end", turnId, at: nowIso() });
      return {
        assignmentId: assignment.id,
        role: assignment.role,
        summary: result.text,
        evidence: [...runtime.evidence],
        critique: null,
        at: nowIso(),
      };
    },
  };
}
