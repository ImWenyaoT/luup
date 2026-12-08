import { expect, test, vi } from "vitest";

import { createApiClient } from "./client";
import { saveConfig } from "./config";

test("saveConfig 向配置的 API 地址发送 Bearer token", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
  const client = createApiClient({ baseUrl: "https://example.test", fetchImpl, getToken: () => "live-token" });
  await saveConfig(client, { model_id: "qwen-x" });
  const [[url, init]] = fetchImpl.mock.calls;
  expect(url).toBe("https://example.test/api/config");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer live-token");
});
