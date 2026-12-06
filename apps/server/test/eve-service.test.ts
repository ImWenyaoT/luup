import { EventEmitter, once } from "node:events";
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { startEveService } from "../src/eve-service.ts";

afterEach(() => vi.unstubAllEnvs());

async function entry(source: string) {
  const dir = await mkdtemp(join(tmpdir(), "luup-test-runtime-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "runtime.cjs");
  await writeFile(file, source);
  return file;
}

const httpRuntime = `
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer " + process.env.LUUP_EVE_TOKEN) return res.writeHead(401).end();
      res.end(JSON.stringify({ pid: process.pid, database: process.env.LUUP_DATABASE, args: process.argv.slice(2), cwd: process.cwd() }));
    });
    server.listen(Number(process.env.PORT), process.env.HOST, () => console.log("Listening on: " + process.env.WORKFLOW_LOCAL_BASE_URL));
`;

test("API 验证本机子服务身份、共享状态并在停止时清理临时数据", async () => {
  vi.stubEnv("LUUP_DATABASE", ":memory:");
  vi.stubEnv("LUUP_EVE_URL", "");
  vi.stubEnv("LUUP_EVE_TOKEN", "");
  const api = await entry(httpRuntime);
  const onExit = vi.fn();
  const service = await startEveService(api, pathToFileURL(api), onExit);
  const url = new URL("/eve/v1/info", process.env.LUUP_EVE_URL);
  const database = process.env.LUUP_DATABASE!;
  try {
    expect(url.hostname).toBe("127.0.0.1");
    expect((await fetch(url)).status).toBe(401);
    const info = await fetch(url, { headers: { authorization: "Bearer " + process.env.LUUP_EVE_TOKEN } });
    expect(await info.json()).toMatchObject({
      database,
      args: ["--eve-runtime", pathToFileURL(api).href],
      cwd: await realpath(database + ".eve"),
    });
    await access(database + ".eve");
  } finally {
    await service.stop();
  }
  await expect(fetch(url)).rejects.toThrow();
  await expect(access(dirname(database))).rejects.toThrow();
  expect(onExit).not.toHaveBeenCalled();
});

test("未绑定端口便退出的 Eve 不会发布令牌或留下可用服务", async () => {
  vi.stubEnv("LUUP_DATABASE", ":memory:");
  vi.stubEnv("LUUP_EVE_URL", "");
  vi.stubEnv("LUUP_EVE_TOKEN", "");
  const api = await entry("process.exit(3)");
  const onExit = vi.fn();
  await expect(startEveService(api, pathToFileURL(api), onExit)).rejects.toThrow("就绪前退出");
  expect(process.env.LUUP_EVE_URL).toBe("");
  expect(process.env.LUUP_EVE_TOKEN).toBe("");
  expect(onExit).not.toHaveBeenCalled();
});

test("Eve 意外退出时通知 API，持久化工作流目录保留", async () => {
  const api = await entry(httpRuntime);
  const database = join(dirname(api), "durable.db");
  vi.stubEnv("LUUP_DATABASE", database);
  vi.stubEnv("LUUP_EVE_URL", "");
  vi.stubEnv("LUUP_EVE_TOKEN", "");
  const events = new EventEmitter();
  const stopped = once(events, "stopped");
  const service = await startEveService(api, pathToFileURL(api), () => {
    events.emit("stopped");
  });
  try {
    const res = await fetch(process.env.LUUP_EVE_URL!, {
      headers: { authorization: "Bearer " + process.env.LUUP_EVE_TOKEN },
    });
    const { pid } = (await res.json()) as { pid: number };
    process.kill(pid, "SIGTERM");
    await stopped;
  } finally {
    await service.stop();
  }
  await access(database + ".eve");
});
