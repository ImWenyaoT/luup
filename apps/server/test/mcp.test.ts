import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "ai";
import { afterEach, beforeEach, test } from "vitest";
import { z } from "zod";

import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";
import {
  clearMcpServers,
  configureMcpStore,
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServersPublic,
  openEnabledMcpSession,
  probeMcpServer,
  sanitizeToolName,
  updateMcpServer,
  type McpClientFactory,
} from "../src/seams/mcp.ts";
import { createApp } from "../src/server.ts";

const cleanups: Array<() => void> = [];

beforeEach(() => {
  configureMcpStore({ path: null });
  clearMcpServers();
});

afterEach(() => {
  configureMcpStore({ path: null });
  clearMcpServers();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

test("MCP 配置 CRUD、0600 磁盘持久化与密钥脱敏", () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-mcp-cfg-"));
  const filePath = join(dir, "mcp-servers.json");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  configureMcpStore({ path: filePath });

  const created = createMcpServer({
    name: "ArXiv Helper",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer super-secret-token", "X-Team": "alpha" },
  });
  assert.equal(created.name, "ArXiv Helper");
  assert.equal(created.enabled, true);
  assert.deepEqual(created.headerKeys, ["Authorization", "X-Team"]);
  assert.equal("headers" in created, false);

  const rawText = readFileSync(filePath, "utf8");
  assert.match(rawText, /super-secret-token/);
  const mode = statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600);

  // 重新加载后应恢复配置
  configureMcpStore({ path: filePath });
  const reloaded = listMcpServersPublic();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0]?.id, created.id);
  assert.deepEqual(getMcpServer(created.id)?.headers, {
    Authorization: "Bearer super-secret-token",
    "X-Team": "alpha",
  });

  // 未传 headers 时保留旧密钥；更新 enabled
  const toggled = updateMcpServer(created.id, { enabled: false });
  assert.equal(toggled?.enabled, false);
  assert.deepEqual(toggled?.headerKeys, ["Authorization", "X-Team"]);

  assert.equal(deleteMcpServer(created.id), true);
  assert.equal(deleteMcpServer(created.id), false);
  assert.equal(listMcpServersPublic().length, 0);
});

test("sanitizeToolName 规范化命名、截断 64 字符并去重", () => {
  const used = new Set<string>();
  const a = sanitizeToolName("srv.one!", "fetch/paper", used);
  const b = sanitizeToolName("srv.one!", "fetch/paper", used);
  assert.equal(a, "mcp__srv_one__fetch_paper");
  assert.equal(b, "mcp__srv_one__fetch_paper_2");

  const long = sanitizeToolName(
    "very_long_server_id_1234567890",
    "very_long_tool_name_abcdefghijklmnopqrstuvwxyz",
    used,
  );
  assert.ok(long.length <= 64);
});

test("probeMcpServer 与 openEnabledMcpSession：超时/异常降级、检索工具来源并强制 close", async () => {
  const s1 = createMcpServer({
    id: "docs_srv",
    name: "Docs MCP",
    transport: "http",
    url: "https://docs.example.com/mcp",
  });
  const s2 = createMcpServer({
    id: "broken_srv",
    name: "Broken Stdio",
    transport: "stdio",
    command: "missing-bin",
  });

  const closedIds: string[] = [];
  const fakeFactory: McpClientFactory = async (server) => {
    if (server.id === "broken_srv") {
      throw new Error("spawn ENOENT");
    }
    return {
      tools: async () => ({
        search_docs: tool({
          description: "Search docs",
          inputSchema: z.object({ q: z.string() }),
          execute: async ({ q }) => ({
            content: [{ type: "text", text: `Hit for ${q}` }],
          }),
        }),
      }),
      close: async () => {
        closedIds.push(server.id);
      },
    };
  };

  const probeOk = await probeMcpServer(s1.id, { clientFactory: fakeFactory });
  assert.equal(probeOk?.ok, true);
  assert.deepEqual(probeOk?.tools, ["search_docs"]);
  assert.equal(closedIds.length, 1);

  const probeFail = await probeMcpServer(s2.id, { clientFactory: fakeFactory });
  assert.equal(probeFail?.ok, false);
  assert.match(probeFail && !probeFail.ok ? probeFail.error : "", /ENOENT/);

  const session = await openEnabledMcpSession({ clientFactory: fakeFactory });
  assert.equal(session.loadedServers.length, 1);
  assert.equal(session.warnings.length, 1);
  assert.match(session.warnings[0]!, /Broken Stdio/);

  const source = session.tools.mcp__docs_srv__search_docs;
  assert.ok(source);
  assert.equal(source.locator, "mcp:docs_srv/search_docs");
  assert.equal(source.title, "Docs MCP · search_docs");
  assert.ok(source.definition.execute);

  await session.close();
  assert.equal(closedIds.length, 2);
});

test("HTTP /api/mcp/servers CRUD 端点与鉴权", async () => {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic" });
  await server.ready;
  cleanups.push(() => {
    void server.stop(true);
    store.close();
  });

  const listEmpty = await fetch(`${server.url.origin}/api/mcp/servers`);
  assert.equal(listEmpty.status, 200);
  assert.deepEqual(await listEmpty.json(), { servers: [] });

  const invalid = await fetch(`${server.url.origin}/api/mcp/servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bad", transport: "http", url: "not-a-url" }),
  });
  assert.equal(invalid.status, 422);

  const createdRes = await fetch(`${server.url.origin}/api/mcp/servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "local_stdio",
      name: "Local Stdio",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: { TOKEN: "secret" },
    }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string; envKeys: string[] };
  assert.equal(created.id, "local_stdio");
  assert.deepEqual(created.envKeys, ["TOKEN"]);

  const putRes = await fetch(`${server.url.origin}/api/mcp/servers/local_stdio`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(((await putRes.json()) as { enabled: boolean }).enabled, false);

  const missingTest = await fetch(`${server.url.origin}/api/mcp/servers/nope/test`, { method: "POST" });
  assert.equal(missingTest.status, 404);

  const delRes = await fetch(`${server.url.origin}/api/mcp/servers/local_stdio`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const delAgain = await fetch(`${server.url.origin}/api/mcp/servers/local_stdio`, { method: "DELETE" });
  assert.equal(delAgain.status, 404);
});

test("Eve 看到另一个进程保存的 MCP 启用、修改和删除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luup-mcp-shared-"));
  const path = join(dir, "servers.json");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  configureMcpStore({ path });
  assert.equal(listMcpServersPublic().length, 0);
  const source = new URL("../src/seams/mcp.ts", import.meta.url).href;
  const runInApi = (change: string) =>
    execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", "import * as api from " + JSON.stringify(source) + "; " + change],
      { env: { ...process.env, LUUP_MCP_CONFIG_PATH: path } },
    );
  runInApi('api.createMcpServer({id:"new",name:"Docs",transport:"http",url:"https://example.org/mcp"});');
  assert.equal(getMcpServer("new")?.enabled, true);
  runInApi('api.updateMcpServer("new",{enabled:false});');
  const session = await openEnabledMcpSession({
    clientFactory: async () => {
      throw new Error("unexpected remote contact");
    },
  });
  try {
    assert.deepEqual(session.loadedServers, []);
    assert.deepEqual(session.warnings, []);
  } finally {
    await session.close();
  }
  runInApi('api.deleteMcpServer("new");');
  assert.equal(getMcpServer("new"), null);
});

test("执行已选 MCP 时只连接目标服务，超时后才打开的客户端仍会关闭", async () => {
  for (const id of ["quick", "delayed"])
    createMcpServer({ id, name: id, transport: "http", url: "https://example.org/mcp" });
  const invoked: string[] = [];
  let openLate!: () => void;
  let onClose!: () => void;
  const opened = new Promise<void>((resolve) => {
    openLate = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  const factory: McpClientFactory = async ({ id }) => {
    invoked.push(id);
    if (id === "delayed") await opened;
    return {
      tools: async () => ({}),
      close: async () => {
        if (id === "delayed") onClose();
      },
    };
  };
  const target = await openEnabledMcpSession({ serverId: "quick", clientFactory: factory });
  assert.deepEqual(invoked, ["quick"]);
  await target.close();
  const result = await probeMcpServer("delayed", { clientFactory: factory, timeoutMs: 5 });
  assert.equal(result?.ok, false);
  openLate();
  await closed;
});
