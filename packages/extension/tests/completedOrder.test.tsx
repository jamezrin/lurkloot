import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStateTransaction } from "@lurkloot/core/background/stateTransaction";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import {
  MAX_ABSENT_OBTAINED_CAMPAIGNS,
  stampObtainedRewards,
} from "@lurkloot/core/obtainedRewards";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { campaignCompletedAt, campaignsWithHistory } from "@lurkloot/shared/campaignFilters";
import type {
  DropCampaign,
  DropReward,
  ExtensionSettings,
  RewardFilter,
  SchedulerState,
  WatchSession,
} from "@lurkloot/shared/models";
import { applySettingsPatch, mergeSettings } from "@lurkloot/shared/settings";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { CompletedPanel } from "../../ui/src/completed";
import type { CampaignView, PopupAdapter } from "../../ui/src/types";
import { campaignViewFromCampaign, completedTabOrder } from "../../ui/src/viewModels";
import { DEFAULT_STATE } from "../src/core/storage";
import { createTestLockTracker } from "./helpers/lockTracker";

// The Completed list's order: newest first, by when Lurkloot saw a campaign
// finished (DropReward.obtainedAt, stamped on every state commit), with or
// without completedByRewardFilter.

const idleSession: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };

const badge = (overrides: Partial<DropReward> = {}): DropReward => ({
  id: "badge",
  name: "Badge",
  benefits: [{ name: "Badge", type: "badge" }],
  requiredMinutes: 60,
  requirement: "watch",
  isWatchBased: true,
  watchedMinutes: 60,
  status: "claimed",
  ...overrides,
});
const subscriberItem = (overrides: Partial<DropReward> = {}): DropReward => ({
  id: "sub-item",
  name: "Subscriber item",
  benefits: [{ name: "Subscriber item", type: "item" }],
  requiredMinutes: 0,
  requirement: "subscription",
  requiredSubs: 1,
  watchedMinutes: 0,
  status: "locked",
  ...overrides,
});

function campaign(
  id: string,
  rewards: DropReward[],
  endsAt = "2026-12-20T00:00:00Z",
): DropCampaign {
  return { id, platform: "twitch", name: `Campaign ${id}`, status: "active", endsAt, rewards };
}

const SKIP_SUBS_ALL_KINDS: RewardFilter = {
  kinds: ["item", "badge", "emote"],
  subscriptions: "skip",
  pinnedKinds: ["item", "badge", "emote"],
  favouriteKinds: ["item", "badge", "emote"],
};
function settings(completedByRewardFilter: boolean): ExtensionSettings {
  const base = mergeSettings(undefined);
  return {
    ...base,
    completedByRewardFilter,
    platform: {
      ...base.platform,
      twitch: { ...base.platform.twitch, rewardFilter: SKIP_SUBS_ALL_KINDS },
    },
  };
}

function stateWith(campaigns: DropCampaign[]): SchedulerState {
  return {
    ...(DEFAULT_STATE as SchedulerState),
    sessions: {
      twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: campaigns, kick: [] },
  };
}

const rewardsOf = (state: SchedulerState, id: string) =>
  state.campaigns.twitch.find((candidate) => candidate.id === id)!.rewards;

describe("stampObtainedRewards", () => {
  const T1 = "2026-12-10T10:00:00.000Z";
  const T2 = "2026-12-11T10:00:00.000Z";

  it("keeps legacy times with the original owner across switches, reloads and unearned rewards", () => {
    const list = (owner: string, claimed = true) => ({
      ...stateWith([campaign("x", [badge({ status: claimed ? "claimed" : "locked" })])]),
      campaignAccounts: { twitch: owner },
    });
    const legacy = { ...list("A"), obtainedRewardTimes: { twitch: { x: { badge: T1 } } } };
    const b = stampObtainedRewards(legacy, list("B"), T2);
    expect(rewardsOf(b, "x")[0]?.obtainedAt).toBe(T2);
    const reloaded = mergeSchedulerState(JSON.parse(JSON.stringify(b)));
    const locked = stampObtainedRewards(reloaded, list("B", false), T2);
    const back = stampObtainedRewards(locked, list("A"), T2);
    expect(rewardsOf(back, "x")[0]?.obtainedAt).toBe(T1);
  });

  it("stamps a reward obtained for the first time, and nothing else", () => {
    const next = stateWith([campaign("a", [badge(), subscriberItem()])]);
    const stamped = stampObtainedRewards(stateWith([]), next, T1);
    expect(rewardsOf(stamped, "a").map((reward) => reward.obtainedAt)).toEqual([T1, undefined]);
  });

  it("preserves opaque campaign and reward IDs across storage round trips", () => {
    const next = stateWith([campaign("__proto__", [badge({ id: "constructor" })])]);
    const stamped = stampObtainedRewards(stateWith([]), next, T1);
    const restored = mergeSchedulerState(JSON.parse(JSON.stringify(stamped)));
    expect(restored.obtainedRewardTimes?.twitch?.["__proto__"]?.["constructor"]).toBe(T1);
    const refreshed = stampObtainedRewards(restored, next, T2);
    expect(rewardsOf(refreshed, "__proto__")[0]?.obtainedAt).toBe(T1);
  });

  it("keeps the earlier time on a refreshed copy that carries none", () => {
    const previous = stateWith([campaign("a", [badge({ obtainedAt: T1 })])]);
    const refreshed = stateWith([campaign("a", [badge()])]);
    expect(rewardsOf(stampObtainedRewards(previous, refreshed, T2), "a")[0]!.obtainedAt).toBe(T1);
  });

  it("clears the time of a reward that is no longer obtained", () => {
    const previous = stateWith([campaign("a", [badge({ obtainedAt: T1 })])]);
    const nextGrant = stateWith([
      campaign("a", [badge({ obtainedAt: T1, status: "in_progress", watchedMinutes: 0 })]),
    ]);
    const reward = rewardsOf(stampObtainedRewards(previous, nextGrant, T2), "a")[0]!;
    expect(reward).not.toHaveProperty("obtainedAt");
  });

  it("counts a subscription reward the user marked", () => {
    const next = stateWith([campaign("a", [subscriberItem({ subscriptionMarked: true })])]);
    expect(rewardsOf(stampObtainedRewards(stateWith([]), next, T1), "a")[0]!.obtainedAt).toBe(T1);
  });

  it("matches a reward by its campaign too", () => {
    const previous = stateWith([campaign("a", [badge({ obtainedAt: T1 })])]);
    const next = stateWith([campaign("a", [badge()]), campaign("b", [badge()])]);
    const stamped = stampObtainedRewards(previous, next, T2);
    expect(rewardsOf(stamped, "a")[0]!.obtainedAt).toBe(T1);
    expect(rewardsOf(stamped, "b")[0]!.obtainedAt).toBe(T2);
  });

  it("returns the same state when every time is already in place", () => {
    const state = {
      ...stateWith([campaign("a", [badge({ obtainedAt: T1 }), subscriberItem()])]),
      obtainedRewardTimes: { twitch: { a: { badge: T1 } } },
    };
    expect(stampObtainedRewards(state, state, T2)).toBe(state);
  });

  it("records each time apart from the campaigns", () => {
    const next = stateWith([campaign("a", [badge(), subscriberItem()])]);
    const stamped = stampObtainedRewards(stateWith([]), next, T1);
    expect(stamped.obtainedRewardTimes).toEqual({ twitch: { a: { badge: T1 } } });
  });

  it("moves the times of state stored before the record into it", () => {
    const stored = stateWith([campaign("a", [badge({ obtainedAt: T1 })])]);
    const stamped = stampObtainedRewards(stored, stored, T2);
    expect(stamped.obtainedRewardTimes).toEqual({ twitch: { a: { badge: T1 } } });
    expect(rewardsOf(stamped, "a")[0]!.obtainedAt).toBe(T1);
  });

  it("records the times of state stored before the record when the update's first commit empties the list", () => {
    const stored = stateWith([
      campaign("a", [badge({ obtainedAt: T1 })]),
      campaign("b", [badge({ obtainedAt: T2 })]),
    ]);
    const emptied = stampObtainedRewards(stored, stateWith([]), "2026-12-12T10:00:00.000Z");
    expect(emptied.obtainedRewardTimes).toEqual({
      twitch: { a: { badge: T1 }, b: { badge: T2 } },
    });
    const refreshed = stampObtainedRewards(
      emptied,
      stateWith([campaign("a", [badge()]), campaign("b", [badge()])]),
      "2026-12-13T10:00:00.000Z",
    );
    expect(rewardsOf(refreshed, "a")[0]!.obtainedAt).toBe(T1);
    expect(rewardsOf(refreshed, "b")[0]!.obtainedAt).toBe(T2);
  });

  it("keeps the times while the campaigns are emptied, and gives them back after", () => {
    // The scheduler empties a platform's campaigns while its sign-in is
    // unavailable (a restart checks it again) or the platform is paused.
    const stored = stampObtainedRewards(
      stateWith([]),
      stateWith([campaign("a", [badge()]), campaign("b", [badge()])]),
      T1,
    );
    const emptied = stampObtainedRewards(stored, stateWith([]), T2);
    expect(emptied.obtainedRewardTimes).toEqual(stored.obtainedRewardTimes);
    const refreshed = stampObtainedRewards(
      emptied,
      stateWith([campaign("a", [badge()]), campaign("b", [badge()])]),
      "2026-12-12T10:00:00.000Z",
    );
    expect(rewardsOf(refreshed, "a")[0]!.obtainedAt).toBe(T1);
    expect(rewardsOf(refreshed, "b")[0]!.obtainedAt).toBe(T1);
  });

  it("keeps the times of a campaign missing from one refresh", () => {
    const stored = stampObtainedRewards(stateWith([]), stateWith([campaign("a", [badge()])]), T1);
    const without = stampObtainedRewards(stored, stateWith([campaign("b", [badge()])]), T2);
    const back = stampObtainedRewards(without, stateWith([campaign("a", [badge()])]), T2);
    expect(rewardsOf(back, "a")[0]!.obtainedAt).toBe(T1);
  });

  it("forgets a reward stored as no longer obtained, so its next grant gets a new time", () => {
    const stored = stampObtainedRewards(stateWith([]), stateWith([campaign("a", [badge()])]), T1);
    const nextGrant = stampObtainedRewards(
      stored,
      stateWith([campaign("a", [badge({ status: "in_progress", watchedMinutes: 0 })])]),
      T2,
    );
    expect(nextGrant.obtainedRewardTimes).toBeUndefined();
    const earned = stampObtainedRewards(nextGrant, stateWith([campaign("a", [badge()])]), T2);
    expect(rewardsOf(earned, "a")[0]!.obtainedAt).toBe(T2);
  });

  it("keeps the newest of the campaigns no longer stored, and every one that is", () => {
    const time = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    const times: Record<string, Record<string, string>> = {};
    for (let index = 0; index <= MAX_ABSENT_OBTAINED_CAMPAIGNS + 1; index += 1)
      times[`gone-${index}`] = { badge: time(index) };
    const previous = { ...stateWith([]), obtainedRewardTimes: { twitch: times } };
    const stamped = stampObtainedRewards(
      previous,
      { ...stateWith([campaign("gone-0", [badge()])]), obtainedRewardTimes: { twitch: times } },
      T2,
    );
    const kept = stamped.obtainedRewardTimes?.twitch ?? {};
    expect(Object.keys(kept)).toHaveLength(MAX_ABSENT_OBTAINED_CAMPAIGNS + 1);
    expect(kept["gone-0"]).toEqual({ badge: time(0) });
    expect(kept["gone-1"]).toBeUndefined();
    expect(kept[`gone-${MAX_ABSENT_OBTAINED_CAMPAIGNS + 1}`]).toBeDefined();
  });

  it("is read back from storage, with anything unreadable left out", () => {
    const loaded = mergeSchedulerState({
      ...stateWith([]),
      obtainedRewardTimes: {
        twitch: { a: { badge: T1, broken: "not a time" }, b: "not a record" },
        kick: {},
      } as never,
    });
    expect(loaded.obtainedRewardTimes).toEqual({ twitch: { a: { badge: T1 } } });
    expect(JSON.parse(JSON.stringify(loaded)).obtainedRewardTimes).toEqual(
      loaded.obtainedRewardTimes,
    );
  });
});

describe("the state transaction records when rewards were obtained", () => {
  function store(initial: SchedulerState) {
    let state = initial;
    const ports = {
      loadSettings: vi.fn(async () => mergeSettings(undefined)),
      saveSettings: vi.fn(async () => undefined),
      loadState: vi.fn(async () => state),
      saveState: vi.fn(async (next: SchedulerState) => {
        state = next;
      }),
      applySettingsPatch,
      lockTracker: createTestLockTracker(),
      tabRegistry: createTabRegistry(),
    };
    return { transaction: createStateTransaction<ExtensionSettings>(ports), state: () => state };
  }

  afterEach(() => vi.useRealTimers());

  it.each(["commit", "snapshot"])("caps absent records after removal on %s", async (path) => {
    const time = "2026-12-10T10:00:00.000Z";
    const absent = Object.fromEntries(
      Array.from({ length: MAX_ABSENT_OBTAINED_CAMPAIGNS }, (_, i) => [String(i), { badge: time }]),
    );
    const initial = {
      ...stateWith([campaign("kept", [badge({ obtainedAt: time })])]),
      removedCampaigns: { twitch: [{ id: "removed", claimed: [] }] },
      obtainedRewardTimes: { twitch: absent },
    };
    const { transaction, state } = store(initial);
    const refresh = stateWith([campaign("removed", [badge()]), campaign("kept", [badge()])]);
    if (path === "commit") {
      await transaction.commit(["twitch"], undefined, (latest) => ({
        ...latest,
        campaigns: refresh.campaigns,
      }));
    } else {
      await transaction.commitPlatformSnapshot("twitch", refresh);
    }
    expect(state().campaigns.twitch.map(({ id }) => id)).toEqual(["kept"]);
    const times = state().obtainedRewardTimes!.twitch!;
    expect(times.kept?.badge).toBe(time);
    expect(Object.keys(times)).toHaveLength(MAX_ABSENT_OBTAINED_CAMPAIGNS + 1);
  });

  it("stamps on a commit and keeps the time through later refreshes, on both commit paths", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
    const { transaction, state } = store(
      stateWith([campaign("a", [badge({ status: "claimable" })])]),
    );

    await transaction.commit(["twitch"], undefined, (latest) => ({
      ...latest,
      campaigns: { ...latest.campaigns, twitch: [campaign("a", [badge()])] },
    }));
    expect(rewardsOf(state(), "a")[0]!.obtainedAt).toBe("2026-12-10T10:00:00.000Z");

    // A later refresh stores freshly parsed campaigns with no times.
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    await transaction.commitPlatformSnapshot(
      "twitch",
      stateWith([campaign("a", [badge()]), campaign("b", [badge({ id: "other" })])]),
    );
    expect(rewardsOf(state(), "a")[0]!.obtainedAt).toBe("2026-12-10T10:00:00.000Z");
    expect(rewardsOf(state(), "b")[0]!.obtainedAt).toBe("2026-12-11T10:00:00.000Z");

    await transaction.commit(["twitch"], undefined, (latest) => ({
      ...latest,
      campaigns: { ...latest.campaigns, twitch: [campaign("a", [badge()])] },
    }));
    expect(rewardsOf(state(), "a")[0]!.obtainedAt).toBe("2026-12-10T10:00:00.000Z");
  });

  it("keeps the order through a tick that empties the platform's campaigns", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
    const { transaction, state } = store(stateWith([]));
    await transaction.commitPlatformSnapshot("twitch", stateWith([campaign("older", [badge()])]));
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    await transaction.commitPlatformSnapshot(
      "twitch",
      stateWith([campaign("older", [badge()]), campaign("newer", [badge()])]),
    );

    // Signed out after a restart, or paused: the tick stores no campaigns.
    vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
    await transaction.commitPlatformSnapshot("twitch", stateWith([]));
    expect(state().campaigns.twitch).toEqual([]);

    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    await transaction.commitPlatformSnapshot(
      "twitch",
      stateWith([campaign("newer", [badge()]), campaign("older", [badge()])]),
    );
    expect(rewardsOf(state(), "older")[0]!.obtainedAt).toBe("2026-12-10T10:00:00.000Z");
    expect(rewardsOf(state(), "newer")[0]!.obtainedAt).toBe("2026-12-11T10:00:00.000Z");
  });

  it("keeps the record when a tick's copy of it is out of date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
    const { transaction, state } = store(stateWith([]));
    await transaction.commitPlatformSnapshot("twitch", stateWith([campaign("a", [badge()])]));
    // A tick that loaded its state before that commit, and stores no campaigns.
    await transaction.commitPlatformSnapshot("twitch", stateWith([]));
    expect(state().obtainedRewardTimes).toEqual({
      twitch: { a: { badge: "2026-12-10T10:00:00.000Z" } },
    });
  });
});

describe("campaignCompletedAt", () => {
  const early = "2026-12-10T10:00:00.000Z";
  const late = "2026-12-11T10:00:00.000Z";

  it("is the latest time among the rewards of a finished campaign", () => {
    const finished = campaign("a", [
      badge({ obtainedAt: late }),
      badge({ id: "second", obtainedAt: early }),
    ]);
    expect(campaignCompletedAt(finished, settings(false))).toBe(late);
  });

  it("uses the rewards the Rewards to farm choices cover when the option lists the campaign", () => {
    const partly = campaign("a", [badge({ obtainedAt: early }), subscriberItem()]);
    expect(campaignCompletedAt(partly, settings(true))).toBe(early);
    expect(campaignCompletedAt(partly, settings(false))).toBeUndefined();
  });

  it("is the time the last reward was obtained once the rest come in too", () => {
    const whole = campaign("a", [
      badge({ obtainedAt: early }),
      subscriberItem({ subscriptionMarked: true, obtainedAt: late }),
    ]);
    expect(campaignCompletedAt(whole, settings(true))).toBe(late);
  });

  it("is undefined while a reward that finishes it has no time yet", () => {
    const justMarked = campaign("a", [
      badge({ obtainedAt: early }),
      subscriberItem({ subscriptionMarked: true }),
    ]);
    expect(campaignCompletedAt(justMarked, settings(false))).toBeUndefined();
  });

  it("is undefined for a campaign that is not finished", () => {
    const earning = campaign("a", [badge({ status: "in_progress", watchedMinutes: 10 })]);
    expect(campaignCompletedAt(earning, settings(true))).toBeUndefined();
  });
});

function view(source: DropCampaign, on = false): CampaignView {
  const current = settings(on);
  return campaignViewFromCampaign(source, idleSession, false, {
    skipUnfinishableRewards: current.skipUnfinishableRewards,
    deadlineSafetyMarginMinutes: current.deadlineSafetyMarginMinutes,
    settings: current,
  });
}

describe("campaignsWithHistory", () => {
  const options = settings(false);
  const live = [campaign("live", [badge()])];
  const done = campaign("done", [badge({ obtainedAt: "2026-12-10T10:00:00.000Z" })]);
  const ended = campaign("ended", [badge(), subscriberItem()], "2026-12-01T00:00:00Z");
  const running = campaign("running", [badge(), subscriberItem()], "2099-01-01T00:00:00Z");

  it("adds the kept campaigns that are finished or over, after the stored ones", () => {
    const shown = campaignsWithHistory(
      live,
      [{ campaign: done }, { campaign: ended }, { campaign: running }],
      undefined,
      options,
    );
    expect(shown.map(({ id }) => id)).toEqual(["live", "done", "ended"]);
  });

  it("leaves out one the platform reports again, and one earned on another account", () => {
    const shown = campaignsWithHistory(
      [...live, { ...done, name: "Reported again" }],
      [
        { campaign: done, accountId: "account-1" },
        { campaign: ended, accountId: "account-2" },
      ],
      "account-1",
      options,
    );
    expect(shown.map(({ name }) => name)).toEqual(["Campaign live", "Reported again"]);
  });

  it("shows only one account's kept campaigns, and none of an account while none is known", () => {
    const history = [
      { campaign: done, accountId: "account-1" },
      { campaign: ended, accountId: "account-2" },
    ];
    expect(campaignsWithHistory(live, history, undefined, options)).toBe(live);
    expect(campaignsWithHistory(live, history, "account-2", options).map(({ id }) => id)).toEqual([
      "live",
      "ended",
    ]);
    // One per campaign: the account's own copy over one kept with no account.
    const both = campaignsWithHistory(
      live,
      [{ campaign: { ...done, name: "Anyone's" } }, { campaign: done, accountId: "account-1" }],
      "account-1",
      options,
    );
    expect(both.map(({ name }) => name)).toEqual(["Campaign live", done.name]);
  });

  it("is the stored list itself when no kept campaign shows", () => {
    expect(campaignsWithHistory(live, undefined, undefined, options)).toBe(live);
    expect(campaignsWithHistory(live, [{ campaign: running }], undefined, options)).toBe(live);
  });

  it("judges a kept campaign as prepared, as with subscription marks applied", () => {
    const claimed = (kept: DropCampaign): DropCampaign => ({
      ...kept,
      rewards: kept.rewards.map((reward) => ({ ...reward, status: "claimed" as const })),
    });
    const shown = campaignsWithHistory(live, [{ campaign: running }], undefined, options, claimed);
    expect(shown.map(({ id }) => id)).toEqual(["live", "running"]);
    expect(shown[1]?.rewards.every(({ status }) => status === "claimed")).toBe(true);
  });

  it("shows none with Keep finished campaigns off", () => {
    const off = { ...options, keepFinishedCampaigns: false };
    expect(campaignsWithHistory(live, [{ campaign: done }], undefined, off)).toBe(live);
  });
});

describe("completedTabOrder", () => {
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
  const ids = (rows: CampaignView[]) => rows.map((row) => row.id);

  it("lists Finished newest first, one with no time yet on top", () => {
    const rows = [
      view(campaign("old", [badge({ obtainedAt: at(1) })])),
      view(campaign("new", [badge({ obtainedAt: at(5) })])),
      view(campaign("just-now", [badge()])),
      view(campaign("middle", [badge({ obtainedAt: at(3) })])),
    ];
    expect(ids(completedTabOrder(rows, "finished"))).toEqual(["just-now", "new", "middle", "old"]);
  });

  it("orders a campaign the option lists by its own time among the rest", () => {
    const rows = [
      view(campaign("whole", [badge({ obtainedAt: at(2) })]), true),
      view(campaign("partly", [badge({ obtainedAt: at(4) }), subscriberItem()]), true),
    ];
    expect(rows.map((row) => row.section)).toEqual(["completed", "completed"]);
    expect(ids(completedTabOrder(rows, "finished"))).toEqual(["partly", "whole"]);
  });

  it("breaks a tie by end time, then keeps the order", () => {
    const rows = [
      view(campaign("ends-first", [badge({ obtainedAt: at(1) })], at(10))),
      view(campaign("ends-last", [badge({ obtainedAt: at(1) })], at(20))),
      view(campaign("also-first", [badge({ obtainedAt: at(1) })], at(10))),
    ];
    expect(ids(completedTabOrder(rows, "finished"))).toEqual([
      "ends-last",
      "ends-first",
      "also-first",
    ]);
  });

  it("lists Expired by end time, newest first, one with no end last", () => {
    const ended = (id: string, endsAt: string) =>
      view({
        ...campaign(id, [badge({ status: "locked", watchedMinutes: 0 })], endsAt),
        status: "expired",
      });
    const rows = [ended("older", at(1)), ended("no-end", ""), ended("newer", at(3))];
    expect(ids(completedTabOrder(rows, "expired"))).toEqual(["newer", "older", "no-end"]);
  });
});

describe("the Completed panel", () => {
  let root: Root | undefined;
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  it("renders Finished in completedTabOrder", () => {
    const { document, window } = parseHTML("<div id=app></div>");
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const adapter = { openLink: vi.fn() } as unknown as PopupAdapter;
    const container = document.getElementById("app")!;
    const campaigns = [
      view(
        campaign(
          "filtered",
          [badge({ obtainedAt: "2026-12-05T10:00:00.000Z" }), subscriberItem()],
          "2099-12-31T00:00:00Z",
        ),
        true,
      ),
      view(campaign("first-done", [badge({ obtainedAt: "2026-12-01T10:00:00.000Z" })])),
      view(campaign("last-done", [badge({ obtainedAt: "2026-12-09T10:00:00.000Z" })])),
    ];
    act(() => {
      root = createRoot(container);
      root.render(
        <I18nContext.Provider value={{ t: (key) => key, dir: "ltr", locale: "en" }}>
          <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
            <CompletedPanel
              campaigns={campaigns}
              onRemove={vi.fn()}
              gameMap={{}}
              refreshing={false}
              onRefreshCampaign={() => undefined}
            />
          </PopupRuntimeContext.Provider>
        </I18nContext.Provider>,
      );
    });

    const rendered = [...container.querySelectorAll("[data-campaign-id]")].map((row) =>
      row.getAttribute("data-campaign-id"),
    );
    expect(rendered).toEqual(["last-done", "filtered", "first-done"]);
    // One the reward filter finishes can be removed while it runs, so every
    // row can, and so can the whole tab.
    expect(
      container.querySelector('[data-campaign-id="filtered"] [data-completed-remove]'),
    ).not.toBeNull();
    expect(container.querySelectorAll("[data-completed-remove]")).toHaveLength(3);
    expect(container.querySelector("[data-completed-remove-all]")).not.toBeNull();
  });
});
