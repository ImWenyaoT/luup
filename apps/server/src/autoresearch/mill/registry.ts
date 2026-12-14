import { providerConfigStatus } from "../../seams/providers.ts";
import { runEveResearch } from "../eve-client.ts";
import type { AutoresearchStore } from "../store/sqlite.ts";
import { ResearchMill } from "./mill.ts";
import { createFsPaperStore, type PaperStore } from "./paper-store.ts";
import type { MillSnapshot, PaperDraft, StartMillInput } from "./types.ts";

export type MillRegistryDeps = {
  createMill?: () => ResearchMill;
  paperStore?: PaperStore;
  store: AutoresearchStore;
  /** live | deterministic；缺省看 LUUP_RUNTIME。 */
  runtime?: "live" | "deterministic";
};

function composePaperStore(fsStore: PaperStore, dbStore: AutoresearchStore): PaperStore {
  return {
    save(paper: PaperDraft) {
      return dbStore.savePaper(paper, () => fsStore.save(paper));
    },
  };
}

const IDLE_JSON_BUFFER = Buffer.from('{"status":"idle"}');

/** 进程内单战役，接入 AutoresearchStore 持久化与重启恢复。 */
export class MillRegistry {
  #mill: ResearchMill | null = null;
  #restoredSnapshot: MillSnapshot | null = null;
  #restoredJsonCache: Buffer | null = null;
  readonly #deps: MillRegistryDeps;

  constructor(deps: MillRegistryDeps) {
    this.#deps = deps;
    this.#restoredSnapshot = deps.store.latestMillSnapshot();
  }

  status(): MillSnapshot | { status: "idle" } {
    if (this.#mill) return this.#mill.snapshot();
    if (this.#restoredSnapshot) return structuredClone(this.#restoredSnapshot);
    return { status: "idle" };
  }

  statusJson(): Buffer {
    if (this.#mill) return this.#mill.snapshotJson();
    if (this.#restoredSnapshot) {
      this.#restoredJsonCache ??= Buffer.from(JSON.stringify(this.#restoredSnapshot));
      return this.#restoredJsonCache;
    }
    return IDLE_JSON_BUFFER;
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
        runResearch: (question, options) => runEveResearch(question, { runtime, store: dbStore, ...options }),
        tickDelayMs: Number(process.env.LUUP_MILL_TICK_MS ?? 0) || 0,
        paperStore: composePaperStore(basePaperStore, dbStore),
        onUpdate: (snapshot) => {
          dbStore.saveMillSnapshot(snapshot);
        },
      });
    const snapshot = mill.start(input);
    this.#mill = mill;
    this.#restoredSnapshot = null;
    this.#restoredJsonCache = null;
    return snapshot;
  }

  async stop(): Promise<MillSnapshot | { status: "idle" }> {
    if (!this.#mill) return this.status();
    return this.#mill.stop();
  }
}
