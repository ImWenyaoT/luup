import { expect, test, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { handleChat } from "../src/api/chat.ts";
import * as providers from "../src/seams/providers.ts";

test("普通聊天按顺序向模型传递之前的问答和当前追问", async () => {
  const model = new MockLanguageModelV4({
    doStream: {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "reply" });
          controller.enqueue({ type: "text-delta", id: "reply", delta: "你好" });
          controller.enqueue({ type: "text-end", id: "reply" });
          controller.close();
        },
      }),
    },
  });
  vi.spyOn(providers, "providerConfigStatus").mockReturnValue({
    ...providers.providerConfigStatus(),
    credential: "environment",
  });
  vi.spyOn(providers, "createLanguageModel").mockReturnValue(model);
  try {
    const messages = [
      { role: "user", parts: [{ type: "text", text: "我叫小周" }] },
      { role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "你好，小周" }] },
      { role: "user", parts: [{ type: "text", text: "我叫什么？" }] },
    ];
    const res = await handleChat(new Request("http://localhost/api/chat"), { messages }, "live");
    expect(await res.text()).toContain("你好");
    expect(model.doStreamCalls[0]?.prompt).toMatchObject([
      { role: "user", content: [{ type: "text", text: "我叫小周" }] },
      { role: "assistant", content: [{ type: "text", text: "你好，小周" }] },
      { role: "user", content: [{ type: "text", text: "我叫什么？" }] },
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});

test("不明确的研究先选范围，选择、自由输入与普通消息分别路由", async () => {
  const request = new Request("http://localhost/api/chat");
  const user = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });
  const choices = { topic: "低光增强", options: ["比较现有方法和适用条件"] };
  const previous = { role: "assistant", parts: [{ type: "data-research-choices", data: choices }] };
  const { researchIntent } = await import("../src/api/research-intent.ts");
  const scope = await handleChat(request, { messages: [user("帮我研究一下")] }, "deterministic");
  expect(await scope.text()).toContain("data-research-choices");
  expect(researchIntent([user("聊聊低光增强"), user("帮我研究一下")])).toMatchObject({
    choices: { topic: "聊聊低光增强" },
  });
  expect(researchIntent([previous, user(choices.options[0]!)])).toEqual({
    question: "低光增强\n研究角度：比较现有方法和适用条件",
  });
  expect(researchIntent([previous, user("只看训练数据")])).toEqual({ question: "低光增强\n研究角度：只看训练数据" });
  expect(researchIntent([previous, user("第一个")])).toEqual(researchIntent([previous, user(choices.options[0]!)]));
  expect(researchIntent([user("研究生怎么写周报？")])).toBeNull();
  expect(researchIntent([user("请帮我核实 Zero-DCE 是否需要成对数据？")])).toEqual({
    question: "Zero-DCE 是否需要成对数据？",
  });
});

test("已附资料时，模糊请求给出本次文件的研究角度", async () => {
  const { extractDocument } = await import("../src/api/documents.ts");
  const extracted = await extractDocument({ file: new File(["方法\f实验"], "自己的笔记.md") });
  const doc = await extracted.json();
  expect(doc.pages).toEqual(["方法", "实验"]);
  const scope = await handleChat(
    new Request("http://localhost/api/chat"),
    {
      documents: [doc],
      messages: [{ role: "user", parts: [{ type: "text", text: "帮我研究一下" }] }],
    },
    "deterministic",
  );
  const body = await scope.text();
  expect(body).toContain("自己的笔记.md");
  expect(body).not.toContain("Zero-DCE");
});
