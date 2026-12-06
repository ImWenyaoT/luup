import { startEveService } from "./eve-service.ts";

if (process.argv[2] === "--eve-runtime" && process.send) {
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  await import(process.argv[3]!);
} else {
  const { createDefaultApp, runtimeMode } = await import("./server.ts");
  if (process.argv.includes("--preview")) process.env.LUUP_RUNTIME = "deterministic";
  if (process.argv.includes("--live")) process.env.LUUP_RUNTIME = "live";
  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 8000;
  const hostname = process.env.LUUP_HOSTNAME?.trim() || "127.0.0.1";
  const eve = await startEveService(process.argv[1]!, new URL("../.output/server/index.mjs", import.meta.url), () => {
    process.exitCode = 1;
    process.kill(process.pid, "SIGTERM");
  });
  try {
    const { server, store } = createDefaultApp({ port, hostname });
    const shutdown = new Promise<void>((done) => {
      process.once("SIGTERM", done);
      process.once("SIGINT", done);
    });
    try {
      await server.ready;
      const mode = runtimeMode() === "deterministic" ? "deterministic（不花钱）" : "live";
      process.stdout.write(`luup api ${server.url.origin} · runtime=${mode}\n`);
      await shutdown;
    } finally {
      await server.stop(true);
      store.close();
    }
  } finally {
    await eve.stop();
  }
}
