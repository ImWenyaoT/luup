import { defineAgent } from "eve";
import { retrievalModel } from "../../lib/model.ts";

export default defineAgent({
  description: "Read the user's supplied documents and cite their physical pages.",
  model: retrievalModel,
  tool: false,
  defaultTools: false,
});
