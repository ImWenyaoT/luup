import { defineAgent } from "eve";
import { luupModel } from "../../lib/model.ts";

export default defineAgent({
  description: "Independently check whether frozen evidence supports the proposed answers.",
  model: luupModel,
  tool: false,
  defaultTools: false,
});
