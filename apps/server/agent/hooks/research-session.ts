import { defineHook } from "eve/hooks";
import { openResearchStore } from "../../src/autoresearch/store/sqlite.ts";

export default defineHook({
  events: {
    "child.opened"(event, { session }) {
      const { owner, name, sessionId } = event.data;
      if (!("callId" in owner)) return;
      const store = openResearchStore();
      try {
        const ticket = store.getResearchByCall(session.id, owner.callId);
        if (!ticket) return;
        store.updateResearchTicket(ticket.id, (ticket) => {
          const role = name === "documents" ? "literature" : name;
          const assignment = ticket.assignments.findLast((a) => a.role === role && a.status === "running");
          if (assignment && !assignment.sessionId) assignment.sessionId = sessionId;
        });
      } finally {
        store.close();
      }
    },
  },
});
