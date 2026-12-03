import { openEnabledMcpSession } from "../seams/mcp.ts";
import { createForestAssessor } from "./engine/assessor.ts";
import { ResearchEngine } from "./engine/engine.ts";
import { createMemoryRepos } from "./engine/memory-repos.ts";
import type { EnginePorts } from "./engine/ports.ts";
import { createWorkerExecutor } from "./executor/workers.ts";
import type { ResearchToolPlugin } from "./tools/plugins.ts";
type RuntimeOptions = Pick<EnginePorts, "model" | "webFetcher" | "emit" | "clock" | "openMcpSession"> &
  Partial<Pick<EnginePorts, "executor" | "repos">> & { plugins?: readonly ResearchToolPlugin[] };

export function createResearchRuntime({ plugins, ...options }: RuntimeOptions): ResearchEngine {
  const roles = plugins && [...new Set(plugins.map((plugin) => plugin.role))];
  if (roles?.length === 0) throw new Error("Empty research profile");
  const needsMcp = !options.executor && (!plugins || plugins.some((plugin) => plugin.id === "mcp"));
  return new ResearchEngine({
    ...options,
    retrievalRoles: roles,
    assessor: createForestAssessor(),
    executor: options.executor ?? createWorkerExecutor(plugins),
    repos: options.repos ?? createMemoryRepos(),
    openMcpSession: options.openMcpSession ?? (needsMcp ? openEnabledMcpSession : undefined),
  });
}
