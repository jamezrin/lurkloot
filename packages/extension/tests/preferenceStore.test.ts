import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SIDEBAR_STORAGE_KEY } from "@lurkloot/shared/preferences";
import { extensionPreferences, migrateSidebar } from "../src/core/preferences";

const { local, onChanged } = vi.hoisted(() => ({
  local: { get: vi.fn(), set: vi.fn() },
  onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
}));
vi.mock("wxt/browser", () => ({ browser: { storage: { local, onChanged } } }));

beforeEach(() => {
  let pending = Promise.resolve();
  const request = vi.fn((_name: string, run: () => Promise<void>) => {
    pending = pending.then(run);
    return pending;
  });
  vi.stubGlobal("navigator", { locks: { request } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("uses the extension storage area and migrates an existing tab choice once", async () => {
  const page = { getItem: vi.fn(() => "collapsed"), removeItem: vi.fn() };
  vi.stubGlobal("localStorage", page);
  local.get.mockResolvedValue({});
  await migrateSidebar();
  expect(local.get).toHaveBeenCalledWith(SIDEBAR_STORAGE_KEY);
  expect(local.set).toHaveBeenCalledWith({ [SIDEBAR_STORAGE_KEY]: "collapsed" });
  expect(page.removeItem).toHaveBeenCalledWith(SIDEBAR_STORAGE_KEY);
  local.get.mockResolvedValue({ [SIDEBAR_STORAGE_KEY]: "expanded" });
  await migrateSidebar();
  expect(local.set).toHaveBeenCalledTimes(1);
});

it("leaves the old value available for retry when storage fails", async () => {
  const page = { getItem: () => "expanded", removeItem: vi.fn() };
  vi.stubGlobal("localStorage", page);
  local.get.mockResolvedValue({});
  local.set.mockRejectedValue(new Error("quota"));
  await migrateSidebar();
  expect(page.removeItem).not.toHaveBeenCalled();
});

it("exposes only the named UI preferences", async () => {
  await expect(extensionPreferences.getStorage("settings")).rejects.toThrow();
  await expect(extensionPreferences.setStorage({ schedulerState: {} })).rejects.toThrow();
  await expect(extensionPreferences.patchStorage("settings", {})).rejects.toThrow();
  expect(local.get).not.toHaveBeenCalled();
  expect(local.set).not.toHaveBeenCalled();
  await extensionPreferences.getStorage();
  expect(local.get).toHaveBeenCalledWith(
    expect.arrayContaining(["popup:appearance", SIDEBAR_STORAGE_KEY]),
  );
  expect(local.get.mock.calls[0]?.[0]).not.toContain("settings");
  expect(() => extensionPreferences.watchStorage!("settings", () => {})).toThrow();
  expect(onChanged.addListener).not.toHaveBeenCalled();
});

it("tells a surface when another changes a preference, until it stops watching", () => {
  const heard = vi.fn();
  const stop = extensionPreferences.watchStorage!("popup:appearance", heard);
  const changed = onChanged.addListener.mock.calls[0]![0];
  changed({ "popup:appearance": { newValue: { popupScale: 1.5 } } }, "local");
  changed({ "popup:appearance": { newValue: { popupScale: 2 } } }, "sync");
  changed({ [SIDEBAR_STORAGE_KEY]: { newValue: "collapsed" } }, "local");
  expect(heard.mock.calls).toEqual([[{ popupScale: 1.5 }]]);
  stop();
  expect(onChanged.removeListener).toHaveBeenCalledWith(changed);
});

it("merges fields under the same extension lock across surfaces", async () => {
  const request = vi.mocked(navigator.locks.request);
  let disk = {};
  local.get.mockImplementation(async () => disk);
  local.set.mockImplementation(async (values) => {
    disk = values;
  });
  await Promise.all([
    extensionPreferences.patchStorage("popup:appearance", { mode: "dark" }),
    extensionPreferences.patchStorage("popup:appearance", { dark: "vice-city" }),
  ]);
  expect(request.mock.calls.map(([name]) => name)).toEqual([
    "lurkloot.preferences.popup:appearance",
    "lurkloot.preferences.popup:appearance",
  ]);
  expect(disk).toEqual({ "popup:appearance": { mode: "dark", dark: "vice-city" } });
});

it("orders a new sidebar choice after simultaneous tab migrations", async () => {
  const page = { getItem: () => "collapsed", removeItem: vi.fn() };
  vi.stubGlobal("localStorage", page);
  let disk = {};
  local.get.mockImplementation(async () => disk);
  local.set.mockImplementation(async (values) => {
    disk = values;
  });
  await Promise.all([
    migrateSidebar(),
    migrateSidebar(),
    extensionPreferences.setStorage({ [SIDEBAR_STORAGE_KEY]: "expanded" }),
  ]);
  expect(disk).toEqual({ [SIDEBAR_STORAGE_KEY]: "expanded" });
  expect(local.set).toHaveBeenCalledTimes(2);
});
