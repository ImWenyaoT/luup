import { documentSchema, maxDocumentChars, maxDocumentPages } from "../autoresearch/tools/documents.ts";

import { problemResponse } from "./problem-details.ts";

function invalidDocument(request: Request | undefined, code: string, detail: string, status = 422): Response {
  if (request?.headers.get("accept")?.includes("application/problem+json")) {
    return problemResponse(status, {
      code,
      detail,
      title: status === 413 ? "Content Too Large" : status === 429 ? "Too Many Requests" : "Unprocessable Entity",
      instance: new URL(request.url).pathname,
    });
  }
  return Response.json({ detail }, { status });
}

const maxFileBytes = 16 * 1024 * 1024;
const maxUploadBytes = maxFileBytes + 128 * 1024;
const maxMultipartParts = 16;
const maxConcurrentExtractions = 8;

let activeExtractions = 0;

function extractMultipartBoundary(contentType: string | null): Uint8Array | null {
  if (!contentType) return null;
  const match = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  const token = match?.[1] ?? match?.[2];
  if (!token || token.length > 200) return null;
  return new TextEncoder().encode("--" + token);
}

function countBoundaryMatches(buf: Uint8Array, needle: Uint8Array): number {
  const nLen = needle.byteLength;
  if (nLen === 0 || buf.byteLength < nLen) return 0;
  let count = 0;
  const limit = buf.byteLength - nLen;
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < nLen; j++) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    count++;
    i += nLen - 1;
  }
  return count;
}

export async function extractUploadedDocument(request: Request): Promise<Response> {
  if (activeExtractions >= maxConcurrentExtractions) {
    return invalidDocument(request, "too_many_uploads", "当前文件解析并发已满，请稍后重试。", 429);
  }
  const tooLarge = () => invalidDocument(request, "document_too_large", "单个文件最多 16 MB。", 413);
  const rawCl = request.headers.get("content-length");
  if (rawCl !== null && Number(rawCl) > maxUploadBytes) return tooLarge();

  const boundaryBytes = extractMultipartBoundary(request.headers.get("content-type"));
  let bytes = 0;
  let partCount = 0;
  let tail = new Uint8Array(0);
  let tooManyParts = false;

  const limited = request.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxUploadBytes) throw new Error("upload_too_large");
        if (boundaryBytes) {
          const combined = tail.byteLength > 0 ? Buffer.concat([tail, chunk]) : chunk;
          partCount += countBoundaryMatches(combined, boundaryBytes);
          if (partCount > maxMultipartParts + 2) {
            tooManyParts = true;
            throw new Error("too_many_parts");
          }
          const keep = Math.min(boundaryBytes.byteLength - 1, combined.byteLength);
          tail = keep > 0 ? combined.slice(combined.byteLength - keep) : new Uint8Array(0);
        }
        controller.enqueue(chunk);
      },
    }),
  );

  activeExtractions += 1;
  try {
    const form = await new Response(limited, { headers: request.headers }).formData();
    let totalFields = 0;
    for (const _ of form.keys()) {
      totalFields += 1;
      if (totalFields > maxMultipartParts) {
        return invalidDocument(request, "invalid_document", "上传表单字段过多，仅支持单文件上传。");
      }
    }
    const files = form.getAll("file");
    return await extractDocument({ file: files.length === 1 ? files[0] : null }, request);
  } catch {
    if (bytes > maxUploadBytes) return tooLarge();
    if (tooManyParts) return invalidDocument(request, "invalid_document", "上传表单字段过多，仅支持单文件上传。");
    return invalidDocument(request, "invalid_document", "无法读取上传的文件。");
  } finally {
    activeExtractions = Math.max(0, activeExtractions - 1);
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export async function extractDocument(body: unknown, request?: Request): Promise<Response> {
  const file = body && typeof body === "object" && "file" in body ? body.file : null;
  const fail = (code: string, detail: string, status = 422) => invalidDocument(request, code, detail, status);
  if (!(file instanceof File)) return fail("invalid_document", "请选择一个文件。");
  if (file.size > maxFileBytes) return fail("document_too_large", "单个文件最多 16 MB。", 413);
  if (!file.name.trim() || file.name.length > 250 || hasControlChars(file.name)) {
    return fail("invalid_document", "请选择有效的文件名。");
  }
  const tooLong = () => fail("document_too_long", "文件超过文本容量，请按章节拆分。");
  try {
    let pages: string[];
    if (/\.pdf$/i.test(file.name)) {
      const { getDocumentProxy } = await import("unpdf");
      const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
      try {
        if (pdf.numPages > maxDocumentPages) return fail("document_too_long", "单个文件最多 400 页。");
        pages = [];
        let chars = 0;
        for (let number = 1; number <= pdf.numPages; number++) {
          const page = await pdf.getPage(number);
          const text: string[] = [];
          for (const item of (await page.getTextContent()).items) {
            if (!("str" in item)) continue;
            const piece = item.hasEOL ? item.str + "\n" : item.str;
            chars += piece.length;
            if (chars > maxDocumentChars) return tooLong();
            text.push(piece);
          }
          pages.push(text.join(""));
        }
      } finally {
        await pdf.loadingTask.destroy();
      }
    } else if (/\.(md|txt)$/i.test(file.name)) {
      // Three UTF-8 bytes per UTF-16 code unit, plus an optional BOM.
      if (file.size > 3 * (maxDocumentChars + maxDocumentPages - 1) + 3) return tooLong();
      pages = (await file.text()).split("\f", maxDocumentPages + 1);
      if (pages.length > maxDocumentPages) return tooLong();
    } else return fail("unsupported_document", "支持 PDF、TXT 和 Markdown 文件。");
    if (!pages.some((page) => page.trim()))
      return fail("empty_document", "没有提取到正文。扫描版 PDF 需要先做文字识别。");
    const parsed = documentSchema.safeParse({ name: file.name, pages });
    return parsed.success ? Response.json(parsed.data) : tooLong();
  } catch {
    return fail("invalid_document", "无法读取文件，请检查文件是否损坏或加密。");
  }
}
