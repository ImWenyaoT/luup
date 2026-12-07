import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { createApiClient } from "../../lib/api/client";
import type { McpProbeResult, McpServerView } from "../../lib/types/wire";
import { renderWithProviders } from "../../test-utils";
import { McpServersSection } from "./McpServersSection";

function setupMockFetch(
  initial: McpServerView[] = [],
  probeResult: McpProbeResult = { ok: true, tools: ["fetch_doc"], latencyMs: 12 },
) {
  let list = [...initial];
  return vi.fn(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? "GET";
    if (target.endsWith("/api/mcp/servers") && method === "GET") {
      return Response.json({ servers: list });
    }
    if (target.endsWith("/api/mcp/servers") && method === "POST") {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const body = JSON.parse(rawBody) as {
        name: string;
        transport: "http" | "sse" | "stdio";
        url?: string;
        headers?: Record<string, string>;
        command?: string;
        args?: string[];
        env?: Record<string, string>;
      };
      const created: McpServerView = {
        id: `srv_${list.length + 1}`,
        name: body.name,
        transport: body.transport,
        enabled: true,
        ...(body.url ? { url: body.url } : {}),
        headerKeys: Object.keys(body.headers ?? {}),
        ...(body.command ? { command: body.command } : {}),
        args: body.args ?? [],
        envKeys: Object.keys(body.env ?? {}),
      };
      list = [...list, created];
      return Response.json(created, { status: 201 });
    }
    const testMatch = target.match(/\/api\/mcp\/servers\/([^/]+)\/test$/);
    if (testMatch && method === "POST") {
      return Response.json(probeResult);
    }
    const itemMatch = target.match(/\/api\/mcp\/servers\/([^/]+)$/);
    if (itemMatch && method === "PUT") {
      const id = decodeURIComponent(itemMatch[1]!);
      const rawPatch = typeof init?.body === "string" ? init.body : "{}";
      const patch = JSON.parse(rawPatch) as { enabled?: boolean };
      list = list.map((s) => (s.id === id ? { ...s, enabled: patch.enabled ?? s.enabled } : s));
      return Response.json(list.find((s) => s.id === id));
    }
    if (itemMatch && method === "DELETE") {
      const id = decodeURIComponent(itemMatch[1]!);
      list = list.filter((s) => s.id !== id);
      return Response.json({ deleted: true, id });
    }
    return Response.json({ detail: "not_found" }, { status: 404 });
  });
}

describe("McpServersSection", () => {
  test("TanStack Form + Zod 拦截空名称与非法 HTTP URL", async () => {
    const fetchImpl = setupMockFetch();
    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    renderWithProviders(<McpServersSection />, { client });

    expect(await screen.findByText(/尚未配置 MCP Server/)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("mcp-input-url"), { target: { value: "not-a-url" } });
    fireEvent.click(screen.getByTestId("mcp-submit"));

    expect(await screen.findByText("名称不能为空")).toBeInTheDocument();
    expect(screen.getByText(/合法的 http\(s\):\/\/ URL/)).toBeInTheDocument();
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  test("添加 HTTP MCP Server、测试连接、切换启停与删除", async () => {
    const fetchImpl = setupMockFetch([], { ok: true, tools: ["arxiv_lookup", "pdf_read"], latencyMs: 18 });
    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    renderWithProviders(<McpServersSection />, { client });

    expect(await screen.findByText(/尚未配置 MCP Server/)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("mcp-input-name"), { target: { value: "Docs MCP" } });
    fireEvent.change(screen.getByTestId("mcp-input-url"), { target: { value: "https://docs.example/mcp" } });
    fireEvent.change(screen.getByTestId("mcp-input-headers"), { target: { value: "Authorization: Bearer tok" } });
    fireEvent.click(screen.getByTestId("mcp-submit"));

    expect(await screen.findByTestId("mcp-item-srv_1")).toBeInTheDocument();
    expect(screen.getByText(/headers: Authorization/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("mcp-test-srv_1"));
    expect(await screen.findByTestId("mcp-probe-srv_1")).toHaveTextContent(/arxiv_lookup, pdf_read/);

    fireEvent.click(screen.getByTestId("mcp-toggle-srv_1"));
    await waitFor(() => expect(screen.getByText("已停用")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("mcp-delete-srv_1"));
    expect(await screen.findByText(/尚未配置 MCP Server/)).toBeInTheDocument();
  });

  test("切换到 Stdio 校验空 command 并支持提交 Stdio MCP Server", async () => {
    const fetchImpl = setupMockFetch();
    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    renderWithProviders(<McpServersSection />, { client });
    await screen.findByText(/尚未配置 MCP Server/);

    fireEvent.change(screen.getByTestId("mcp-input-transport"), { target: { value: "stdio" } });
    fireEvent.change(screen.getByTestId("mcp-input-name"), { target: { value: "Fetch Stdio" } });
    fireEvent.click(screen.getByTestId("mcp-submit"));

    expect(await screen.findByText(/Stdio 必须填写启动命令 command/)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("mcp-input-command"), { target: { value: "npx" } });
    fireEvent.change(screen.getByTestId("mcp-input-args"), { target: { value: "-y @mcp/server-fetch" } });
    fireEvent.change(screen.getByTestId("mcp-input-env"), { target: { value: "MCP_KEY=123" } });
    fireEvent.click(screen.getByTestId("mcp-submit"));

    expect(await screen.findByTestId("mcp-item-srv_1")).toBeInTheDocument();
    expect(screen.getByText(/npx -y @mcp\/server-fetch/)).toBeInTheDocument();
    expect(screen.getByText(/env: MCP_KEY/)).toBeInTheDocument();
  });
});
