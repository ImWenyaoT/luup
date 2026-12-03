import assert from "node:assert/strict";
import { test } from "vitest";

import { createWebTools, validatePublicHttpUrl } from "../src/autoresearch/tools/web.ts";
import type { AutoresearchRuntime } from "../src/autoresearch/types.ts";

function makeRuntime(): AutoresearchRuntime {
  return { evidence: [], critiques: [], webFetches: [] };
}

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
  const runtime = makeRuntime();
  const tools = createWebTools(runtime, async () => {
    return new Response(
      "<html><head><title>Pulsar Study</title><style>body{color:red}</style></head><body><script>bad()</script><h1>Evidence</h1><p>Timing data &amp; bounds.</p></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  });

  const toolOpts = (toolCallId: string) => ({ toolCallId, messages: [], context: undefined as never });

  const fetched = (await tools.web_fetch.execute!({ url: "https://example.org/pulsar" }, toolOpts("t1"))) as {
    ok: boolean;
    title?: string;
    content?: string;
  };
  assert.equal(fetched.ok, true);
  assert.equal(fetched.title, "Pulsar Study");
  assert.match(fetched.content ?? "", /Evidence Timing data & bounds\./);
  assert.doesNotMatch(fetched.content ?? "", /bad\(\)|color:red/);

  const blocked = (await tools.web_fetch.execute!({ url: "http://127.0.0.1:8000/api/config" }, toolOpts("t2"))) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "private_host_blocked");

  const recorded = (await tools.web_record_finding.execute!(
    {
      title: "Pulsar Study",
      url: "https://example.org/pulsar",
      summary: "Confirmed timing bounds.",
      query: "pulsar timing",
    },
    toolOpts("t3"),
  )) as { evidence_id: string; locator: string };
  assert.equal(recorded.evidence_id, "web_0001");
  assert.equal(recorded.locator, "web:https://example.org/pulsar");
  assert.equal(runtime.evidence.length, 1);

  for (let i = 0; i < 11; i += 1) {
    await tools.web_fetch.execute!({ url: `https://example.org/${i}` }, toolOpts(`b_${i}`));
  }
  const overBudget = (await tools.web_fetch.execute!({ url: "https://example.org/overflow" }, toolOpts("b_over"))) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(overBudget.ok, false);
  assert.match(overBudget.error ?? "", /budget exceeded/);
});
