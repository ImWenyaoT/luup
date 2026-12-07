import path from "node:path";

/** 桌面壳配置：环境变量是唯一配置面（与 server seam 纪律一致）。 */

export type DesktopMode = "dev" | "packaged";

export type DesktopConfig = {
  mode: DesktopMode;
  singleOrigin: boolean;
  webOrigin: string;
  apiOrigin: string;
  startPath: string;
  manageServices: boolean;
  apiPort: number;
  webPort: number;
  runtime: "live" | "deterministic";
  userDataDir?: string;
  bundleServerPath?: string;
  bundleWebDir?: string;
};

export type LoadDesktopConfigOptions = {
  isPackaged?: boolean;
  userDataDir?: string;
  resourcesPath?: string;
};

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 && n < 65536 ? n : fallback;
}

export function loadDesktopConfig(
  envMap: NodeJS.ProcessEnv = process.env,
  options: LoadDesktopConfigOptions = {},
): DesktopConfig {
  const mode: DesktopMode = options.isPackaged ? "packaged" : "dev";
  const singleOrigin = mode === "packaged";
  const apiPort = parsePort(envMap.PORT ?? envMap.LUUP_API_PORT, singleOrigin ? 0 : 8000);
  const webPort = parsePort(envMap.LUUP_WEB_PORT, 3000);
  const apiOrigin = (envMap.LUUP_API_ORIGIN?.trim() || `http://127.0.0.1:${apiPort}`).replace(/\/$/, "");
  const webOrigin = singleOrigin
    ? apiOrigin
    : (envMap.LUUP_WEB_ORIGIN?.trim() || `http://127.0.0.1:${webPort}`).replace(/\/$/, "");
  const startPath = envMap.LUUP_DESKTOP_START_PATH?.trim() || "/";
  const manage = (envMap.LUUP_DESKTOP_MANAGE_SERVICES ?? "1").trim() !== "0";
  const rawRuntime = envMap.LUUP_RUNTIME?.trim();
  const runtime =
    rawRuntime === "live" || rawRuntime === "deterministic"
      ? rawRuntime
      : mode === "packaged"
        ? "live"
        : "deterministic";

  const resourcesPath = options.resourcesPath?.trim();
  return {
    mode,
    singleOrigin,
    webOrigin,
    apiOrigin,
    startPath: startPath.startsWith("/") ? startPath : `/${startPath}`,
    manageServices: manage,
    apiPort,
    webPort,
    runtime,
    ...(options.userDataDir ? { userDataDir: options.userDataDir } : {}),
    ...(resourcesPath
      ? {
          bundleServerPath: path.join(resourcesPath, "server", "dist", "server.mjs"),
          bundleWebDir: path.join(resourcesPath, "web"),
        }
      : {}),
  };
}

export function desktopEntryUrl(config: DesktopConfig, originOverride?: string): string {
  const base = (originOverride ?? config.webOrigin).replace(/\/$/, "");
  return new URL(config.startPath, `${base}/`).toString();
}

export function healthUrl(config: DesktopConfig, originOverride?: string): string {
  const base = (originOverride ?? config.apiOrigin).replace(/\/$/, "");
  return `${base}/health`;
}
