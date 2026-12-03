import { defineAgent, defineDynamic } from "eve";
import { createLanguageModel } from "../src/seams/providers.ts";

export default defineAgent({
  defaultTools: false,
  tool: false,
  model: defineDynamic(() => {
    const model = createLanguageModel();
    const configuredWindow = process.env.LUUP_MODEL_CONTEXT_WINDOW?.trim();
    if (!configuredWindow) return model;
    const tokens = Number(configuredWindow);
    if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new Error("LUUP_MODEL_CONTEXT_WINDOW 需要正整数。");
    return { model, modelContextWindowTokens: tokens };
  }),
});
