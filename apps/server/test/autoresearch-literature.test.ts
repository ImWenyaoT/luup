import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { arxivSearch, crossrefSearch } from "../src/autoresearch/tools/literature.ts";
import { delegatedResearch } from "./research-tool-context.ts";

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

test("原生文献工具检索 arXiv 与 Crossref 并冻结证据 ID", async () => {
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

  const { ctx, evidence } = delegatedResearch("literature");
  const arxivRes = (await arxivSearch.execute({ query: "neutron star merger" }, ctx("a1"))) as {
    status: string;
    citations: Array<{ evidence_id: string; locator: string; year: number | null }>;
  };
  assert.equal(arxivRes.status, "succeeded");
  assert.equal(arxivRes.citations[0]?.evidence_id, evidence()[0]?.evidenceId);
  assert.equal(arxivRes.citations[0]?.locator, "arxiv:2401.11111v1");
  assert.equal(arxivRes.citations[0]?.year, 2024);

  const crossrefRes = (await crossrefSearch.execute({ query: "kilonova spectra" }, ctx("c1"))) as {
    status: string;
    citations: Array<{ evidence_id: string; locator: string; year: number | null }>;
  };
  assert.equal(crossrefRes.status, "succeeded");
  assert.equal(crossrefRes.citations[0]?.evidence_id, evidence()[1]?.evidenceId);
  assert.equal(crossrefRes.citations[0]?.locator, "doi:10.1000/test-doi");
  assert.equal(crossrefRes.citations[0]?.year, 2024);
  assert.equal(evidence().length, 2);
}, 15_000);
