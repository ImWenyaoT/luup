import type { ToolSet } from "ai";

import type { McpToolSession } from "../../seams/mcp.ts";
import type { Assignment, ResearchTicket, WorkerReport } from "../domain.ts";
import type { SessionRecord } from "../session/events.ts";
import type { WebFetcher } from "../tools/web.ts";
import type { AutoresearchRuntime } from "../types.ts";

export type ExecutorLaunchInput = {
  ticket: ResearchTicket;
  assignment: Assignment;
  session: SessionRecord;
  webFetcher?: WebFetcher;
  bindMcpTools?: (runtime: AutoresearchRuntime) => ToolSet;
  abortSignal?: AbortSignal;
};

export type WorkerExecutor = (
  input: ExecutorLaunchInput,
) => Promise<Pick<WorkerReport, "summary" | "evidence" | "critique">>;

export type ResearchRepositories = {
  saveTicket(ticket: ResearchTicket): void;
  saveSession(session: SessionRecord): void;
};

export type EngineEmit = (event: { type: string; ticketId: string; detail?: Record<string, unknown> }) => void;

export type EnginePorts = {
  retrievalRoles?: readonly ("literature" | "web")[];
  executor: WorkerExecutor;
  repos?: ResearchRepositories;
  webFetcher?: WebFetcher;
  openMcpSession?: () => Promise<McpToolSession>;
  emit?: EngineEmit;
  clock?: () => Date;
};
