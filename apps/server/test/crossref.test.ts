import assert from "node:assert/strict";
import { test } from "vitest";

import { searchCrossref } from "../src/agent/crossref.ts";

const work = (doi: string, title: string, extra: Record<string, unknown> = {}) => ({
  DOI: doi,
  title: [title],
  author: [{ given: "Ada", family: "Lovelace" }],
  issued: { "date-parts": [[2024, 3, 1]] },
  "container-title": ["Journal of Fixtures"],
  ...extra,
});

function respond(body: unknown, init: ResponseInit = {}): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status: 200, ...init })) as unknown as typeof fetch;
}

test("maps a Crossref result to a DOI-backed citable record", async () => {
  const result = await searchCrossref("retrieval augmented generation", {
    fetchImpl: respond({ message: { items: [work("10.1234/abcd", "Frozen Evidence Gates")] } }),
    minIntervalMs: 0,
  });
  assert.equal(result.status, "succeeded");
  const record = result.records[0]!;
  assert.equal(record.doi, "10.1234/abcd");
  assert.equal(record.url, "https://doi.org/10.1234/abcd");
  assert.equal(record.published, "2024-3-1");
  assert.deepEqual(record.authors, ["Ada Lovelace"]);
});

test("drops works without a DOI and reports partial", async () => {
  const result = await searchCrossref("q", {
    fetchImpl: respond({
      message: {
        items: [work("10.1234/ok", "Usable"), work("not-a-doi", "Malformed DOI"), { title: ["No DOI here"] }],
      },
    }),
    minIntervalMs: 0,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]?.doi, "10.1234/ok");
  assert.match(result.resultSummary, /2 unusable/);
});

test("canonicalizes encoded and mixed-case DOIs returned by Crossref", async () => {
  const result = await searchCrossref("q", {
    fetchImpl: respond({ message: { items: [work("10.1234%2FABC", "Canonical DOI")] } }),
    minIntervalMs: 0,
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.records[0]?.doi, "10.1234/abc");
  assert.equal(result.records[0]?.url, "https://doi.org/10.1234/abc");
});

test("encodes every Crossref failure as a status instead of throwing", async () => {
  const empty = await searchCrossref("q", { fetchImpl: respond({ message: { items: [] } }), minIntervalMs: 0 });
  assert.equal(empty.status, "empty");

  const limited = await searchCrossref("q", { fetchImpl: respond({}, { status: 429 }), minIntervalMs: 0 });
  assert.equal(limited.status, "rate_limited");

  const down = await searchCrossref("q", { fetchImpl: respond({}, { status: 500 }), minIntervalMs: 0 });
  assert.equal(down.status, "source_unavailable");

  const refused = await searchCrossref("   ", { fetchImpl: respond({}), minIntervalMs: 0 });
  assert.equal(refused.status, "refused");

  const broken = await searchCrossref("q", {
    fetchImpl: (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch,
    minIntervalMs: 0,
  });
  assert.equal(broken.status, "failed");
});

test("does not fetch after its Attempt signal is cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(
    searchCrossref("q", {
      signal: controller.signal,
      fetchImpl: (async () => {
        called = true;
        return new Response("");
      }) as unknown as typeof fetch,
      minIntervalMs: 0,
    }),
  );
  assert.equal(called, false);
});
