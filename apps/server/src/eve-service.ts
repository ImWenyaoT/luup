import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Nitro owns its socket. Report the kernel-assigned port over the fork's private
// IPC channel as soon as Node binds it, before Workflow dispatches any callbacks.
export async function runEveChild(entry: string) {
  const bound = channel("tracing:net.server.listen:asyncEnd");
  function report(event: unknown) {
    if (!event || typeof event !== "object" || !("server" in event) || !(event.server instanceof Server)) return;
    const address = event.server.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1") return;
    bound.unsubscribe(report);
    process.env.PORT = String(address.port);
    process.env.NITRO_PORT = process.env.PORT;
    process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${address.port}`;
    process.send?.(address.port);
  }
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  bound.subscribe(report);
  try {
    await import(entry);
  } catch (error) {
    bound.unsubscribe(report);
    throw error;
  }
}

export async function startEveService(apiEntry: string, eveEntry: URL, onExit: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const token = randomBytes(32).toString("base64url");
  const transient = process.env.LUUP_DATABASE === ":memory:" ? await mkdtemp(join(tmpdir(), "luup-eve-")) : null;
  const database = transient
    ? join(transient, "luup.db")
    : resolve(process.env.LUUP_DATABASE || "outputs/runtime/luup.db");
  const state = database + ".eve";
  await mkdir(state, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LUUP_DATABASE: database,
    LUUP_EVE_TOKEN: token,
    LUUP_PROVIDER_CONFIG_PATH: resolve(process.env.LUUP_PROVIDER_CONFIG_PATH || "outputs/runtime/provider-config.json"),
    LUUP_MCP_CONFIG_PATH: resolve(process.env.LUUP_MCP_CONFIG_PATH || "outputs/runtime/mcp-servers.json"),
    LUUP_SIWC_SESSION: resolve(process.env.LUUP_SIWC_SESSION || "outputs/runtime/siwc-session.json"),
    LUUP_SIWC_HOST_ID: resolve(process.env.LUUP_SIWC_HOST_ID || "outputs/runtime/siwc-host-id"),
    WORKFLOW_LOCAL_BASE_URL: "",
    HOST: "127.0.0.1",
    NITRO_HOST: "127.0.0.1",
    PORT: "0",
    NITRO_PORT: "0",
    NITRO_UNIX_SOCKET: "",
    EVE_DEV: "",
    WORKFLOW_TARGET_WORLD: "local",
    WORKFLOW_QUEUE_AUTH: "on",
  };
  const child = fork(apiEntry, ["--eve-runtime", eveEntry.href], {
    cwd: state,
    execArgv: [],
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let stopping = false;
  let ready = false;
  const exited = new Promise<void>((done) => {
    child.once("close", () => {
      if (ready && !stopping) onExit();
      done();
    });
  });
  const stop = async () => {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    await exited;
    clearTimeout(timer);
    if (transient) await rm(transient, { recursive: true, force: true });
  };
  try {
    const timeout = AbortSignal.timeout(30_000);
    const startup = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const port: unknown = await Promise.race([
      once(child, "message", { signal: startup }).then(([port]) => port),
      exited.then(() => {
        throw new Error("本机 Eve 服务在就绪前退出。");
      }),
    ]);
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("本机 Eve 服务返回了无效端口。");
    }
    const url = `http://127.0.0.1:${port}`;
    const response = await fetch(url + "/eve/v1/info", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.any([startup, AbortSignal.timeout(5000)]),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`本机 Eve 服务认证失败 (HTTP ${response.status})。`);
    startup.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("本机 Eve 服务在就绪前退出。");
    ready = true;
    process.env.LUUP_EVE_URL = url;
    process.env.LUUP_EVE_TOKEN = token;
    process.env.LUUP_DATABASE = database;
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
