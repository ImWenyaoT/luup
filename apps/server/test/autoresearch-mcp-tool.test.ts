import { expect, test, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import type { DynamicContext } from "eve/tools";
import { discoverMcpTools } from "../src/autoresearch/tools/mcp.ts";
import * as mcp from "../src/seams/mcp.ts";
import { delegatedResearch } from "./research-tool-context.ts";

test("Eve 从 MCP 发现命名工具并冻结实际回执，每次发现、执行和异常都关闭连接", async () => {
  const { ctx, evidence } = delegatedResearch("web");
  const close = vi.fn(async () => {});
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "原始观测" }] }));
  const source = {
    loadedServers: [],
    warnings: [],
    close,
    tools: {
      mcp__lab__read: {
        serverId: "lab",
        title: "Lab · read",
        locator: "mcp:lab/read",
        url: null,
        definition: tool({ description: "Read", inputSchema: z.object({ query: z.string() }), execute }),
      },
    },
  };
  const open = vi.spyOn(mcp, "openEnabledMcpSession").mockResolvedValue(source);
  try {
    const dynamic = {
      ...ctx("catalog"),
      memo: (_key: unknown, read: () => Promise<unknown>) => read(),
    } as unknown as DynamicContext;
    const catalog = await discoverMcpTools(dynamic);
    expect(Object.keys(catalog ?? {})).toEqual(["mcp__lab__read"]);
    expect(close).toHaveBeenCalledTimes(1);
    const read = catalog!.mcp__lab__read!;
    // Alias suffixes can change when tools from other discovery peers disappear.
    open.mockResolvedValue({ ...source, tools: { mcp__lab__read_2: source.tools.mcp__lab__read } });
    expect(await read.execute({ query: "question" }, ctx("one"))).toMatchObject({
      evidence_id: evidence()[0]?.evidenceId,
    });
    expect(open).toHaveBeenLastCalledWith({ serverId: "lab" });
    expect(evidence()).toMatchObject([{ source: "mcp", locator: "mcp:lab/read", summary: "原始观测" }]);
    execute.mockRejectedValueOnce(new Error("MCP offline"));
    await expect(read.execute({ query: "question" }, ctx("two"))).rejects.toThrow("MCP offline");
    expect(evidence()).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    open.mockRestore();
  }
});
