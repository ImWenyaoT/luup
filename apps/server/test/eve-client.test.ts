import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { runEveResearch } from "../src/autoresearch/eve-client.ts";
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
  expect(store.getResearchDocuments(ticket!.id)).toEqual([]);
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
        yield { type: "child.opened", data: { name: "web" } };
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
