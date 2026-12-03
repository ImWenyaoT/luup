/** Autoresearch 多 Provider 模型接线（ADR-0013 / ADR-0017）。
 *
 * 唯一读取 `LUUP_PROVIDER` / `OPENAI_*` / `DEEPSEEK_*` / `LUUP_API_KEY` /
 * `LUUP_BASE_URL` / `LUUP_MODEL_ID` 的点；支持本地原子持久化配置。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

import { StageError } from "../agent/failures.ts";
import { createSiwcFetch, resolveSiwcAccessToken, siwcStatus } from "./siwc.ts";

export type ProviderId = "openai" | "deepseek" | "openai-compatible";

export type ProviderCredential = "override" | "siwc" | "environment" | "absent";

export type ProviderOverride = {
  provider?: ProviderId;
  apiKey?: string;
  baseUrl?: string;
  modelId?: string;
  /** openai | openai-compatible 时：强制 Responses 或 Chat Completions。 */
  apiSurface?: "responses" | "chat";
};

const DEFAULT_CONFIG_PATH = join("outputs", "runtime", "provider-config.json");

let override: ProviderOverride = {};
let version = 0;
let configuredPath: string | null | undefined = undefined;
let loadedFromDisk = false;

function resolveConfigPath(): string | null {
  if (configuredPath === null) return null;
  if (configuredPath !== undefined) return configuredPath;
  const fromEnv = process.env.LUUP_PROVIDER_CONFIG_PATH?.trim();
  return fromEnv ? fromEnv : DEFAULT_CONFIG_PATH;
}

function sanitizeLoadedOverride(raw: unknown): ProviderOverride {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const next: ProviderOverride = {};
  if (obj.provider === "openai" || obj.provider === "deepseek" || obj.provider === "openai-compatible") {
    next.provider = obj.provider;
  }
  if (typeof obj.apiKey === "string" && obj.apiKey.trim()) {
    next.apiKey = obj.apiKey.trim();
  }
  if (typeof obj.baseUrl === "string" && /^https?:\/\//.test(obj.baseUrl.trim())) {
    next.baseUrl = obj.baseUrl.trim();
  }
  if (typeof obj.modelId === "string" && obj.modelId.trim()) {
    next.modelId = obj.modelId.trim();
  }
  if (obj.apiSurface === "responses" || obj.apiSurface === "chat") {
    next.apiSurface = obj.apiSurface;
  }
  return next;
}

function ensureLoaded(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  const target = resolveConfigPath();
  if (!target || !existsSync(target)) return;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
    override = sanitizeLoadedOverride(parsed);
  } catch {
    /* 损坏配置文件不阻断启动 */
  }
}

function persistOverride(): void {
  const target = resolveConfigPath();
  if (!target) return;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(override, null, 2), { encoding: "utf8", mode: 0o600 });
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

/** 测试或定制存储路径用；传 `path: null` 禁用磁盘持久化（纯内存）。 */
export function configureProviderStore(options: { path?: string | null } = {}): void {
  configuredPath = options.path;
  loadedFromDisk = false;
}

export function setProviderOverride(next: ProviderOverride): void {
  ensureLoaded();
  // 切换 provider 时丢弃旧家的 key/base/model/surface，避免 DeepSeek key 落到 OpenAI。
  if (next.provider !== undefined && next.provider !== override.provider) {
    override = {
      provider: next.provider,
      ...(next.apiKey !== undefined ? { apiKey: next.apiKey } : {}),
      ...(next.baseUrl !== undefined ? { baseUrl: next.baseUrl } : {}),
      ...(next.modelId !== undefined ? { modelId: next.modelId } : {}),
      ...(next.apiSurface !== undefined ? { apiSurface: next.apiSurface } : {}),
    };
  } else {
    override = { ...override, ...next };
  }
  version += 1;
  persistOverride();
}

export function clearProviderOverride(): void {
  override = {};
  loadedFromDisk = true;
  version += 1;
  const target = resolveConfigPath();
  if (target && existsSync(target)) {
    try {
      unlinkSync(target);
    } catch {
      /* ignore */
    }
  }
}

export function providerConfigVersion(): number {
  return version;
}

function envProvider(): ProviderId {
  ensureLoaded();
  const raw = (override.provider || process.env.LUUP_PROVIDER || "").trim().toLowerCase();
  if (raw === "openai" || raw === "deepseek" || raw === "openai-compatible") return raw;
  if (process.env.DEEPSEEK_API_KEY) return "deepseek";
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.QWEN_API_KEY || process.env.LUUP_API_KEY) return "openai-compatible";
  return "openai";
}

function resolveApiKey(provider: ProviderId): string | undefined {
  ensureLoaded();
  if (override.apiKey) return override.apiKey;
  if (provider === "openai") return process.env.OPENAI_API_KEY || process.env.LUUP_API_KEY;
  if (provider === "deepseek") return process.env.DEEPSEEK_API_KEY || process.env.LUUP_API_KEY;
  return (
    process.env.LUUP_API_KEY || process.env.QWEN_API_KEY || process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY
  );
}

function resolveBaseUrl(provider: ProviderId): string | undefined {
  ensureLoaded();
  const fromOverride = override.baseUrl?.replace(/\/$/, "");
  if (fromOverride) return fromOverride;
  if (provider === "openai-compatible") {
    return (process.env.LUUP_BASE_URL || process.env.QWEN_BASE_URL || "").replace(/\/$/, "") || undefined;
  }
  if (provider === "deepseek") {
    return (process.env.DEEPSEEK_BASE_URL || "").replace(/\/$/, "") || undefined;
  }
  return (process.env.OPENAI_BASE_URL || "").replace(/\/$/, "") || undefined;
}

function defaultModelId(provider: ProviderId): string {
  if (provider === "deepseek") return "deepseek-v4-flash";
  if (provider === "openai-compatible") return "qwen3.8-max";
  return "gpt-5.4";
}

export function resolveModelId(provider: ProviderId = envProvider()): string {
  ensureLoaded();
  return override.modelId || process.env.LUUP_MODEL_ID || defaultModelId(provider);
}

function resolveApiSurface(provider: ProviderId): "responses" | "chat" {
  ensureLoaded();
  if (override.apiSurface) return override.apiSurface;
  const raw = (process.env.LUUP_API_SURFACE || "").trim().toLowerCase();
  if (raw === "chat" || raw === "responses") return raw;
  // openai 默认 Responses；兼容端点默认 chat（多数只实现 chat completions）。
  return provider === "openai" || provider === "deepseek" ? "responses" : "chat";
}

function resolveCredential(provider: ProviderId): ProviderCredential {
  ensureLoaded();
  if (override.apiKey) return "override";
  if (provider === "openai" && siwcStatus().signed_in) return "siwc";
  if (resolveApiKey(provider)) return "environment";
  return "absent";
}

/** 给设置面 / readyz 的只读状态。密钥本体永不离开本模块。 */
export function providerConfigStatus(): {
  provider: ProviderId;
  credential: ProviderCredential;
  model_id: string;
  base_url: string | null;
  api_surface: "responses" | "chat";
} {
  ensureLoaded();
  const provider = envProvider();
  return {
    provider,
    credential: resolveCredential(provider),
    model_id: resolveModelId(provider),
    base_url: resolveBaseUrl(provider) ?? null,
    api_surface: resolveApiSurface(provider),
  };
}

/** 构造 AI SDK LanguageModel。缺凭据抛 `missing_credential`。 */
export function createLanguageModel(options?: { modelId?: string }): LanguageModel {
  ensureLoaded();
  const provider = envProvider();
  const credential = resolveCredential(provider);
  if (credential === "absent") {
    throw new StageError(
      "missing_credential",
      `missing API key for provider=${provider} (set OPENAI_API_KEY / DEEPSEEK_API_KEY / LUUP_API_KEY, or Sign in with ChatGPT)`,
    );
  }
  const modelId = options?.modelId || resolveModelId(provider);
  const baseURL = resolveBaseUrl(provider);
  const surface = resolveApiSurface(provider);

  if (provider === "deepseek") {
    const apiKey = resolveApiKey(provider)!;
    const deepseek = createDeepSeek({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
    });
    return surface === "chat" ? deepseek.chat(modelId) : deepseek.responses(modelId);
  }

  if (provider === "openai-compatible") {
    const apiKey = resolveApiKey(provider)!;
    if (surface === "responses") {
      const openai = createOpenAI({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
      });
      return openai.responses(modelId);
    }
    const compatible = createOpenAICompatible({
      name: "luup-compatible",
      apiKey,
      baseURL: baseURL || "https://api.openai.com/v1",
    });
    return compatible.chatModel(modelId);
  }

  // openai — SIWC 或 API key
  if (credential === "siwc") {
    const openai = createOpenAI({
      apiKey: async () => {
        const token = await resolveSiwcAccessToken();
        if (!token) {
          throw new StageError("missing_credential", "SIWC session missing or refresh failed");
        }
        return token;
      },
      fetch: createSiwcFetch(),
      ...(baseURL ? { baseURL } : {}),
    });
    // SIWC 协议要求 Responses；chat 表面不可用 plan usage。
    return openai.responses(modelId);
  }

  const apiKey = resolveApiKey(provider)!;
  const openai = createOpenAI({
    apiKey,
    ...(baseURL ? { baseURL } : {}),
  });
  return surface === "chat" ? openai.chat(modelId) : openai.responses(modelId);
}
