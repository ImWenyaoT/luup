import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";

import { createApp } from "../src/server.ts";
import { AutoresearchStore } from "../src/autoresearch/store/sqlite.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createStaticFixture(): string {
  const base = mkdtempSync(join(tmpdir(), "luup-static-web-"));
  const webDir = join(base, "web");
  const outsideFile = join(base, "secret.txt");
  const { mkdirSync, symlinkSync, writeFileSync } = require("node:fs");
  mkdirSync(join(webDir, "_next", "static"), { recursive: true });
  mkdirSync(join(webDir, "nested"), { recursive: true });
  writeFileSync(outsideFile, "TOP_SECRET", "utf8");
  writeFileSync(join(webDir, "index.html"), "<html><body>home</body></html>", "utf8");
  writeFileSync(join(webDir, "autoresearch.html"), "<html><body>autoresearch</body></html>", "utf8");
  writeFileSync(join(webDir, "nested", "index.html"), "<html><body>nested</body></html>", "utf8");
  writeFileSync(join(webDir, "404.html"), "<html><body>custom 404</body></html>", "utf8");
  writeFileSync(join(webDir, "_next", "static", "app.js"), "console.log('ok');", "utf8");
  symlinkSync(outsideFile, join(webDir, "leak.txt"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return webDir;
}

function startTestServer(staticDir?: string) {
  const store = new AutoresearchStore(":memory:");
  const server = createApp({ store, runtime: "deterministic", staticDir });
  cleanups.push(async () => {
    await server.stop(true);
    store.close();
  });
  return server;
}

test("staticDir 未配置时保持纯 API 404 JSON 行为", async () => {
  const server = startTestServer();
  await server.ready;

  const res = await server.fetch(new Request(`${server.url.origin}/`));
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type") ?? "", /json/);
});

test("staticDir 托管 /、.html 路由、nested/index.html、/_next/static 与 HEAD", async () => {
  const webDir = createStaticFixture();
  const server = startTestServer(webDir);
  await server.ready;

  const home = await server.fetch(new Request(`${server.url.origin}/`));
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(home.headers.get("cache-control"), "no-cache");
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.match(home.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.match(home.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await home.text(), /home/);

  const head = await server.fetch(new Request(`${server.url.origin}/`, { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const ar = await server.fetch(new Request(`${server.url.origin}/autoresearch`));
  assert.equal(ar.status, 200);
  assert.match(await ar.text(), /autoresearch/);

  const nested = await server.fetch(new Request(`${server.url.origin}/nested`));
  assert.equal(nested.status, 200);
  assert.match(await nested.text(), /nested/);

  const asset = await server.fetch(new Request(`${server.url.origin}/_next/static/app.js`));
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "application/javascript; charset=utf-8");
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
  assert.equal(asset.headers.get("content-security-policy"), null);
  assert.match(await asset.text(), /console\.log/);
});

test("拦截路径穿越与 symlink 越界，且不劫持 /api 与 /health", async () => {
  const webDir = createStaticFixture();
  const server = startTestServer(webDir);
  await server.ready;

  const traversal = await server.fetch(new Request(`${server.url.origin}/..%2Fsecret.txt`));
  assert.equal(traversal.status, 404);
  assert.doesNotMatch(await traversal.text(), /TOP_SECRET/);

  const symlinkEscape = await server.fetch(new Request(`${server.url.origin}/leak.txt`));
  assert.equal(symlinkEscape.status, 404);
  assert.doesNotMatch(await symlinkEscape.text(), /TOP_SECRET/);

  const apiMissing = await server.fetch(new Request(`${server.url.origin}/api/nonexistent`));
  assert.equal(apiMissing.status, 404);
  assert.match(apiMissing.headers.get("content-type") ?? "", /json/);

  const health = await server.fetch(new Request(`${server.url.origin}/health`));
  assert.equal(health.status, 200);

  const pageMissing = await server.fetch(new Request(`${server.url.origin}/missing-page`));
  assert.equal(pageMissing.status, 404);
  assert.match(await pageMissing.text(), /custom 404/);
});
