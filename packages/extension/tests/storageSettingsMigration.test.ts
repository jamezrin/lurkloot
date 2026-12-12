import { PLATFORMS } from "@lurkloot/shared/models";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, set, clear } = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: { get, set, clear },
    },
  },
}));

vi.mock("../src/core/activityStorage", () => ({
  clearActivityEvents: vi.fn().mockResolvedValue(undefined),
  importLegacyActivityEvents: vi.fn().mockResolvedValue(undefined),
}));

import {
  loadSettings,
  resetStorage,
  saveSettings,
  forgetStorageCacheForTest,
} from "../src/core/storage";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  withSchemaVersion,
} from "@lurkloot/shared/settingsSchema";
import { DEFAULT_SETTINGS, mergeSettings } from "@lurkloot/shared/settings";

describe("settings storage migration", () => {
  beforeEach(() => {
    forgetStorageCacheForTest();
    get.mockReset();
    set.mockReset();
    set.mockResolvedValue(undefined);
    clear.mockReset();
    clear.mockResolvedValue(undefined);
  });

  it("writes a legacy document back once, using current keys and the current version", async () => {
    get.mockResolvedValue({
      settings: {
        watchQueueFallbackOnly: false,
        platform: {
          twitch: { watchQueueChannels: ["Legacy"] },
          kick: { watchQueueChannels: ["KickLegacy"] },
        },
      },
    });

    const settings = await loadSettings();

    expect(settings.idleWatchlistFallbackOnly).toBe(false);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["legacy"]);
    expect(set).toHaveBeenCalledTimes(1);
    const written = set.mock.calls[0]?.[0].settings;
    expect(written).toEqual(withSchemaVersion(settings));
    expect(written.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(written).not.toHaveProperty("watchQueueFallbackOnly");
    expect(written.platform.twitch).not.toHaveProperty("watchQueueChannels");
  });

  it("retires a stored campaignVisibility block without reducing farming", async () => {
    get.mockResolvedValue({
      settings: {
        schemaVersion: 1,
        campaignVisibility: {
          notLinked: false,
          subscription: false,
          upcoming: false,
          expired: true,
          excluded: true,
          finished: false,
        },
      },
    });

    const settings = await loadSettings();

    // campaignVisibility was display-only. v2 moved it to dropsListFilter and v7
    // retired that block with the popup's sections, but neither step may turn a
    // hidden class into an unfarmed one: farming stays at its defaults.
    for (const platform of PLATFORMS) {
      expect(settings.platform[platform].unlinkedCampaigns).toBe("include");
      expect(settings.platform[platform].rewardFilter.subscriptions).toBe("include");
    }
    expect(settings).not.toHaveProperty("dropsListFilter");
    expect(set).toHaveBeenCalledTimes(1);
    const written = set.mock.calls[0]?.[0].settings;
    expect(written).toEqual(withSchemaVersion(settings));
    expect(written.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(written).not.toHaveProperty("campaignVisibility");
  });

  it("stamps an unversioned document that already uses current keys", async () => {
    get.mockResolvedValue({
      settings: {
        idleWatchlistFallbackOnly: true,
        platform: { twitch: { watchlistChannels: ["current"] } },
      },
    });

    await loadSettings();

    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]?.[0].settings.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
  });

  it("does not write when storage is already at the current version", async () => {
    get.mockResolvedValue({ settings: withSchemaVersion(DEFAULT_SETTINGS) });

    await loadSettings();

    expect(set).not.toHaveBeenCalled();
  });

  it("still returns usable settings when the write-back fails, and retries on the next load", async () => {
    get.mockResolvedValue({
      settings: {
        watchQueueFallbackOnly: false,
        platform: { twitch: { watchQueueChannels: ["Legacy"] } },
      },
    });
    set.mockRejectedValueOnce(new Error("storage unavailable"));

    await expect(loadSettings()).resolves.toMatchObject({
      idleWatchlistFallbackOnly: false,
      platform: { twitch: { watchlistChannels: ["legacy"] } },
    });
    expect(set).toHaveBeenCalledTimes(1);

    set.mockResolvedValue(undefined);
    await loadSettings();
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("reads a future schema version best-effort without writing it back", async () => {
    get.mockResolvedValue({
      settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION + 1, autoClaim: false },
    });

    // Throwing here left every settings read failing, the popup stuck loading
    // and the factory reset unable to run after a downgrade.
    const settings = await loadSettings();
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, autoClaim: false });
    expect(set).not.toHaveBeenCalled();
  });

  it("writes the current version over a future document on an explicit save", async () => {
    get.mockResolvedValue({
      settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION + 1, autoClaim: false },
    });

    const settings = await loadSettings();
    await saveSettings({ ...settings, autoClaim: true });
    expect(set).toHaveBeenCalledWith({
      settings: withSchemaVersion({ ...DEFAULT_SETTINGS, autoClaim: true }),
    });
  });

  it("migrates a malformed schema version from version 0 and writes it back", async () => {
    get.mockResolvedValue({
      settings: { schemaVersion: "9", verboseLogging: false },
    });

    const settings = await loadSettings();
    expect(settings.diagnosticLogging).toBe(false);
    expect(set).toHaveBeenCalledWith({ settings: withSchemaVersion(settings) });
  });

  it("emits the current version on an ordinary save", async () => {
    await saveSettings(DEFAULT_SETTINGS);
    expect(set).toHaveBeenCalledWith({ settings: withSchemaVersion(DEFAULT_SETTINGS) });
  });

  it("emits the current version on reset", async () => {
    get.mockResolvedValue({});
    await resetStorage();
    expect(set.mock.calls[0]?.[0].settings).toEqual(withSchemaVersion(DEFAULT_SETTINGS));
  });

  it("serializes a migration write with a concurrent settings save", async () => {
    let finishMigration: (() => void) | undefined;
    const migrationPending = new Promise<void>((resolve) => {
      finishMigration = resolve;
    });
    get.mockResolvedValue({
      settings: {
        watchQueueFallbackOnly: false,
        platform: { twitch: { watchQueueChannels: ["Legacy"] } },
      },
    });
    set.mockImplementationOnce(() => migrationPending).mockResolvedValue(undefined);

    const migration = loadSettings();
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));

    const current = mergeSettings({ idleWatchlistFallbackOnly: true });
    const save = saveSettings(current);

    expect(set).toHaveBeenCalledTimes(1);
    finishMigration?.();
    await migration;
    await save;
    expect(set).toHaveBeenCalledTimes(2);
    expect(set.mock.calls[1]?.[0]).toEqual({ settings: withSchemaVersion(current) });
  });
  it("loads a v6 document into pins, blocks and a persisted v7", async () => {
    get.mockResolvedValue({
      settings: {
        schemaVersion: 6,
        priorityMode: "priority_list_only",
        campaignPriorities: { "campaign-low": 1, "campaign-high": 9 },
        dropsListFilter: { showExpired: true },
        platform: {
          twitch: {
            categoryMode: "exclude",
            categories: [{ id: "cs2", name: "Counter-Strike 2" }],
          },
        },
      },
    });

    const settings = await loadSettings();

    expect(settings.platform.twitch.campaignPins).toEqual(["campaign-high", "campaign-low"]);
    expect(settings.platform.kick.campaignPins).toEqual(["campaign-high", "campaign-low"]);
    // Priority-list-only became farm pinned only (v7, v8), then only the pinned
    // group farming (v12, #932).
    for (const platform of PLATFORMS) {
      expect(settings.platform[platform].rewardFilter).toMatchObject({
        kinds: [],
        favouriteKinds: [],
      });
      expect(settings.platform[platform].rewardFilter.pinnedKinds.length).toBeGreaterThan(0);
    }
    expect(settings.priorityMode).toBe("ending_soonest");
    expect(settings.platform.twitch.categoryMode).toBe("all");
    expect(settings.platform.twitch.blockedCategories).toEqual([
      { id: "cs2", name: "Counter-Strike 2" },
    ]);
    expect(settings.platform.twitch.categories).toEqual([]);
    expect(settings).not.toHaveProperty("dropsListFilter");

    // Persisted once, at the current version, so the migration does not replay.
    expect(set).toHaveBeenCalledTimes(1);
    const written = set.mock.calls[0]?.[0].settings;
    expect(written.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(written).not.toHaveProperty("campaignPriorities");
  });
});
