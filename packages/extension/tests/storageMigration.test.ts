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
import { dropRemovedCampaigns } from "@lurkloot/core/removedCampaigns";
import { limitCampaignHistory, recordCampaignHistory } from "@lurkloot/core/campaignHistory";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { stampObtainedRewards } from "@lurkloot/core/obtainedRewards";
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
      "schedulerState:live",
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

  // After a rollback the older version writes a whole state beside the campaign
  // keys, and both must fit Chrome's 10 MB.
  it("is not split while it is too large for a rollback to fit", async () => {
    const channel = "x".repeat(100);
    const large = campaign("large", "twitch");
    large.allowedChannels = Array.from({ length: 45_000 }, () => channel);
    const state = await loadState();
    state.campaigns.twitch.push(large);
    // Left behind by a rollback. The in-page panel would go on reading the live one.
    mocks.values["schedulerState:live"] = {};
    mocks.values["schedulerState:campaign:twitch:gone"] = campaign("gone", "twitch");
    forgetStorageCacheForTest();
    for (const lastTickAt of ["first", "second"]) {
      await saveState({ ...state, lastTickAt });
      expect(separateKeys()).toEqual([]);
      expect(mocks.values.schedulerState).toEqual({ ...state, lastTickAt });
      expect(await loadState()).toEqual({ ...state, lastTickAt });
    }
    state.campaigns.twitch.pop();
    await saveState(state);
    expect(separateKeys()).toHaveLength(4);
    expect(await restart()).toEqual(expected);
  });

  it("leaves an older version all that it could not fetch again, and nothing stale", async () => {
    await saveState(await loadState());

    const {
      sessions: _sessions,
      campaigns: _campaigns,
      lastTickAt: _lastTickAt,
      campaignHolds: _campaignHolds,
      ...lasting
    } = expected;
    const older = mergeSchedulerState(
      structuredClone(mocks.values.schedulerState) as Partial<SchedulerState>,
    );
    expect(older).toEqual({
      ...mergeSchedulerState(undefined),
      ...lasting,
      storedLayout: undefined,
    });
  });

  it("is taken over the parts when an older version wrote it since", async () => {
    await saveState(await loadState());
    // The older version loads the kept document, finds other campaigns and
    // writes the state back whole.
    const older = {
      ...mergeSchedulerState(mocks.values.schedulerState as Partial<SchedulerState>),
      campaigns: { twitch: [campaign("t2", "twitch"), campaign("t3", "twitch")], kick: [] },
    };
    mocks.values.schedulerState = older;

    const state = await restart();
    expect(state.campaigns).toEqual(older.campaigns);
    expect(state.campaignHistory).toEqual(expected.campaignHistory);
    expect(state.obtainedRewardTimes).toEqual(expected.obtainedRewardTimes);

    await saveState(state);
    expect(separateKeys().sort()).toEqual([
      "schedulerState:campaign:twitch:t2",
      "schedulerState:campaign:twitch:t3",
      "schedulerState:live",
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

  // A release that turns out bad is rolled back by publishing the version
  // before it, which knows nothing of the parts. So whatever the account did up
  // to then, that version must end where it would have if the state had stayed
  // whole. It starts from what storage holds under `schedulerState`, runs the
  // commit of a refresh, and the newer version comes back after it.
  describe("after a rollback", () => {
    const random = (seed: number) => (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    // What each commit does to the campaigns (prepareCampaigns).
    const commit = (previous: SchedulerState, next: SchedulerState, now: string) =>
      stampObtainedRewards(
        previous,
        limitCampaignHistory(dropRemovedCampaigns(recordCampaignHistory(previous, next, true))),
        now,
      );
    // 2.0.0 records neither history nor times. It carries both along.
    const commitOf2_0 = (_previous: SchedulerState, next: SchedulerState) => next;
    const read = (document: unknown) =>
      mergeSchedulerState(structuredClone(document) as Partial<SchedulerState>);
    // A campaign's minutes in the kept document are as of its last write.
    const lasting = ({ campaignHistory, obtainedRewardTimes, removedCampaigns }: SchedulerState) =>
      JSON.parse(
        JSON.stringify({
          campaignHistory: Object.fromEntries(
            Object.entries(campaignHistory ?? {}).map(([platform, entries]) => [
              platform,
              Object.fromEntries(
                entries.map(({ accountId, campaign: { rewards, ...rest } }) => [
                  `${accountId} ${rest.id}`,
                  {
                    ...rest,
                    rewards: rewards.map(({ watchedMinutes: _minutes, ...reward }) => reward),
                  },
                ]),
              ),
            ]),
          ),
          obtainedRewardTimes,
          removedCampaigns,
        }),
      ) as { campaignHistory: Record<string, Record<string, unknown>> };

    it.each([
      ["the version before the split", commit],
      ["2.0.0", commitOf2_0],
    ])("%s loses nothing it would have kept", { timeout: 30_000 }, async (_name, commitOfOlder) => {
      let rolledBackWithHistory = 0;
      for (let seed = 1; seed <= 400; seed += 1) {
        const pick = random(seed);
        const chance = (percent: number) => pick(100) < percent;
        let clock = Date.parse(at);
        const now = () => new Date((clock += 60_000)).toISOString();
        // A platform's list for an account: some campaigns gone, some new, some
        // further along than in `before`.
        const refresh = (state: SchedulerState, platform: Platform): DropCampaign[] =>
          Array.from({ length: 12 }, (_, index) => `${platform}-${index}`)
            .filter(() => chance(55))
            .map((id) => {
              const stored = state.campaigns[platform].find((entry) => entry.id === id);
              return {
                ...campaign(id, platform),
                allowedChannels: ["one", "two"],
                rewards: ["first", "second"].map((name, index) => {
                  const earlier = stored?.rewards[index];
                  const claimed = earlier?.status === "claimed" || chance(25);
                  return {
                    id: `${id}-${name}`,
                    name,
                    requiredMinutes: 60,
                    watchedMinutes: claimed ? 60 : pick(60),
                    status: claimed ? ("claimed" as const) : ("in_progress" as const),
                  };
                }),
              };
            });
        const refreshed = (state: SchedulerState): SchedulerState => {
          const platform = chance(50) ? "twitch" : "kick";
          return {
            ...state,
            campaigns: { ...state.campaigns, [platform]: refresh(state, platform) },
            ...(chance(10)
              ? {
                  campaignAccounts: { ...state.campaignAccounts, [platform]: String(pick(2) + 1) },
                }
              : {}),
          };
        };

        for (const key of Object.keys(mocks.values)) delete mocks.values[key];
        forgetStorageCacheForTest();
        let state: SchedulerState = { ...read(undefined), campaignAccounts: { twitch: "1" } };
        for (let step = pick(8) + 1; step > 0; step -= 1) {
          let next = refreshed(state);
          if (chance(15) && next.campaigns.twitch[0])
            next = {
              ...next,
              removedCampaigns: {
                twitch: [{ id: next.campaigns.twitch[0].id, claimed: [] }],
              },
            };
          state = commit(state, next, now());
          await saveState(state);
          // Minutes alone do not rewrite the kept document.
          state = structuredClone(state);
          for (const { rewards } of state.campaigns.twitch)
            for (const reward of rewards)
              if (reward.status !== "claimed") reward.watchedMinutes += 1;
          state.lastTickAt = now();
          await saveState(state);
        }

        const fromWhole = read(state);
        const fromKept = read(mocks.values.schedulerState);
        if (fromKept.campaignHistory) rolledBackWithHistory += 1;
        // The same lists arrive in both.
        const lists = {
          twitch: refresh(state, "twitch"),
          kick: refresh(state, "kick"),
        };
        const later = now();
        const older = [fromWhole, fromKept].map((start) =>
          commitOfOlder(start, { ...start, campaigns: structuredClone(lists) }, later),
        );
        // Then the newer version is back, and refreshes again.
        const lastLists = {
          twitch: refresh(older[0]!, "twitch"),
          kick: refresh(older[0]!, "kick"),
        };
        const latest = now();
        const results = [];
        for (const whole of older) {
          mocks.values.schedulerState = structuredClone(whole);
          const back = await restart();
          expect(back.campaigns).toEqual(whole.campaigns);
          const next = commit(back, { ...back, campaigns: structuredClone(lastLists) }, latest);
          await saveState(next);
          expect(lasting(await restart())).toEqual(lasting(next));
          results.push(lasting(next));
        }
        const [today, split] = results as [(typeof results)[number], (typeof results)[number]];
        if (commitOfOlder === commit) {
          expect(lasting(older[1]!)).toEqual(lasting(older[0]!));
          expect(split).toEqual(today);
        } else {
          // Here it loses less: a campaign that left the list under 2.0.0 is in
          // the document's history, and was in none before.
          for (const [platform, entries] of Object.entries(today.campaignHistory))
            expect(split.campaignHistory[platform]).toMatchObject(entries);
          expect(split).toMatchObject({ ...today, campaignHistory: {} });
        }
      }
      expect(rolledBackWithHistory).toBeGreaterThan(300);
    });

    it("never gives up a kept campaign for one that is still listed", async () => {
      const claimed = (id: string, obtainedAt: string): DropCampaign => ({
        ...campaign(id, "twitch"),
        rewards: [
          {
            id: "r",
            name: "R",
            requiredMinutes: 1,
            watchedMinutes: 1,
            status: "claimed",
            obtainedAt,
          },
        ],
      });
      const kept = Array.from({ length: 98 }, (_, index) => ({
        accountId: "1",
        campaign: claimed(`old-${index}`, "2025-01-01T00:00:00.000Z"),
      }));
      const state = mergeSchedulerState({
        campaigns: { twitch: ["a", "b", "c", "d"].map((id) => claimed(id, at)), kick: [] },
        campaignAccounts: { twitch: "1" },
        campaignHistory: { twitch: kept },
      });
      await saveState(state);

      const history = read(mocks.values.schedulerState).campaignHistory?.twitch ?? [];
      expect(history).toHaveLength(100);
      expect(history.slice(0, 98)).toEqual(kept);
      expect((await restart()).campaignHistory?.twitch).toEqual(kept);
    });
  });
});
