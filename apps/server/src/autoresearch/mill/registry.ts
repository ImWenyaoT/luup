import { MockLanguageModelV4 } from "ai/test";

import { createLanguageModel, providerConfigStatus } from "../../seams/providers.ts";
import { createDeterministicWorkerExecutor } from "../executor/deterministic.ts";
import { createResearchRuntime } from "../runtime.ts";
import type { AutoresearchStore } from "../store/sqlite.ts";
import type { WebFetcher } from "../tools/web.ts";
import { ResearchMill } from "./mill.ts";
import { createFsPaperStore, type PaperStore } from "./paper-store.ts";
import type { MillSnapshot, PaperDraft, StartMillInput } from "./types.ts";

const DET_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

export type MillRegistryDeps = {
  createMill?: () => ResearchMill;
  webFetcher?: WebFetcher;
  paperStore?: PaperStore;
  store?: AutoresearchStore;
  /** live | deterministic；缺省看 LUUP_RUNTIME。 */
  runtime?: "live" | "deterministic";
};

function composePaperStore(fsStore: PaperStore, dbStore?: AutoresearchStore): PaperStore {
  if (!dbStore) return fsStore;
  return {
    save(paper: PaperDraft) {
      dbStore.savePaper(paper);
      return fsStore.save(paper);
    },
  };
}

/** 进程内单战役，接入 AutoresearchStore 持久化与重启恢复。 */
export class MillRegistry {
  #mill: ResearchMill | null = null;
  #restoredSnapshot: MillSnapshot | null = null;
  readonly #deps: MillRegistryDeps;

  constructor(deps: MillRegistryDeps = {}) {
    this.#deps = deps;
    this.#restoredSnapshot = deps.store?.latestMillSnapshot() ?? null;
  }

  status(): MillSnapshot | { status: "idle" } {
    if (this.#mill) return this.#mill.snapshot();
    if (this.#restoredSnapshot) return structuredClone(this.#restoredSnapshot);
    return { status: "idle" };
  }

  start(input: StartMillInput): MillSnapshot {
    const runtime = this.#deps.runtime ?? (process.env.LUUP_RUNTIME === "deterministic" ? "deterministic" : "live");
    if (runtime === "live" && providerConfigStatus().credential === "absent") {
      throw new Error("missing_model_credentials");
    }
    if (this.#mill?.snapshot().status === "running") {
      throw new Error("mill_already_running");
    }
    const dbStore = this.#deps.store;
    const basePaperStore = this.#deps.paperStore ?? createFsPaperStore();
    const mill =
      this.#deps.createMill?.() ??
      new ResearchMill({
        engine: createResearchRuntime({
          model:
            runtime === "deterministic"
              ? new MockLanguageModelV4({
                  doGenerate: {
                    content: [{ type: "text", text: "[deterministic stub]" }],
                    finishReason: { unified: "stop", raw: undefined },
                    usage: DET_USAGE,
                    warnings: [],
                  },
                })
              : createLanguageModel(),
          webFetcher: this.#deps.webFetcher,
          repos: dbStore,
          executor: runtime === "deterministic" ? createDeterministicWorkerExecutor() : undefined,
        }),
        tickDelayMs: Number(process.env.LUUP_MILL_TICK_MS ?? 0) || 0,
        paperStore: composePaperStore(basePaperStore, dbStore),
        onUpdate: (snapshot) => {
          dbStore?.saveMillSnapshot(snapshot);
        },
      });
    this.#mill = mill;
    this.#restoredSnapshot = null;
    return mill.start(input);
  }

  async stop(): Promise<MillSnapshot | { status: "idle" }> {
    if (!this.#mill) return this.status();
    return this.#mill.stop();
  }
}
