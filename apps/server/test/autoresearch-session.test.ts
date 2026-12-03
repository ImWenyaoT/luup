import assert from "node:assert/strict";
import { test } from "vitest";

import { SessionLog } from "../src/autoresearch/session/log.ts";

test("SessionLog 追加事件、返回不可变快照并支持 fromRecord 恢复", () => {
  const log = new SessionLog("literature", { id: "sess_lit_test" });
  log.append({ type: "system/message", text: "You are literature.", at: "2026-01-01T00:00:00.000Z" });
  log.append({ type: "user/message", text: "Find papers on pulsars.", at: "2026-01-01T00:00:01.000Z" });
  log.append({ type: "assistant/message", text: "Found one paper.", at: "2026-01-01T00:00:04.000Z" });

  const snap = log.snapshot();
  assert.equal(snap.events.length, 3);
  const restored = SessionLog.fromRecord(snap);
  assert.equal(restored.record.id, "sess_lit_test");
  assert.equal(restored.record.role, "literature");
  assert.equal(restored.snapshot().events.length, 3);
});
