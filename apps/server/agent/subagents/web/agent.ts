import { defineAgent } from "eve";
import { retrievalModel } from "../../lib/model.ts";

export default defineAgent({
  description: "Retrieve public primary sources or evidence from configured MCP services.",
  model: retrievalModel,
  tool: false,
  defaultTools: false,
});
