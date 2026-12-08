import assert from "node:assert/strict";
import { test } from "vitest";

import { evaluateAutoresearchGate } from "../src/autoresearch/gate.ts";
import type { ResearchTicket } from "../src/autoresearch/domain.ts";

type GateInput = Pick<ResearchTicket, "evidence" | "critiques">;
function runtime(partial: Partial<GateInput> = {}): GateInput {
  return { evidence: [], critiques: [], ...partial };
}

test("有证据但无 critique → missing_critique", () => {
  const gate = evaluateAutoresearchGate(
    runtime({
      evidence: [
        {
          evidenceId: "ev_0001",
          source: "arxiv",
          query: "pulsar",
          title: "A paper",
          locator: "arxiv:1",
          url: null,
          summary: "s",
        },
      ],
    }),
  );
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "missing_critique");
});

test("contradicts 挡 merge", () => {
  const gate = evaluateAutoresearchGate(
    runtime({
      evidence: [
        {
          evidenceId: "ev_0001",
          source: "arxiv",
          query: "q",
          title: "t",
          locator: "arxiv:1",
          url: null,
          summary: "s",
        },
      ],
      critiques: [{ verdict: "contradicts", rationale: "nope", gaps: ["gap"] }],
    }),
  );
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "critique_contradicts");
});
