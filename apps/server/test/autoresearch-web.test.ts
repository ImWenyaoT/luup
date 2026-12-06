import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { webFetch, validatePublicHttpUrl } from "../src/autoresearch/tools/web.ts";
import { delegatedResearch } from "./research-tool-context.ts";

afterEach(() => vi.unstubAllGlobals());

test("validatePublicHttpUrl 放行公网 HTTP(S) 并拦截内网与非法协议", () => {
  assert.equal(validatePublicHttpUrl("https://arxiv.org/abs/2401.00001").ok, true);
  assert.equal(validatePublicHttpUrl("file:///etc/passwd").ok, false);
  assert.equal(validatePublicHttpUrl("http://127.0.0.1:8000/secret").ok, false);
  assert.equal(validatePublicHttpUrl("http://localhost:3000").ok, false);
  assert.equal(validatePublicHttpUrl("http://192.168.1.10/admin").ok, false);
  assert.equal(validatePublicHttpUrl("http://10.0.0.1/").ok, false);
  assert.equal(validatePublicHttpUrl("http://169.254.169.254/latest/meta-data").ok, false);
});

test("web_fetch 提取标题与正文，并尊重单次任务预算", async () => {
  const { ctx, evidence } = delegatedResearch("web");
  vi.stubGlobal("fetch", async () => {
    return new Response(
      "<html><head><title>Pulsar Study</title><style>body{color:red}</style></head><body><script>bad()</script><h1>Evidence</h1><p>Timing data &amp; bounds.</p></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  });

  const fetched = (await webFetch.execute({ url: "https://example.org/pulsar" }, ctx("t1"))) as {
    ok: boolean;
    title?: string;
    content?: string;
  };
  assert.equal(fetched.ok, true);
  assert.equal(fetched.title, "Pulsar Study");
  assert.match(fetched.content ?? "", /Evidence Timing data & bounds\./);
  assert.doesNotMatch(fetched.content ?? "", /bad\(\)|color:red/);

  const blocked = (await webFetch.execute({ url: "http://127.0.0.1:8000/api/config" }, ctx("t2"))) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "private_host_blocked");

  assert.equal(evidence().length, 1);
  assert.equal(evidence()[0]?.locator, "web:https://example.org/pulsar");
  assert.match(evidence()[0]?.summary ?? "", /Evidence Timing data & bounds/);
  await assert.rejects(
    async () => webFetch.execute({ url: "https://example.org/spoof" }, ctx("t3", "other-workflow")),
    /Inactive research workflow/,
  );

  for (let i = 0; i < 11; i += 1) {
    await webFetch.execute({ url: `https://example.org/${i}` }, ctx(`b_${i}`));
  }
  const overBudget = (await webFetch.execute({ url: "https://example.org/overflow" }, ctx("b_over"))) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(overBudget.ok, false);
  assert.match(overBudget.error ?? "", /budget exceeded/);
});
