import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const repoRoot = path.resolve(desktopRoot, "../..");

const serverBundle = path.join(repoRoot, "apps", "server", "dist", "server.mjs");
const eveBuild = path.join(repoRoot, "apps", "server", ".output");
const serverBundleMap = path.join(repoRoot, "apps", "server", "dist", "server.mjs.map");
const webOutDir = path.join(repoRoot, "apps", "web", "out");
const webIndex = path.join(webOutDir, "index.html");

if (!existsSync(serverBundle)) {
  throw new Error(`Missing bundled server at ${serverBundle}. Run "pnpm --filter @luup/server run build:bundle" first.`);
}
if (!existsSync(path.join(eveBuild, "server", "index.mjs"))) {
  throw new Error("Missing Eve server. Run pnpm --filter @luup/server build first.");
}
if (!existsSync(webIndex)) {
  throw new Error(`Missing static web export at ${webIndex}. Run "pnpm --filter @luup/frontend run build:static" first.`);
}

const resourcesDir = path.join(desktopRoot, "resources");
const targetServerDir = path.join(resourcesDir, "server");
const targetWebDir = path.join(resourcesDir, "web");

rmSync(resourcesDir, { recursive: true, force: true });
const distDir = path.join(targetServerDir, "dist");
mkdirSync(distDir, { recursive: true });
mkdirSync(targetWebDir, { recursive: true });

cpSync(serverBundle, path.join(distDir, "server.mjs"));
if (existsSync(serverBundleMap)) {
  cpSync(serverBundleMap, path.join(distDir, "server.mjs.map"));
}
cpSync(eveBuild, path.join(targetServerDir, ".output"), { recursive: true, dereference: true });
cpSync(webOutDir, targetWebDir, { recursive: true });

console.log(`Staged server + static web into ${resourcesDir}`);
