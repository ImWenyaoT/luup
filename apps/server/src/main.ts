import { createDefaultApp, runtimeMode } from "./server.ts";

if (process.argv.includes("--preview")) process.env.LUUP_RUNTIME = "deterministic";
if (process.argv.includes("--live")) process.env.LUUP_RUNTIME = "live";

const rawPort = process.env.PORT?.trim();
const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 8000;
const hostname = process.env.LUUP_HOSTNAME?.trim() || "127.0.0.1";
const { server, store } = createDefaultApp({ port, hostname });
await server.ready;
const mode = runtimeMode() === "deterministic" ? "deterministic（不花钱）" : "live";
process.stdout.write(`luup api ${server.url.origin} · runtime=${mode}\n`);

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  void server.stop(true).finally(() => {
    store.close();
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
