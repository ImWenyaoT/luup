import { test, expect, vi } from "vitest";
import { extractDocument } from "../src/api/documents.ts";
import { getDocumentProxy } from "unpdf";

vi.mock("unpdf", () => ({ getDocumentProxy: vi.fn() }));
import { readDocumentPage, searchDocumentPages } from "../src/autoresearch/tools/documents.ts";
import { arxivSearch } from "../src/autoresearch/tools/literature.ts";
import { webFetch } from "../src/autoresearch/tools/web.ts";
import { delegatedResearch } from "./research-tool-context.ts";

test("Eve 附件子会话仅能读取绑定票据的资料，读页重放保留同一条原文证据", async () => {
  const { ctx, evidence } = delegatedResearch("documents", [{ name: "方法.txt", pages: ["方法", "有 42 个样本。"] }]);
  const search = await searchDocumentPages.execute({ phrase: "42" }, ctx("s"));
  expect(search).toMatchObject({ matches: [{ document: 1, page: 2, offset: 0 }] });
  expect(evidence()).toHaveLength(0);
  for (const id of ["read1", "read2"]) {
    expect(await readDocumentPage.execute({ document: 1, page: 2 }, ctx(id))).toMatchObject({
      evidence_id: "doc_1_p2_0",
      text: "有 42 个样本。",
    });
  }
  expect(evidence()).toMatchObject([{ source: "document", summary: "有 42 个样本。" }]);
  await expect(arxivSearch.execute({ query: "unexpected" }, ctx("lit"))).rejects.toThrow("source scope");
  await expect(webFetch.execute({ url: "https://example.org" }, ctx("web"))).rejects.toThrow("source scope");
});

test("补查轮拒绝已经结束的子会话，按文档与物理页序返回前 30 项，Unicode 偏移按 UTF-16 计算", async () => {
  const docs = [
    { name: "a", pages: ["📄".repeat(250) + "Évidence", ""] },
    { name: "b", pages: Array(40).fill("证据 évidence") as string[] },
  ];
  const { ctx, store, ticket } = delegatedResearch("documents", docs);
  const first = await searchDocumentPages.execute({ phrase: "ÉVIDENCE" }, ctx("search"));
  expect(first).toMatchObject({
    matches: [
      { document: 1, page: 1, offset: 50 },
      ...Array.from({ length: 29 }, (_, i) => ({ document: 2, page: i + 1, offset: 0 })),
    ],
  });
  store.updateResearchTicket(ticket.id, (t) => {
    const previous = t.assignments[0]!;
    previous.status = "completed";
    t.assignments.push({ ...previous, id: "second", round: 2, status: "running", sessionId: "" });
  });
  await expect(readDocumentPage.execute({ document: 1, page: 1 }, ctx("late"))).rejects.toThrow(
    "Inactive research assignment",
  );
  const secondCtx = ctx("followup");
  await expect(
    readDocumentPage.execute(
      { document: 2, page: 3 },
      { ...secondCtx, session: { ...secondCtx.session, id: "unregistered" } },
    ),
  ).rejects.toThrow("Inactive research assignment");
  store.updateResearchTicket(ticket.id, (t) => {
    t.assignments.find((a) => a.id === "second")!.sessionId = "second-child";
  });
  await expect(
    readDocumentPage.execute(
      { document: 2, page: 3 },
      { ...secondCtx, session: { ...secondCtx.session, id: "second-child" } },
    ),
  ).resolves.toMatchObject({ evidence_id: "doc_2_p3_0", text: "证据 évidence" });
});

test("上传允许带 BOM 的 50 万中文字与 400 个物理页，超出正文或页数时立即拒绝", async () => {
  const pages = ["研".repeat(500000), ...Array.from({ length: 399 }, () => "")];
  const file = new File(["\uFEFF", pages.join("\f")], "中文.md");
  const full = await extractDocument({ file });
  expect(full.status).toBe(200);
  expect((await full.json()).pages).toEqual(pages);
  for (const input of ["a".repeat(500001), "x\f".repeat(400), "a".repeat(2_000_000)]) {
    const response = await extractDocument(
      { file: new File([input], "long.txt") },
      new Request("http://localhost/upload", { headers: { accept: "application/problem+json" } }),
    );
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("document_too_long");
  }
});

test("超过 PDF 正文限额时停止逐页提取并释放 PDF", async () => {
  const getPage = vi.fn(async () => ({
    getTextContent: async () => ({ items: [{ str: "x".repeat(500001), hasEOL: false }] }),
  }));
  const destroy = vi.fn(async () => {});
  vi.mocked(getDocumentProxy).mockResolvedValueOnce({
    numPages: 400,
    getPage,
    loadingTask: { destroy },
  } as unknown as Awaited<ReturnType<typeof getDocumentProxy>>);
  const response = await extractDocument({ file: new File(["fixture"], "long.pdf") });
  expect(response.status).toBe(422);
  expect(getPage).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledTimes(1);
});
