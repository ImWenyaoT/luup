import { runs } from "eve/events";
import { defineDynamic, type DynamicModelContext } from "eve/models";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { configureProviderStore, createLanguageModel } from "../../src/seams/providers.ts";

type Model = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Input = Parameters<Model["doGenerate"]>[0];
type Generation = Awaited<ReturnType<Model["doGenerate"]>>;
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

// The offline provider participates in Eve's normal turns, tool execution and child sessions.
export function previewModel(intent: string | readonly string[] | undefined, child: boolean): Model {
  function generate({ prompt, tools }: Input): Generation {
    const users = prompt.filter((m) => m.role === "user");
    const last =
      users
        .at(-1)
        ?.content.map((part) => (part.type === "text" ? part.text : ""))
        .join("") ?? "";
    const hasTool = (name: string) => tools?.some((t) => t.name === name);
    let call: { name: string; input: unknown } | undefined;
    if (hasTool("eve__reply")) {
      if (intent === "scope" && !child) {
        call = { name: "eve__reply", input: { options: JSON.parse(last).options } };
      } else {
        call = {
          name: "eve__reply",
          input: { verdict: "insufficient", rationale: "本地预览没有外部证据。", gaps: [] },
        };
      }
    } else if (
      !child &&
      (!intent || intent === "research") &&
      hasTool("research") &&
      !prompt.some((m) => m.role === "tool")
    ) {
      call = { name: "research", input: { question: last } };
    }
    const text = child
      ? "预览未执行外部检索。"
      : intent === "research"
        ? "本地预览研究已完成。"
        : `本地预览已收到第 ${users.length} 条消息。实时模式会把这段对话交给配置的模型回答。`;
    return {
      content: call
        ? [
            {
              type: "tool-call",
              toolCallId: crypto.randomUUID(),
              toolName: call.name,
              input: JSON.stringify(call.input),
            },
          ]
        : [{ type: "text", text }],
      finishReason: { unified: call ? "tool-calls" : "stop", raw: undefined },
      usage,
      warnings: [],
    };
  }
  return {
    specificationVersion: "v4",
    provider: "luup",
    modelId: "offline-preview",
    supportedUrls: {},
    doGenerate: async (input) => generate(input),
    async doStream(input) {
      const result = generate(input);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of result.content) {
              if (part.type === "text") {
                controller.enqueue({ type: "text-start", id: "preview" });
                controller.enqueue({ type: "text-delta", id: "preview", delta: part.text });
                controller.enqueue({ type: "text-end", id: "preview" });
              } else if (part.type === "tool-call") controller.enqueue(part);
            }
            controller.enqueue({ type: "finish", usage, finishReason: result.finishReason });
            controller.close();
          },
        }),
      };
    },
  };
}

function selectModel(ctx: DynamicModelContext) {
  const attributes = ctx.session.auth.current?.attributes;
  const child = Boolean(ctx.session.parent);
  if (
    attributes?.luupMode === "deterministic" ||
    (!attributes?.luupMode && process.env.LUUP_RUNTIME === "deterministic")
  ) {
    return { model: previewModel(attributes?.luupIntent, child), modelContextWindowTokens: 128_000 };
  }
  configureProviderStore({});
  const provider = createLanguageModel();
  const model =
    !child && attributes?.luupIntent === "research"
      ? wrapLanguageModel({
          model: provider,
          middleware: {
            transformParams: async ({ params }) =>
              params.prompt.some((m) => m.role === "tool")
                ? params
                : { ...params, toolChoice: { type: "tool", toolName: "research" } },
          },
        })
      : provider;
  const configuredWindow = process.env.LUUP_MODEL_CONTEXT_WINDOW?.trim();
  if (!configuredWindow) return model;
  const tokens = Number(configuredWindow);
  if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new Error("LUUP_MODEL_CONTEXT_WINDOW 需要正整数。");
  return { model, modelContextWindowTokens: tokens };
}

export const luupModel = defineDynamic(selectModel);
export const retrievalModel = defineDynamic((ctx) => {
  const completed = ctx.turn && runs(ctx.view, { turnId: ctx.turn.id }).filter((run) => run.outcome === "completed");
  if (completed && completed.length >= 8) throw new Error("检索已达到八次模型调用上限。");
  return selectModel(ctx);
});
