/**
 * MCP (Model Context Protocol) 接缝：配置持久化（0600 脱敏）、连接探测与 AI SDK 运行时工具加载。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createMCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { ToolSet } from "ai";
import { z } from "zod";

import { newId } from "../autoresearch/domain.ts";
import type { AutoresearchRuntime, EvidenceHit } from "../autoresearch/types.ts";

export type McpTransportType = "http" | "sse" | "stdio";

export type McpServerConfig = {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

export type McpServerPublicView = {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  url?: string;
  headerKeys: string[];
  command?: string;
  args: string[];
  envKeys: string[];
};

export type McpProbeResult =
  | { ok: true; tools: string[]; latencyMs: number }
  | { ok: false; tools: string[]; latencyMs: number; error: string };

export type McpClientLike = {
  tools(): Promise<ToolSet>;
  close(): Promise<void>;
};

export type McpClientFactory = (server: McpServerConfig, abortSignal?: AbortSignal) => Promise<McpClientLike>;

export type McpToolSession = {
  loadedServers: Array<{ id: string; name: string; toolCount: number }>;
  warnings: string[];
  bindTools(runtime: AutoresearchRuntime): ToolSet;
  close(): Promise<void>;
};

const DEFAULT_CONFIG_PATH = join("outputs", "runtime", "mcp-servers.json");
const DEFAULT_TIMEOUT_MS = 10_000;

const mcpIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, "id 只能包含字母、数字、_、-");
const transportSchema = z.enum(["http", "sse", "stdio"]);
const stringMapSchema = z.record(
  z.string().trim().min(1, "key 不能为空"),
  z.string().refine((val) => !/[\r\n\0]/.test(val), "不允许换行符或空字符"),
);

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const rawCreateSchema = z.object({
  id: mcpIdSchema.optional(),
  name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 个字符"),
  transport: transportSchema,
  enabled: z.boolean().optional().default(true),
  url: z.string().trim().optional(),
  headers: stringMapSchema.optional(),
  command: z.string().trim().optional(),
  args: z.array(z.string()).optional(),
  env: stringMapSchema.optional(),
});

const rawUpdateSchema = z.object({
  name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 个字符").optional(),
  transport: transportSchema.optional(),
  enabled: z.boolean().optional(),
  url: z.string().trim().optional(),
  headers: stringMapSchema.optional(),
  command: z.string().trim().optional(),
  args: z.array(z.string()).optional(),
  env: stringMapSchema.optional(),
});

export type McpServerInput = z.input<typeof rawCreateSchema>;
export type McpServerUpdateInput = z.input<typeof rawUpdateSchema>;

let servers: McpServerConfig[] = [];
let configuredPath: string | null | undefined = undefined;
let loadedFromDisk = false;

function resolveConfigPath(): string | null {
  if (configuredPath === null) return null;
  if (configuredPath !== undefined) return configuredPath;
  const fromEnv = process.env.LUUP_MCP_CONFIG_PATH?.trim();
  return fromEnv ? fromEnv : DEFAULT_CONFIG_PATH;
}

function validateCompleteServer(candidate: McpServerConfig): McpServerConfig {
  if (candidate.transport === "http" || candidate.transport === "sse") {
    const url = candidate.url?.trim() ?? "";
    if (!url || !isHttpUrl(url)) {
      throw new Error("http/sse MCP Server 必须提供合法的 http(s) URL");
    }
    return {
      id: candidate.id,
      name: candidate.name.trim(),
      transport: candidate.transport,
      enabled: candidate.enabled,
      url,
      ...(candidate.headers && Object.keys(candidate.headers).length > 0 ? { headers: candidate.headers } : {}),
    };
  }
  const command = candidate.command?.trim() ?? "";
  if (!command) {
    throw new Error("stdio MCP Server 必须提供启动命令 command");
  }
  return {
    id: candidate.id,
    name: candidate.name.trim(),
    transport: "stdio",
    enabled: candidate.enabled,
    command,
    args: candidate.args ?? [],
    ...(candidate.env && Object.keys(candidate.env).length > 0 ? { env: candidate.env } : {}),
  };
}

function sanitizeLoadedList(raw: unknown): McpServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = rawCreateSchema.safeParse(item);
    if (!parsed.success || !parsed.data.id || seen.has(parsed.data.id)) continue;
    try {
      const validated = validateCompleteServer({
        id: parsed.data.id,
        name: parsed.data.name,
        transport: parsed.data.transport,
        enabled: parsed.data.enabled,
        url: parsed.data.url,
        headers: parsed.data.headers,
        command: parsed.data.command,
        args: parsed.data.args,
        env: parsed.data.env,
      });
      seen.add(validated.id);
      out.push(validated);
    } catch {
      /* 忽略损坏单条记录，不阻断启动 */
    }
  }
  return out;
}

function ensureLoaded(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  const target = resolveConfigPath();
  if (!target || !existsSync(target)) return;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
    servers = sanitizeLoadedList(parsed);
  } catch {
    /* 损坏文件不阻断启动 */
  }
}

function persistServers(): void {
  const target = resolveConfigPath();
  if (!target) return;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(servers, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, target);
  try {
    chmodSync(target, 0o600);
  } catch {
    /* ignore */
  }
}

function toPublicView(server: McpServerConfig): McpServerPublicView {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    ...(server.url ? { url: server.url } : {}),
    headerKeys: Object.keys(server.headers ?? {}).sort(),
    ...(server.command ? { command: server.command } : {}),
    args: [...(server.args ?? [])],
    envKeys: Object.keys(server.env ?? {}).sort(),
  };
}

function slugIdFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  const candidate = slug ? `mcp_${slug}` : newId("mcp");
  if (!servers.some((s) => s.id === candidate)) return candidate;
  return newId(slug ? `mcp_${slug.slice(0, 20)}` : "mcp");
}

/** 测试或定制存储路径用；传 `path: null` 禁用磁盘持久化（纯内存）。 */
export function configureMcpStore(options: { path?: string | null } = {}): void {
  configuredPath = options.path;
  loadedFromDisk = false;
  servers = [];
}

export function clearMcpServers(): void {
  servers = [];
  loadedFromDisk = true;
  const target = resolveConfigPath();
  if (target && existsSync(target)) {
    try {
      unlinkSync(target);
    } catch {
      /* ignore */
    }
  }
}

export function listMcpServers(): McpServerConfig[] {
  ensureLoaded();
  return structuredClone(servers);
}

export function listMcpServersPublic(): McpServerPublicView[] {
  ensureLoaded();
  return servers.map(toPublicView);
}

export function getMcpServer(id: string): McpServerConfig | null {
  ensureLoaded();
  const found = servers.find((s) => s.id === id);
  return found ? structuredClone(found) : null;
}

export function createMcpServer(rawInput: McpServerInput): McpServerPublicView {
  ensureLoaded();
  const parsed = rawCreateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "invalid_mcp_server");
  }
  const id = parsed.data.id ?? slugIdFromName(parsed.data.name);
  if (servers.some((s) => s.id === id)) {
    throw new Error(`mcp_server_already_exists: ${id}`);
  }
  const server = validateCompleteServer({
    id,
    name: parsed.data.name,
    transport: parsed.data.transport,
    enabled: parsed.data.enabled,
    url: parsed.data.url,
    headers: parsed.data.headers,
    command: parsed.data.command,
    args: parsed.data.args,
    env: parsed.data.env,
  });
  servers.push(server);
  persistServers();
  return toPublicView(server);
}

export function updateMcpServer(id: string, rawPatch: McpServerUpdateInput): McpServerPublicView | null {
  ensureLoaded();
  const index = servers.findIndex((s) => s.id === id);
  if (index < 0) return null;
  const existing = servers[index]!;
  const parsed = rawUpdateSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "invalid_mcp_patch");
  }
  const merged = validateCompleteServer({
    id: existing.id,
    name: parsed.data.name ?? existing.name,
    transport: parsed.data.transport ?? existing.transport,
    enabled: parsed.data.enabled ?? existing.enabled,
    url: parsed.data.url !== undefined ? parsed.data.url : existing.url,
    headers: parsed.data.headers !== undefined ? parsed.data.headers : existing.headers,
    command: parsed.data.command !== undefined ? parsed.data.command : existing.command,
    args: parsed.data.args !== undefined ? parsed.data.args : existing.args,
    env: parsed.data.env !== undefined ? parsed.data.env : existing.env,
  });
  servers[index] = merged;
  persistServers();
  return toPublicView(merged);
}

export function deleteMcpServer(id: string): boolean {
  ensureLoaded();
  const next = servers.filter((s) => s.id !== id);
  if (next.length === servers.length) return false;
  servers = next;
  persistServers();
  return true;
}

export function sanitizeToolName(serverId: string, toolName: string, used?: Set<string>): string {
  const cleanServer = serverId.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "srv";
  const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "tool";
  const base = `mcp__${cleanServer}__${cleanTool}`.slice(0, 64);
  if (!used) return base;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let counter = 2;
  while (true) {
    const suffix = `_${counter}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
    counter += 1;
  }
}

export const defaultMcpClientFactory: McpClientFactory = async (server, abortSignal) => {
  const transport =
    server.transport === "stdio"
      ? new StdioMCPTransport({
          command: server.command!,
          args: server.args ?? [],
          ...(server.env ? { env: server.env } : {}),
        })
      : {
          type: server.transport,
          url: server.url!,
          ...(server.headers ? { headers: server.headers } : {}),
        };

  return createMCPClient({
    transport,
    clientName: "luup-autoresearch",
    version: "0.1.0",
    ...(abortSignal ? { initializationOptions: { signal: abortSignal } } : {}),
  });
};

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`MCP timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason ?? new Error(`MCP timeout after ${timeoutMs}ms`)),
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function probeMcpServer(
  id: string,
  deps: { clientFactory?: McpClientFactory; timeoutMs?: number } = {},
): Promise<McpProbeResult | null> {
  const server = getMcpServer(id);
  if (!server) return null;
  const clientFactory = deps.clientFactory ?? defaultMcpClientFactory;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  let client: McpClientLike | null = null;
  try {
    const tools = await withTimeout(async (signal) => {
      client = await clientFactory(server, signal);
      return client.tools();
    }, timeoutMs);
    return {
      ok: true,
      tools: Object.keys(tools).sort(),
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      tools: [],
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (client) {
      try {
        await (client as McpClientLike).close();
      } catch {
        /* ignore close failure during probe */
      }
    }
  }
}

function summarizeMcpResult(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "object" && raw !== null && Array.isArray((raw as { content?: unknown }).content)) {
    const texts = ((raw as { content: unknown[] }).content ?? [])
      .map((part) => {
        if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
          return typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "";
        }
        return JSON.stringify(part);
      })
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n").trim();
  }
  try {
    return JSON.stringify(raw) ?? "";
  } catch {
    return String(raw);
  }
}

type OpenedMcpEntry = {
  server: McpServerConfig;
  client: McpClientLike;
  tools: ToolSet;
};

export async function openEnabledMcpSession(
  deps: { clientFactory?: McpClientFactory; timeoutMs?: number } = {},
): Promise<McpToolSession> {
  const enabled = listMcpServers().filter((s) => s.enabled);
  if (enabled.length === 0) {
    return {
      loadedServers: [],
      warnings: [],
      bindTools: () => ({}),
      close: async () => {},
    };
  }

  const clientFactory = deps.clientFactory ?? defaultMcpClientFactory;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settled = await Promise.allSettled(
    enabled.map(async (server): Promise<OpenedMcpEntry> => {
      let client: McpClientLike | null = null;
      try {
        const tools = await withTimeout(async (signal) => {
          client = await clientFactory(server, signal);
          return client.tools();
        }, timeoutMs);
        return { server, client: client!, tools };
      } catch (error) {
        if (client) {
          try {
            await (client as McpClientLike).close();
          } catch {
            /* ignore close failure on aborted connect */
          }
        }
        throw error;
      }
    }),
  );

  const opened: OpenedMcpEntry[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < enabled.length; i += 1) {
    const server = enabled[i]!;
    const res = settled[i]!;
    if (res.status === "fulfilled") {
      opened.push(res.value);
    } else {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      warnings.push(`${server.name} (${server.id}): ${msg}`);
    }
  }

  const loadedServers = opened.map((entry) => ({
    id: entry.server.id,
    name: entry.server.name,
    toolCount: Object.keys(entry.tools).length,
  }));

  return {
    loadedServers,
    warnings,
    bindTools(runtime: AutoresearchRuntime): ToolSet {
      const bound: ToolSet = {};
      const usedNames = new Set<string>();
      for (const entry of opened) {
        for (const [rawName, def] of Object.entries(entry.tools)) {
          const safeName = sanitizeToolName(entry.server.id, rawName, usedNames);
          const originalExecute = def.execute;
          if (typeof originalExecute !== "function") {
            bound[safeName] = def;
            continue;
          }
          bound[safeName] = {
            ...def,
            execute: async (input, execOptions) => {
              const result = await originalExecute(input, execOptions);
              const mcpCount = runtime.evidence.filter((e) => e.source === "mcp").length;
              const evidenceId = `${runtime.evidencePrefix ?? ""}mcp_${String(mcpCount + 1).padStart(4, "0")}`;
              const summary = summarizeMcpResult(result).slice(0, 800) || `MCP tool ${rawName} returned output.`;
              const hit: EvidenceHit = {
                evidenceId,
                source: "mcp",
                query: summarizeMcpResult(input).slice(0, 200) || rawName,
                title: `${entry.server.name} · ${rawName}`,
                locator: `mcp:${entry.server.id}/${rawName}`,
                url: entry.server.url ?? null,
                summary,
              };
              runtime.evidence.push(hit);
              return result;
            },
          };
        }
      }
      return bound;
    },
    async close() {
      await Promise.allSettled(opened.map((entry) => entry.client.close()));
    },
  };
}
