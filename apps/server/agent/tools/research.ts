import { defineTool } from "eve/tools";
import { z } from "zod";
import { createResearchRuntime } from "../../src/autoresearch/runtime.ts";
import { AutoresearchStore } from "../../src/autoresearch/store/sqlite.ts";

export default defineTool({
  description:
    "Research a scientific question with retrieval and independent review. Returns the host's evidence-checked delivery.",
  inputSchema: z.object({ question: z.string().trim().min(1) }),
  async execute({ question }, { abortSignal }) {
    const repos = new AutoresearchStore(process.env.LUUP_DATABASE || "outputs/runtime/luup.db");
    try {
      const runtime = process.env.LUUP_RUNTIME === "deterministic" ? "deterministic" : "live";
      const { ticket, deliveryText } = await createResearchRuntime({ runtime, repos }).runResearch(question, {
        abortSignal,
      });
      return { ticketId: ticket.id, status: ticket.status, deliveryText };
    } finally {
      repos.close();
    }
  },
});
