import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import {
  assessReview,
  failResearch,
  prepareRetrieval,
  prepareReview,
  startResearch,
  type SourceReply,
} from "../lib/research-steps.ts";
import type { CritiqueResult } from "../../src/autoresearch/types.ts";

export const research = defineWorkflowTool({
  description:
    "Research a question with source retrieval and independent review. Returns the verified delivery or the evidence gaps.",
  inputSchema: z.object({ question: z.string().trim().min(1) }),
  endsTurn: (output: { deliveredToProduct: boolean }) => output.deliveredToProduct,
  async execute({ question }, ctx) {
    "use workflow";
    const caller = ctx.session.auth.current;
    const intent = caller?.attributes.luupIntent;
    const local = caller?.principalType === "local-dev" && !intent;
    if (intent !== "research" && !local) throw new Error("当前会话未请求研究。");
    const { id, catalog, existing } = await startResearch(ctx.session.id, ctx.callId, question, local);
    if (existing) return { ...existing, deliveredToProduct: !local };
    try {
      for (let round = 1; round <= 3; round++) {
        ctx.abortSignal.throwIfAborted();
        const { targets, prompt } = await prepareRetrieval(id, round, catalog);
        const replies = await Promise.all(
          targets.map(async (target): Promise<SourceReply> => {
            try {
              const response = await ctx.agent(target).send(prompt, { signal: ctx.abortSignal });
              const result = await response.result();
              if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
              return { target, text: result.reply ?? "" };
            } catch (error) {
              return { target, text: "", error: error instanceof Error ? error.message : String(error) };
            }
          }),
        );
        ctx.abortSignal.throwIfAborted();
        const reviewPrompt = await prepareReview(id, round, replies);
        if (replies.every((reply) => reply.error)) throw new Error(replies.map((r) => r.error).join("\n"));
        const response = await ctx.agent("critic").send<CritiqueResult>(reviewPrompt, {
          signal: ctx.abortSignal,
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["verdict", "rationale", "gaps"],
            properties: {
              verdict: { type: "string", enum: ["supports", "contradicts", "insufficient"] },
              rationale: { type: "string", minLength: 1 },
              gaps: { type: "array", items: { type: "string" } },
            },
          },
        });
        const review = await response.result();
        if (review.status !== "completed" || !review.data)
          throw new Error(review.error?.message ?? "评审未返回有效结果。");
        const decision = await assessReview(id, round, {
          ...review.data,
          gaps: [...new Set(review.data.gaps.map((gap) => gap.trim()).filter(Boolean))].slice(0, 5),
        });
        if (decision) return { ...decision, deliveredToProduct: !local };
      }
      throw new Error("研究轮数耗尽。");
    } catch (error) {
      await failResearch(id, error instanceof Error ? error.message : String(error));
      throw error;
    }
  },
});

export default defineDynamic(({ session }) => {
  const caller = session.auth.current;
  const intent = caller?.attributes.luupIntent;
  return intent === "research" || (caller?.principalType === "local-dev" && !intent) ? research : null;
});
