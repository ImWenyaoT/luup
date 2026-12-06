import { defineAgent } from "eve";
import { retrievalModel } from "../../lib/model.ts";

export default defineAgent({
  description: "Search arXiv and Crossref and cite the papers actually retrieved.",
  model: retrievalModel,
  tool: false,
  defaultTools: false,
});
