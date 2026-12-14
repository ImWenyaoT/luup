import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv6 } from "node:net";
import { join } from "node:path";
import { getRequestListener, type ServerType } from "@hono/node-server";
import { Elysia } from "elysia";

import { extractUploadedDocument } from "./api/documents.ts";
import { handleChat } from "./api/chat.ts";
import { problemResponse } from "./api/problem-details.ts";
import { resolveStaticWebAsset, serveStaticWeb } from "./api/static-web.ts";
import { handleAutoresearchChat, type AutoresearchChatDeps } from "./autoresearch/chat.ts";
import { MAX_MILL_MAX_TICKETS, MAX_MILL_TARGET_PAPERS } from "./autoresearch/mill/mill.ts";
import { createFsPaperStore } from "./autoresearch/mill/paper-store.ts";
import { MillRegistry, type MillRegistryDeps } from "./autoresearch/mill/registry.ts";
import type { StartMillInput } from "./autoresearch/mill/types.ts";
import { AutoresearchStore } from "./autoresearch/store/sqlite.ts";
import {
  createMcpServer,
  deleteMcpServer,
  listMcpServersPublicJson,
  logoutSiwc,
  probeMcpServer,
  providerConfigStatus,
  setProviderOverride,
  siwcStatus,
  startSiwcLogin,
  updateMcpServer,
  type McpServerInput,
  type McpServerUpdateInput,
  type ProviderId,
} from "./seams/index.ts";

const MAX_CONFIG_BODY_BYTES = 256 * 1024;
const MAX_CHAT_BODY_BYTES = 4 * 1024 * 1024;
const MAX_API_KEY_CHARS = 512;
const MAX_MODEL_ID_CHARS = 256;
const MAX_BASE_URL_CHARS = 2_048;

const HEALTH_OK_BUF = Buffer.from('{"status":"ok"}');
const READY_OK_BUF = Buffer.from(
  '{"status":"ready","checks":{"database":"ok","model":"configured","auth":"configured"}}',
);
const UNAUTHORIZED_DETAIL_BUF = Buffer.from('{"detail":"需要 API token。"}');
const PAPER_NOT_FOUND_BUF = Buffer.from('{"detail":"论文不存在。"}');
const BODY_TOO_LARGE_DETAIL_BUF = Buffer.from('{"detail":"请求体过大。"}');

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    const qIdx = rawUrl.indexOf("?");
    return qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  }
}

function isMetadataHostname(rawHost: string): boolean {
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

function jsonBodyLimitForPath(pathname: string): number | null {
  if (pathname === "/api/autoresearch/documents") return null; // Handled by multipart stream guard
  if (pathname === "/api/chat" || pathname === "/api/autoresearch/chat") return MAX_CHAT_BODY_BYTES;
  if (pathname.startsWith("/api/")) return MAX_CONFIG_BODY_BYTES;
  return MAX_CONFIG_BODY_BYTES;
}

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function jsonBufResponse(status: number, buf: Buffer, extraHeaders: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(buf), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function writeJsonBuf(res: ServerResponse, status: number, buf: Buffer, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(buf.byteLength),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extraHeaders,
  });
  res.end(buf);
}

function millBudget(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const count = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(count) || count < 1 || count > max) {
    throw new Error(`研究预算和目标数量必须为 1 到 ${max} 之间的正整数。`);
  }
  return count;
}

function projectSiwcStatus() {
  const status = siwcStatus();
  return {
    signed_in: status.signed_in,
    email: status.email,
    expires_at: status.expires_at != null ? new Date(status.expires_at).toISOString() : null,
    client_id_present: status.client_id_present,
  };
}

function projectConfigStatus(mode: "live" | "deterministic") {
  const provider = providerConfigStatus();
  return {
    runtime: mode,
    credential: provider.credential === "siwc" ? "environment" : provider.credential,
    model_id: provider.model_id,
    base_url: provider.base_url ?? "",
    provider: provider.provider,
    api_surface: provider.api_surface,
    provider_credential: provider.credential,
    provider_model_id: provider.model_id,
    provider_base_url: provider.base_url,
    siwc: projectSiwcStatus(),
  };
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export function timingSafeTokenCompare(provided: string, expected: string): boolean {
  const hashProvided = createHash("sha256").update(provided).digest();
  const hashExpected = createHash("sha256").update(expected).digest();
  return timingSafeEqual(hashProvided, hashExpected);
}

function applySecurityHeaders(response: Response): Response {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(header)) {
      response.headers.set(header, value);
    }
  }
  return response;
}

async function enforceRequestBodyLimit(req: Request, maxBytes: number): Promise<Request | Response> {
  const clHeader = req.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return bodyTooLargeResponse(req);
    }
  }
  if (!req.body) return req;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return bodyTooLargeResponse(req);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks, total);
  const headers = new Headers(req.headers);
  headers.delete("transfer-encoding");
  headers.set("content-length", String(merged.byteLength));
  return new Request(req.url, {
    method: req.method,
    headers,
    body: merged,
    signal: req.signal,
  });
}

function bodyTooLargeResponse(req: Request): Response {
  const acceptHeader = req.headers.get("accept") ?? "";
  if (acceptHeader.includes("application/problem+json")) {
    return problemResponse(413, {
      code: "payload_too_large",
      title: "Content Too Large",
      detail: "请求体过大。",
      instance: safePathname(req.url),
    });
  }
  return jsonBufResponse(413, BODY_TOO_LARGE_DETAIL_BUF);
}

export type ServerOptions = {
  store: AutoresearchStore;
  runtime?: "live" | "deterministic";
  reportError?: (message: string, error: unknown) => void;
  hostname?: string;
  port?: number;
  mill?: Pick<MillRegistryDeps, "createMill"> & { registry?: MillRegistry };
  /** 桌面打包单源模式：可选静态导出前端目录。 */
  staticDir?: string;
  /** 论文落盘目录覆盖（默认 outputs/papers）。 */
  papersDir?: string;
};

export type LuupServer = {
  readonly port: number;
  readonly hostname: string;
  readonly url: URL;
  readonly ready: Promise<void>;
  stop: (closeActiveConnections?: boolean) => Promise<void>;
  fetch: (req: Request) => Promise<Response>;
  rawServer: ServerType;
};

function createElysiaApp(options: ServerOptions) {
  const { store } = options;
  let mode = options.runtime ?? runtimeMode();
  const hostname = options.hostname ?? "127.0.0.1";
  const loopback = isLoopbackHost(hostname);
  const reportError = options.reportError ?? ((message, error) => console.error(message, error));
  const staticDir = options.staticDir ?? (process.env.LUUP_STATIC_WEB_DIR?.trim() || undefined);
  const papersDir = options.papersDir ?? join(process.cwd(), "outputs", "papers");

  const autoresearchDeps: AutoresearchChatDeps = {
    get runtime() {
      return mode;
    },
    store,
  };
  const millRegistry =
    options.mill?.registry ??
    new MillRegistry({
      get runtime() {
        return mode;
      },
      store,
      paperStore: createFsPaperStore(papersDir),
      createMill: options.mill?.createMill,
    });

  const apiToken = process.env.LUUP_API_TOKEN?.trim() || null;
  const expectedAuthHash = apiToken !== null ? createHash("sha256").update(`Bearer ${apiToken}`).digest() : null;

  const errorProblem = (
    req: Request,
    status: number,
    problemOpts: {
      code: string;
      title: string;
      detail: string;
      resolution?: string;
      instance?: string;
      extraHeaders?: Record<string, string>;
    },
  ): Response => {
    const acceptHeader = req.headers.get("accept") ?? "";
    if (acceptHeader.includes("application/problem+json")) {
      return problemResponse(status, problemOpts);
    }
    return json(status, { detail: problemOpts.detail }, problemOpts.extraHeaders);
  };

  const unauthorized = (instance: string, req: Request): Response =>
    errorProblem(req, 401, {
      code: "unauthorized",
      title: "Unauthorized",
      detail: "需要 API token。",
      resolution: "请在 Authorization 请求头中提供 'Bearer <token>'。",
      instance,
      extraHeaders: { "www-authenticate": 'Bearer realm="luup"' },
    });

  // 本机 loopback 默认免 token（方便桌面端无配置开箱）；非 loopback 或显式设了 token 时强制鉴权。
  const authorizedHeader = (authHeader: string | null | undefined): boolean => {
    if (expectedAuthHash !== null) {
      if (!authHeader) return false;
      const providedHash = createHash("sha256").update(authHeader).digest();
      return timingSafeEqual(providedHash, expectedAuthHash);
    }
    return loopback;
  };

  const authorized = (req: Request): boolean => authorizedHeader(req.headers.get("authorization"));

  const buildReadyState = () => {
    const databaseReady = store.isReady();
    const modelConfigured = mode === "deterministic" || providerConfigStatus().credential !== "absent";
    const authConfigured = apiToken !== null || loopback;
    const ready = databaseReady && modelConfigured && authConfigured;
    return {
      status: ready ? 200 : 503,
      body: {
        status: ready ? "ready" : "not_ready",
        checks: {
          database: databaseReady ? "ok" : "unavailable",
          model: modelConfigured ? "configured" : "missing_credential",
          auth: authConfigured ? "configured" : "missing_api_token",
        },
      },
    };
  };

  const readyResponse = () => {
    const state = buildReadyState();
    return json(state.status, state.body);
  };

  const app = new Elysia({ aot: false })
    .onError(({ code, error, request }) => {
      if (code === "PARSE" || error instanceof SyntaxError) {
        return errorProblem(request, 400, {
          code: "invalid_json",
          title: "Bad Request",
          detail: "请求体必须是合法 JSON。",
          instance: safePathname(request.url),
        });
      }
      if (code === "NOT_FOUND") {
        return errorProblem(request, 404, {
          code: "not_found",
          title: "Not Found",
          detail: "Not Found",
          instance: safePathname(request.url),
        });
      }
      reportError("request failed", error);
      return errorProblem(request, 500, {
        code: "internal_error",
        title: "Internal Server Error",
        detail: "服务器内部错误。",
        instance: safePathname(request.url),
      });
    })
    .get("/api/config", ({ request }) =>
      authorized(request) ? json(200, projectConfigStatus(mode)) : unauthorized("/api/config", request),
    )
    .put("/api/config", ({ body, request }) => {
      if (!authorized(request)) return unauthorized("/api/config", request);
      const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        return errorProblem(request, 415, {
          code: "unsupported_media_type",
          title: "Unsupported Media Type",
          detail: "Content-Type 必须是 application/json。",
          instance: "/api/config",
        });
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return errorProblem(request, 400, {
          code: "invalid_body",
          title: "Bad Request",
          detail: "请求体必须是 JSON 对象。",
          instance: "/api/config",
        });
      }
      const parsedBody = body as {
        runtime?: unknown;
        api_key?: unknown;
        model_id?: unknown;
        base_url?: unknown;
        provider?: unknown;
        api_surface?: unknown;
      };
      const providerNext: {
        apiKey?: string;
        modelId?: string;
        baseUrl?: string;
        provider?: ProviderId;
        apiSurface?: "responses" | "chat";
      } = {};

      if (parsedBody.api_key !== undefined) {
        if (typeof parsedBody.api_key !== "string" || parsedBody.api_key.trim() === "") {
          return errorProblem(request, 422, {
            code: "invalid_api_key",
            title: "Unprocessable Entity",
            detail: "api_key 必须是非空字符串。",
            instance: "/api/config",
          });
        }
        const apiKey = parsedBody.api_key.trim();
        if (apiKey.length > MAX_API_KEY_CHARS) {
          return errorProblem(request, 422, {
            code: "invalid_api_key",
            title: "Unprocessable Entity",
            detail: `api_key 最多 ${MAX_API_KEY_CHARS} 个字符。`,
            instance: "/api/config",
          });
        }
        if (/^[A-Z][A-Z0-9_]*=[^=]/.test(apiKey)) {
          return errorProblem(request, 422, {
            code: "invalid_api_key_format",
            title: "Unprocessable Entity",
            detail: "api_key 看起来是一整行环境变量（NAME=value）——只粘贴 = 后面的值。",
            instance: "/api/config",
          });
        }
        if (!/^[\x21-\x7E]+$/.test(apiKey)) {
          return errorProblem(request, 422, {
            code: "invalid_api_key_characters",
            title: "Unprocessable Entity",
            detail: "api_key 只能是可打印 ASCII 且不含空格。",
            instance: "/api/config",
          });
        }
        providerNext.apiKey = apiKey;
      }
      if (parsedBody.model_id !== undefined) {
        if (
          typeof parsedBody.model_id !== "string" ||
          parsedBody.model_id.trim() === "" ||
          parsedBody.model_id.trim().length > MAX_MODEL_ID_CHARS ||
          hasControlChars(parsedBody.model_id)
        ) {
          return errorProblem(request, 422, {
            code: "invalid_model_id",
            title: "Unprocessable Entity",
            detail: `model_id 必须是非空字符串（最多 ${MAX_MODEL_ID_CHARS} 个字符且不含控制字符）。`,
            instance: "/api/config",
          });
        }
        providerNext.modelId = parsedBody.model_id.trim();
      }
      if (parsedBody.base_url !== undefined) {
        if (
          typeof parsedBody.base_url !== "string" ||
          parsedBody.base_url.trim().length > MAX_BASE_URL_CHARS ||
          !/^https?:\/\//.test(parsedBody.base_url.trim())
        ) {
          return errorProblem(request, 422, {
            code: "invalid_base_url",
            title: "Unprocessable Entity",
            detail: "base_url 必须是 http(s) URL。",
            instance: "/api/config",
          });
        }
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(parsedBody.base_url.trim());
        } catch {
          return errorProblem(request, 422, {
            code: "invalid_base_url",
            title: "Unprocessable Entity",
            detail: "base_url 必须是合法 URL。",
            instance: "/api/config",
          });
        }
        if (isMetadataHostname(parsedUrl.hostname)) {
          return errorProblem(request, 422, {
            code: "invalid_base_url",
            title: "Unprocessable Entity",
            detail: "base_url 不允许指向云元数据地址。",
            instance: "/api/config",
          });
        }
        providerNext.baseUrl = parsedBody.base_url.trim();
      }
      if (parsedBody.provider !== undefined) {
        if (
          typeof parsedBody.provider !== "string" ||
          !["openai", "deepseek", "openai-compatible"].includes(parsedBody.provider)
        ) {
          return errorProblem(request, 422, {
            code: "invalid_provider",
            title: "Unprocessable Entity",
            detail: "provider 必须是 openai | deepseek | openai-compatible。",
            instance: "/api/config",
          });
        }
        providerNext.provider = parsedBody.provider as ProviderId;
      }
      if (parsedBody.api_surface !== undefined) {
        if (parsedBody.api_surface !== "responses" && parsedBody.api_surface !== "chat") {
          return errorProblem(request, 422, {
            code: "invalid_api_surface",
            title: "Unprocessable Entity",
            detail: "api_surface 必须是 responses | chat。",
            instance: "/api/config",
          });
        }
        providerNext.apiSurface = parsedBody.api_surface;
      }
      const nextMode = parsedBody.runtime;
      if (nextMode !== undefined && (!loopback || (nextMode !== "live" && nextMode !== "deterministic"))) {
        return errorProblem(request, 422, {
          code: "invalid_runtime",
          title: "Invalid runtime",
          detail: "本机可选择 live 或 deterministic。",
          instance: "/api/config",
        });
      }
      if (Object.keys(providerNext).length === 0 && nextMode === undefined) {
        return errorProblem(request, 422, {
          code: "empty_configuration_payload",
          title: "Unprocessable Entity",
          detail: "没有可设置的字段（api_key / model_id / base_url / provider / api_surface）。",
          instance: "/api/config",
        });
      }
      if (Object.keys(providerNext).length) setProviderOverride(providerNext);
      if (nextMode !== undefined) mode = nextMode;
      return json(200, projectConfigStatus(mode));
    })
    .get("/api/auth/siwc/status", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/auth/siwc/status", request);
      return json(200, projectSiwcStatus());
    })
    .post("/api/auth/siwc/start", async ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/auth/siwc/start", request);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        let resolveEarly!: (info: { authorize_url: string; redirect_uri: string }) => void;
        let rejectEarly!: (err: unknown) => void;
        const early = new Promise<{ authorize_url: string; redirect_uri: string }>((resolve, reject) => {
          resolveEarly = resolve;
          rejectEarly = reject;
        });
        const login = startSiwcLogin({
          openAuthorize: async () => {},
          onAuthorizeUrl: (info) => {
            resolveEarly(info);
          },
        });
        void login.catch((err) => {
          rejectEarly(err);
          if (!(err instanceof Error && err.name === "SiwcLoginCancelledError")) {
            reportError("siwc login failed", err);
          }
        });
        const info = await Promise.race([
          early,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("SIWC authorize URL timed out")), 15000).unref();
          }),
        ]);
        return json(200, { authorize_url: info.authorize_url, redirect_uri: info.redirect_uri });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return errorProblem(request, 502, {
          code: "siwc_start_failed",
          title: "Bad Gateway",
          detail,
          instance: "/api/auth/siwc/start",
        });
      } finally {
        clearTimeout(timer);
      }
    })
    .post("/api/auth/siwc/logout", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/auth/siwc/logout", request);
      logoutSiwc();
      return json(200, projectSiwcStatus());
    })
    .post(
      "/api/autoresearch/documents",
      ({ request }) =>
        authorized(request) ? extractUploadedDocument(request) : unauthorized("/api/autoresearch/documents", request),
      // 留下原始上传流，先鉴权，再按字节限制解析 multipart。
      { parse: () => true },
    )
    .post("/api/chat", ({ request, body }) => {
      if (!authorized(request)) return unauthorized("/api/chat", request);
      return handleChat(request, body, autoresearchDeps);
    })
    .post("/api/autoresearch/chat", async ({ request, body }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/chat", request);
      return handleAutoresearchChat(request, autoresearchDeps, body);
    })
    .get("/api/autoresearch/mill", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/mill", request);
      return jsonBufResponse(200, millRegistry.statusJson());
    })
    .post("/api/autoresearch/mill/start", ({ request, body }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/mill/start", request);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return errorProblem(request, 400, {
          code: "invalid_body",
          title: "Bad Request",
          detail: "请求体必须是 JSON 对象。",
          instance: "/api/autoresearch/mill/start",
        });
      }
      const raw = body as Partial<StartMillInput>;
      const topic = typeof raw.topic === "string" ? raw.topic : "";
      const seedQuestions = Array.isArray(raw.seedQuestions)
        ? raw.seedQuestions.filter((q): q is string => typeof q === "string")
        : [];
      try {
        const snapshot = millRegistry.start({
          topic,
          seedQuestions,
          targetPapers: millBudget(raw.targetPapers, 1, MAX_MILL_TARGET_PAPERS),
          maxTickets: millBudget(raw.maxTickets, 8, MAX_MILL_MAX_TICKETS),
        });
        return json(202, snapshot);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "missing_model_credentials") {
          return problemResponse(503, {
            code: message,
            title: "Model credentials missing",
            detail: "Configure OPENAI_API_KEY / DEEPSEEK_API_KEY / LUUP_API_KEY or PUT /api/config.",
            instance: "/api/autoresearch/mill/start",
          });
        }
        if (message === "mill_already_running") {
          return problemResponse(409, {
            code: message,
            title: "Mill already running",
            detail: "Stop the current campaign before starting another.",
            instance: "/api/autoresearch/mill/start",
          });
        }
        return problemResponse(422, {
          code: "invalid_mill_start",
          title: "Invalid mill start",
          detail: message,
          instance: "/api/autoresearch/mill/start",
        });
      }
    })
    .post("/api/autoresearch/mill/stop", async ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/mill/stop", request);
      return json(200, await millRegistry.stop());
    })
    .get("/api/autoresearch/papers", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/papers", request);
      return jsonBufResponse(200, store.getPapersListJson());
    })
    .get("/api/autoresearch/papers/:id", ({ params, request }) => {
      if (!authorized(request)) return unauthorized(`/api/autoresearch/papers/${params.id}`, request);
      const paperBuf = store.getPaperJson(params.id);
      if (!paperBuf) {
        return errorProblem(request, 404, {
          code: "paper_not_found",
          title: "Not Found",
          detail: "论文不存在。",
          instance: `/api/autoresearch/papers/${params.id}`,
        });
      }
      return jsonBufResponse(200, paperBuf);
    })
    .delete("/api/autoresearch/papers/:id", ({ params, request }) => {
      if (!authorized(request)) return unauthorized(`/api/autoresearch/papers/${params.id}`, request);
      const removed = store.deletePaper(params.id, () => {
        if (!/^[a-zA-Z0-9_-]+$/.test(params.id)) return;
        try {
          unlinkSync(join(papersDir, `${params.id}.md`));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      });
      if (!removed) {
        return errorProblem(request, 404, {
          code: "paper_not_found",
          title: "Not Found",
          detail: "论文不存在。",
          instance: `/api/autoresearch/papers/${params.id}`,
        });
      }
      return json(200, { deleted: true, id: params.id });
    })
    .get("/api/autoresearch/tickets", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/tickets", request);
      return jsonBufResponse(200, store.getTicketsListJson());
    })
    .get("/api/mcp/servers", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/mcp/servers", request);
      return jsonBufResponse(200, listMcpServersPublicJson());
    })
    .post("/api/mcp/servers", ({ body, request }) => {
      if (!authorized(request)) return unauthorized("/api/mcp/servers", request);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return errorProblem(request, 400, {
          code: "invalid_body",
          title: "Bad Request",
          detail: "请求体必须是 JSON 对象。",
          instance: "/api/mcp/servers",
        });
      }
      try {
        const created = createMcpServer(body as McpServerInput);
        return json(201, created);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return errorProblem(request, 422, {
          code: "invalid_mcp_server",
          title: "Unprocessable Entity",
          detail,
          instance: "/api/mcp/servers",
        });
      }
    })
    .put("/api/mcp/servers/:id", ({ params, body, request }) => {
      if (!authorized(request)) return unauthorized(`/api/mcp/servers/${params.id}`, request);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return errorProblem(request, 400, {
          code: "invalid_body",
          title: "Bad Request",
          detail: "请求体必须是 JSON 对象。",
          instance: `/api/mcp/servers/${params.id}`,
        });
      }
      try {
        const updated = updateMcpServer(params.id, body as McpServerUpdateInput);
        if (!updated) {
          return errorProblem(request, 404, {
            code: "mcp_server_not_found",
            title: "Not Found",
            detail: "MCP Server 不存在。",
            instance: `/api/mcp/servers/${params.id}`,
          });
        }
        return json(200, updated);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return errorProblem(request, 422, {
          code: "invalid_mcp_server",
          title: "Unprocessable Entity",
          detail,
          instance: `/api/mcp/servers/${params.id}`,
        });
      }
    })
    .delete("/api/mcp/servers/:id", ({ params, request }) => {
      if (!authorized(request)) return unauthorized(`/api/mcp/servers/${params.id}`, request);
      const removed = deleteMcpServer(params.id);
      if (!removed) {
        return errorProblem(request, 404, {
          code: "mcp_server_not_found",
          title: "Not Found",
          detail: "MCP Server 不存在。",
          instance: `/api/mcp/servers/${params.id}`,
        });
      }
      return json(200, { deleted: true, id: params.id });
    })
    .post("/api/mcp/servers/:id/test", async ({ params, request }) => {
      if (!authorized(request)) return unauthorized(`/api/mcp/servers/${params.id}/test`, request);
      const result = await probeMcpServer(params.id);
      if (!result) {
        return errorProblem(request, 404, {
          code: "mcp_server_not_found",
          title: "Not Found",
          detail: "MCP Server 不存在。",
          instance: `/api/mcp/servers/${params.id}/test`,
        });
      }
      return json(200, result);
    })
    .get("/api/health", () => jsonBufResponse(200, HEALTH_OK_BUF))
    .get("/health", () => jsonBufResponse(200, HEALTH_OK_BUF))
    .get("/api/readyz", readyResponse)
    .get("/readyz", readyResponse)
    .get("*", ({ request }) => {
      const path = safePathname(request.url);
      if (staticDir) {
        const staticRes = serveStaticWeb(staticDir, path, request.method);
        if (staticRes) return staticRes;
      }
      return errorProblem(request, 404, {
        code: "not_found",
        title: "Not Found",
        detail: "Not Found",
        instance: path,
      });
    })
    .head("*", ({ request }) => {
      const path = safePathname(request.url);
      if (staticDir) {
        const staticRes = serveStaticWeb(staticDir, path, "HEAD");
        if (staticRes) return staticRes;
      }
      return new Response(null, { status: 404 });
    });

  /**
   * 极速原生 Node HTTP 直通层：跳过 Web Request/Response 转换与 Elysia 动态派发，
   * 直接向 ServerResponse 写出预序列化 Buffer；非直通路径无缝落回 Elysia fetchHandler。
   */
  const tryFastNodeRoute = (req: IncomingMessage, res: ServerResponse): boolean => {
    const method = req.method || "GET";
    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    // Fast-fail oversized JSON bodies via Content-Length before allocating Web Request.
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const maxBytes = jsonBodyLimitForPath(pathname);
      if (maxBytes !== null) {
        const cl = req.headers["content-length"];
        if (cl !== undefined) {
          const parsedCl = Number(cl);
          if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
            const accept = req.headers.accept ?? "";
            if (accept.includes("application/problem+json")) {
              const problemBuf = Buffer.from(
                JSON.stringify({
                  type: "https://is-agentic.com/errors/payload_too_large",
                  title: "Content Too Large",
                  status: 413,
                  detail: "请求体过大。",
                  code: "payload_too_large",
                  instance: pathname,
                }),
              );
              res.writeHead(413, {
                "content-type": "application/problem+json; charset=utf-8",
                "content-length": String(problemBuf.byteLength),
                ...SECURITY_HEADERS,
              });
              res.end(problemBuf);
            } else {
              writeJsonBuf(res, 413, BODY_TOO_LARGE_DETAIL_BUF);
            }
            req.resume();
            return true;
          }
        }
      }
      return false;
    }

    if (method !== "GET" && method !== "HEAD") return false;

    const sendUnauthorized = (instance: string): boolean => {
      const accept = req.headers.accept ?? "";
      if (accept.includes("application/problem+json")) {
        const buf = Buffer.from(
          JSON.stringify({
            type: "https://is-agentic.com/errors/unauthorized",
            title: "Unauthorized",
            status: 401,
            detail: "需要 API token。",
            code: "unauthorized",
            resolution: "请在 Authorization 请求头中提供 'Bearer <token>'。",
            instance,
          }),
        );
        res.writeHead(401, {
          "content-type": "application/problem+json; charset=utf-8",
          "content-length": String(buf.byteLength),
          "www-authenticate": 'Bearer realm="luup"',
          ...SECURITY_HEADERS,
        });
        res.end(buf);
      } else {
        writeJsonBuf(res, 401, UNAUTHORIZED_DETAIL_BUF, { "www-authenticate": 'Bearer realm="luup"' });
      }
      return true;
    };

    if (method === "GET") {
      if (pathname === "/api/health" || pathname === "/health") {
        writeJsonBuf(res, 200, HEALTH_OK_BUF);
        return true;
      }
      if (pathname === "/api/readyz" || pathname === "/readyz") {
        const state = buildReadyState();
        writeJsonBuf(res, state.status, state.status === 200 ? READY_OK_BUF : Buffer.from(JSON.stringify(state.body)));
        return true;
      }
      if (pathname === "/api/config") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/config");
        writeJsonBuf(res, 200, Buffer.from(JSON.stringify(projectConfigStatus(mode))));
        return true;
      }
      if (pathname === "/api/autoresearch/tickets") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/autoresearch/tickets");
        writeJsonBuf(res, 200, store.getTicketsListJson());
        return true;
      }
      if (pathname === "/api/autoresearch/papers") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/autoresearch/papers");
        writeJsonBuf(res, 200, store.getPapersListJson());
        return true;
      }
      if (pathname.startsWith("/api/autoresearch/papers/")) {
        const rawId = pathname.slice("/api/autoresearch/papers/".length);
        if (rawId && !rawId.includes("/")) {
          let id: string;
          try {
            id = decodeURIComponent(rawId);
          } catch {
            return false;
          }
          if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized(`/api/autoresearch/papers/${id}`);
          const paperBuf = store.getPaperJson(id);
          if (!paperBuf) {
            const accept = req.headers.accept ?? "";
            if (accept.includes("application/problem+json")) return false;
            writeJsonBuf(res, 404, PAPER_NOT_FOUND_BUF);
            return true;
          }
          writeJsonBuf(res, 200, paperBuf);
          return true;
        }
      }
      if (pathname === "/api/autoresearch/mill") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/autoresearch/mill");
        writeJsonBuf(res, 200, millRegistry.statusJson());
        return true;
      }
      if (pathname === "/api/mcp/servers") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/mcp/servers");
        writeJsonBuf(res, 200, listMcpServersPublicJson());
        return true;
      }
      if (pathname === "/api/auth/siwc/status") {
        if (!authorizedHeader(req.headers.authorization)) return sendUnauthorized("/api/auth/siwc/status");
        writeJsonBuf(res, 200, Buffer.from(JSON.stringify(projectSiwcStatus())));
        return true;
      }
    }

    if (
      staticDir &&
      !pathname.startsWith("/api/") &&
      pathname !== "/api" &&
      pathname !== "/health" &&
      pathname !== "/readyz"
    ) {
      const asset = resolveStaticWebAsset(staticDir, pathname, method);
      if (asset) {
        if (req.headers["if-none-match"] === asset.etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ...asset.headers,
          });
          res.end();
          return true;
        }
        const acceptEncoding = req.headers["accept-encoding"];
        const useGzip =
          method === "GET" &&
          asset.gzipBody !== null &&
          typeof acceptEncoding === "string" &&
          acceptEncoding.includes("gzip");
        const payload = useGzip ? asset.gzipBody! : asset.body;
        const headers: Record<string, string> = {
          ...SECURITY_HEADERS,
          ...asset.headers,
          "content-length": String(payload.byteLength),
          ...(useGzip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}),
        };
        res.writeHead(asset.status, headers);
        res.end(method === "HEAD" ? undefined : payload);
        return true;
      }
    }

    return false;
  };

  return { app, millRegistry, tryFastNodeRoute };
}

export type App = ReturnType<typeof createElysiaApp>["app"];

export function createApp(options: ServerOptions): LuupServer {
  const reportError = options.reportError ?? ((message, error) => console.error(message, error));
  const { app, millRegistry, tryFastNodeRoute } = createElysiaApp(options);

  const fetchHandler = async (req: Request): Promise<Response> => {
    try {
      let effectiveReq = req;
      if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
        const limit = jsonBodyLimitForPath(safePathname(req.url));
        if (limit !== null) {
          const checked = await enforceRequestBodyLimit(req, limit);
          if (checked instanceof Response) return applySecurityHeaders(checked);
          effectiveReq = checked;
        }
      }
      return applySecurityHeaders(await app.fetch(effectiveReq));
    } catch (error) {
      reportError("request failed", error);
      const acceptHeader = req.headers.get("accept") ?? "";
      if (acceptHeader.includes("application/problem+json")) {
        return applySecurityHeaders(
          problemResponse(500, {
            code: "internal_error",
            title: "Internal Server Error",
            detail: "服务器内部错误。",
            instance: safePathname(req.url),
          }),
        );
      }
      return applySecurityHeaders(json(500, { detail: "服务器内部错误。" }));
    }
  };

  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 0;

  const fallbackListener = getRequestListener(fetchHandler);
  const nodeServer = createServer((req, res) => {
    try {
      if (tryFastNodeRoute(req, res)) return;
    } catch (error) {
      reportError("request failed", error);
      if (!res.headersSent) {
        writeJsonBuf(res, 500, Buffer.from('{"detail":"服务器内部错误。"}'));
      }
      return;
    }
    void fallbackListener(req, res);
  });

  nodeServer.headersTimeout = 15_000;
  nodeServer.keepAliveTimeout = 30_000;
  nodeServer.maxHeadersCount = 100;
  nodeServer.requestTimeout = 0;

  nodeServer.listen(port, hostname, 4096);

  const ready = nodeServer.listening ? Promise.resolve() : once(nodeServer, "listening").then(() => undefined);
  let stopped: Promise<void> | undefined;

  return {
    ready,
    get port(): number {
      const address = nodeServer.address();
      return typeof address === "object" && address ? address.port : port;
    },
    hostname,
    get url(): URL {
      const address = nodeServer.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      const host = hostname === "0.0.0.0" ? "127.0.0.1" : hostname === "::" ? "::1" : hostname;
      return new URL(`http://${isIPv6(host) ? "[" + host + "]" : host}:${actualPort}`);
    },
    stop(closeActiveConnections = false) {
      stopped ??= new Promise<void>((resolve, reject) => {
        nodeServer.close((error) => {
          if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        });
      }).then(async () => {
        await millRegistry.stop();
      });
      if (closeActiveConnections && "closeAllConnections" in nodeServer) nodeServer.closeAllConnections();
      return stopped;
    },
    fetch: fetchHandler,
    rawServer: nodeServer,
  };
}

export function createDefaultApp(options: Pick<ServerOptions, "hostname" | "port" | "staticDir"> = {}) {
  const store = new AutoresearchStore(process.env.LUUP_DATABASE || "outputs/runtime/luup.db");
  try {
    const mode = runtimeMode();
    store.reconcileInterruptedMills();
    const server = createApp({ store, runtime: mode, ...options });
    return { server, store };
  } catch (error) {
    store.close();
    throw error;
  }
}

export function runtimeMode(raw: string | undefined = process.env.LUUP_RUNTIME): "live" | "deterministic" {
  const mode = raw || "live";
  if (mode !== "live" && mode !== "deterministic") {
    throw new Error("LUUP_RUNTIME must be live or deterministic");
  }
  return mode;
}
