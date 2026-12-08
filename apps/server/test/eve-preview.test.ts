import { expect, test } from "vitest";
import { generateText, streamText, tool } from "ai";
import { z } from "zod";
import { previewModel } from "../agent/lib/model.ts";

test("离线模型通过原生工具请求研究与结构化范围，子会话不会再发起研究", async () => {
  const research = tool({ inputSchema: z.object({ question: z.string() }) });
  const root = await generateText({ model: previewModel("research", false), prompt: "验证问题", tools: { research } });
  expect(root.toolCalls[0]?.input).toEqual({ question: "验证问题" });
  const child = await generateText({ model: previewModel("research", true), prompt: "检索", tools: { research } });
  expect(child.toolCalls).toHaveLength(0);
  const reply = tool({ inputSchema: z.object({ options: z.array(z.string()) }) });
  const scope = streamText({
    model: previewModel("scope", false),
    prompt: JSON.stringify({ options: ["研究方向甲", "研究方向乙"] }),
    tools: { eve__reply: reply },
  });
  expect((await scope.toolCalls)[0]?.input).toEqual({ options: ["研究方向甲", "研究方向乙"] });
});
