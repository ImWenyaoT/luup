import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".cjs", ".css", ".json", ".svg", ".txt", ".map"]);
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 256;
const MAX_SINGLE_CACHED_FILE = 4 * 1024 * 1024;

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

export type ResolvedStaticAsset = {
  status: number;
  etag: string;
  headers: Record<string, string>;
  body: Buffer;
  gzipBody: Buffer | null;
};

type CachedFileEntry = {
  realPath: string;
  mtimeMs: number;
  size: number;
  etag: string;
  body: Buffer;
  gzipBody: Buffer | null;
  ext: string;
  totalBytes: number;
};

type CachedRoot = {
  root: string;
  realRoot: string;
  checkedAt: number;
};

const rootCache = new Map<string, CachedRoot>();
const fileCache = new Map<string, CachedFileEntry>();
let fileCacheBytes = 0;

function isBypassPath(pathname: string): boolean {
  const normalized = pathname.replace(/^\/+/, "/");
  return (
    normalized === "/internal" ||
    normalized.startsWith("/internal/") ||
    normalized === "/api" ||
    normalized.startsWith("/api/") ||
    normalized === "/health" ||
    normalized === "/readyz"
  );
}

function resolveRoot(staticDir: string): { root: string; realRoot: string } | null {
  const now = Date.now();
  const cached = rootCache.get(staticDir);
  if (cached && now - cached.checkedAt < 5_000) {
    return { root: cached.root, realRoot: cached.realRoot };
  }
  const root = resolve(staticDir);
  if (!existsSync(root)) {
    rootCache.delete(staticDir);
    return null;
  }
  try {
    const realRoot = realpathSync(root);
    if (rootCache.size >= 32) rootCache.clear();
    rootCache.set(staticDir, { root, realRoot, checkedAt: now });
    return { root, realRoot };
  } catch {
    rootCache.delete(staticDir);
    return null;
  }
}

function safeResolveFile(
  root: string,
  realRoot: string,
  relPath: string,
): { realPath: string; mtimeMs: number; size: number } | null {
  const candidate = resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    return null;
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
    return null;
  }
  try {
    const st = statSync(realCandidate);
    return st.isFile() ? { realPath: realCandidate, mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

function cacheControlFor(pathname: string, ext: string): string {
  if (pathname.startsWith("/_next/static/")) {
    return "public, max-age=31536000, immutable";
  }
  if (ext === ".html") {
    return "no-cache";
  }
  return "public, max-age=3600";
}

function buildHeaders(pathname: string, ext: string, etag: string): Record<string, string> {
  return {
    "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    "cache-control": cacheControlFor(pathname, ext),
    etag,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...(ext === ".html"
      ? {
          "x-frame-options": "DENY",
          "content-security-policy": HTML_CSP,
        }
      : {}),
  };
}

function loadCachedFile(realPath: string, mtimeMs: number, size: number): CachedFileEntry {
  const cached = fileCache.get(realPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached;
  }
  const body = readFileSync(realPath);
  const ext = extname(realPath).toLowerCase();
  const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 16)}"`;
  const gzipBody = COMPRESSIBLE_EXTS.has(ext) && body.byteLength >= 1024 ? gzipSync(body, { level: 6 }) : null;
  const totalBytes = body.byteLength + (gzipBody?.byteLength ?? 0);
  const entry: CachedFileEntry = { realPath, mtimeMs, size, etag, body, gzipBody, ext, totalBytes };

  if (totalBytes <= MAX_SINGLE_CACHED_FILE) {
    if (cached) {
      fileCache.delete(realPath);
      fileCacheBytes = Math.max(0, fileCacheBytes - cached.totalBytes);
    }
    while (
      fileCache.size > 0 &&
      (fileCache.size >= MAX_CACHE_ENTRIES || fileCacheBytes + totalBytes > MAX_CACHE_BYTES)
    ) {
      const oldestKey = fileCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = fileCache.get(oldestKey);
      fileCache.delete(oldestKey);
      if (oldest) fileCacheBytes = Math.max(0, fileCacheBytes - oldest.totalBytes);
    }
    fileCache.set(realPath, entry);
    fileCacheBytes += totalBytes;
  }
  return entry;
}

type RouteLookupEntry = {
  realPath: string;
  status: number;
  effectivePathname: string;
  headers: Record<string, string>;
  asset: CachedFileEntry;
  checkedAt: number;
};

const routeCache = new Map<string, RouteLookupEntry>();

/** 解析静态资源（带内存缓存 + ETag + 预压缩 gzip），供高速 HTTP 直通与 Web Response 共用。 */
export function resolveStaticWebAsset(
  staticDir: string,
  rawPathname: string,
  method: string,
): ResolvedStaticAsset | null {
  if (method !== "GET" && method !== "HEAD") return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0") || isBypassPath(pathname)) {
    return null;
  }

  const routeKey = staticDir + "\0" + pathname;
  const now = Date.now();
  const cachedRoute = routeCache.get(routeKey);
  if (cachedRoute && now - cachedRoute.checkedAt < 2_000) {
    return {
      status: cachedRoute.status,
      etag: cachedRoute.asset.etag,
      headers: cachedRoute.headers,
      body: cachedRoute.asset.body,
      gzipBody: cachedRoute.asset.gzipBody,
    };
  }

  const roots = resolveRoot(staticDir);
  if (!roots) return null;
  const { root, realRoot } = roots;

  const trimmed = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  const candidates = trimmed === "" ? ["index.html"] : [trimmed, `${trimmed}.html`, join(trimmed, "index.html")];

  let found: { realPath: string; mtimeMs: number; size: number } | null = null;
  let status = 200;
  let effectivePathname = pathname;

  for (const rel of candidates) {
    const resolved = safeResolveFile(root, realRoot, rel);
    if (resolved) {
      found = resolved;
      break;
    }
  }

  if (!found && extname(trimmed) === "") {
    const notFound = safeResolveFile(root, realRoot, "404.html");
    if (notFound) {
      found = notFound;
      status = 404;
      effectivePathname = "/404.html";
    }
  }

  if (!found) {
    routeCache.delete(routeKey);
    return null;
  }

  const asset = loadCachedFile(found.realPath, found.mtimeMs, found.size);
  const headers = buildHeaders(effectivePathname, asset.ext, asset.etag);
  if (routeCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = routeCache.keys().next().value;
    if (oldestKey !== undefined) routeCache.delete(oldestKey);
  }
  routeCache.set(routeKey, { realPath: found.realPath, status, effectivePathname, headers, asset, checkedAt: now });

  return {
    status,
    etag: asset.etag,
    headers,
    body: asset.body,
    gzipBody: asset.gzipBody,
  };
}

/** 仅在显式配置 staticDir（桌面端单源托管）时服务静态导出前端资源。 */
export function serveStaticWeb(staticDir: string, rawPathname: string, method: string): Response | null {
  const asset = resolveStaticWebAsset(staticDir, rawPathname, method);
  if (!asset) return null;
  if (method === "HEAD") {
    return new Response(null, { status: asset.status, headers: asset.headers });
  }
  return new Response(new Uint8Array(asset.body), {
    status: asset.status,
    headers: asset.headers,
  });
}
