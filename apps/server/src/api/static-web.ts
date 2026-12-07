import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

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

function isBypassPath(pathname: string): boolean {
  return (
    pathname === "/internal" ||
    pathname.startsWith("/internal/") ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/health" ||
    pathname === "/readyz"
  );
}

function safeResolveFile(root: string, realRoot: string, relPath: string): string | null {
  const candidate = resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    return null;
  }
  if (!existsSync(candidate)) return null;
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
    return statSync(realCandidate).isFile() ? realCandidate : null;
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

function fileResponse(filePath: string, pathname: string, status: number, method: string): Response {
  const ext = extname(filePath).toLowerCase();
  const headers: Record<string, string> = {
    "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    "cache-control": cacheControlFor(pathname, ext),
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...(ext === ".html"
      ? {
          "x-frame-options": "DENY",
          "content-security-policy": HTML_CSP,
        }
      : {}),
  };
  if (method === "HEAD") {
    return new Response(null, { status, headers });
  }
  return new Response(readFileSync(filePath), { status, headers });
}

/** 仅在显式配置 staticDir（桌面端单源托管）时服务静态导出前端资源。 */
export function serveStaticWeb(staticDir: string, rawPathname: string, method: string): Response | null {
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

  const root = resolve(staticDir);
  if (!existsSync(root)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return null;
  }

  const trimmed = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  const candidates = trimmed === "" ? ["index.html"] : [trimmed, `${trimmed}.html`, join(trimmed, "index.html")];

  for (const rel of candidates) {
    const filePath = safeResolveFile(root, realRoot, rel);
    if (filePath) {
      return fileResponse(filePath, pathname, 200, method);
    }
  }

  if (extname(trimmed) === "") {
    const notFoundPath = safeResolveFile(root, realRoot, "404.html");
    if (notFoundPath) {
      return fileResponse(notFoundPath, "/404.html", 404, method);
    }
  }

  return null;
}
