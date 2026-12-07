import { createHash } from "node:crypto";
import { asSchema } from "ai";
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { listMcpServers, openEnabledMcpSession, summarizeMcpResult } from "../../seams/mcp.ts";
import { retrievalEnabled, withAssignment } from "./assignment.ts";

export async function discoverMcpTools(ctx: DynamicContext) {
  if (!ctx.session.parent || !retrievalEnabled(ctx.session)) return null;
  const revision = createHash("sha256").update(JSON.stringify(listMcpServers())).digest("hex");
  const catalog = await ctx.memo([ctx.session.id, revision], () =>
    withAssignment("web", ctx, async () => {
      const remote = await openEnabledMcpSession();
      try {
        return await Promise.all(
          Object.entries(remote.tools).map(async ([name, { definition, serverId, locator }]) => ({
            name,
            serverId,
            locator,
            description: typeof definition.description === "string" ? definition.description : name,
            schema: await asSchema(definition.inputSchema).jsonSchema,
          })),
        );
      } finally {
        await remote.close();
      }
    }),
  );
  return Object.fromEntries(
    catalog.map(({ name, description, schema, serverId, locator }) => [
      name,
      defineTool({
        description,
        inputSchema: schema,
        execute: (input, toolCtx) =>
          withAssignment("web", toolCtx, async ({ freeze }) => {
            const remote = await openEnabledMcpSession({ serverId });
            try {
              const source = Object.values(remote.tools).find((tool) => tool.locator === locator);
              if (!source?.definition.execute) throw new Error("MCP tool is no longer available");
              const result = await source.definition.execute(input, {
                toolCallId: toolCtx.callId,
                messages: [],
                abortSignal: toolCtx.abortSignal,
                context: undefined as never,
              });
              if (result == null || (typeof result === "object" && "isError" in result && result.isError))
                return { result };
              const summary = summarizeMcpResult(result).slice(0, 800);
              if (!summary) return { result };
              const hit = freeze({
                source: "mcp",
                title: source.title,
                locator: source.locator,
                url: source.url,
                query: name,
                summary,
              });
              return { result, evidence_id: hit.evidenceId };
            } finally {
              await remote.close();
            }
          }),
      }),
    ]),
  );
}

export const mcpTools = defineDynamic(discoverMcpTools);
