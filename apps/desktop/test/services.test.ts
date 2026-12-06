import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";

import { loadDesktopConfig } from "../src/config.js";
import { parseServerReadyOrigin, startManagedServices, waitForHttpOk } from "../src/services.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

test("manageServices=0 时不拉起子进程", () => {
  const managed = startManagedServices(loadDesktopConfig({ LUUP_DESKTOP_MANAGE_SERVICES: "0" }));
  assert.equal(managed.api, null);
  assert.equal(managed.web, null);
  managed.stop();
});

test("parseServerReadyOrigin 解析服务端就绪地址", () => {
  assert.equal(
    parseServerReadyOrigin("luup api http://127.0.0.1:51234/ · runtime=deterministic（不花钱）"),
    "http://127.0.0.1:51234",
  );
  assert.equal(parseServerReadyOrigin("unrelated log line"), null);
});

test("waitForHttpOk 对立即成功的 URL 返回，超时则报错", async () => {
  await waitForHttpOk("http://127.0.0.1:8000/health", {
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });

  await assert.rejects(
    () =>
      waitForHttpOk("http://127.0.0.1:1/health", {
        timeoutMs: 120,
        intervalMs: 25,
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    /timed out/,
  );
});

test("packaged 模式拉起单源子进程、解析动态端口并可干净停止", async () => {
  const work = mkdtempSync(path.join(tmpdir(), "luup-desktop-pkg-"));
  const resourcesPath = path.join(work, "resources");
  const userDataDir = path.join(work, "userData");
  const serverDir = path.join(resourcesPath, "server", "dist");
  const webDir = path.join(resourcesPath, "web");
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });
  writeFileSync(path.join(webDir, "index.html"), "<html></html>", "utf8");
  writeFileSync(
    path.join(serverDir, "server.mjs"),
    [
      'console.log("luup api http://127.0.0.1:54321 · runtime=" + process.env.LUUP_RUNTIME);',
      'console.log("db=" + process.env.LUUP_DATABASE);',
      "setInterval(() => {}, 1000);",
      'process.on("SIGTERM", () => process.exit(0));',
    ].join("\n"),
    "utf8",
  );
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));

  const config = loadDesktopConfig({ LUUP_RUNTIME: "deterministic" }, { isPackaged: true, userDataDir, resourcesPath });
  const managed = startManagedServices(config, {
    execPath: process.execPath,
    fetchImpl: async (url) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      assert.equal(target, "http://127.0.0.1:54321/health");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  cleanups.push(() => managed.stop());

  const ready = await managed.waitUntilReady();
  assert.equal(ready.apiOrigin, "http://127.0.0.1:54321");
  assert.equal(ready.webOrigin, "http://127.0.0.1:54321");
  assert.ok(managed.api !== null);
  assert.equal(managed.web, null);

  const exited = new Promise<number | null>((resolveExit) => {
    managed.api!.once("exit", (code) => resolveExit(code));
  });
  managed.stop();
  const code = await exited;
  if (process.platform !== "win32") assert.equal(code, 0);
});
