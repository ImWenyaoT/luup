import { act, fireEvent, screen, within } from "@testing-library/react";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { afterEach, expect, test, vi } from "vitest";

import { createApiClient } from "../../lib/api/client";
import { renderWithProviders } from "../../test-utils";
import { ChatWorkspace } from "./ChatWorkspace";

const document = { name: "实验笔记.md", pages: ["实验设置保存在第一页。"] };
const token = "local-test-token";

function reply(withChoices: boolean) {
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: "start" });
        writer.write({ type: "reasoning-start", id: "review" });
        writer.write({ type: "reasoning-delta", id: "review", delta: "已核对附件第 1 页。" });
        writer.write({ type: "reasoning-end", id: "review" });
        writer.write({ type: "text-start", id: "answer" });
        writer.write({
          type: "text-delta",
          id: "answer",
          delta: withChoices ? "请选择研究方向。" : "已完成实验设置核查。",
        });
        writer.write({ type: "text-end", id: "answer" });
        if (withChoices)
          writer.write({ type: "data-research-choices", data: { topic: "实验设计", options: ["核查实验设置"] } });
        writer.write({ type: "finish" });
      },
    }),
  });
}

function renderWorkspace(onPost: (url: string, request: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "/api/config") return Response.json({ runtime: "live", model_id: "local-model" });
    if (url === "/api/auth/siwc/status") return Response.json({ signed_in: false });
    if (init?.method === "POST") {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + token);
      return onPost(url, init);
    }
    throw new Error("未预期的请求 " + url);
  });
  vi.stubGlobal("fetch", fetchImpl);
  const client = createApiClient({ fetchImpl, getToken: () => token });
  return renderWithProviders(<ChatWorkspace />, { client });
}

function attach(name: string) {
  const input = screen.getByRole("tabpanel").querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(["测试文件"], name, { type: "text/markdown" })] } });
}

function send(text: string) {
  const input = screen.getByRole("textbox", { name: "消息" });
  input.textContent = text;
  fireEvent.input(input);
  fireEvent.keyDown(input, { key: "Enter" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("附件解析成功后发送正文，移除后重试仍保留原附件，选择研究方向开启下一轮", async () => {
  const requests: Array<{ documents: (typeof document)[]; messages: { role: string; parts: { text?: string }[] }[] }> =
    [];
  renderWorkspace((url, request) => {
    if (url === "/api/autoresearch/documents") {
      expect((request.body as FormData).get("file")).toMatchObject({ name: document.name });
      return Response.json(document);
    }
    expect(url).toBe("/api/chat");
    if (typeof request.body !== "string") throw new Error("聊天请求缺少 JSON 消息体");
    requests.push(JSON.parse(request.body));
    if (requests.length === 1) return new Response("研究进程暂不可用", { status: 503 });
    return reply(requests.length === 2);
  });

  attach(document.name);
  await screen.findByRole("button", { name: "移除 " + document.name });
  expect(screen.getByText("仅研究附件")).toBeVisible();
  send("帮我研究一下这份附件");
  await within(screen.getByRole("tabpanel")).findByText("研究进程暂不可用");
  expect(requests[0]?.documents).toEqual([document]);
  expect(requests[0]?.messages.at(-1)?.parts).toContainEqual({ type: "text", text: "帮我研究一下这份附件" });

  fireEvent.click(screen.getByRole("button", { name: "移除 " + document.name }));
  expect(screen.queryByText("仅研究附件")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  const choice = await screen.findByRole("button", { name: "核查实验设置" });
  expect(requests[1]?.documents).toEqual([document]);
  fireEvent.click(screen.getByRole("button", { name: "研究过程" }));
  expect(screen.getByText("已核对附件第 1 页。")).toBeVisible();

  fireEvent.click(choice);
  await screen.findByText("已完成实验设置核查。");
  expect(requests[2]?.messages.at(-1)?.parts).toContainEqual({ type: "text", text: "核查实验设置" });
  expect(requests[2]?.documents).toEqual([]);
  expect(screen.queryByRole("button", { name: "核查实验设置" })).toBeNull();
});

test("解析失败保留已选资料，并把每个工作区标签的资料隔离", async () => {
  let uploads = 0;
  renderWorkspace((url) => {
    expect(url).toBe("/api/autoresearch/documents");
    if (++uploads === 1) return Response.json(document);
    return Response.json({ detail: "文件没有可读取的文本" }, { status: 422 });
  });
  attach(document.name);
  await screen.findByRole("button", { name: "移除 " + document.name });
  attach("扫描稿.md");
  expect(await screen.findByRole("alert")).toHaveTextContent("文件没有可读取的文本");
  expect(screen.getByRole("button", { name: "移除 " + document.name })).toBeEnabled();

  fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
  expect(within(screen.getByRole("tabpanel")).queryByText(document.name)).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "新对话" }));
  expect(within(screen.getByRole("tabpanel")).getByText(document.name)).toBeVisible();
  expect(uploads).toBe(2);
});

test("同一轮快速重复提交只发一个请求", async () => {
  let requests = 0;
  renderWorkspace(() => {
    requests++;
    return reply(false);
  });
  act(() => {
    send("重复发送");
    send("重复发送");
  });
  await screen.findByText("已完成实验设置核查。");
  expect(requests).toBe(1);
});

test("附件批次失败时取消其余解析，原有资料仍可发送", async () => {
  let sibling: AbortSignal | null | undefined;
  renderWorkspace((url, request) => {
    if (url === "/api/chat") return reply(false);
    const file = (request.body as FormData).get("file") as File;
    if (file.name === document.name) return Response.json(document);
    if (file.name === "不可读.md") return Response.json({ detail: "没有文本" }, { status: 422 });
    sibling = request.signal;
    return new Promise<Response>((_, reject) =>
      sibling?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
    );
  });
  attach(document.name);
  await screen.findByRole("button", { name: "移除 " + document.name });
  const input = screen.getByRole("tabpanel").querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(["x"], "未完成.md"), new File(["y"], "不可读.md")] } });
  await screen.findByRole("alert");
  expect(sibling?.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "移除 " + document.name })).toBeEnabled();
  send("继续");
  await screen.findByText("已完成实验设置核查。");
});
