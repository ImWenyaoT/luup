import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { createLiteratureTools } from "../src/autoresearch/tools/literature.ts";
import type { AutoresearchRuntime } from "../src/autoresearch/types.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const atomFeed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.11111v1</id>
    <title>Neutron Star Mergers</title>
    <summary>Observed kilonova signatures.</summary>
    <published>2024-01-10T00:00:00Z</published>
    <author><name>Ada Lovelace</name></author>
  </entry>
</feed>`;

const crossrefJson = {
  message: {
    items: [
      {
        DOI: "10.1000/test-doi",
        title: ["Kilonova Spectra"],
        issued: { "date-parts": [[2024, 2, 1]] },
        "container-title": ["ApJ"],
      },
    ],
  },
};

test("createLiteratureTools 检索 arXiv 与 Crossref 并冻结证据 ID", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("export.arxiv.org")) {
        return new Response(atomFeed, { status: 200 });
      }
      return new Response(JSON.stringify(crossrefJson), { status: 200 });
    }),
  );

  const runtime: AutoresearchRuntime = { evidence: [], critiques: [], webFetches: [] };
  const tools = createLiteratureTools(runtime);
  const toolOpts = (toolCallId: string) => ({ toolCallId, messages: [], context: undefined as never });

  const arxivRes = (await tools.arxiv_search.execute!({ query: "neutron star merger" }, toolOpts("a1"))) as {
    status: string;
    citations: Array<{ evidence_id: string; locator: string; year: number | null }>;
  };
  assert.equal(arxivRes.status, "succeeded");
  assert.equal(arxivRes.citations[0]?.evidence_id, "lit_0001");
  assert.equal(arxivRes.citations[0]?.locator, "arxiv:2401.11111v1");
  assert.equal(arxivRes.citations[0]?.year, 2024);

  const crossrefRes = (await tools.crossref_search.execute!({ query: "kilonova spectra" }, toolOpts("c1"))) as {
    status: string;
    citations: Array<{ evidence_id: string; locator: string; year: number | null }>;
  };
  assert.equal(crossrefRes.status, "succeeded");
  assert.equal(crossrefRes.citations[0]?.evidence_id, "lit_0002");
  assert.equal(crossrefRes.citations[0]?.locator, "doi:10.1000/test-doi");
  assert.equal(crossrefRes.citations[0]?.year, 2024);
  assert.equal(runtime.evidence.length, 2);
}, 15_000);
