import { describe, expect, test } from "vitest";

import { ApiError, parseJson, toApiError } from "./client";

function respond(status: number, body: string, ok = status < 400): Response {
  return {
    ok,
    status,
    statusText: `HTTP-${status}`,
    json: async () => JSON.parse(body) as unknown,
  } as unknown as Response;
}

describe("ApiError", () => {
  test("toJSON 可序列化 status 与 body", () => {
    const error = new ApiError(503, "临时不可用", { detail: "临时不可用", code: "stream_error" });
    expect(error.toJSON()).toEqual({
      name: "ApiError",
      status: 503,
      message: "临时不可用",
      body: { detail: "临时不可用", code: "stream_error" },
    });
  });
});

describe("toApiError", () => {
  test("非 ApiError 包装为 status 500", () => {
    const error = toApiError(new Error("boom"));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(500);
    expect(error.message).toBe("Error: boom");
  });
});

describe("parseJson", () => {
  test("非 2xx 且响应体不是 JSON：保留协议错误及其 cause", async () => {
    const response = {
      ok: false,
      status: 502,
      statusText: "HTTP-502",
      json: async () => {
        throw new SyntaxError("invalid json");
      },
    } as unknown as Response;
    const error = await parseJson(response).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe("HTTP-502：错误响应不是有效 JSON。");
    expect((error as ApiError).cause).toBeInstanceOf(SyntaxError);
  });

  test("非 2xx 的 JSON 里没有 detail：回落到 HTTP <status>", async () => {
    await expect(parseJson(respond(500, JSON.stringify({ oops: true })))).rejects.toMatchObject({
      message: "HTTP-500",
    });
  });
});
