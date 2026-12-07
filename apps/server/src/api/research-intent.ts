import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { z } from "zod";

const choicesSchema = z.object({ topic: z.string().max(2000), options: z.array(z.string().max(400)).max(4) });
type Choices = z.infer<typeof choicesSchema>;
type Message = { role: string; parts: { type: string; text?: string; data?: unknown }[] };

const requestPrefix =
  /^(?:请\s*)?(?:(?:你能不能|你能|能否|能不能|可以|麻烦你?|帮我|帮忙|给我|替我|请你|你来|我们来|我想让你|我想|做个|做一下)\s*)*(?:深入|详细|系统地?)?\s*(?:研究(?!生|者|所|院|员|表明|显示|发现)|调研|查证|核实|调查)(?:一下|下|看看)?\s*[：:,，]?\s*/u;
const englishPrefix = /^(?:please\s+)?(?:research|investigate|look into)\b[\s:,-]*/i;
const referent = /^(?:这个(?:问题|话题|说法)?|这一点|上面(?:的内容|的问题)?|它|一下|吧)?[。？?!！\s]*$/u;
export const messageText = (message: Message) =>
  message.parts
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("");

export function researchIntent(
  messages: Message[],
  hasDocuments = false,
): { question: string } | { choices: Choices } | null {
  const last = messages.at(-1);
  if (!last || last.role !== "user") return null;
  const text = messageText(last).trim();
  const previous = messages.at(-2);
  const pending = choicesSchema.safeParse(
    previous?.role === "assistant" ? previous.parts.find((p) => p.type === "data-research-choices")?.data : undefined,
  );
  const match = text.match(requestPrefix) ?? text.match(englishPrefix);
  if (pending.success && /^(?:算了|取消|先不研究|不用了|换个话题)/u.test(text)) return null;
  if (pending.success && !match) {
    const { topic, options } = pending.data;
    const index = /^(?:选|第)?([1-4一二三四])(?:个|项)?[。！!]?$/u.exec(text)?.[1];
    const ordinal = index && ("一二三四".includes(index) ? "一二三四".indexOf(index) + 1 : Number(index));
    const focus = ordinal ? options[ordinal - 1] : text;
    if (!focus) return { choices: pending.data };
    return { question: topic ? topic + "\n研究角度：" + focus : focus };
  }
  if (!match) return hasDocuments ? { question: text } : null;
  let topic = text.slice(match[0].length).trim();
  if (referent.test(topic)) {
    topic = "";
    for (let i = messages.length - 2; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role !== "user") continue;
      const previousText = messageText(message).trim();
      if (previousText) {
        topic = previousText.slice(0, 2000);
        break;
      }
    }
  } else if (topic.length > 18 || /[？?]|是否|能否|为什么|哪些|如何|比较|区别|多少|需要|能不能/u.test(topic)) {
    return { question: topic };
  }
  return {
    choices: {
      topic: topic.slice(0, 2000),
      options: topic
        ? ["核实核心说法和原始出处", "比较现有方法和适用条件", "找出证据最薄弱的地方"]
        : ["Zero-DCE 训练需要成对的参考图像吗？", "JPEG 和 PNG 各适合保存什么图像？"],
    },
  };
}

export function requestResearchChoice(choices: Choices): Response {
  const prompt = choices.topic
    ? "关于「" + choices.topic + "」，你最想先弄清哪一点？可以选一个角度，也可以直接写具体问题。"
    : "你想查什么？可以选个问题试试，也可以直接告诉我你自己的题目。";
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute({ writer }) {
        writer.write({ type: "start" });
        writer.write({ type: "text-start", id: "scope" });
        writer.write({ type: "text-delta", id: "scope", delta: prompt });
        writer.write({ type: "text-end", id: "scope" });
        writer.write({ type: "data-research-choices", data: choices });
      },
    }),
  });
}
