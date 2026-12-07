export type LuupDesktopBridge = {
  onOpenSettings?: (open: () => void) => () => void;
  getVersion: () => Promise<string>;
  getEntryUrl: () => Promise<string>;
  getApiOrigin: () => Promise<string>;
  openExternal: (url: string) => Promise<boolean>;
};

declare global {
  interface Window {
    luupDesktop?: LuupDesktopBridge;
  }
}

export function getDesktopBridge(): LuupDesktopBridge | null {
  if (typeof window === "undefined") return null;
  return window.luupDesktop ?? null;
}

export function isDesktopApp(): boolean {
  return getDesktopBridge() !== null;
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge) {
    return bridge.openExternal(url);
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}
