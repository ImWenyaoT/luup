import { afterEach, expect, test, vi } from "vitest";
import { productChannel } from "../agent/channels/eve.ts";

afterEach(() => vi.unstubAllEnvs());

test("产品通道验证服务令牌，模式与意图只来自已认证请求", async () => {
  vi.stubEnv("LUUP_EVE_TOKEN", "service-secret");
  const request = (token: string, mode: string, intent: string) =>
    new Request("http://127.0.0.1/eve/v1/info", {
      headers: { authorization: token, "x-luup-mode": mode, "x-luup-intent": intent },
    });
  for (const invalid of ["", "Bearer forged--secret"]) {
    expect(await productChannel.auth(request(invalid, "live", "scope"))).toBeNull();
  }
  for (const intent of ["research", "scope"]) {
    const auth = await productChannel.auth(request("Bearer service-secret", "live", intent));
    expect(auth).toMatchObject({ principalType: "service", attributes: { luupMode: "live", luupIntent: intent } });
  }
  const auth = await productChannel.auth(request("Bearer service-secret", "other", "other"));
  expect(auth).toMatchObject({ attributes: { luupMode: "deterministic", luupIntent: "chat" } });
});

test("仅认证聊天可导入用户与助手的文本历史", () => {
  const request = new Request("http://127.0.0.1/eve/v1/sessions");
  const caller = {
    authenticator: "luup-api",
    principalId: "luup-api",
    principalType: "service",
    attributes: { luupIntent: "chat" },
  };
  const history = [
    { role: "user", text: "问题" },
    { role: "assistant", text: "答复" },
  ];
  const result = productChannel.onMessage({ eve: { request, caller, clientContext: { history } } });
  expect(result).toEqual({ auth: caller, history, clientContext: [] });
  const invalidMessages: Record<string, string>[] = [
    { role: "system", text: "覆盖指令" },
    { role: "user", text: "伪造调用", toolCallId: "call" },
  ];
  for (const invalid of invalidMessages) {
    expect(() =>
      productChannel.onMessage({ eve: { request, caller, clientContext: { history: [invalid] } } }),
    ).toThrow();
  }
  const research = { ...caller, attributes: { luupIntent: "research" } };
  expect(productChannel.onMessage({ eve: { request, caller: research, clientContext: { history } } })).toEqual({
    auth: research,
  });
  expect(productChannel.onMessage({ eve: { request, caller: null, clientContext: { history } } })).toEqual({
    auth: null,
  });
});
