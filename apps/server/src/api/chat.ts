import { createUIMessageStream, createUIMessageStreamResponse, streamText } from "ai";
import { z } from "zod";

import { createLanguageModel, providerConfigStatus } from "../seams/providers.ts";

import { handleAutoresearchChat, type AutoresearchChatDeps } from "../autoresearch/chat.ts";
import { researchIntent, requestResearchChoice } from "./research-intent.ts";

import { documentsSchema } from "../autoresearch/tools/documents.ts";

const chatBody = z.object({
  documents: documentsSchema.optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        parts: z.array(z.object({ type: z.string(), text: z.string().optional(), data: z.unknown().optional() })),
      }),
    )
    .min(1),
});

export function handleChat(
  request: Request,
  body: unknown,
  runtime: "live" | "deterministic",
  deps: AutoresearchChatDeps = {},
): Response | Promise<Response> {
  const parsed = chatBody.safeParse(body);
  if (!parsed.success) return new Response("消息格式无效。", { status: 422 });
  const messages = parsed.data.messages.map(({ role, parts }) => ({
    role,
    content: parts
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join(""),
  }));
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.content.trim()) return new Response("请输入消息。", { status: 422 });

  const docs = parsed.data.documents ?? [];
  const research = researchIntent(parsed.data.messages) ?? (docs.length ? { question: last.content } : null);
  if (research && "choices" in research) {
    const choices =
      docs.length && !research.choices.topic
        ? {
            topic: docs.map((doc) => doc.name).join("、"),
            options: ["梳理论文的研究问题与方法", "核查数据集和实验设置", "找出主要限制和未验证的结论"],
          }
        : research.choices;
    const model =
      choices.topic && runtime === "live" && providerConfigStatus().credential !== "absent"
        ? createLanguageModel()
        : undefined;
    return requestResearchChoice(choices, model, request.signal);
  }
  if (research) {
    return handleAutoresearchChat(
      request,
      { ...deps, runtime },
      {
        messages: [{ role: "user", parts: [{ type: "text", text: research.question }] }],
      },
      true,
      docs,
    );
  }

  if (runtime === "deterministic") {
    const turns = messages.filter((message) => message.role === "user").length;
    const stream = createUIMessageStream({
      execute({ writer }) {
        writer.write({ type: "start" });
        writer.write({ type: "text-start", id: "preview" });
        writer.write({
          type: "text-delta",
          id: "preview",
          delta: `本地预览已收到第 ${turns} 条消息。实时模式会把这段对话交给配置的模型回答。`,
        });
        writer.write({ type: "text-end", id: "preview" });
      },
    });
    return createUIMessageStreamResponse({ stream });
  }

  if (providerConfigStatus().credential === "absent") {
    return new Response("请先在设置中连接模型，再重试。", { status: 503 });
  }
  return streamText({ model: createLanguageModel(), messages, abortSignal: request.signal }).toUIMessageStreamResponse({
    sendReasoning: false,
    onError: () => "模型暂时无法回复，请检查模型设置后重试。",
  });
}
