import { documentSchema } from "../autoresearch/tools/documents.ts";

import { problemResponse } from "./problem-details.ts";

function invalidDocument(request: Request | undefined, code: string, detail: string, status = 422): Response {
  if (request?.headers.get("accept")?.includes("application/problem+json")) {
    return problemResponse(status, {
      code,
      detail,
      title: status === 413 ? "Content Too Large" : "Unprocessable Entity",
      instance: new URL(request.url).pathname,
    });
  }
  return Response.json({ detail }, { status });
}

const maxFileBytes = 16 * 1024 * 1024;
const maxUploadBytes = maxFileBytes + 128 * 1024;

export async function extractUploadedDocument(request: Request): Promise<Response> {
  const tooLarge = () => invalidDocument(request, "document_too_large", "单个文件最多 16 MB。", 413);
  if (Number(request.headers.get("content-length")) > maxUploadBytes) return tooLarge();
  let bytes = 0;
  const limited = request.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxUploadBytes) throw new Error("upload_too_large");
        controller.enqueue(chunk);
      },
    }),
  );
  try {
    const form = await new Response(limited, { headers: request.headers }).formData();
    const files = form.getAll("file");
    return await extractDocument({ file: files.length === 1 ? files[0] : null }, request);
  } catch {
    return bytes > maxUploadBytes ? tooLarge() : invalidDocument(request, "invalid_document", "无法读取上传的文件。");
  }
}

export async function extractDocument(body: unknown, request?: Request): Promise<Response> {
  const file = body && typeof body === "object" && "file" in body ? body.file : null;
  const fail = (code: string, detail: string, status = 422) => invalidDocument(request, code, detail, status);
  if (!(file instanceof File)) return fail("invalid_document", "请选择一个文件。");
  if (file.size > maxFileBytes) return fail("document_too_large", "单个文件最多 16 MB。", 413);
  if (!file.name.trim() || file.name.length > 250) return fail("invalid_document", "请选择有效的文件名。");
  try {
    let pages: string[];
    if (/\.pdf$/i.test(file.name)) {
      const { getDocumentProxy, extractText } = await import("unpdf");
      const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
      try {
        if (pdf.numPages > 400) return fail("document_too_long", "单个文件最多 400 页。");
        pages = (await extractText(pdf, { mergePages: false })).text;
      } finally {
        await pdf.loadingTask.destroy();
      }
    } else if (/\.(md|txt)$/i.test(file.name)) {
      pages = (await file.text()).split("\f");
    } else return fail("unsupported_document", "支持 PDF、TXT 和 Markdown 文件。");
    if (!pages.some((page) => page.trim()))
      return fail("empty_document", "没有提取到正文。扫描版 PDF 需要先做文字识别。");
    const parsed = documentSchema.safeParse({ name: file.name, pages });
    return parsed.success ? Response.json(parsed.data) : fail("document_too_long", "文件超过文本容量，请按章节拆分。");
  } catch {
    return fail("invalid_document", "无法读取文件，请检查文件是否损坏或加密。");
  }
}
