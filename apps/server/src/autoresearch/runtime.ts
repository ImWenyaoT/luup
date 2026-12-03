import { openEnabledMcpSession } from "../seams/mcp.ts";
import { createLanguageModel } from "../seams/providers.ts";
import type { LanguageModel } from "ai";
import { runPreviewAssignment } from "./executor/deterministic.ts";
import { ResearchEngine } from "./engine/engine.ts";
import type { EnginePorts } from "./engine/ports.ts";
import { createWorkerExecutor } from "./executor/workers.ts";
import type { ResearchDocument } from "./tools/documents.ts";
export type RuntimeOptions = Pick<EnginePorts, "webFetcher" | "emit" | "clock" | "openMcpSession" | "repos"> & {
  runtime?: "live" | "deterministic";
  model?: LanguageModel;
  executor?: EnginePorts["executor"];
  documents?: readonly ResearchDocument[];
};

export function createResearchRuntime({
  documents = [],
  model,
  runtime,
  executor,
  openMcpSession,
  ...options
}: RuntimeOptions): ResearchEngine {
  const preview = runtime === "deterministic";
  const documentOnly = documents.length > 0;
  return new ResearchEngine({
    ...options,
    retrievalRoles: documentOnly ? ["literature"] : undefined,
    executor:
      executor ?? (preview ? runPreviewAssignment : createWorkerExecutor(model ?? createLanguageModel(), documents)),
    openMcpSession:
      documentOnly || preview ? undefined : (openMcpSession ?? (executor ? undefined : openEnabledMcpSession)),
  });
}
