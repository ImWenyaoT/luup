import { test, expect } from "vitest";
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
