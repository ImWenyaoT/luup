import { defineAgent } from "eve";
import { luupModel } from "./lib/model.ts";

export default defineAgent({ defaultTools: false, tool: false, model: luupModel });
