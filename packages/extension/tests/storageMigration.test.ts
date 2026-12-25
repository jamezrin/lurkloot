import type { LegacyEventLogEntry } from "@lurkloot/shared/events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const values: Record<string, unknown> = {};
  return {
    values,
    // null asks for everything.
    get: vi.fn(async (key: string | null) =>
      key === null ? { ...values } : { [key]: values[key] },
    ),
    set: vi.fn(async (items: Record<string, unknown>) => Object.assign(values, items)),
    remove: vi.fn(async (keys: string[]) => {
      for (const key of keys) delete values[key];
    }),
    clear: vi.fn(async () => {
      for (const key of Object.keys(values)) delete values[key];
    }),
    clearActivityEvents: vi.fn(),
    importLegacyActivityEvents: vi.fn(),
  };
});

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: { get: mocks.get, set: mocks.set, remove: mocks.remove, clear: mocks.clear },
    },
  },
}));

vi.mock("../src/core/activityStorage", () => ({
  appendActivityEvents: vi.fn(),
  clearActivityEvents: mocks.clearActivityEvents,
  importLegacyActivityEvents: mocks.importLegacyActivityEvents,
}));

import {
  DEFAULT_STATE,
  loadState,
  resetStorage,
  saveState,
  forgetStorageCacheForTest,
} from "../src/core/storage";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { DropCampaign, Platform, SchedulerState } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { withSchemaVersion } from "@lurkloot/shared/settingsSchema";

const legacyEvents: LegacyEventLogEntry[] = [
  {
    id: "legacy-1",
    at: "2026-07-01T12:00:00.000Z",
    platform: "twitch",
    level: "info",
    message: "legacy event",
  },
];

describe("legacy activity migration", () => {
  beforeEach(() => {
    forgetStorageCacheForTest();
    for (const key of Object.keys(mocks.values)) delete mocks.values[key];
    mocks.get.mockClear();
    mocks.set.mockClear();
    mocks.clear.mockClear();
    mocks.clearActivityEvents.mockReset();
    mocks.importLegacyActivityEvents.mockReset();
    mocks.values.schedulerState = { ...DEFAULT_STATE, events: legacyEvents };
  });

  it("preserves raw legacy events across load and save when import fails", async () => {
    mocks.importLegacyActivityEvents.mockRejectedValueOnce(new Error("IDB unavailable"));

    const state = await loadState();
    await saveState(state);

    expect(mocks.values.schedulerState).toEqual(expect.objectContaining({ events: legacyEvents }));
  });

  it("retries migration and removes raw events only after the import commits", async () => {
    mocks.importLegacyActivityEvents
      .mockRejectedValueOnce(new Error("IDB unavailable"))
      .mockResolvedValueOnce(undefined);

    await loadState();
    await saveState(DEFAULT_STATE);
    expect(mocks.values.schedulerState).toEqual(expect.objectContaining({ events: legacyEvents }));

    await loadState();

    expect(mocks.importLegacyActivityEvents).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: "legacy-1",
        at: legacyEvents[0]?.at,
        category: "diagnostic",
        legacy: true,
      }),
    ]);
    expect(mocks.values.schedulerState).not.toHaveProperty("events");
  });

  it("serializes a concurrent save behind legacy import so newer scheduler state survives", async () => {
    let finishImport!: () => void;
    const importPending = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    mocks.importLegacyActivityEvents.mockReturnValueOnce(importPending);
    const newerState = { ...DEFAULT_STATE, lastTickAt: "2026-07-14T12:34:56.000Z" };

    const loading = loadState();
    await vi.waitFor(() => expect(mocks.importLegacyActivityEvents).toHaveBeenCalledOnce());
    const saving = saveState(newerState);
    finishImport();
    await Promise.all([loading, saving]);

    expect(mocks.values.schedulerState).not.toHaveProperty("events");
    forgetStorageCacheForTest();
    expect(await loadState()).toEqual(mergeSchedulerState(newerState));
  });

  it("serializes reset behind an in-flight state migration", async () => {
    let finishImport!: () => void;
    const importPending = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    mocks.importLegacyActivityEvents.mockReturnValueOnce(importPending);

    const loading = loadState();
    await vi.waitFor(() => expect(mocks.importLegacyActivityEvents).toHaveBeenCalledOnce());
    const resetting = resetStorage();
    await Promise.resolve();

    expect(mocks.set).not.toHaveBeenCalled();

    finishImport();
    await Promise.all([loading, resetting]);

    expect(mocks.values.schedulerState).toEqual(DEFAULT_STATE);
    expect(mocks.clearActivityEvents).toHaveBeenCalledOnce();
  });

  it("clears every local key before restoring canonical defaults", async () => {
    mocks.values.settings = { running: true };
    mocks.values.schedulerState = { ...DEFAULT_STATE, lastTickAt: "2026-07-22T12:00:00.000Z" };
    mocks.values.twitchIntegrity = { integrity: "secret" };
    mocks.values["popup:selectedPlatform"] = "kick";
    mocks.values["future:extension-owned-key"] = true;

    await resetStorage();

    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(Object.keys(mocks.values).sort()).toEqual([
      "onboardingOffered",
      "pendingOnboarding",
      "schedulerState",
      "settings",
    ]);
    expect(mocks.values.pendingOnboarding).toBe("new");
    expect(mocks.values.onboardingOffered).toBe(true);
    expect(mocks.values.schedulerState).toEqual(DEFAULT_STATE);
    expect(mocks.values.settings).toEqual(withSchemaVersion(DEFAULT_SETTINGS));
  });

  it("keeps the campaigns removed from Completed, and nothing else of the state", async () => {
    const removedCampaigns = { twitch: [{ id: "done", claimed: [] }] };
    mocks.values.schedulerState = {
      ...DEFAULT_STATE,
      lastTickAt: "2026-07-22T12:00:00.000Z",
      removedCampaigns,
    };

    await resetStorage();

    expect(mocks.values.schedulerState).toEqual({ ...DEFAULT_STATE, removedCampaigns });
  });

  it("reports activity reset failure and succeeds when retried", async () => {
    mocks.clearActivityEvents
      .mockRejectedValueOnce(new Error("IDB unavailable"))
      .mockResolvedValueOnce(undefined);

    await expect(resetStorage()).rejects.toThrow("IDB unavailable");
    await expect(resetStorage()).resolves.toBeUndefined();

    expect(mocks.values.schedulerState).toEqual(DEFAULT_STATE);
  });
});

// Before the state was split over several keys (schedulerStateLayout.ts), it was
// one document. Every existing install holds one.
describe("whole scheduler state", () => {
  const campaign = (id: string, platform: Platform): DropCampaign => ({
    id,
    platform,
    name: id,
    status: "active",
    rewards: [
      { id: `${id}-r`, name: "R", requiredMinutes: 60, watchedMinutes: 5, status: "in_progress" },
    ],
  });
  const at = "2026-12-01T10:00:00.000Z";
  const whole: SchedulerState = {
    ...DEFAULT_STATE,
    sessions: {
      twitch: { platform: "twitch", status: "watching", offlineChecks: 1, tabId: 7 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: {
      twitch: [campaign("t1", "twitch"), campaign("t2", "twitch")],
      kick: [campaign("k1", "kick")],
    },
    campaignHistory: {
      twitch: [
        {
          accountId: "1",
          campaign: {
            ...campaign("old", "twitch"),
            status: "expired",
            rewards: [
              {
                id: "old-r",
                name: "R",
                requiredMinutes: 60,
                watchedMinutes: 60,
                status: "claimed",
                obtainedAt: at,
              },
            ],
          },
        },
      ],
    },
    obtainedRewardTimes: { twitch: { t1: { "t1-r": at } } },
    removedCampaigns: { kick: [{ id: "gone", claimed: [] }] },
    campaignHolds: {
      twitch: [
        {
          campaignId: "t2",
          rewardId: "t2-r",
          watched: { "t2-r": 5 },
          uncreditedMs: 0,
          channels: [],
          holds: 1,
          until: "2999-01-01T00:00:00.000Z",
        },
      ],
    },
    campaignAccounts: { twitch: "1" },
    managedWatchTabs: {
      twitch: { platform: "twitch", tabId: 7, channelUrl: "u", ownedByExtension: true },
    },
    installedAt: at,
    lastTickAt: at,
  };
  const expected = mergeSchedulerState(structuredClone(whole));
  const restart = async () => {
    forgetStorageCacheForTest();
    return loadState();
  };
  const separateKeys = () =>
    Object.keys(mocks.values).filter((key) => key.startsWith("schedulerState:"));

  beforeEach(() => {
    forgetStorageCacheForTest();
    for (const key of Object.keys(mocks.values)) delete mocks.values[key];
    mocks.values.schedulerState = structuredClone(whole);
    mocks.set.mockClear();
    mocks.remove.mockClear();
  });

  it("is split by the first save, in one write that loses nothing", async () => {
    // The fixture has something in every part, so an empty one cannot pass.
    for (const field of ["campaignHistory", "obtainedRewardTimes", "removedCampaigns"] as const)
      expect(expected[field]).toBeDefined();
    expect(expected.campaignHolds?.twitch).toHaveLength(1);

    const state = await loadState();
    expect(state).toEqual(expected);
    expect(mocks.set).not.toHaveBeenCalled();

    state.lastTickAt = "2026-12-01T10:01:00.000Z";
    await saveState(state);
    expect(mocks.set).toHaveBeenCalledOnce();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(separateKeys().sort()).toEqual([
      "schedulerState:campaign:kick:k1",
      "schedulerState:campaign:twitch:t1",
      "schedulerState:campaign:twitch:t2",
      "schedulerState:campaignHistory",
      "schedulerState:obtainedRewardTimes",
    ]);
    expect(await restart()).toEqual({ ...expected, lastTickAt: state.lastTickAt });
  });

  it("stays usable when the save that would split it fails", async () => {
    const state = await loadState();
    mocks.set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
    await expect(saveState({ ...state, lastTickAt: "lost" })).rejects.toThrow("QUOTA_BYTES");
    expect(mocks.values).toEqual({ schedulerState: whole });
    expect(await restart()).toEqual(expected);

    await saveState({ ...state, lastTickAt: "saved" });
    expect(await restart()).toEqual({ ...expected, lastTickAt: "saved" });
  });

  it("leaves the content script and an older version a document they can read", async () => {
    await saveState(await loadState());

    const stored = mocks.values.schedulerState as Partial<SchedulerState>;
    expect(stored.managedWatchTabs?.twitch?.tabId).toBe(7);
    // What a downgrade keeps, read as the older version reads it: all but the
    // campaigns, the kept finished campaigns and the reward times.
    expect(mergeSchedulerState(structuredClone(stored))).toMatchObject({
      sessions: expected.sessions,
      removedCampaigns: expected.removedCampaigns,
      campaignHolds: expected.campaignHolds,
      installedAt: at,
      campaigns: { twitch: [], kick: [] },
      campaignHistory: undefined,
      obtainedRewardTimes: undefined,
    });
  });

  it("is taken over the parts when an older version wrote it since", async () => {
    await saveState(await loadState());
    // The older version loads the small document, layout and all, finds other
    // campaigns and writes the state back whole.
    const older = {
      ...mergeSchedulerState(mocks.values.schedulerState as Partial<SchedulerState>),
      campaigns: { twitch: [campaign("t2", "twitch"), campaign("t3", "twitch")], kick: [] },
    };
    expect(older).toHaveProperty("storedLayout");
    mocks.values.schedulerState = older;

    const state = await restart();
    expect(state.campaigns).toEqual(older.campaigns);
    expect(state.campaignHistory).toBeUndefined();
    expect(state).not.toHaveProperty("storedLayout");

    await saveState(state);
    expect(separateKeys().sort()).toEqual([
      "schedulerState:campaign:twitch:t2",
      "schedulerState:campaign:twitch:t3",
    ]);
    expect(await restart()).toEqual(state);
  });

  it("keeps the campaigns removed from Completed through a reset of a split state", async () => {
    await saveState(await loadState());
    await resetStorage();
    expect(separateKeys()).toEqual([]);
    expect(await restart()).toEqual(
      mergeSchedulerState({ ...DEFAULT_STATE, removedCampaigns: whole.removedCampaigns }),
    );
  });
});
