import { defineTool } from "eve/tools";
import { z } from "zod";

import { withAssignment } from "./assignment.ts";

const MAX_WEB_FETCHES = 12;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CONTENT_CHARS = 10_000;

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

export const webFetch = defineTool({
  description: "Fetch a public HTTP/HTTPS webpage or primary source text and return clean text.",
  inputSchema: z.object({
    url: z.string().url(),
  }),
  execute: ({ url }, ctx) =>
    withAssignment("web", ctx, async ({ store, assignmentId, freeze }) => {
      const { abortSignal } = ctx;
      const check = validatePublicHttpUrl(url);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
      if (!store.reserveWebFetch(assignmentId, ctx.callId, MAX_WEB_FETCHES)) {
        return { ok: false, error: "web fetch budget exceeded (" + MAX_WEB_FETCHES + ")" };
      }

      const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetch(check.url.toString(), {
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
      if (!content.trim()) return { ok: false, error: "Page had no readable text" };
      const summary = content.slice(0, MAX_CONTENT_CHARS);
      const hit = freeze({
        source: "web",
        query: url,
        title: title || check.url.hostname,
        locator: "web:" + check.url.toString(),
        url: check.url.toString(),
        summary,
      });
      return {
        ok: true,
        url: hit.url,
        title: hit.title,
        content: summary,
        evidence_id: hit.evidenceId,
        truncated: content.length > MAX_CONTENT_CHARS || buf.byteLength > MAX_BODY_BYTES,
      };
    }),
});
