import { createHash } from "node:crypto";
import type { ToolContext } from "eve/tools";
import { openResearchStore, type AutoresearchStore, type RetrievalAgent } from "../store/sqlite.ts";
import type { EvidenceHit } from "../types.ts";

export function retrievalEnabled(session: Pick<ToolContext["session"], "auth">): boolean {
  const mode = session.auth.current?.attributes.luupMode ?? process.env.LUUP_RUNTIME;
  return mode !== "deterministic" && mode !== "preview";
}

export type EvidenceScope = {
  store: AutoresearchStore;
  assignmentId: string;
  ticketId: string;
  freeze: (hit: Omit<EvidenceHit, "evidenceId">, id?: string) => EvidenceHit;
};

export async function withAssignment<T>(
  agent: RetrievalAgent,
  ctx: { session: Pick<ToolContext["session"], "id" | "auth" | "parent">; abortSignal?: AbortSignal },
  execute: (scope: EvidenceScope) => Promise<T> | T,
): Promise<T> {
  ctx.abortSignal?.throwIfAborted();
  const { parent } = ctx.session;
  if (!parent || parent.rootSessionId !== parent.sessionId || !retrievalEnabled(ctx.session)) {
    throw new Error("Retrieval requires an active delegated research session");
  }
  const store = openResearchStore();
  try {
    const { ticketId, assignmentId } = store.getActiveResearchAssignment(
      parent.sessionId,
      parent.callId,
      ctx.session.id,
      agent,
    );
    return await execute({
      store,
      ticketId,
      assignmentId,
      freeze(hit, id) {
        ctx.abortSignal?.throwIfAborted();
        const evidenceId =
          id ??
          hit.source +
            "_" +
            createHash("sha256")
              .update(JSON.stringify([hit.locator, hit.summary]))
              .digest("hex")
              .slice(0, 16);
        const record = { ...hit, evidenceId };
        store.freezeEvidence(ticketId, assignmentId, record);
        return record;
      },
    });
  } finally {
    store.close();
  }
}
