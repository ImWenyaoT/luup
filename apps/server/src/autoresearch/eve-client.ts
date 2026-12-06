import { Client, type SessionStreamEvent } from "eve/client";
import { z } from "zod";

import type { ResearchTicket } from "./domain.ts";
import type { AutoresearchStore } from "./store/sqlite.ts";
import type { ResearchDocument } from "./tools/documents.ts";

export type RuntimeMode = "live" | "deterministic";
export type ChatHistory = { role: "user" | "assistant"; text: string }[];
export const scopeSchema = z.object({ options: z.array(z.string().trim().min(2).max(160)).min(2).max(3) });

type EveTurnOptions = {
  mode: RuntimeMode;
  intent: "research" | "chat" | "scope";
  signal?: AbortSignal;
  history?: ChatHistory;
  onSession?: (sessionId: string) => void;
  onEvent?: (event: SessionStreamEvent) => void;
};

export async function sendEveTurn(message: string, options: EveTurnOptions) {
  const baseUrl = process.env.LUUP_EVE_URL;
  const token = process.env.LUUP_EVE_TOKEN;
  if (!baseUrl || !token) throw new Error("Luup 的 Eve 服务尚未启动。");
  const client = new Client({
    baseUrl,
    auth: { bearer: token },
    headers: { "X-Luup-Mode": options.mode, "X-Luup-Intent": options.intent },
  });
  const { signal } = options;
  const { session } = await client.sessions.create({ signal });
  try {
    signal?.throwIfAborted();
    options.onSession?.(session.id);
    const delivery = await session.send(message, {
      signal,
      ...(options.history?.length ? { clientContext: { history: options.history } } : {}),
      ...(options.intent === "scope" ? { outputSchema: scopeSchema } : {}),
    });
    if (options.onEvent) {
      for await (const event of delivery.stream({ signal })) options.onEvent(event);
    }
    const result = await delivery.result({ signal });
    if (result.status === "cancelled") throw new DOMException("请求已取消", "AbortError");
    if (result.status !== "completed") throw new Error(result.error?.message ?? "Eve 未完成本次请求。");
    return result;
  } finally {
    // Each product request imports its own tab history, including edits and regenerations.
    if (signal?.aborted) await session.cancel({ signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    await session.end({ signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  }
}

export type RunResearchResult = { ticket: ResearchTicket; deliveryText: string };
export type ResearchRunner = (question: string, options?: { abortSignal?: AbortSignal }) => Promise<RunResearchResult>;

export async function runEveResearch(
  question: string,
  options: {
    store: AutoresearchStore;
    runtime: RuntimeMode;
    documents?: readonly ResearchDocument[];
    abortSignal?: AbortSignal;
    onProgress?: (message: string) => void;
  },
): Promise<RunResearchResult> {
  let ticketId: string | undefined;
  const markInterrupted = () => {
    if (ticketId) options.store.abortResearchTicket(ticketId);
  };
  options.abortSignal?.addEventListener("abort", markInterrupted, { once: true });
  try {
    await sendEveTurn(question, {
      intent: "research",
      mode: options.runtime,
      signal: options.abortSignal,
      onSession(id) {
        ticketId = options.store.createResearchTicket(id, question, options.documents).id;
        options.onProgress?.("开始研究。\n");
      },
      onEvent:
        options.onProgress &&
        ((event) => {
          if (event.type !== "child.opened") return;
          const role = roleLabels[event.data.name];
          if (role) options.onProgress?.(role + "开始。\n");
        }),
    });
    const ticket = ticketId && options.store.getResearchTicket(ticketId);
    if (!ticket || !ticket.deliveryText || !["verified", "rejected"].includes(ticket.status)) {
      throw new Error("Eve 会话结束时没有已审查的研究结果。");
    }
    for (const task of ticket.assignments) {
      options.onProgress?.(roleLabels[task.role] + (task.status === "completed" ? "完成" : "未完成") + "。\n");
    }
    options.onProgress?.(ticket.status === "verified" ? "审查通过。\n" : "证据未通过审查。\n");
    return { ticket, deliveryText: ticket.deliveryText };
  } catch (error) {
    markInterrupted();
    throw error;
  } finally {
    options.abortSignal?.removeEventListener("abort", markInterrupted);
  }
}

const roleLabels: Record<string, string> = {
  literature: "文献检索",
  web: "网页取证",
  critic: "独立审查",
  documents: "资料查阅",
};
