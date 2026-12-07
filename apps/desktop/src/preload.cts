import { contextBridge, ipcRenderer } from "electron";

export type LuupDesktopBridge = {
  onOpenSettings: (open: () => void) => () => void;
  getVersion: () => Promise<string>;
  getEntryUrl: () => Promise<string>;
  getApiOrigin: () => Promise<string>;
  openExternal: (url: string) => Promise<boolean>;
};

const bridge: LuupDesktopBridge = {
  onOpenSettings: (open) => {
    const listener = () => open();
    ipcRenderer.on("desktop:open-settings", listener);
    return () => {
      ipcRenderer.removeListener("desktop:open-settings", listener);
    };
  },
  getVersion: () => ipcRenderer.invoke("desktop:get-version"),
  getEntryUrl: () => ipcRenderer.invoke("desktop:get-entry-url"),
  getApiOrigin: () => ipcRenderer.invoke("desktop:get-api-origin"),
  openExternal: (url: string) => ipcRenderer.invoke("desktop:open-external", url),
};

contextBridge.exposeInMainWorld("luupDesktop", bridge);
