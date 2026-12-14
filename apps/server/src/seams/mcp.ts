/**
 * MCP (Model Context Protocol) 接缝：配置持久化（0600 脱敏）、连接探测与 AI SDK 运行时工具加载。
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createMCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { ToolSet } from "ai";
import { z } from "zod";

import { newId } from "../autoresearch/domain.ts";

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
  tools: Record<
    string,
    { serverId: string; definition: ToolSet[string]; title: string; locator: string; url: string | null }
  >;
  close(): Promise<void>;
};

const DEFAULT_CONFIG_PATH = join("outputs", "runtime", "mcp-servers.json");
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_MCP_SERVERS = 64;
const MAX_MCP_URL_CHARS = 2_048;
const MAX_MCP_COMMAND_CHARS = 512;
const MAX_MCP_ARGS = 64;
const MAX_MCP_ARG_CHARS = 1_024;
const MAX_MCP_MAP_KEYS = 32;
const MAX_MCP_KEY_CHARS = 128;
const MAX_MCP_VALUE_CHARS = 4_096;

const mcpIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, "id 只能包含字母、数字、_、-");
const transportSchema = z.enum(["http", "sse", "stdio"]);
const stringMapSchema = z
  .record(
    z
      .string()
      .trim()
      .min(1, "key 不能为空")
      .max(MAX_MCP_KEY_CHARS, `key 最多 ${MAX_MCP_KEY_CHARS} 个字符`)
      .refine((k) => k !== "__proto__" && k !== "constructor" && k !== "prototype", "不允许保留关键字作为 key"),
    z
      .string()
      .max(MAX_MCP_VALUE_CHARS, `value 最多 ${MAX_MCP_VALUE_CHARS} 个字符`)
      .refine((val) => !/[\r\n\0]/.test(val), "不允许换行符或空字符"),
  )
  .refine((map) => Object.keys(map).length <= MAX_MCP_MAP_KEYS, `键值数量最多 ${MAX_MCP_MAP_KEYS} 项`);

function isCloudMetadataHost(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "fd00:ec2::254" ||
    host === "::ffff:169.254.169.254" ||
    host === "::ffff:a9fe:a9fe"
  );
}

function isSafeMcpHttpUrl(raw: string): boolean {
  if (raw.length > MAX_MCP_URL_CHARS) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!parsed.hostname || isCloudMetadataHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

const argsArraySchema = z
  .array(
    z
      .string()
      .max(MAX_MCP_ARG_CHARS, `单个参数最多 ${MAX_MCP_ARG_CHARS} 个字符`)
      .refine((v) => !v.includes("\0"), "参数不允许包含空字符"),
  )
  .max(MAX_MCP_ARGS, `参数数量最多 ${MAX_MCP_ARGS} 项`);

const rawCreateSchema = z.object({
  id: mcpIdSchema.optional(),
  name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 个字符"),
  transport: transportSchema,
  enabled: z.boolean().optional().default(true),
  url: z.string().trim().max(MAX_MCP_URL_CHARS, `URL 最多 ${MAX_MCP_URL_CHARS} 个字符`).optional(),
  headers: stringMapSchema.optional(),
  command: z
    .string()
    .trim()
    .max(MAX_MCP_COMMAND_CHARS, `command 最多 ${MAX_MCP_COMMAND_CHARS} 个字符`)
    .refine((v) => !/[\r\n\0]/.test(v), "command 不允许包含换行或空字符")
    .optional(),
  args: argsArraySchema.optional(),
  env: stringMapSchema.optional(),
});

const rawUpdateSchema = z.object({
  name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 个字符").optional(),
  transport: transportSchema.optional(),
  enabled: z.boolean().optional(),
  url: z.string().trim().max(MAX_MCP_URL_CHARS, `URL 最多 ${MAX_MCP_URL_CHARS} 个字符`).optional(),
  headers: stringMapSchema.optional(),
  command: z
    .string()
    .trim()
    .max(MAX_MCP_COMMAND_CHARS, `command 最多 ${MAX_MCP_COMMAND_CHARS} 个字符`)
    .refine((v) => !/[\r\n\0]/.test(v), "command 不允许包含换行或空字符")
    .optional(),
  args: argsArraySchema.optional(),
  env: stringMapSchema.optional(),
});

export type McpServerInput = z.input<typeof rawCreateSchema>;
export type McpServerUpdateInput = z.input<typeof rawUpdateSchema>;

let servers: McpServerConfig[] = [];
let configuredPath: string | null | undefined = undefined;
let loadedFilePath: string | null = null;
let loadedFileSig: string | null = null;
let cachedPublicView: McpServerPublicView[] | null = null;
let cachedPublicJson: Buffer | null = null;

function invalidatePublicCache(): void {
  cachedPublicView = null;
  cachedPublicJson = null;
}

function resolveConfigPath(): string | null {
  if (configuredPath === null) return null;
  if (configuredPath !== undefined) return configuredPath;
  const fromEnv = process.env.LUUP_MCP_CONFIG_PATH?.trim();
  return fromEnv ? fromEnv : DEFAULT_CONFIG_PATH;
}

function validateCompleteServer(candidate: McpServerConfig): McpServerConfig {
  if (candidate.transport === "http" || candidate.transport === "sse") {
    const url = candidate.url?.trim() ?? "";
    if (!url || !isSafeMcpHttpUrl(url)) {
      throw new Error("http/sse MCP Server 必须提供合法且非元数据地址的 http(s) URL");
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
  const target = resolveConfigPath();
  if (!target) return;
  let sig: string;
  try {
    const st = statSync(target);
    sig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    if (loadedFilePath !== target || loadedFileSig !== "ENOENT") {
      servers = [];
      loadedFilePath = target;
      loadedFileSig = "ENOENT";
      invalidatePublicCache();
    }
    return;
  }
  if (loadedFilePath === target && loadedFileSig === sig) return;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
    servers = sanitizeLoadedList(parsed);
  } catch {
    servers = [];
  }
  loadedFilePath = target;
  loadedFileSig = sig;
  invalidatePublicCache();
}

function persistServers(): void {
  invalidatePublicCache();
  const target = resolveConfigPath();
  if (!target) return;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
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
  try {
    const st = statSync(target);
    loadedFilePath = target;
    loadedFileSig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    loadedFilePath = null;
    loadedFileSig = null;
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
  servers = [];
  loadedFilePath = null;
  loadedFileSig = null;
  invalidatePublicCache();
}

export function clearMcpServers(): void {
  servers = [];
  loadedFilePath = null;
  loadedFileSig = null;
  invalidatePublicCache();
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
  cachedPublicView ??= servers.map(toPublicView);
  return cachedPublicView.slice();
}

export function listMcpServersPublicJson(): Buffer {
  ensureLoaded();
  if (!cachedPublicJson) {
    cachedPublicView ??= servers.map(toPublicView);
    cachedPublicJson = Buffer.from(JSON.stringify({ servers: cachedPublicView }));
  }
  return cachedPublicJson;
}

export function getMcpServer(id: string): McpServerConfig | null {
  ensureLoaded();
  const found = servers.find((s) => s.id === id);
  return found ? structuredClone(found) : null;
}

export function createMcpServer(rawInput: McpServerInput): McpServerPublicView {
  ensureLoaded();
  if (servers.length >= MAX_MCP_SERVERS) {
    throw new Error(`最多允许配置 ${MAX_MCP_SERVERS} 个 MCP Server`);
  }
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

type McpConnectionOptions = { clientFactory?: McpClientFactory; timeoutMs?: number };

async function openMcpServer(server: McpServerConfig, options: McpConnectionOptions) {
  const create = options.clientFactory ?? defaultMcpClientFactory;
  let client: McpClientLike | undefined;
  try {
    const tools = await withTimeout(async (signal) => {
      const opened = await create(server, signal);
      // Some transports finish opening after cancellation and still need closing.
      if (signal.aborted) {
        await opened.close();
        signal.throwIfAborted();
      }
      client = opened;
      return opened.tools();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    return { server, client: client!, tools };
  } catch (error) {
    await client?.close().catch(() => {});
    throw error;
  }
}

export async function probeMcpServer(id: string, deps: McpConnectionOptions = {}): Promise<McpProbeResult | null> {
  const server = getMcpServer(id);
  if (!server) return null;
  const startedAt = Date.now();
  try {
    const opened = await openMcpServer(server, deps);
    try {
      return { ok: true, tools: Object.keys(opened.tools).sort(), latencyMs: Date.now() - startedAt };
    } finally {
      await opened.client.close().catch(() => {});
    }
  } catch (error) {
    return {
      ok: false,
      tools: [],
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function summarizeMcpResult(raw: unknown): string {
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

export async function openEnabledMcpSession(
  deps: McpConnectionOptions & { serverId?: string } = {},
): Promise<McpToolSession> {
  const enabled = listMcpServers().filter((s) => s.enabled && (deps.serverId === undefined || s.id === deps.serverId));
  const settled = await Promise.allSettled(enabled.map((server) => openMcpServer(server, deps)));
  const opened: Awaited<ReturnType<typeof openMcpServer>>[] = [];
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

  const tools: McpToolSession["tools"] = {};
  const usedNames = new Set<string>();
  for (const entry of opened) {
    for (const [name, definition] of Object.entries(entry.tools)) {
      if (!definition.execute) continue;
      tools[sanitizeToolName(entry.server.id, name, usedNames)] = {
        serverId: entry.server.id,
        definition,
        title: entry.server.name + " · " + name,
        locator: "mcp:" + entry.server.id + "/" + name,
        url: entry.server.url ?? null,
      };
    }
  }
  return {
    loadedServers,
    warnings,
    tools,
    async close() {
      await Promise.allSettled(opened.map((entry) => entry.client.close()));
    },
  };
}
