import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

async function loopbackPort(): Promise<number> {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  await new Promise<void>((done, reject) => socket.close((error) => (error ? reject(error) : done())));
  if (!address || typeof address === "string") throw new Error("无法为 Eve 分配端口。");
  return address.port;
}

export async function startEveService(apiEntry: string, eveEntry: URL, onExit: () => void) {
  const port = await loopbackPort();
  const url = `http://127.0.0.1:${port}`;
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
    WORKFLOW_LOCAL_BASE_URL: url,
    HOST: "127.0.0.1",
    NITRO_HOST: "127.0.0.1",
    PORT: String(port),
    NITRO_PORT: String(port),
    NITRO_UNIX_SOCKET: "",
    EVE_DEV: "",
    WORKFLOW_TARGET_WORLD: "local",
    WORKFLOW_QUEUE_AUTH: "on",
  };
  // Nitro suppresses its listening notice in CI/test processes. Its own notice
  // confirms socket ownership before the API sends a bearer token to this port.
  delete env.CI;
  delete env.TEST;
  const child = fork(apiEntry, ["--eve-runtime", eveEntry.href], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  const output = createInterface({ input: child.stdout! });
  const started = new Promise<void>((done) => {
    output.on("line", (line) => {
      if (line.includes("Listening on:") && line.includes(url)) done();
      else process.stdout.write(line + "\n");
    });
  });
  let stopping = false;
  let ready = false;
  const exited = new Promise<void>((done) => {
    child.once("exit", () => {
      if (ready && !stopping) onExit();
      done();
    });
    child.once("error", () => {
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
    const expired = AbortSignal.timeout(30_000);
    await Promise.race([
      started,
      exited.then(() => {
        throw new Error("本机 Eve 服务在就绪前退出。");
      }),
      once(expired, "abort").then(() => {
        throw new Error("本机 Eve 服务启动超时。");
      }),
    ]);
    const response = await fetch(url + "/eve/v1/info", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`本机 Eve 服务认证失败 (HTTP ${response.status})。`);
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
