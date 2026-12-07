import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { isIPv6 } from "node:net";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { Elysia } from "elysia";

import { extractUploadedDocument } from "./api/documents.ts";
import { handleChat } from "./api/chat.ts";
import { problemResponse } from "./api/problem-details.ts";
import { serveStaticWeb } from "./api/static-web.ts";
import { handleAutoresearchChat, type AutoresearchChatDeps } from "./autoresearch/chat.ts";
import { createFsPaperStore } from "./autoresearch/mill/paper-store.ts";
import { MillRegistry, type MillRegistryDeps } from "./autoresearch/mill/registry.ts";
import type { StartMillInput } from "./autoresearch/mill/types.ts";
import { AutoresearchStore } from "./autoresearch/store/sqlite.ts";
import {
  createMcpServer,
  deleteMcpServer,
  listMcpServersPublic,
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

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function millBudget(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const count = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("研究预算和目标数量必须为正整数。");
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

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function applySecurityHeaders(response: Response): Response {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(header)) {
      response.headers.set(header, value);
    }
  }
  return response;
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
  const authorized = (req: Request): boolean => {
    if (apiToken !== null) {
      const authHeader = req.headers.get("authorization");
      if (!authHeader) return false;
      return timingSafeTokenCompare(authHeader, `Bearer ${apiToken}`);
    }
    return loopback;
  };

  const readyResponse = () => {
    const databaseReady = store.isReady();
    const modelConfigured = mode === "deterministic" || providerConfigStatus().credential !== "absent";
    const authConfigured = apiToken !== null || loopback;
    const ready = databaseReady && modelConfigured && authConfigured;
    return json(ready ? 200 : 503, {
      status: ready ? "ready" : "not_ready",
      checks: {
        database: databaseReady ? "ok" : "unavailable",
        model: modelConfigured ? "configured" : "missing_credential",
        auth: authConfigured ? "configured" : "missing_api_token",
      },
    });
  };

  const app = new Elysia({ aot: false })
    .onError(({ code, error, request }) => {
      if (code === "PARSE" || error instanceof SyntaxError) {
        return errorProblem(request, 400, {
          code: "invalid_json",
          title: "Bad Request",
          detail: "请求体必须是合法 JSON。",
          instance: new URL(request.url).pathname,
        });
      }
      if (code === "NOT_FOUND") {
        return errorProblem(request, 404, {
          code: "not_found",
          title: "Not Found",
          detail: "Not Found",
          instance: new URL(request.url).pathname,
        });
      }
      reportError("request failed", error);
      return errorProblem(request, 500, {
        code: "internal_error",
        title: "Internal Server Error",
        detail: "服务器内部错误。",
        instance: request.url,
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
        if (typeof parsedBody.model_id !== "string" || parsedBody.model_id.trim() === "") {
          return errorProblem(request, 422, {
            code: "invalid_model_id",
            title: "Unprocessable Entity",
            detail: "model_id 必须是非空字符串。",
            instance: "/api/config",
          });
        }
        providerNext.modelId = parsedBody.model_id.trim();
      }
      if (parsedBody.base_url !== undefined) {
        if (typeof parsedBody.base_url !== "string" || !/^https?:\/\//.test(parsedBody.base_url.trim())) {
          return errorProblem(request, 422, {
            code: "invalid_base_url",
            title: "Unprocessable Entity",
            detail: "base_url 必须是 http(s) URL。",
            instance: "/api/config",
          });
        }
        try {
          new URL(parsedBody.base_url.trim());
        } catch {
          return errorProblem(request, 422, {
            code: "invalid_base_url",
            title: "Unprocessable Entity",
            detail: "base_url 必须是合法 URL。",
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
          reportError("siwc login failed", err);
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
      return json(200, millRegistry.status());
    })
    .post("/api/autoresearch/mill/start", ({ request, body }) => {
      if (!authorized(request)) return unauthorized("/api/autoresearch/mill/start", request);
      const raw = (body ?? {}) as Partial<StartMillInput>;
      const topic = typeof raw.topic === "string" ? raw.topic : "";
      const seedQuestions = Array.isArray(raw.seedQuestions)
        ? raw.seedQuestions.filter((q): q is string => typeof q === "string")
        : [];
      try {
        const snapshot = millRegistry.start({
          topic,
          seedQuestions,
          targetPapers: millBudget(raw.targetPapers, 1),
          maxTickets: millBudget(raw.maxTickets, 8),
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
      return json(200, { papers: store.listPapers() });
    })
    .get("/api/autoresearch/papers/:id", ({ params, request }) => {
      if (!authorized(request)) return unauthorized(`/api/autoresearch/papers/${params.id}`, request);
      const paper = store.getPaper(params.id);
      if (!paper) {
        return errorProblem(request, 404, {
          code: "paper_not_found",
          title: "Not Found",
          detail: "论文不存在。",
          instance: `/api/autoresearch/papers/${params.id}`,
        });
      }
      return json(200, paper);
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
      return json(200, { tickets: store.listTickets() });
    })
    .get("/api/mcp/servers", ({ request }) => {
      if (!authorized(request)) return unauthorized("/api/mcp/servers", request);
      return json(200, { servers: listMcpServersPublic() });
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
    .get("/api/health", () => json(200, { status: "ok" }))
    .get("/health", () => json(200, { status: "ok" }))
    .get("/api/readyz", readyResponse)
    .get("/readyz", readyResponse)
    .get("*", ({ request }) => {
      const url = new URL(request.url);
      const path = url.pathname;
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
      const url = new URL(request.url);
      if (staticDir) {
        const staticRes = serveStaticWeb(staticDir, url.pathname, "HEAD");
        if (staticRes) return staticRes;
      }
      return new Response(null, { status: 404 });
    });
  return { app, millRegistry };
}

export type App = ReturnType<typeof createElysiaApp>["app"];

export function createApp(options: ServerOptions): LuupServer {
  const reportError = options.reportError ?? ((message, error) => console.error(message, error));
  const { app, millRegistry } = createElysiaApp(options);

  const fetchHandler = async (req: Request): Promise<Response> => {
    try {
      return applySecurityHeaders(await app.fetch(req));
    } catch (error) {
      reportError("request failed", error);
      const acceptHeader = req.headers.get("accept") ?? "";
      if (acceptHeader.includes("application/problem+json")) {
        return applySecurityHeaders(
          problemResponse(500, {
            code: "internal_error",
            title: "Internal Server Error",
            detail: "服务器内部错误。",
            instance: req.url,
          }),
        );
      }
      return applySecurityHeaders(json(500, { detail: "服务器内部错误。" }));
    }
  };

  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 0;

  const nodeServer = serve({
    fetch: fetchHandler,
    hostname,
    port,
  });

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
