import { tool } from "ai";
import { z } from "zod";

import type { AutoresearchRuntime, EvidenceHit } from "../types.ts";

const MAX_WEB_FETCHES = 12;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CONTENT_CHARS = 10_000;

export type WebFetcher = (
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<Response>;

const defaultWebFetcher: WebFetcher = (url, init) => fetch(url, init);

function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") {
    return true;
  }
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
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

function extractTitleAndText(raw: string, contentType: string): { title: string; content: string } {
  if (!contentType.includes("html")) {
    return { title: "", content: raw.replace(/\s+/g, " ").trim() };
  }
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const stripped = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
  return { title, content: stripped };
}

function nextEvidenceId(runtime: AutoresearchRuntime): string {
  // web_ 前缀：与 literature 工人错开，避免 Engine 合并时 ID 碰撞。
  return `${runtime.evidencePrefix ?? ""}web_${String(runtime.evidence.length + 1).padStart(4, "0")}`;
}

/** 零外部 CLI 依赖的内置网页抓取与证据冻结工具。 */
export function createWebTools(runtime: AutoresearchRuntime, fetcher: WebFetcher = defaultWebFetcher) {
  const fetchedPages = new Set<string>();
  return {
    web_fetch: tool({
      description: "Fetch a public HTTP/HTTPS webpage or primary source text and return clean text.",
      inputSchema: z.object({
        url: z.string().url(),
      }),
      execute: async ({ url }, { abortSignal }) => {
        if (runtime.webFetches.length >= MAX_WEB_FETCHES) {
          return { ok: false, error: `web fetch budget exceeded (${MAX_WEB_FETCHES})` };
        }
        const check = validatePublicHttpUrl(url);
        if (!check.ok) {
          return { ok: false, error: check.error };
        }
        runtime.webFetches.push(check.url.toString());

        const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
        let response: Response;
        try {
          response = await fetcher(check.url.toString(), {
            signal,
            headers: { "user-agent": "LuupAutoresearch/0.1" },
          });
        } catch (error) {
          if (abortSignal?.aborted) throw error;
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (!response.ok) {
          return { ok: false, status: response.status, error: `HTTP ${response.status}` };
        }

        const buf = new Uint8Array(await response.arrayBuffer());
        const sliced = buf.byteLength > MAX_BODY_BYTES ? buf.subarray(0, MAX_BODY_BYTES) : buf;
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(sliced);
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const { title, content } = extractTitleAndText(decoded, contentType);
        if (content.trim()) fetchedPages.add(check.url.toString());
        const truncated = content.length > MAX_CONTENT_CHARS || buf.byteLength > MAX_BODY_BYTES;
        return {
          ok: true,
          url: check.url.toString(),
          title,
          content: content.slice(0, MAX_CONTENT_CHARS),
          truncated,
        };
      },
    }),

    web_record_finding: tool({
      description: "Freeze a grounded web finding into the evidence ledger after reading a page.",
      inputSchema: z.object({
        title: z.string().min(1),
        url: z.string().url(),
        summary: z.string().min(1).max(2000),
        query: z.string().min(1),
      }),
      execute: async ({ title, url, summary, query }) => {
        const check = validatePublicHttpUrl(url);
        if (!check.ok) {
          return { ok: false, error: check.error };
        }
        if (!fetchedPages.has(check.url.toString())) return { ok: false, error: "fetch_page_first" };
        const hit: EvidenceHit = {
          evidenceId: nextEvidenceId(runtime),
          source: "web",
          query,
          title,
          locator: `web:${check.url.toString()}`,
          url: check.url.toString(),
          summary,
        };
        runtime.evidence.push(hit);
        return {
          evidence_id: hit.evidenceId,
          title: hit.title,
          locator: hit.locator,
          url: hit.url,
        };
      },
    }),
  };
}
