import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { runEveResearch, sendEveTurn } from "../src/autoresearch/eve-client.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";

const runtime = vi.hoisted(() => ({
  create: vi.fn(),
  send: vi.fn(),
  end: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("eve/client", () => ({
  Client: class {
    sessions = { create: runtime.create };
  },
}));

beforeEach(() => {
  vi.stubEnv("LUUP_EVE_URL", "http://127.0.0.1:9080");
  vi.stubEnv("LUUP_EVE_TOKEN", "test");
  runtime.create.mockResolvedValue({
    session: { id: "eve-root", send: runtime.send, end: runtime.end, cancel: runtime.cancel },
  });
  runtime.end.mockResolvedValue({});
  runtime.cancel.mockResolvedValue({});
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function openStore() {
  const store = new AutoresearchStore(":memory:");
  onTestFinished(() => store.close());
  return store;
}

test("Eve 的最终回复不能冒充通过审查的交付，结束时清理票据和附件", async () => {
  const store = openStore();
  runtime.send.mockResolvedValue({ result: async () => ({ status: "completed", reply: "虚构的研究结论" }) });
  await expect(
    runEveResearch("需要证据", { store, runtime: "live", documents: [{ name: "私有附件", pages: ["资料"] }] }),
  ).rejects.toThrow("没有已审查");
  const [ticket] = store.listTickets();
  expect(ticket?.status).toBe("failed");
  expect(store.getResearchDocumentCatalog(ticket!.id)).toEqual([]);
  expect(runtime.end).toHaveBeenCalledOnce();
});

test("产品订阅真实的子会话事件，并从终态研究记录取得交付", async () => {
  const store = openStore();
  runtime.send.mockImplementation(async () => {
    const [row] = store.listTickets();
    store.updateResearchTicket(row!.id, (t) => {
      t.finishedAt = new Date().toISOString();
      t.status = "rejected";
      t.deliveryText = "没有证据";
    });
    return {
      stream: async function* () {
        yield {
          type: "child.opened",
          data: { name: "web", sessionId: "child", owner: { callId: "id" } },
          meta: { position: { line: 0, index: 0 }, at: 0, endOfLine: true },
        };
      },
      result: async () => ({ status: "completed", reply: "无关的根会话回复" }),
    };
  });
  const progress: string[] = [];
  const result = await runEveResearch("核查说法", {
    store,
    runtime: "live",
    onProgress: (text) => progress.push(text),
  });
  expect(result.deliveryText).toBe("没有证据");
  expect(progress.join("")).toContain("网页取证开始");
});

test("前端断开时先关闭研究票，再通知 Eve 取消并结束会话", async () => {
  const store = openStore();
  const controller = new AbortController();
  runtime.send.mockImplementation(async () => {
    controller.abort();
    expect(store.listTickets()[0]?.status).toBe("failed");
    throw controller.signal.reason;
  });
  await expect(
    runEveResearch("取消我", { store, runtime: "live", abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(runtime.cancel).toHaveBeenCalledOnce();
  expect(runtime.end).toHaveBeenCalledOnce();
});

test("流式聊天用一次提交和一次日志读取获得完整答复", async () => {
  const deliveryId = "delivery",
    turnId = "turn",
    partId = "reply";
  const facts = [
    { type: "delivery.admitted", data: { deliveryId, source: { channel: "eve" } } },
    { type: "delivery.consumed", data: { deliveryId, turnId } },
    { type: "turn.started", data: { turnId, cause: { deliveryId }, follows: null } },
    { type: "content.completed", scope: { turnId }, data: { partId, kind: "text", phase: "reply", value: "已确认" } },
    { type: "turn.settled", data: { turnId, outcome: "completed", reply: [partId] } },
    { type: "delivery.settled", data: { deliveryId, turnId, outcome: "handled" } },
  ];
  const result = vi.fn();
  runtime.create.mockResolvedValue({
    session: { end: runtime.end },
    delivery: {
      deliveryId,
      result,
      stream: async function* () {
        for (const [i, fact] of facts.entries())
          yield { ...fact, meta: { position: { line: i + 1, index: 0 }, endOfLine: true, at: 0 } };
      },
    },
  });
  const onEvent = vi.fn();
  expect((await sendEveTurn("继续", { mode: "live", intent: "chat", onEvent })).reply).toBe("已确认");
  expect(onEvent).toHaveBeenCalledTimes(facts.length);
  expect(result).not.toHaveBeenCalled();
  expect(runtime.create).toHaveBeenCalledOnce();
  expect(runtime.create.mock.calls[0]![0]).toHaveProperty("message", "继续");
});
