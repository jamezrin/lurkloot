import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStateTransaction } from "@lurkloot/core/background/stateTransaction";
import { stampObtainedRewards } from "@lurkloot/core/obtainedRewards";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { campaignCompletedAt } from "@lurkloot/shared/campaignFilters";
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

  it("stamps a reward obtained for the first time, and nothing else", () => {
    const next = stateWith([campaign("a", [badge(), subscriberItem()])]);
    const stamped = stampObtainedRewards(stateWith([]), next, T1);
    expect(rewardsOf(stamped, "a").map((reward) => reward.obtainedAt)).toEqual([T1, undefined]);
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
    const state = stateWith([campaign("a", [badge({ obtainedAt: T1 }), subscriberItem()])]);
    expect(stampObtainedRewards(state, state, T2)).toBe(state);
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
    expect(rendered).toEqual(["last-done", "first-done"]);
  });
});
