import { app, BrowserWindow, ipcMain, Menu, screen, session, shell, type MenuItemConstructorOptions } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { desktopEntryUrl, loadDesktopConfig } from "./config.js";
import { isAllowedExternalUrl, isAllowedNavigation, isAllowedPermission, isTrustedSenderUrl } from "./security.js";
import { startManagedServices, type ManagedServices } from "./services.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Give development its own single-instance lock so it can run beside the installed app.
if (!app.isPackaged) {
  app.setName("Luup Dev");
  if (!app.commandLine.hasSwitch("user-data-dir")) {
    app.setPath("userData", path.join(app.getPath("appData"), app.name));
  }
}

const config = loadDesktopConfig(process.env, {
  isPackaged: app.isPackaged,
  userDataDir: app.getPath("userData"),
  resourcesPath: process.resourcesPath,
});

let services: ManagedServices | null = null;
let mainWindow: BrowserWindow | null = null;
let activeApiOrigin = config.apiOrigin;
let activeWebOrigin = config.webOrigin;
let startupError: string | null = null;

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function startupErrorDataUrl(message: string, logs: string[]): string {
  const logHtml = logs.length > 0 ? `<pre>${escapeHtml(logs.join("\n"))}</pre>` : "";
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Luup Autoresearch</title><style>
body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;margin:40px;color:#111827;background:#f9fafb;line-height:1.5}
.card{max-width:720px;margin:0 auto;padding:24px;background:#fff;border:1px solid #e5e7eb;border-radius:12px}
h1{font-size:18px;margin:0 0 12px}
pre{background:#111827;color:#f3f4f6;padding:12px;border-radius:8px;overflow:auto;font-size:12px;max-height:320px}
</style></head><body><div class="card"><h1>Luup 本地服务启动失败</h1><p>${escapeHtml(message)}</p>${logHtml}</div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function installMenu(): void {
  const isMac = process.platform === "darwin";
  const chinese = isMac && app.getPreferredSystemLanguages()[0]?.startsWith("zh");
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              {
                id: "open-settings",
                label: chinese ? "设置…" : "Settings…",
                accelerator: "Command+,",
                enabled: false,
                click: () => {
                  if (!mainWindow) {
                    void createWindow(true);
                    return;
                  }
                  if (mainWindow.isMinimized()) mainWindow.restore();
                  mainWindow.focus();
                  mainWindow.webContents.send("desktop:open-settings");
                },
              },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
      ],
    },
    isMac
      ? {
          role: "windowMenu",
          submenu: [
            { role: "minimize" },
            { role: "zoom" },
            {
              id: "center-window",
              label: chinese ? "居中" : "Center",
              enabled: false,
              click: (_item, win) => {
                if (!win || win.isFullScreen() || win.isMinimized()) return;
                const bounds = win.getBounds();
                const area = screen.getDisplayMatching(bounds).workArea;
                win.setPosition(
                  area.x + Math.max(0, Math.round((area.width - bounds.width) / 2)),
                  area.y + Math.max(0, Math.round((area.height - bounds.height) / 2)),
                );
              },
            },
            { type: "separator" },
            { role: "close" },
          ],
        }
      : { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function assertTrustedSender(senderUrl: string | null | undefined): void {
  if (!isTrustedSenderUrl(senderUrl, activeWebOrigin)) {
    throw new Error("untrusted_ipc_sender");
  }
}

function registerIpc(): void {
  ipcMain.handle("desktop:get-version", (event) => {
    assertTrustedSender(event.senderFrame?.url);
    return app.getVersion();
  });
  ipcMain.handle("desktop:get-entry-url", (event) => {
    assertTrustedSender(event.senderFrame?.url);
    return desktopEntryUrl(config, activeWebOrigin);
  });
  ipcMain.handle("desktop:get-api-origin", (event) => {
    assertTrustedSender(event.senderFrame?.url);
    return activeApiOrigin;
  });
  ipcMain.handle("desktop:open-external", async (event, raw: unknown) => {
    assertTrustedSender(event.senderFrame?.url);
    if (typeof raw !== "string" || !isAllowedExternalUrl(raw)) return false;
    await shell.openExternal(new URL(raw).toString());
    return true;
  });
}

function installSecurityPolicies(): void {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const originUrl = details.requestingUrl || webContents.getURL();
    callback(isAllowedPermission(permission, originUrl, activeWebOrigin));
  });

  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const originUrl = requestingOrigin || webContents?.getURL() || "";
    return isAllowedPermission(permission, originUrl, activeWebOrigin);
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });
}

async function createWindow(openSettings = false): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Luup",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  const centerCommand = Menu.getApplicationMenu()?.getMenuItemById("center-window");
  if (centerCommand) {
    const win = mainWindow;
    const updateCenter = () => {
      centerCommand.enabled = win.isFocused() && !win.isMinimized() && !win.isFullScreen();
    };
    win.on("focus", updateCenter);
    win.on("blur", updateCenter);
    win.on("enter-full-screen", updateCenter);
    win.on("leave-full-screen", updateCenter);
    win.on("closed", () => {
      centerCommand.enabled = false;
    });
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error("[luup-desktop] Renderer process gone:", details.reason, details.exitCode);
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(
        startupErrorDataUrl(
          `渲染进程意外退出 (${details.reason}, code=${details.exitCode})`,
          services?.recentLogs() ?? [],
        ),
      );
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // 阻止渲染进程导航到非本机 Web origin（外链走 openExternal）。
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedNavigation(url, activeWebOrigin)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  if (startupError) {
    await mainWindow.loadURL(startupErrorDataUrl(startupError, services?.recentLogs() ?? []));
    return;
  }

  const entry = new URL(desktopEntryUrl(config, activeWebOrigin));
  if (openSettings) entry.hash = "settings";
  await mainWindow.loadURL(entry.href);
  const settingsCommand = Menu.getApplicationMenu()?.getMenuItemById("open-settings");
  if (settingsCommand) settingsCommand.enabled = true;
}

async function boot(): Promise<void> {
  installSecurityPolicies();
  installMenu();
  registerIpc();
  services = startManagedServices(config);

  try {
    const origins = await services.waitUntilReady();
    activeApiOrigin = origins.apiOrigin;
    activeWebOrigin = origins.webOrigin;
    startupError = null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    startupError = message;
    console.error("[luup-desktop] Services failed to start:", error);
  }

  await createWindow();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) {
      if (app.isReady()) void createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  void app.whenReady().then(() => {
    void boot();
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    services?.stop();
    app.quit();
  }
});

app.on("before-quit", () => {
  services?.stop();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow();
  }
});
