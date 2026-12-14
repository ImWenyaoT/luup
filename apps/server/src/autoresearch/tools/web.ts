import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { withAssignment } from "./assignment.ts";

const MAX_WEB_FETCHES = 12;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CONTENT_CHARS = 10_000;
const MAX_REDIRECTS = 5;

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split("%", 1)[0]!;
  let addr = withoutZone.toLowerCase();

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex hextets.
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.includes(".")) {
    const tail = addr.slice(lastColon + 1);
    const parts = tail.split(".");
    if (parts.length !== 4) return null;
    const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (nums.some((n) => n < 0 || n > 255)) return null;
    const hi = ((nums[0]! << 8) | nums[1]!).toString(16);
    const lo = ((nums[2]! << 8) | nums[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (s: string): number[] | null => {
    if (!s) return [];
    const tokens = s.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isPrivateIpv6(host: string): boolean {
  if (host.includes("%")) return true; // Zone IDs are link-local/interface-scoped
  const g = parseIpv6Groups(host);
  if (!g) return true; // Malformed IPv6 -> fail closed
  const isZeroPrefix = (count: number) => {
    for (let i = 0; i < count; i++) if (g[i] !== 0) return false;
    return true;
  };
  // :: (unspecified) and ::1 (loopback)
  if (isZeroPrefix(7) && (g[7] === 0 || g[7] === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (isZeroPrefix(5) && g[5] === 0xffff) {
    return isPrivateIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // ::/96 (deprecated IPv4-compatible)
  if (isZeroPrefix(6)) return true;
  // 64:ff9b::/96 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) {
    return isPrivateIpv4Octets(g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8, g[2]! & 0xff);
  }
  // fe80::/10 (link-local), fec0::/10 (deprecated site-local), fc00::/7 (ULA), ff00::/8 (multicast)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  if ((g[0]! & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

function isPrivateIpAddress(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const ipv4 = cleaned.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4Octets(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]));
  }
  if (cleaned.includes(":")) {
    return isPrivateIpv6(cleaned);
  }
  return false;
}

function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".nip.io") ||
    host.endsWith(".sslip.io") ||
    host.endsWith(".xip.io") ||
    host === "metadata.goog"
  ) {
    return true;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) {
    return true;
  }
  if (host.includes(":")) {
    return isPrivateIpv6(host);
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4Octets(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]));
  }
  return false;
}

export function validatePublicHttpUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "unsupported_protocol" };
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "private_host_blocked" };
  }
  return { ok: true, url: parsed };
}

const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX = 512;
const dnsPrivateCache = new Map<string, { isPrivate: boolean; expiresAt: number }>();

async function dnsResolvesToPrivate(hostname: string): Promise<boolean> {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(bare) !== 0) return isPrivateIpAddress(bare);
  const now = Date.now();
  const cached = dnsPrivateCache.get(bare);
  if (cached && cached.expiresAt > now) return cached.isPrivate;
  let isPrivate = false;
  try {
    const records = await lookup(bare, { all: true, verbatim: true });
    for (const rec of records) {
      if (isPrivateIpAddress(rec.address)) {
        isPrivate = true;
        break;
      }
    }
  } catch {
    // Allow fetch to report network/DNS errors or mocked test domains without false blocking.
  }
  if (dnsPrivateCache.size >= DNS_CACHE_MAX) {
    const oldest = dnsPrivateCache.keys().next().value;
    if (oldest !== undefined) dnsPrivateCache.delete(oldest);
  }
  dnsPrivateCache.set(bare, { isPrivate, expiresAt: now + DNS_CACHE_TTL_MS });
  return isPrivate;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"');
}

/** 线性时间 O(N) HTML 文本与标题提取，免疫畸形未闭合标签/注释导致的 ReDoS。 */
export function extractTitleAndText(raw: string, contentType: string): { title: string; content: string } {
  if (!contentType.includes("html")) {
    return { title: "", content: raw.replace(/\s+/g, " ").trim() };
  }
  const lower = raw.toLowerCase();
  let title = "";
  const titleOpen = lower.indexOf("<title");
  if (titleOpen !== -1) {
    const titleTagEnd = lower.indexOf(">", titleOpen + 6);
    if (titleTagEnd !== -1) {
      const titleClose = lower.indexOf("</title>", titleTagEnd + 1);
      if (titleClose !== -1) {
        title = decodeHtmlEntities(raw.slice(titleTagEnd + 1, titleClose))
          .replace(/\s+/g, " ")
          .trim();
      }
    }
  }

  const out: string[] = [];
  const len = raw.length;
  let i = 0;
  while (i < len) {
    const lt = raw.indexOf("<", i);
    if (lt === -1) {
      out.push(raw.slice(i));
      break;
    }
    if (lt > i) {
      out.push(raw.slice(i, lt));
    }
    // HTML comment <!-- ... -->
    if (raw.startsWith("<!--", lt)) {
      const end = raw.indexOf("-->", lt + 4);
      if (end === -1) break; // Unclosed comment consumes rest in linear time
      out.push(" ");
      i = end + 3;
      continue;
    }
    // Skip <script>, <style>, <noscript> blocks linearly
    let skippedBlock = false;
    for (const tag of ["script", "style", "noscript"]) {
      if (lower.startsWith("<" + tag, lt)) {
        const nextChar = lower.charCodeAt(lt + 1 + tag.length);
        // Tag boundary: whitespace, '>', or '/'
        if (
          nextChar === 62 ||
          nextChar === 47 ||
          nextChar === 32 ||
          nextChar === 9 ||
          nextChar === 10 ||
          nextChar === 13
        ) {
          const closeIdx = lower.indexOf("</" + tag, lt + 1 + tag.length);
          if (closeIdx === -1) {
            i = len; // Unclosed block
          } else {
            const closeEnd = lower.indexOf(">", closeIdx + 2 + tag.length);
            i = closeEnd === -1 ? len : closeEnd + 1;
          }
          out.push(" ");
          skippedBlock = true;
          break;
        }
      }
    }
    if (skippedBlock) continue;

    const gt = raw.indexOf(">", lt + 1);
    if (gt === -1) {
      // Unclosed tag: emit remainder safely and stop
      break;
    }
    out.push(" ");
    i = gt + 1;
  }

  const stripped = decodeHtmlEntities(out.join("")).replace(/\s+/g, " ").trim();
  return { title, content: stripped };
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, truncated };
}

export const webFetch = defineTool({
  description: "Fetch a public HTTP/HTTPS webpage or primary source text and return clean text.",
  inputSchema: z.object({
    url: z.string().url(),
  }),
  execute: ({ url }, ctx) =>
    withAssignment("web", ctx, async ({ store, assignmentId, freeze }) => {
      const { abortSignal } = ctx;
      const initialCheck = validatePublicHttpUrl(url);
      if (!initialCheck.ok) {
        return { ok: false, error: initialCheck.error };
      }
      if (!store.reserveWebFetch(assignmentId, ctx.callId, MAX_WEB_FETCHES)) {
        return { ok: false, error: "web fetch budget exceeded (" + MAX_WEB_FETCHES + ")" };
      }

      const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;

      let currentUrl = initialCheck.url;
      let response: Response | undefined;
      for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
        if (await dnsResolvesToPrivate(currentUrl.hostname)) {
          return { ok: false, error: "private_host_blocked" };
        }
        try {
          response = await fetch(currentUrl.toString(), {
            signal,
            redirect: "manual",
            headers: { "user-agent": "LuupAutoresearch/0.1" },
          });
        } catch (error) {
          if (abortSignal?.aborted) throw error;
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location) {
            return { ok: false, status: response.status, error: `HTTP ${response.status}` };
          }
          if (hops === MAX_REDIRECTS) {
            return { ok: false, error: "too_many_redirects" };
          }
          let nextRaw: string;
          try {
            nextRaw = new URL(location, currentUrl).toString();
          } catch {
            return { ok: false, error: "invalid_redirect_url" };
          }
          const nextCheck = validatePublicHttpUrl(nextRaw);
          if (!nextCheck.ok) {
            return { ok: false, error: nextCheck.error };
          }
          currentUrl = nextCheck.url;
          continue;
        }
        break;
      }

      if (!response || !response.ok) {
        await response?.body?.cancel().catch(() => {});
        const status = response?.status ?? 0;
        return { ok: false, status, error: `HTTP ${status}` };
      }

      const { bytes, truncated: bodyTruncated } = await readBoundedResponseBytes(response, MAX_BODY_BYTES);
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const { title, content } = extractTitleAndText(decoded, contentType);
      if (!content.trim()) return { ok: false, error: "Page had no readable text" };
      const summary = content.slice(0, MAX_CONTENT_CHARS);
      const finalUrl = currentUrl.toString();
      const hit = freeze({
        source: "web",
        query: url,
        title: title || currentUrl.hostname,
        locator: "web:" + finalUrl,
        url: finalUrl,
        summary,
      });
      return {
        ok: true,
        url: hit.url,
        title: hit.title,
        content: summary,
        evidence_id: hit.evidenceId,
        truncated: content.length > MAX_CONTENT_CHARS || bodyTruncated,
      };
    }),
});
