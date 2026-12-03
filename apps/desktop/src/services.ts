import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { desktopEntryUrl, healthUrl, type DesktopConfig } from "./config.js";

const here = path.dirname(fileURLToPath(import.meta.url));
/** apps/desktop/dist → repo root */
export const repoRoot = path.resolve(here, "../../..");

const MAX_LOG_LINES = 80;

export type ManagedServices = {
  api: ChildProcess | null;
  web: ChildProcess | null;
  waitUntilReady: () => Promise<{ apiOrigin: string; webOrigin: string }>;
  recentLogs: () => string[];
  stop: () => void;
};

export type StartManagedServicesOptions = {
  fetchImpl?: typeof fetch;
  execPath?: string;
};

export function parseServerReadyOrigin(line: string): string | null {
  const match = line.match(/luup api (https?:\/\/[^\s]+)/);
  return match ? match[1].replace(/\/$/, "") : null;
}

export function killProcessTree(child: ChildProcess | null): void {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {
      // 进程组已退出时回退到直接给子进程发信号。
    }
  }
  child.kill("SIGTERM");
}

function spawnWorkspaceScript(
  filter: "@luup/server" | "@luup/frontend",
  script: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  return spawn("pnpm", ["--filter", filter, "run", script], {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    detached: process.platform !== "win32",
    shell: process.platform === "win32",
  });
}

export async function waitForHttpOk(
  url: string,
  options: { timeoutMs?: number; intervalMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 400;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `timed out waiting for ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

function appendLines(buffer: string[], chunk: string): string[] {
  const lines = chunk
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  for (const line of lines) {
    buffer.push(line);
    if (buffer.length > MAX_LOG_LINES) buffer.shift();
  }
  return lines;
}

/** 按需拉起本机服务；打包态只起单源服务端进程，开发态拉起 API + Web。 */
export function startManagedServices(
  config: DesktopConfig,
  options: StartManagedServicesOptions = {},
): ManagedServices {
  const fetchImpl = options.fetchImpl;
  const logs: string[] = [];
  let readyPromise: Promise<{ apiOrigin: string; webOrigin: string }> | null = null;
  let apiChild: ChildProcess | null = null;
  let webChild: ChildProcess | null = null;

  const stop = () => {
    killProcessTree(apiChild);
    killProcessTree(webChild);
  };

  if (!config.manageServices) {
    return {
      api: null,
      web: null,
      recentLogs: () => [...logs],
      waitUntilReady: () => {
        readyPromise ??= waitForHttpOk(healthUrl(config), { timeoutMs: 15_000, fetchImpl }).then(() => ({
          apiOrigin: config.apiOrigin,
          webOrigin: config.webOrigin,
        }));
        return readyPromise;
      },
      stop,
    };
  }

  if (config.mode === "packaged") {
    const userDataDir = config.userDataDir;
    const bundleServerPath = config.bundleServerPath;
    const bundleWebDir = config.bundleWebDir;

    const bootPackaged = async (): Promise<{ apiOrigin: string; webOrigin: string }> => {
      if (!userDataDir) throw new Error("Packaged mode requires userDataDir");
      if (!bundleServerPath || !existsSync(bundleServerPath)) {
        throw new Error(`Bundled server not found: ${bundleServerPath ?? "(unset)"}`);
      }
      if (!bundleWebDir || !existsSync(bundleWebDir)) {
        throw new Error(`Bundled web directory not found: ${bundleWebDir ?? "(unset)"}`);
      }
      mkdirSync(userDataDir, { recursive: true });

      const child = spawn(options.execPath ?? process.execPath, [bundleServerPath], {
        cwd: userDataDir,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          PORT: String(config.apiPort),
          LUUP_HOSTNAME: "127.0.0.1",
          LUUP_RUNTIME: config.runtime,
          LUUP_DATABASE: path.join(userDataDir, "runtime", "luup.db"),
          LUUP_PROVIDER_CONFIG_PATH: path.join(userDataDir, "runtime", "provider-config.json"),
          LUUP_MCP_CONFIG_PATH: path.join(userDataDir, "runtime", "mcp-servers.json"),
          LUUP_STATIC_WEB_DIR: bundleWebDir,
        },
      });
      apiChild = child;

      const origin = await new Promise<string>((resolveReady, rejectReady) => {
        let settled = false;
        const finishError = (message: string) => {
          if (settled) return;
          settled = true;
          rejectReady(new Error(message));
        };

        child.stdout?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          process.stdout.write(text);
          for (const line of appendLines(logs, text)) {
            const parsed = parseServerReadyOrigin(line);
            if (parsed && !settled) {
              settled = true;
              resolveReady(parsed);
            }
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          process.stderr.write(text);
          appendLines(logs, text);
        });

        child.once("error", (err) => {
          finishError(`Failed to start server process: ${err.message}`);
        });

        child.once("exit", (code, signal) => {
          const tail = logs.slice(-8).join("\n");
          finishError(
            `Server exited before becoming ready (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `\n${tail}` : ""}`,
          );
        });
      });

      await waitForHttpOk(healthUrl(config, origin), { timeoutMs: 30_000, fetchImpl });
      return { apiOrigin: origin, webOrigin: origin };
    };

    readyPromise = bootPackaged();
    return {
      get api() {
        return apiChild;
      },
      web: null,
      recentLogs: () => [...logs],
      waitUntilReady: () => readyPromise!,
      stop,
    };
  }

  apiChild = spawnWorkspaceScript("@luup/server", config.runtime === "live" ? "dev:live" : "dev", {
    ...process.env,
    PORT: String(config.apiPort),
    LUUP_HOSTNAME: "127.0.0.1",
    LUUP_RUNTIME: config.runtime,
  });

  webChild = spawnWorkspaceScript("@luup/frontend", "dev", {
    ...process.env,
    PORT: String(config.webPort),
    LUUP_API_ORIGIN: config.apiOrigin,
  });

  return {
    api: apiChild,
    web: webChild,
    recentLogs: () => [...logs],
    waitUntilReady: () => {
      readyPromise ??= Promise.all([
        waitForHttpOk(healthUrl(config), { timeoutMs: 90_000, fetchImpl }),
        waitForHttpOk(desktopEntryUrl(config), { timeoutMs: 90_000, fetchImpl }),
      ]).then(() => ({
        apiOrigin: config.apiOrigin,
        webOrigin: config.webOrigin,
      }));
      return readyPromise;
    },
    stop,
  };
}
