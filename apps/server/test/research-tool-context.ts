import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import type { ToolContext } from "eve/tools";
import { openResearchStore, type RetrievalAgent } from "../src/autoresearch/store/sqlite.ts";
import type { ResearchDocument } from "../src/autoresearch/tools/documents.ts";

export function delegatedResearch(role: RetrievalAgent, docs: ResearchDocument[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "luup-tools-"));
  vi.stubEnv("LUUP_DATABASE", join(dir, "research.db"));
  const store = openResearchStore();
  onTestFinished(() => {
    store.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const ticket = store.createResearchTicket("root", "question from caller", docs);
  store.claimResearchWorkflow("root", "workflow1", "ignored model question", false);
  const assignmentId = "assignment";
  store.updateResearchTicket(ticket.id, (current) =>
    current.assignments.push({
      id: assignmentId,
      role: role === "documents" ? "literature" : role,
      ticketId: ticket.id,
      round: 1,
      status: "running",
      sessionId: "child",
      report: null,
      error: null,
      startedAt: ticket.createdAt,
      finishedAt: null,
    }),
  );
  const ctx = (callId: string, parentCall = "workflow1") =>
    ({
      session: {
        id: "child",
        auth: { current: { attributes: { luupMode: "live" } } },
        parent: { rootSessionId: "root", sessionId: "root", callId: parentCall },
      },
      abortSignal: new AbortController().signal,
      callId,
    }) as unknown as ToolContext;
  return { ctx, store, ticket, evidence: () => store.getAssignmentEvidence(assignmentId) };
}
