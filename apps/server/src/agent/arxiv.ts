import { XMLParser } from "fast-xml-parser";

import { createRateLimiter } from "./rate-limit.ts";

export type EvidenceStatus =
  | "succeeded"
  | "partial"
  | "empty"
  | "refused"
  | "rate_limited"
  | "source_unavailable"
  | "timeout"
  | "failed";

export type ArxivRecord = {
  arxivId: string;
  title: string;
  url: string;
  summary: string;
  authors: string[];
  published: string;
};

export type ArxivSearchResult = {
  query: string;
  status: EvidenceStatus;
  resultSummary: string;
  records: ArxivRecord[];
  /** 排障用的执行现场，不进 Artifact。 */
  execution: Record<string, unknown>;
};

const ENDPOINT = "https://export.arxiv.org/api/query";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// 沿用 Python 期 `app/agent/tools/arxiv.py`（ADR-0004 已删）的 `httpx.Timeout(30.0)` 同一个数。
// 原值 10s 是拍脑袋的：canary 现场两次 `arxiv_search` 都卡在这条线上超时，而同一时刻
// arXiv 直连是健康的（简单查询 1.3–1.6s）——超的不是网络，是模型生成的复杂检索式，
// 那类查询在 arXiv 上要 3–10s+。10s 把「慢查询」误判成了「服务不可达」。
const CALL_TIMEOUT_MS = 30_000;

// arXiv 官方要求同源请求间隔 ≥3 秒，超了直接 429。这把闸是**模块级**的：
// 整个进程共用一个发号窗口，不管有多少个并发角色在检索。
// 绕过这个适配器直接打 arXiv 会把整台机器的 IP 打进临时封禁（表现是不给响应，不是 429）。
const MIN_INTERVAL_MS = 3_000;
const acquire = createRateLimiter(MIN_INTERVAL_MS);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  isArray: (name) => name === "entry" || name === "author" || name === "link",
});

function textOf(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object" && "#text" in value) {
    return textOf((value as { "#text": unknown })["#text"]);
  }
  return "";
}

/** 把一个 Atom entry 变成可引用记录；缺关键字段就返回 null，由调用方计入 partial。 */
function toRecord(entry: Record<string, unknown> | null | undefined): ArxivRecord | null {
  if (!entry || typeof entry !== "object") return null;
  const rawId = textOf(entry.id);
  const title = textOf(entry.title);
  if (!rawId || !title) return null;
  // id 形如 http://arxiv.org/abs/2301.12345v2
  const match = /arxiv\.org\/abs\/(.+)$/.exec(rawId);
  if (!match) return null;
  const arxivId = match[1]!;
  const rawAuthors = Array.isArray(entry.author) ? entry.author : [entry.author];
  const authors = rawAuthors
    .map((item: unknown) => textOf((item as { name?: unknown })?.name))
    .filter((name: string) => name.length > 0);
  return {
    arxivId,
    title,
    // 统一用 https 的 abs 链接，别原样透传 arXiv 返回的 http。
    url: `https://arxiv.org/abs/${arxivId}`,
    summary: textOf(entry.summary),
    authors,
    published: textOf(entry.published),
  };
}

function failure(
  query: string,
  status: EvidenceStatus,
  resultSummary: string,
  execution: Record<string, unknown> = {},
): ArxivSearchResult {
  return { query, status, resultSummary, records: [], execution };
}

/** 检索 arXiv。任何失败都编码成 status 返回，不抛异常 —— 调用方要的是可审计的结局，
 *  不是一个会炸掉整个 Attempt 的异常。 */
export async function searchArxiv(
  rawQuery: string,
  options: {
    maxResults?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    /** 仅供离线测试把等待压到 0。真实调用别传 —— 默认就是官方要求的 3 秒。 */
    minIntervalMs?: number;
  } = {},
): Promise<ArxivSearchResult> {
  const query = rawQuery.split(/\s+/).filter(Boolean).join(" ");
  if (!query) return failure("<empty>", "refused", "arXiv query is empty");
  const maxResults = Math.min(Math.max(options.maxResults ?? 5, 1), 20);
  const doFetch = options.fetchImpl ?? fetch;

  const url = new URL(ENDPOINT);
  url.searchParams.set("search_query", `all:${query}`);
  url.searchParams.set("start", "0");
  url.searchParams.set("max_results", String(maxResults));
  url.searchParams.set("sortBy", "relevance");
  url.searchParams.set("sortOrder", "descending");

  await acquire(options.minIntervalMs, options.signal);
  const startedAt = Date.now();
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    response = await doFetch(url, {
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      headers: { "user-agent": "luup-agents-spike/0.1 (research prototype)" },
    });
  } catch (error) {
    // Attempt 取消必须一路抛回 Runner，不能伪装成一次普通检索失败后继续执行工具。
    if (options.signal?.aborted) throw error;
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return failure(query, "timeout", "arXiv search exceeded its deadline", {
        request_url: url.toString(),
        elapsed_ms: Date.now() - startedAt,
      });
    }
    return failure(query, "failed", "arXiv search failed before producing records", {
      request_url: url.toString(),
      exception_type: name || "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const execution: Record<string, unknown> = {
    request_url: url.toString(),
    http_status: response.status,
    elapsed_ms: Date.now() - startedAt,
  };

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return failure(
      query,
      response.status === 429 ? "rate_limited" : "source_unavailable",
      `arXiv returned HTTP ${response.status}`,
      execution,
    );
  }

  let entries: any[];
  try {
    const rawXml = await readBoundedText(response, MAX_RESPONSE_BYTES);
    const feed = parser.parse(rawXml)?.feed;
    entries = Array.isArray(feed?.entry) ? feed.entry : [];
  } catch (error) {
    return failure(query, "failed", "arXiv returned unparsable Atom", {
      ...execution,
      exception_type: error instanceof Error ? error.name : "Error",
    });
  }

  const records = entries.map(toRecord).filter((item): item is ArxivRecord => item !== null);
  if (records.length === 0) {
    return { query, status: "empty", resultSummary: "arXiv returned no valid records", records, execution };
  }
  // 有 entry 被丢掉 = 部分成功。这个区分要留住：partial 和 succeeded 对下游是两回事。
  const status: EvidenceStatus = records.length < entries.length ? "partial" : "succeeded";
  return {
    query,
    status,
    resultSummary:
      status === "partial"
        ? `arXiv returned ${records.length} citable record(s), ${entries.length - records.length} unusable`
        : `arXiv returned ${records.length} citable record(s)`,
    records,
    execution,
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Response exceeded maximum size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks, total));
}

/** arXiv 的 `published` 是 ISO 时间戳；取发表年份供引用元数据比对。 */
export function publishedYear(published: string): number | null {
  const match = /^(\d{4})-/.exec(published.trim());
  return match ? Number(match[1]) : null;
}
