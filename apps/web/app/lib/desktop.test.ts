import { afterEach, describe, expect, test, vi } from "vitest";

import { getDesktopBridge, isDesktopApp, openExternalUrl, type LuupDesktopBridge } from "./desktop";

describe("desktop bridge", () => {
  afterEach(() => {
    delete window.luupDesktop;
    vi.unstubAllGlobals();
  });

  test("非桌面环境下回退 window.open", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);

    expect(getDesktopBridge()).toBeNull();
    expect(isDesktopApp()).toBe(false);

    const ok = await openExternalUrl("https://example.com/auth");
    expect(ok).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("https://example.com/auth", "_blank", "noopener,noreferrer");
  });

  test("存在 window.luupDesktop 时优先走 Electron IPC", async () => {
    const openExternal = vi.fn(async () => true);
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);

    const bridge: LuupDesktopBridge = {
      getVersion: async () => "0.1.0",
      getEntryUrl: async () => "http://127.0.0.1:5000/autoresearch",
      getApiOrigin: async () => "http://127.0.0.1:5000",
      openExternal,
    };
    window.luupDesktop = bridge;

    expect(getDesktopBridge()).toBe(bridge);
    expect(isDesktopApp()).toBe(true);
    expect(await bridge.getVersion()).toBe("0.1.0");

    const ok = await openExternalUrl("https://chatgpt.com/authorize");
    expect(ok).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://chatgpt.com/authorize");
    expect(openSpy).not.toHaveBeenCalled();
  });
});
