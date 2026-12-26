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
    // null asks for everything.
    get: vi.fn(async (key: string | null) =>
      structuredClone(key === null ? values : { [key]: values[key] }),
    ),
    // Like the browser: values are stored as JSON, all of a set at once, and one
    // change event follows the write, whatever the number of keys.
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(values, JSON.parse(JSON.stringify(items)));
      queueMicrotask(() => emit(Object.keys(items)));
    }),
    // Removing only keys that are not there changes nothing, so says nothing.
    remove: vi.fn(async (keys: string[]) => {
      const present = keys.filter((key) => key in values);
      for (const key of present) delete values[key];
      if (present.length > 0) queueMicrotask(() => emit(present));
    }),
    clear: vi.fn(async () => {
      for (const key of Object.keys(values)) delete values[key];
    }),
  };
});

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: { get: mocks.get, set: mocks.set, remove: mocks.remove, clear: mocks.clear },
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
import { LIVE_STATE_KEY } from "../src/core/schedulerStateLayout";
import type { DropCampaign, Platform, SchedulerState } from "@lurkloot/shared/models";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { withSchemaVersion } from "@lurkloot/shared/settingsSchema";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  await flush();
  forgetStorageCacheForTest();
  for (const key of Object.keys(mocks.values)) delete mocks.values[key];
  mocks.values.settings = withSchemaVersion(DEFAULT_SETTINGS);
  mocks.values.schedulerState = structuredClone(DEFAULT_STATE);
  mocks.get.mockClear();
  mocks.set.mockClear();
  mocks.remove.mockClear();
});

function campaign(id: string, platform: Platform = "twitch", watchedMinutes = 0): DropCampaign {
  return {
    id,
    platform,
    name: `Campaign ${id}`,
    status: "active",
    allowedChannels: Array.from({ length: 200 }, (_, index) => `channel_${index}_of_${id}`),
    rewards: [
      { id: `${id}-reward`, name: "Reward", requiredMinutes: 60, watchedMinutes, status: "locked" },
    ],
  };
}

function stateWith(
  twitch: DropCampaign[],
  kick: DropCampaign[] = [],
  rest: Partial<SchedulerState> = {},
): SchedulerState {
  return { ...structuredClone(DEFAULT_STATE), ...rest, campaigns: { twitch, kick } };
}

const history = (id: string): SchedulerState["campaignHistory"] => ({
  twitch: [
    {
      accountId: "1",
      campaign: {
        id,
        platform: "twitch",
        name: id,
        status: "expired",
        rewards: [{ id: "r", name: "R", requiredMinutes: 1, watchedMinutes: 1, status: "claimed" }],
      },
    },
  ],
});

// The extension's worker stopped and started again: nothing of the state is in
// memory, and storage holds what it held.
async function restart(): Promise<void> {
  await flush();
  forgetStorageCacheForTest();
}
// A state as a cold load returns it: normalized.
const loaded = (state: SchedulerState) => mergeSchedulerState(structuredClone(state));
const campaignKeys = () =>
  Object.keys(mocks.values).filter((key) => key.startsWith("schedulerState:campaign:"));
const realSet = mocks.set.getMockImplementation()!;
const realRemove = mocks.remove.getMockImplementation()!;
const lastSet = () => mocks.set.mock.lastCall?.[0] ?? {};

describe("storage cache", () => {
  it("projects playback ownership from the latest state without cloning the warm cache", async () => {
    expect(await loadPlaybackSession("twitch")).toEqual({
      status: DEFAULT_STATE.sessions.twitch.status,
      tabId: undefined,
    });
    const next = await loadState();
    next.sessions.twitch = { ...next.sessions.twitch, status: "watching", tabId: 42 };
    next.sessions.twitch.tabManagedByExtension = true;
    const saving = saveState(next);
    const reading = loadPlaybackSession("twitch");
    await saving;
    expect(await reading).toEqual({
      status: "watching",
      tabId: 42,
      tabManagedByExtension: true,
    });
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

// The state is stored in parts (schedulerStateLayout.ts): a save writes the live
// document and the campaigns that changed, not the whole state.
describe("scheduler state in parts", () => {
  const written = () => JSON.stringify(lastSet()).length;

  // The regression guard for what a farming extension pays all day: this state
  // is over a megabyte, and six saves a minute change about 50 bytes of it.
  it("writes only what a save changed on a 200-campaign state", async () => {
    const twitch = Array.from({ length: 200 }, (_, index) =>
      campaign(`3f2504e0-4f89-41d3-9a0c-0305e82c${index + 1000}`),
    );
    await saveState(stateWith(twitch, [campaign("kick-1", "kick")]));
    expect(written()).toBeGreaterThan(1_000_000);

    const heartbeat = await loadState();
    heartbeat.authHealth.twitch = { status: "healthy", checkedAt: "2026-12-04T00:01:00.000Z" };
    mocks.set.mockClear();
    await saveState(heartbeat);
    expect(mocks.set).toHaveBeenCalledOnce();
    expect(Object.keys(lastSet())).toEqual(["schedulerState:live"]);
    expect(written()).toBeLessThan(16_000);

    const progress = await loadState();
    progress.lastTickAt = "2026-12-04T00:02:00.000Z";
    progress.campaigns.twitch[7]!.rewards[0]!.watchedMinutes = 1;
    mocks.set.mockClear();
    await saveState(progress);
    expect(mocks.set).toHaveBeenCalledOnce();
    expect(Object.keys(lastSet()).sort()).toEqual([
      `schedulerState:campaign:twitch:${twitch[7]!.id}`,
      "schedulerState:live",
    ]);
    expect(written()).toBeLessThan(24_000);
    expect(mocks.remove).not.toHaveBeenCalled();

    await restart();
    expect(await loadState()).toEqual(loaded(progress));
  });

  // The kept document holds the whole history, so what changes every minute must
  // stay out of it, the campaign being watched included.
  it("rewrites the kept document only for what nothing can fetch again", async () => {
    const earned = (id: string, watchedMinutes: number): DropCampaign => ({
      ...campaign(id, "twitch", watchedMinutes),
      rewards: [
        ...campaign(id, "twitch", watchedMinutes).rewards,
        { id: "first", name: "R", requiredMinutes: 1, watchedMinutes: 1, status: "claimed" },
      ],
    });
    const rest = { campaignHistory: history("h"), managedWatchTabs: {} };
    await saveState(stateWith([earned("a", 1), campaign("b")], [], rest));
    const saved = async (change: (state: SchedulerState) => void) => {
      const state = await loadState();
      change(state);
      mocks.set.mockClear();
      await saveState(state);
      return Object.keys(lastSet()).sort();
    };
    const live = "schedulerState:live";
    const watched = "schedulerState:campaign:twitch:a";
    expect(
      await saved((state) => {
        state.campaigns.twitch[0]!.rewards[0]!.watchedMinutes = 2;
        state.sessions.twitch = { ...state.sessions.twitch, status: "watching", tabId: 3 };
        state.lastTickAt = "later";
      }),
    ).toEqual([watched, live]);
    // The list alone, whether or not the account earned from what it gains.
    expect(await saved((state) => state.campaigns.twitch.push(campaign("c")))).toEqual([
      "schedulerState:campaign:twitch:c",
      live,
    ]);
    expect(
      await saved((state) => {
        state.obtainedRewardTimes = { twitch: { a: { "a-reward": "2026-12-01T00:00:00.000Z" } } };
      }),
    ).toEqual(["schedulerState"]);
    expect(
      await saved((state) => {
        state.managedWatchTabs = {
          twitch: { platform: "twitch", tabId: 3, channelUrl: "u", ownedByExtension: true },
        };
      }),
    ).toEqual(["schedulerState", live]);
  });

  it("writes nothing for a save that changes nothing", async () => {
    await saveState(stateWith([campaign("a")]));
    mocks.set.mockClear();
    await saveState(await loadState());
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("counts a write or a removal of several keys as the one change it echoes", async () => {
    await saveState(stateWith([campaign("a"), campaign("b"), campaign("c")]));
    await flush();
    await saveState(stateWith([campaign("a", "twitch", 5)], [campaign("d", "kick")]));
    await flush();
    expect(mocks.remove).toHaveBeenCalledOnce();
    mocks.get.mockClear();
    await loadState();
    expect(mocks.get).not.toHaveBeenCalled();

    // Neither count is left high: the first foreign change is noticed.
    mocks.values["schedulerState:campaign:twitch:a"] = campaign("a", "twitch", 9);
    mocks.emit(["schedulerState:campaign:twitch:a"]);
    expect((await loadState()).campaigns.twitch[0]!.rewards[0]!.watchedMinutes).toBe(9);
  });

  it("keeps the order, repeated ids and ids with odd characters", async () => {
    const ids = ["b", "a", "a", "a#2", "", "__proto__", "x:y/z.w#3", "ключ 🎁", "a"];
    const next = stateWith(
      ids.map((id, index) => campaign(id, "twitch", index)),
      [campaign("a", "kick"), campaign("twitch:a", "kick")],
    );
    await saveState(next);
    await restart();
    expect(await loadState()).toEqual(loaded(next));
  });

  it("leaves storage as it was when the write fails, and saves in full afterwards", async () => {
    const first = stateWith([campaign("a"), campaign("b")], [], { campaignHistory: history("h") });
    await saveState(first);
    const before = structuredClone(mocks.values);
    const next = stateWith([campaign("b", "twitch", 3), campaign("c")]);

    mocks.set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
    await expect(saveState(next)).rejects.toThrow("QUOTA_BYTES");
    expect(mocks.values).toEqual(before);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(await loadState()).toEqual(loaded(first));

    mocks.set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
    await expect(saveState(next)).rejects.toThrow("QUOTA_BYTES");
    await saveState(next);
    await restart();
    expect(await loadState()).toEqual(loaded(next));
    expect(campaignKeys()).toHaveLength(2);
  });

  it("saves when the removal fails, ignores what it left and removes it later", async () => {
    await saveState(
      stateWith([campaign("a"), campaign("b", "twitch", 1)], [], {
        campaignHistory: history("h"),
        obtainedRewardTimes: { twitch: { h: { r: "2026-12-01T00:00:00.000Z" } } },
      }),
    );
    const next = stateWith([campaign("a")]);
    mocks.remove.mockRejectedValueOnce(new Error("remove failed"));
    await saveState(next);
    expect(mocks.values).toHaveProperty(["schedulerState:campaign:twitch:b"]);

    await restart();
    const state = await loadState();
    expect(state).toEqual(loaded(next));
    expect(state.campaignHistory).toBeUndefined();
    expect(state.obtainedRewardTimes).toBeUndefined();

    // A campaign that comes back is written over its leftover.
    const back = stateWith([campaign("a"), campaign("b", "twitch", 2)]);
    await saveState(back);
    await restart();
    expect(await loadState()).toEqual(loaded(back));
    expect(Object.keys(mocks.values).filter((key) => key.startsWith("schedulerState:"))).toEqual([
      "schedulerState:campaign:twitch:a",
      "schedulerState:campaign:twitch:b",
      "schedulerState:live",
    ]);
  });

  it("tries a failed removal again on the next save", async () => {
    await saveState(stateWith([campaign("a"), campaign("b")]));
    mocks.remove.mockRejectedValueOnce(new Error("remove failed"));
    await saveState(stateWith([campaign("a")]));
    expect(campaignKeys()).toHaveLength(2);
    await saveState(stateWith([campaign("a")], [], { lastTickAt: "later" }));
    expect(campaignKeys()).toEqual(["schedulerState:campaign:twitch:a"]);
  });

  it("drops only the campaign whose key is missing", async () => {
    const next = stateWith([campaign("a"), campaign("b"), campaign("c")], [campaign("k", "kick")], {
      lastTickAt: "kept",
      campaignHistory: history("h"),
    });
    await saveState(next);
    await restart();
    delete mocks.values["schedulerState:campaign:twitch:b"];

    const state = await loadState();
    expect(state.campaigns.twitch.map(({ id }) => id)).toEqual(["a", "c"]);
    expect(state.campaigns.kick).toEqual(next.campaigns.kick);
    expect(state.lastTickAt).toBe("kept");
    expect(state.campaignHistory).toEqual(next.campaignHistory);

    await saveState(next);
    await restart();
    expect((await loadState()).campaigns).toEqual(next.campaigns);
  });

  it("loads what it can of a layout it does not know", async () => {
    const kept = { installedAt: "kept", campaignHistory: history("h") };
    for (const storedLayout of [undefined, 1, { listed: 2 }, { listed: { twitch: "x", kick: 4 } }])
      for (const live of [
        undefined,
        1,
        {},
        { campaignSlots: 2 },
        { campaignSlots: { twitch: 3 } },
      ]) {
        mocks.values.schedulerState = { ...kept, storedLayout };
        mocks.values["schedulerState:live"] = live;
        await restart();
        const state = await loadState();
        expect(state).toMatchObject({ ...kept, campaigns: { twitch: [], kick: [] } });
        expect(state).not.toHaveProperty("storedLayout");
        expect(state).not.toHaveProperty("campaignSlots");
      }
  });

  it("skips a campaign slot that cannot name a key", async () => {
    await saveState(stateWith([campaign("a")]));
    await flush();
    // Making a key of the first one throws.
    mocks.values["schedulerState:live"] = {
      lastTickAt: "kept",
      campaignSlots: { twitch: [{ toString: 0 }, null, "a"] },
    };
    await restart();
    const state = await loadState();
    expect(state.lastTickAt).toBe("kept");
    expect(state.campaigns.twitch.map(({ id }) => id)).toEqual(["a"]);
  });

  it("does not cache a save another writer changed storage under", async () => {
    await saveState(stateWith([campaign("a"), campaign("b")]));
    await flush();
    mocks.set.mockImplementationOnce(async (items) => {
      Object.assign(mocks.values, JSON.parse(JSON.stringify(items)));
      mocks.values["schedulerState:campaign:twitch:b"] = campaign("b", "twitch", 42);
      mocks.emit(["schedulerState:campaign:twitch:b"]);
      mocks.emit(Object.keys(items));
    });
    await saveState(stateWith([campaign("a", "twitch", 1), campaign("b")]));

    const { twitch } = (await loadState()).campaigns;
    expect(twitch.map(({ rewards }) => rewards[0]!.watchedMinutes)).toEqual([1, 42]);
  });

  it("removes every part on a reset", async () => {
    await saveState(stateWith([campaign("a")], [], { campaignHistory: history("h") }));
    await resetStorage();
    expect(Object.keys(mocks.values).filter((key) => key.startsWith("schedulerState"))).toEqual([
      "schedulerState",
    ]);
    const next = stateWith([campaign("a", "twitch", 1)]);
    await saveState(next);
    await restart();
    expect(await loadState()).toEqual(loaded(next));
  });

  // Saves, restarts, failures and foreign changes in random order, against a
  // plain copy of the last state that was saved.
  it("holds the last saved state through any run of saves and failures", async () => {
    let seed = 1;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    const chance = (percent: number) => random(100) < percent;
    const ids = ["a", "b", "c", "a#2", "d:e", "__proto__", "ü", "f"];
    // Some earned from, so that the kept document's history has them too.
    const list = (platform: Platform) =>
      Array.from({ length: random(7) }, () => {
        const next = campaign(ids[random(ids.length)]!, platform, random(3));
        if (chance(40)) next.rewards[0]!.status = "claimed";
        return next;
      });
    const generate = (base: SchedulerState): SchedulerState => ({
      ...base,
      campaigns: {
        twitch: chance(50) ? list("twitch") : base.campaigns.twitch,
        kick: chance(30) ? list("kick") : base.campaigns.kick,
      },
      ...(chance(50) ? { lastTickAt: new Date(random(1e9)).toISOString() } : {}),
      ...(chance(20) ? { campaignHistory: chance(50) ? history(ids[random(8)]!) : undefined } : {}),
      ...(chance(20)
        ? { removedCampaigns: { twitch: [{ id: ids[random(8)]!, claimed: [] }] } }
        : {}),
      ...(chance(10) ? { campaignAccounts: { twitch: String(random(3)) } } : {}),
      ...(chance(20)
        ? {
            obtainedRewardTimes: chance(50)
              ? { kick: { [ids[random(8)]!]: { r: new Date(random(1e9)).toISOString() } } }
              : undefined,
          }
        : {}),
    });
    // As stored: without what a load adds or JSON drops.
    const plain = (state: SchedulerState) => JSON.parse(JSON.stringify(loaded(state)));

    let expected = await loadState();
    for (let step = 0; step < 600; step += 1) {
      if (chance(15)) await restart();
      const next = generate(structuredClone(expected));
      if (chance(10)) mocks.remove.mockRejectedValueOnce(new Error("remove"));
      if (chance(15)) {
        mocks.set.mockRejectedValueOnce(new Error("set"));
        // A save that changes nothing writes nothing, so it cannot fail.
        await saveState(next).then(
          () => expect(plain(next)).toEqual(plain(expected)),
          () => undefined,
        );
        mocks.set.mockReset().mockImplementation(realSet);
      } else if (chance(20)) {
        const last = generate(structuredClone(next));
        await Promise.all([saveState(next), saveState(last)]);
        expected = last;
      } else {
        await saveState(next);
        expected = next;
      }
      mocks.remove.mockReset().mockImplementation(realRemove);
      if (chance(30)) await flush();
      expect(plain(await loadState())).toEqual(plain(expected));
    }
    await saveState({ ...expected, lastTickAt: "last" });
    // Every leftover was cleaned up on the way.
    expect(campaignKeys()).toHaveLength(
      expected.campaigns.twitch.length + expected.campaigns.kick.length,
    );
  }, 20_000);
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
      .filter((file) =>
        /["']schedulerState["']|["'`]schedulerState:/.test(readFileSync(file, "utf8")),
      )
      .map((file) => relative(root, file))
      .sort();
    // The in-page panel only reads them, for the managed tabs. The layout module names the keys and touches no storage.
    expect(writers).toEqual(["src/core/inPagePanel.ts", "src/core/schedulerStateLayout.ts"]);
    const importers = files
      .filter((file) => /schedulerStateLayout"/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(importers).toEqual(["src/core/storage.ts"]);
    expect(readFileSync(join(root, "src/core/schedulerStateLayout.ts"), "utf8")).not.toMatch(
      /\bbrowser\b/,
    );
    const panel = readFileSync(join(root, "src/core/inPagePanel.ts"), "utf8");
    expect(panel).toContain(`const LIVE_STATE_KEY = "${LIVE_STATE_KEY}";`);
    expect(panel).not.toMatch(/\[(SETTINGS_KEY|STATE_KEY|LIVE_STATE_KEY)\]\s*:/);
    expect(panel).not.toMatch(/storage\.local\.(remove|clear)\(/);
  });
});
