import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const values: Record<string, unknown> = {};
  const listeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
  const emit = (keys: string[]) => {
    const changes = Object.fromEntries(keys.map((key) => [key, { newValue: values[key] }]));
    for (const listener of listeners) listener(changes, "local");
  };
  return {
    values,
    listeners,
    emit,
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(values[key]) })),
    // Like the browser: the change event follows the write.
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(values, structuredClone(items));
      queueMicrotask(() => emit(Object.keys(items)));
    }),
    clear: vi.fn(async () => {
      for (const key of Object.keys(values)) delete values[key];
    }),
  };
});

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: { get: mocks.get, set: mocks.set, clear: mocks.clear },
      onChanged: {
        addListener: (listener: (typeof mocks.listeners)[number]) => mocks.listeners.push(listener),
      },
    },
  },
}));

vi.mock("../src/core/activityStorage", () => ({
  clearActivityEvents: vi.fn().mockResolvedValue(undefined),
  importLegacyActivityEvents: vi.fn().mockResolvedValue(undefined),
}));

import {
  DEFAULT_STATE,
  forgetStorageCacheForTest,
  loadSettings,
  loadPlaybackSession,
  loadState,
  resetStorage,
  saveSettings,
  saveState,
} from "../src/core/storage";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { withSchemaVersion } from "@lurkloot/shared/settingsSchema";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("storage cache", () => {
  beforeEach(async () => {
    await flush();
    forgetStorageCacheForTest();
    for (const key of Object.keys(mocks.values)) delete mocks.values[key];
    mocks.values.settings = withSchemaVersion(DEFAULT_SETTINGS);
    mocks.values.schedulerState = structuredClone(DEFAULT_STATE);
    mocks.get.mockClear();
    mocks.set.mockClear();
  });

  it("projects playback ownership from the latest state without cloning the warm cache", async () => {
    expect(await loadPlaybackSession("twitch")).toEqual({
      status: DEFAULT_STATE.sessions.twitch.status,
      tabId: undefined,
    });
    const next = await loadState();
    next.sessions.twitch = { ...next.sessions.twitch, status: "watching", tabId: 42 };
    const saving = saveState(next);
    const reading = loadPlaybackSession("twitch");
    await saving;
    expect(await reading).toEqual({ status: "watching", tabId: 42 });
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      const session = await loadPlaybackSession("twitch");
      session.tabId = 99;
      expect((await loadPlaybackSession("twitch")).tabId).toBe(42);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
    mocks.values.schedulerState = DEFAULT_STATE;
    mocks.emit(["schedulerState"]);
    expect((await loadPlaybackSession("twitch")).tabId).toBeUndefined();
  });

  it("reads each document from storage once", async () => {
    for (let index = 0; index < 5; index += 1) {
      await loadState();
      await loadSettings();
    }
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it("hands out copies the caller may mutate", async () => {
    const first = await loadState();
    first.campaigns.twitch.push({ id: "mutated" } as never);
    const settings = await loadSettings();
    settings.diagnosticLogging = !settings.diagnosticLogging;

    expect((await loadState()).campaigns.twitch).toEqual([]);
    expect((await loadSettings()).diagnosticLogging).toBe(DEFAULT_SETTINGS.diagnosticLogging);
  });

  it("answers a load after a save from memory, with a single write per save", async () => {
    await loadState();
    const next = { ...DEFAULT_STATE, lastTickAt: "2026-12-04T00:00:00.000Z" };
    await saveState(next);
    await flush();
    mocks.get.mockClear();

    expect(await loadState()).toEqual(next);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.set).toHaveBeenCalledOnce();
  });

  it("does not hold on to the object a caller saved", async () => {
    const next = structuredClone(DEFAULT_STATE);
    await saveSettings({ ...DEFAULT_SETTINGS, diagnosticLogging: false });
    await saveState(next);
    next.lastTickAt = "changed after save";
    expect((await loadState()).lastTickAt).toBe(DEFAULT_STATE.lastTickAt);
  });

  it("reads storage again after a failed write", async () => {
    await loadSettings();
    mocks.set.mockRejectedValueOnce(new Error("quota"));
    await expect(saveSettings({ ...DEFAULT_SETTINGS, diagnosticLogging: false })).rejects.toThrow(
      "quota",
    );
    mocks.get.mockClear();

    expect((await loadSettings()).diagnosticLogging).toBe(DEFAULT_SETTINGS.diagnosticLogging);
    expect(mocks.get).toHaveBeenCalledOnce();
  });

  it("drops the cache when another writer changes a document", async () => {
    await loadState();
    await saveState({ ...DEFAULT_STATE, lastTickAt: "ours" });
    await flush();
    mocks.values.schedulerState = { ...DEFAULT_STATE, lastTickAt: "theirs" };
    mocks.emit(["schedulerState"]);

    expect((await loadState()).lastTickAt).toBe("theirs");
  });

  it("does not cache a document storage does not hold", async () => {
    delete mocks.values.schedulerState;
    await loadState();
    mocks.values.schedulerState = { ...DEFAULT_STATE, lastTickAt: "seeded" };
    expect((await loadState()).lastTickAt).toBe("seeded");
  });

  it("reads the defaults back after a reset", async () => {
    await saveState({ ...DEFAULT_STATE, lastTickAt: "before reset" });
    await resetStorage();
    expect((await loadState()).lastTickAt).toBe(DEFAULT_STATE.lastTickAt);
  });
});

// The cache is sound only while storage.ts is the one module that reads and
// writes these documents. Every other context goes through the background.
describe("storage ownership", () => {
  it("leaves the settings and scheduler-state documents to storage.ts", () => {
    const root = join(__dirname, "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry)) files.push(path);
      }
    };
    walk(join(root, "src"));
    walk(join(root, "entrypoints"));
    const writers = files
      .filter((file) => /["']schedulerState["']/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file))
      .sort();
    // The in-page panel only reads them, to mirror the popup in the page.
    expect(writers).toEqual(["src/core/inPagePanel.ts", "src/core/storage.ts"]);
    const panel = readFileSync(join(root, "src/core/inPagePanel.ts"), "utf8");
    expect(panel).not.toMatch(/\[(SETTINGS_KEY|STATE_KEY)\]\s*:/);
    expect(panel).not.toMatch(/storage\.local\.(remove|clear)\(/);
  });
});
