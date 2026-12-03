import { createUIMessageStream, createUIMessageStreamResponse, type LanguageModel, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { createLanguageModel, providerConfigStatus } from "../seams/providers.ts";
import { documentPlugin, type ResearchDocument } from "./tools/documents.ts";
import type { ResearchTicket } from "./domain.ts";
import type { EngineEmit, ResearchRepositories } from "./engine/ports.ts";
import { createDeterministicWorkerExecutor } from "./executor/deterministic.ts";
import { createResearchRuntime } from "./runtime.ts";
import type { RunResearchResult } from "./engine/engine.ts";
import type { WebFetcher } from "./tools/web.ts";

const DET_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

/** deterministic 路径不碰真实模型；端口仍要一个 LanguageModel 占位。 */
function stubDeterministicModel(): LanguageModel {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: "[deterministic stub]" }],
      finishReason: { unified: "stop", raw: undefined },
      usage: DET_USAGE,
      warnings: [],
    },
  });
}

export type AutoresearchChatDeps = {
  /** 测试注入：跳过 live provider / 控制 Engine。 */
  createEngine?: (input: {
    model: LanguageModel;
    webFetcher?: WebFetcher;
    emit?: EngineEmit;
    repos?: ResearchRepositories;
  }) => {
    runResearch: (question: string, options?: { abortSignal?: AbortSignal }) => Promise<RunResearchResult>;
  };
  resolveModel?: typeof createLanguageModel;
  webFetcher?: WebFetcher;
  repos?: ResearchRepositories;
  runtime?: "live" | "deterministic";
};

function lastUserText(messages: UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== "user") continue;
    const parts = message.parts ?? [];
    const text = parts
      .filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof (p as { text?: unknown }).text === "string",
      )
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

function detailText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function formatEngineEvent(event: { type: string; ticketId: string; detail?: Record<string, unknown> }): string {
  const detail = event.detail ?? {};
  const roleLabel =
    ({ literature: "文献检索", web: "网页取证", critic: "独立审查" } as Record<string, string>)[
      detailText(detail.role)
    ] ?? "研究任务";
  switch (event.type) {
    case "ticket.created":
      return "开始研究。\n";
    case "assignment.started":
      return roleLabel + "开始。\n";
    case "assignment.ended": {
      const status = detail.status === "failed" ? "未完成" : "完成";
      const count = typeof detail.evidenceCount === "number" ? `（${detail.evidenceCount} 条来源）` : "";
      return roleLabel + status + count + "。\n";
    }
    case "research.followup":
      return `第 ${typeof detail.round === "number" ? detail.round : ""} 轮，按缺口补查：${Array.isArray(detail.gaps) ? detail.gaps.join("；") : ""}\n`;
    case "decision.recorded":
      return detail.outcome === "verified" ? "审查通过。\n" : "证据未通过审查。\n";
    default:
      return `• ${event.type}\n`;
  }
}

function conversationDelivery(ticket: ResearchTicket, runtime: "live" | "deterministic"): string {
  if (runtime === "deterministic") return "本地预览已完成。检索和审查使用模拟执行器，本次没有获取外部证据。";
  const critique = ticket.critiques.at(-1);
  const answer =
    ticket.status === "verified"
      ? ticket.deliveryText?.split("\n---\n[host-gate]")[0]
      : [
          "目前的证据还不足以交付结论。",
          critique?.rationale,
          critique?.gaps.length ? "你也可以选择下面的缺口，单独深入研究。" : "",
        ]
          .filter(Boolean)
          .join("\n\n");
  const sources = ticket.evidence.map((hit) => {
    const url = hit.url && /^https?:\/\//i.test(hit.url) ? hit.url : "";
    return "- " + hit.evidenceId + " · " + hit.title + (url ? " <" + encodeURI(url).replace(/>/g, "%3E") + ">" : "");
  });
  return [answer, sources.length ? "本次取得的来源\n\n" + sources.join("\n") : ""].filter(Boolean).join("\n\n");
}

/** 处理 AI SDK UI chat：问题进 ResearchEngine，实时推流进度 + 交付文本。 */
export async function handleAutoresearchChat(
  request: Request,
  deps: AutoresearchChatDeps = {},
  /** Elysia 已解析的 body；传入可避免 Request 流被二次消费。 */
  preParsedBody?: unknown,
  conversational = false,
  documents: ResearchDocument[] = [],
): Promise<Response> {
  const runtime = deps.runtime ?? (process.env.LUUP_RUNTIME === "deterministic" ? "deterministic" : "live");
  if (runtime === "live" && providerConfigStatus().credential === "absent") {
    if (conversational) return new Response("请先在设置中连接模型，再开始真实研究。", { status: 503 });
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

  const question = lastUserText(messages as UIMessage[]);
  if (!question) {
    return Response.json({ error: "empty_question" }, { status: 422 });
  }

  const resolveModel =
    deps.resolveModel ?? (runtime === "deterministic" ? stubDeterministicModel : createLanguageModel);
  const model = resolveModel();
  const buildEngine =
    deps.createEngine ??
    ((input: { model: LanguageModel; webFetcher?: WebFetcher; emit?: EngineEmit; repos?: ResearchRepositories }) =>
      createResearchRuntime({
        model: input.model,
        plugins: documents.length ? [documentPlugin(documents)] : undefined,
        webFetcher: input.webFetcher,
        emit: input.emit,
        repos: input.repos,
        executor: runtime === "deterministic" ? createDeterministicWorkerExecutor() : undefined,
      }));

  const stream = createUIMessageStream({
    onError: (err) => (err instanceof Error ? err.message : "An error occurred."),
    execute: async ({ writer }) => {
      const reasoningId = "engine-progress";
      writer.write({ type: "start" });
      writer.write({ type: "reasoning-start", id: reasoningId });
      const emit: EngineEmit = (event) => {
        writer.write({
          type: "reasoning-delta",
          id: reasoningId,
          delta: formatEngineEvent(event),
        });
      };
      const engine = buildEngine({
        model,
        webFetcher: deps.webFetcher,
        emit,
        repos: deps.repos,
      });

      try {
        const { deliveryText, ticket } = await engine.runResearch(question, {
          abortSignal: request.signal,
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
          "ResearchEngine aborted before Decision. Forest hard gate rejected merge.",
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
