import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import * as eve from "../src/autoresearch/eve-client.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import { handleChat } from "../src/api/chat.ts";
import * as providers from "../src/seams/providers.ts";

afterEach(() => vi.restoreAllMocks());
function deps(runtime: "live" | "deterministic") {
  const store = new AutoresearchStore(":memory:");
  onTestFinished(() => store.close());
  return { store, runtime };
}
function respond(reply: string, data?: { options: string[] }) {
  return {
    status: "completed" as const,
    outcome: "handled" as const,
    deliveryId: "delivery",
    sessionId: "session",
    sessionEnded: false,
    reply,
    data,
    interactions: [],
  };
}

test("普通聊天把历史和本轮问题分别交给 Eve", async () => {
  const send = vi.spyOn(eve, "sendEveTurn").mockResolvedValue(respond("你好"));
  vi.spyOn(providers, "providerConfigStatus").mockReturnValue({
    ...providers.providerConfigStatus(),
    credential: "environment",
  });
  try {
    const messages = [
      { role: "user", parts: [{ type: "text", text: "我叫小周" }] },
      { role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "你好，小周" }] },
      { role: "user", parts: [{ type: "text", text: "我叫什么？" }] },
    ];
    const res = await handleChat(new Request("http://localhost/api/chat"), { messages }, deps("live"));
    expect(await res.text()).toContain("你好");
    expect(send).toHaveBeenCalledWith(
      "我叫什么？",
      expect.objectContaining({
        mode: "live",
        intent: "chat",
        history: [
          { role: "user", text: "我叫小周" },
          { role: "assistant", text: "你好，小周" },
        ],
      }),
    );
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
  vi.spyOn(eve, "sendEveTurn").mockImplementation(async (message) => respond("", JSON.parse(message)));
  const scope = await handleChat(request, { messages: [user("帮我研究一下")] }, deps("deterministic"));
  expect(await scope.text()).toContain("data-research-choices");
  expect(researchIntent([user("聊聊低光增强"), user("帮我研究一下")])).toMatchObject({
    choices: { topic: "聊聊低光增强" },
  });
  expect(researchIntent([previous, user(choices.options[0]!)])).toEqual({
    question: "低光增强\n研究角度：比较现有方法和适用条件",
  });
  expect(researchIntent([previous, user("只看训练数据")])).toEqual({ question: "低光增强\n研究角度：只看训练数据" });
  expect(researchIntent([previous, user("第一个")])).toEqual(researchIntent([previous, user(choices.options[0]!)]));
  expect(researchIntent([previous, user("取消")], true)).toBeNull();
  expect(researchIntent([previous, user("请帮我核实 JPEG 是否保留透明度？")])).toEqual({
    question: "JPEG 是否保留透明度？",
  });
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
  vi.spyOn(eve, "sendEveTurn").mockImplementation(async (message) => respond("", JSON.parse(message)));
  const scope = await handleChat(
    new Request("http://localhost/api/chat"),
    {
      documents: [doc],
      messages: [{ role: "user", parts: [{ type: "text", text: "帮我研究一下" }] }],
    },
    deps("deterministic"),
  );
  const body = await scope.text();
  expect(body).toContain("自己的笔记.md");
  expect(body).not.toContain("Zero-DCE");
});
