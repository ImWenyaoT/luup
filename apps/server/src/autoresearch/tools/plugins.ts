import type { ToolSet } from "ai";
import type { ExecutorLaunchInput } from "../engine/ports.ts";
import type { AutoresearchRuntime } from "../types.ts";
import { createLiteratureTools } from "./literature.ts";
import { createWebTools } from "./web.ts";

type ResearchToolContext = Pick<ExecutorLaunchInput, "webFetcher" | "bindMcpTools">;

export type ResearchToolPlugin = {
  id: string;
  instructions?: string;
  role: "literature" | "web";
  tools: (runtime: AutoresearchRuntime, input: ResearchToolContext) => ToolSet;
};

export const defaultResearchPlugins: readonly ResearchToolPlugin[] = [
  { id: "literature", role: "literature", tools: (runtime) => createLiteratureTools(runtime) },
  { id: "web", role: "web", tools: (runtime, input) => createWebTools(runtime, input.webFetcher) },
  { id: "mcp", role: "web", tools: (runtime, input) => input.bindMcpTools?.(runtime) ?? {} },
];

export function bindResearchPlugins(
  plugins: readonly ResearchToolPlugin[],
  runtime: AutoresearchRuntime,
  input: ExecutorLaunchInput,
): ToolSet {
  const tools: ToolSet = Object.create(null);
  for (const plugin of plugins) {
    if (plugin.role !== input.assignment.role) continue;
    for (const [name, tool] of Object.entries(
      plugin.tools(runtime, { webFetcher: input.webFetcher, bindMcpTools: input.bindMcpTools }),
    )) {
      if (Object.hasOwn(tools, name)) throw new Error("工具名冲突：" + plugin.id + "/" + name);
      tools[name] = tool;
    }
  }
  return tools;
}
