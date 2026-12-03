import type { LanguageModel, ToolSet } from "ai";

import type { McpToolSession } from "../../seams/mcp.ts";
import type { Assignment, ResearchTicket, WorkerReport } from "../domain.ts";
import type { SessionLog } from "../session/log.ts";
import type { WebFetcher } from "../tools/web.ts";
import type { AutoresearchGate, AutoresearchRuntime } from "../types.ts";

export type Assessor = {
  assess(ticket: ResearchTicket): AutoresearchGate;
};

export type ExecutorLaunchInput = {
  ticket: ResearchTicket;
  assignment: Assignment;
  session: SessionLog;
  model: LanguageModel;
  webFetcher?: WebFetcher;
  bindMcpTools?: (runtime: AutoresearchRuntime) => ToolSet;
  abortSignal?: AbortSignal;
};

export type WorkerExecutor = {
  run(input: ExecutorLaunchInput): Promise<WorkerReport>;
};

export type ResearchRepositories = {
  saveTicket(ticket: ResearchTicket): void;
  getTicket(id: string): ResearchTicket | null;
  saveSession(session: SessionLog): void;
  getSession(id: string): SessionLog | null;
};

export type EngineEmit = (event: { type: string; ticketId: string; detail?: Record<string, unknown> }) => void;

export type EnginePorts = {
  retrievalRoles?: readonly ("literature" | "web")[];
  assessor: Assessor;
  executor: WorkerExecutor;
  repos: ResearchRepositories;
  model: LanguageModel;
  webFetcher?: WebFetcher;
  openMcpSession?: () => Promise<McpToolSession>;
  emit?: EngineEmit;
  clock?: () => Date;
};
