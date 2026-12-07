import { runEveChild, startEveService } from "./eve-service.ts";

if (process.argv[2] === "--eve-runtime" && process.send) {
  await runEveChild(process.argv[3]!);
} else {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (process.send) process.once("disconnect", stop);
  const { createDefaultApp, runtimeMode } = await import("./server.ts");
  if (process.argv.includes("--preview")) process.env.LUUP_RUNTIME = "deterministic";
  if (process.argv.includes("--live")) process.env.LUUP_RUNTIME = "live";
  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 8000;
  const hostname = process.env.LUUP_HOSTNAME?.trim() || "127.0.0.1";
  try {
    const eve = await startEveService(
      process.argv[1]!,
      new URL("../.output/server/index.mjs", import.meta.url),
      () => {
        if (!shutdown.signal.aborted) process.exitCode = 1;
        stop();
      },
      shutdown.signal,
    );
    try {
      const { server, store } = createDefaultApp({ port, hostname });
      try {
        await server.ready;
        const mode = runtimeMode() === "deterministic" ? "deterministic（不花钱）" : "live";
        process.stdout.write(`luup api ${server.url.origin} · runtime=${mode}\n`);
        process.send?.(server.port);
        if (!shutdown.signal.aborted)
          await new Promise<void>((done) => shutdown.signal.addEventListener("abort", () => done(), { once: true }));
      } finally {
        try {
          await server.stop(true);
        } finally {
          store.close();
        }
      }
    } finally {
      await eve.stop();
    }
  } catch (error) {
    if (!(shutdown.signal.aborted && error instanceof Error && error.name === "AbortError")) throw error;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.off("disconnect", stop);
  }
}
