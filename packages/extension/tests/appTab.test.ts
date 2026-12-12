import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  APP_TAB_PATH,
  type AppTabBrowserApi,
  appTabWindowFrame,
  openAppTab,
} from "../src/core/appTab";

const BASE = "chrome-extension://lurkloot";

function fakeBrowser(tabs: { id?: number; windowId?: number; url?: string }[]) {
  const api = {
    runtime: { getURL: (path: string) => `${BASE}${path}` },
    tabs: {
      query: vi.fn(async () => tabs),
      update: vi.fn(async () => undefined),
      create: vi.fn(async () => undefined),
    },
    windows: { update: vi.fn(async () => undefined) },
  } satisfies AppTabBrowserApi;
  return api;
}

describe("openAppTab", () => {
  it("opens the app page when no app tab is open", async () => {
    const api = fakeBrowser([{ id: 1, windowId: 1, url: "https://www.twitch.tv/" }]);
    await openAppTab(api);
    expect(api.tabs.create).toHaveBeenCalledWith({ url: `${BASE}${APP_TAB_PATH}` });
    expect(api.tabs.update).not.toHaveBeenCalled();
  });

  it("focuses an open app tab, and its window, instead of opening another", async () => {
    const api = fakeBrowser([
      { id: 1, windowId: 1, url: "https://www.twitch.tv/" },
      { id: 7, windowId: 3, url: `${BASE}${APP_TAB_PATH}#settings` },
    ]);
    await openAppTab(api);
    expect(api.tabs.update).toHaveBeenCalledWith(7, { active: true });
    expect(api.windows.update).toHaveBeenCalledWith(3, { focused: true });
    expect(api.tabs.create).not.toHaveBeenCalled();
  });

  it("does not take another extension page for the app tab", async () => {
    const api = fakeBrowser([
      { id: 2, windowId: 1, url: `${BASE}/popup.html` },
      { id: 3, windowId: 1, url: `${BASE}/app.html.bak` },
      { id: 4, windowId: 1, url: `chrome-extension://other${APP_TAB_PATH}` },
      { id: 5, windowId: 1 },
    ]);
    await openAppTab(api);
    expect(api.tabs.update).not.toHaveBeenCalled();
    expect(api.tabs.create).toHaveBeenCalledOnce();
  });
});

describe("app tab frame", () => {
  it("lays out the combined Drops page without the CLI's accounts model", () => {
    const storage = { getItem: () => null, setItem: () => undefined };
    const frame = appTabWindowFrame(storage);
    expect(frame.combineDropViews).toBe(true);
    expect(frame.storage).toBe(storage);
    // Sign-in stays the browser's: no host view takes over the Sign in action.
    expect(frame.hostViews ?? []).toHaveLength(0);
    expect(frame.signInView).toBeUndefined();
    expect(frame.accountsView).toBeUndefined();
  });

  // @lurkloot/app-ui is the HTTP host for `lurkloot serve`; the tab reuses the
  // extension's own adapter and capabilities instead.
  it("is hosted by the extension's own adapter, not the app UI", () => {
    const main = readFileSync(join(__dirname, "../entrypoints/app/main.tsx"), "utf8");
    expect(main).toMatch(/createExtensionPageAdapter\(\)/);
    expect(main).not.toMatch(/@lurkloot\/app-ui/);
  });
});
