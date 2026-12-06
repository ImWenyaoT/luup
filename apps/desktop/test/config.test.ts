import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vitest";

import { desktopEntryUrl, healthUrl, loadDesktopConfig } from "../src/config.js";

test("开发态默认指向本机 API/Web 与 /", () => {
  const config = loadDesktopConfig({});
  assert.equal(config.mode, "dev");
  assert.equal(config.singleOrigin, false);
  assert.equal(config.apiOrigin, "http://127.0.0.1:8000");
  assert.equal(config.webOrigin, "http://127.0.0.1:3000");
  assert.equal(config.startPath, "/");
  assert.equal(config.manageServices, true);
  assert.equal(config.runtime, "deterministic");
  assert.equal(desktopEntryUrl(config), "http://127.0.0.1:3000/");
  assert.equal(healthUrl(config), "http://127.0.0.1:8000/health");
});

test("打包态默认单源、随机端口、live runtime 与内置资源路径", () => {
  const config = loadDesktopConfig(
    {},
    {
      isPackaged: true,
      userDataDir: "/tmp/luup-user-data",
      resourcesPath: "/Applications/Luup.app/Contents/Resources",
    },
  );
  assert.equal(config.mode, "packaged");
  assert.equal(config.singleOrigin, true);
  assert.equal(config.apiPort, 0);
  assert.equal(config.runtime, "live");
  assert.equal(config.apiOrigin, "http://127.0.0.1:0");
  assert.equal(config.webOrigin, "http://127.0.0.1:0");
  assert.equal(config.userDataDir, "/tmp/luup-user-data");
  assert.equal(
    config.bundleServerPath,
    path.join("/Applications/Luup.app/Contents/Resources", "server", "dist", "server.mjs"),
  );
  assert.equal(config.bundleWebDir, path.join("/Applications/Luup.app/Contents/Resources", "web"));
  assert.equal(desktopEntryUrl(config, "http://127.0.0.1:54321"), "http://127.0.0.1:54321/");
  assert.equal(healthUrl(config, "http://127.0.0.1:54321"), "http://127.0.0.1:54321/health");
});

test("环境变量覆盖 origin / path / manage / runtime", () => {
  const config = loadDesktopConfig({
    LUUP_API_ORIGIN: "http://127.0.0.1:9000/",
    LUUP_WEB_ORIGIN: "http://127.0.0.1:4000",
    LUUP_DESKTOP_START_PATH: "autoresearch",
    LUUP_DESKTOP_MANAGE_SERVICES: "0",
    LUUP_RUNTIME: "live",
    PORT: "9000",
  });
  assert.equal(config.apiOrigin, "http://127.0.0.1:9000");
  assert.equal(config.webOrigin, "http://127.0.0.1:4000");
  assert.equal(config.startPath, "/autoresearch");
  assert.equal(config.manageServices, false);
  assert.equal(config.runtime, "live");
  assert.equal(config.apiPort, 9000);
});
