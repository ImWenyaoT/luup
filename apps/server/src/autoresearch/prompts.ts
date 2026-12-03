import { readFileSync } from "node:fs";

const agent = new URL("../../../../agent/", import.meta.url);
const instructions = (file: string) => readFileSync(new URL(file, agent), "utf8").trim();

export const MAIN_INSTRUCTIONS = instructions("instructions.md");
export const LITERATURE_INSTRUCTIONS = instructions("subagents/literature/instructions.md");
export const WEB_INSTRUCTIONS = instructions("subagents/web/instructions.md");
export const CRITIC_INSTRUCTIONS = instructions("subagents/critic/instructions.md");
