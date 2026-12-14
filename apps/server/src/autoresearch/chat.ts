import { createUIMessageStream, createUIMessageStreamResponse } from "ai";

import { z } from "zod";

import { providerConfigStatus } from "../seams/providers.ts";
import type { ResearchDocument } from "./tools/documents.ts";
import type { ResearchTicket } from "./domain.ts";
import { runEveResearch, type RuntimeMode } from "./eve-client.ts";
import type { AutoresearchStore } from "./store/sqlite.ts";

export type AutoresearchChatDeps = { store: AutoresearchStore; runtime: RuntimeMode };

const MAX_LEGACY_MESSAGES = 100;
const MAX_LEGACY_PARTS = 32;
const MAX_LEGACY_TEXT_CHARS = 32_000;
const MAX_QUESTION_CHARS = 32_000;

const legacyMessages = z
  .array(
    z.object({
      role: z.string().max(32),
      parts: z
        .array(z.object({ type: z.string().max(64), text: z.string().max(MAX_LEGACY_TEXT_CHARS).optional() }))
        .max(MAX_LEGACY_PARTS)
        .optional(),
    }),
  )
  .max(MAX_LEGACY_MESSAGES);

function conversationDelivery(ticket: ResearchTicket, runtime: "live" | "deterministic"): string {
  if (runtime === "deterministic") return "本地预览已通过 Eve 运行检索和独立审查，本次没有获取外部证据。";
  const critique = ticket.critiques.at(-1);
  const answer =
    ticket.status === "verified"
      ? ticket.deliveryText?.replace(/\n+---\n\[host-gate\] verified[^\n]*$/, "")
      : [
          "目前的证据还不足以交付结论。",
          critique?.rationale,
          critique?.gaps.length ? "你也可以选择下面的缺口，单独深入研究。" : "",
        ]
          .filter(Boolean)
          .join("\n\n");
  const sources = ticket.evidence.map((hit) => {
    const source = hit.url ? URL.parse(hit.url) : null;
    const url = source?.protocol === "http:" || source?.protocol === "https:" ? source.href : "";
    return "- " + hit.evidenceId + " · " + hit.title + (url ? " <" + url.replace(/>/g, "%3E") + ">" : "");
  });
  return [answer, sources.length ? "本次取得的来源\n\n" + sources.join("\n") : ""].filter(Boolean).join("\n\n");
}

/** 处理 AI SDK UI chat：问题进 Eve，实时推流进度 + 交付文本。 */
export async function handleAutoresearchChat(
  request: Request,
  deps: AutoresearchChatDeps,
  /** Elysia 已解析的 body；传入可避免 Request 流被二次消费。 */
  preParsedBody?: unknown,
): Promise<Response> {
  const runtime = deps.runtime;
  if (runtime === "live" && providerConfigStatus().credential === "absent") {
    return Response.json(
      {
        error: "missing_model_credentials",
        detail: "Configure OPENAI_API_KEY / DEEPSEEK_API_KEY / LUUP_API_KEY or PUT /api/config.",
      },
      { status: 503 },
    );
  }

  let body: unknown = preParsedBody;
  if (body === undefined) {
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid_json" }, { status: 400 });
    }
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) {
    return Response.json({ error: "messages_required" }, { status: 422 });
  }

  const parsed = legacyMessages.safeParse(messages);
  if (!parsed.success) return Response.json({ error: "invalid_messages" }, { status: 422 });
  // The compatibility route accepts a trailing non-user message and uses the last nonempty question.
  const question = parsed.data
    .findLast(
      (message) => message.role === "user" && message.parts?.some((part) => part.type === "text" && part.text?.trim()),
    )
    ?.parts?.filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  if (!question) {
    return Response.json({ error: "empty_question" }, { status: 422 });
  }
  if (question.length > MAX_QUESTION_CHARS) {
    return Response.json({ error: "question_too_long" }, { status: 422 });
  }

  return researchResponse(request, deps, question);
}

export function researchResponse(
  request: Request,
  deps: AutoresearchChatDeps,
  question: string,
  documents?: ResearchDocument[],
): Response {
  const { runtime } = deps;
  const conversational = documents !== undefined;
  const stream = createUIMessageStream({
    onError: (err) => (err instanceof Error ? err.message : "An error occurred."),
    execute: async ({ writer }) => {
      const reasoningId = "engine-progress";
      writer.write({ type: "start" });
      writer.write({ type: "reasoning-start", id: reasoningId });
      try {
        const { deliveryText, ticket } = await runEveResearch(question, {
          store: deps.store,
          runtime,
          documents,
          abortSignal: request.signal,
          onProgress(delta) {
            writer.write({ type: "reasoning-delta", id: reasoningId, delta });
          },
        });
        writer.write({ type: "reasoning-end", id: reasoningId });
        const textId = "engine-gated-delivery";
        writer.write({ type: "text-start", id: textId });
        writer.write({
          type: "text-delta",
          id: textId,
          delta: conversational ? conversationDelivery(ticket, runtime) : deliveryText,
        });
        writer.write({ type: "text-end", id: textId });
        const gaps = ticket.critiques
          .at(-1)
          ?.gaps.filter((gap) => gap.trim())
          .slice(0, 3);
        if (conversational && ticket.status === "rejected" && gaps?.length) {
          writer.write({
            type: "data-research-choices",
            data: { topic: ticket.question.slice(0, 2000), options: gaps.map((gap) => gap.slice(0, 400)) },
          });
        }
        writer.setOutcome({
          status: ticket.status === "verified" ? "completed" : "failed",
        });
      } catch (error) {
        writer.write({ type: "reasoning-end", id: reasoningId });
        if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          writer.setOutcome({ status: "aborted" });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const textId = "engine-error";
        const delivery = [
          "[host-gate] FAIL-CLOSED",
          `reason: engine_error`,
          `detail: ${message.slice(0, 500)}`,
          "",
          "研究流程未产生通过审查的交付。",
        ].join("\n");
        writer.write({ type: "text-start", id: textId });
        writer.write({ type: "text-delta", id: textId, delta: delivery });
        writer.write({ type: "text-end", id: textId });
        writer.setOutcome({ status: "failed" });
      }
    },
  });

  return createUIMessageStreamResponse({ stream });
}
