import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { z } from "zod";

import { providerConfigStatus } from "../seams/providers.ts";

import { researchResponse, type AutoresearchChatDeps } from "../autoresearch/chat.ts";
import { sendEveTurn, scopeSchema, type ChatHistory } from "../autoresearch/eve-client.ts";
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

export async function handleChat(request: Request, body: unknown, deps: AutoresearchChatDeps): Promise<Response> {
  const { runtime } = deps;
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
    const mode = runtime === "live" && providerConfigStatus().credential !== "absent" ? "live" : "deterministic";
    try {
      const result = await sendEveTurn(JSON.stringify(choices), { mode, intent: "scope", signal: request.signal });
      const options = [...new Set(scopeSchema.parse(result.data).options)];
      if (options.length >= 2) return requestResearchChoice({ topic: choices.topic, options });
    } catch {
      request.signal.throwIfAborted();
    }
    return requestResearchChoice(choices);
  }
  if (runtime === "live" && providerConfigStatus().credential === "absent") {
    return new Response("请先在设置中连接模型，再重试。", { status: 503 });
  }
  if (research) return researchResponse(request, deps, research.question, docs);

  const history: ChatHistory = messages
    .slice(0, -1)
    .filter((m) => m.content.trim())
    .map((m) => ({ role: m.role, text: m.content }));
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      onError: () => "Eve 暂时无法回复，请检查服务与模型设置后重试。",
      async execute({ writer }) {
        writer.write({ type: "start" });
        writer.write({ type: "text-start", id: "reply" });
        const textParts = new Set<string>();
        let hasText = false;
        const result = await sendEveTurn(last.content, {
          mode: runtime,
          intent: "chat",
          history,
          signal: request.signal,
          onEvent(event) {
            if (event.type !== "content.delta") return;
            if (event.data.kind === "text") textParts.add(event.data.partId);
            if (textParts.has(event.data.partId) && event.data.delta) {
              hasText = true;
              writer.write({ type: "text-delta", id: "reply", delta: event.data.delta });
            }
          },
        });
        if (!hasText && result.reply) writer.write({ type: "text-delta", id: "reply", delta: result.reply });
        writer.write({ type: "text-end", id: "reply" });
      },
    }),
  });
}
