import { defineHook } from "eve/hooks";
import { openResearchStore, type RetrievalAgent } from "../../src/autoresearch/store/sqlite.ts";

export function researchSessionHook(agent: RetrievalAgent | "critic") {
  return defineHook({
    events: {
      "turn.started"(_event, { session, turn }) {
        const parent = session.parent;
        // Eve prefixes its delegation instructions as a separate text part.
        const input = turn?.input.at(-1);
        if (!parent || parent.rootSessionId !== parent.sessionId || input?.kind !== "text")
          throw new Error("研究子会话缺少分派。");
        const { assignmentId } = JSON.parse(input.text) as { assignmentId?: string };
        const store = openResearchStore();
        try {
          const ticket = store.getResearchByCall(parent.rootSessionId, parent.callId);
          if (!ticket) throw new Error("研究子会话的父调用无效。");
          const bound = store.updateResearchTicket(ticket.id, (current) => {
            const assignment = current.assignments.find((a) => a.id === assignmentId);
            const role = agent === "documents" ? "literature" : agent;
            const documentMismatch =
              role === "literature" &&
              (agent === "documents") !== Boolean(store.getResearchDocumentCatalog(current.id).length);
            if (!assignment || assignment.role !== role || assignment.status !== "running" || documentMismatch)
              throw new Error("研究分派已结束或角色不匹配。");
            if (
              (assignment.sessionId && assignment.sessionId !== session.id) ||
              current.assignments.some((a) => a.id !== assignmentId && a.sessionId === session.id)
            )
              throw new Error("研究分派已绑定其他子会话。");
            assignment.sessionId = session.id;
          });
          if (bound.finishedAt) throw new Error("研究任务已结束。");
        } finally {
          store.close();
        }
      },
    },
  });
}
