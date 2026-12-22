import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import type { DropCampaign, DropReward, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { I18nContext } from "../../ui/src/context";
import { QueuePanel } from "../../ui/src/queue";
import { evaluateCampaignFarming } from "@lurkloot/shared/campaignFarming";
import {
  campaignFilterCategories,
  campaignSection,
  campaignStats,
  campaignTimeline,
  campaignViewFromCampaign,
} from "../../ui/src/viewModels";
import type { CampaignView, TFunction } from "../../ui/src/types";

const idleSession: WatchSession = {
  platform: "twitch",
  offlineChecks: 0,
  status: "idle",
};

function reward(overrides: Partial<DropReward>): DropReward {
  return {
    id: "reward",
    name: "Reward",
    requiredMinutes: 0,
    watchedMinutes: 0,
    status: "locked",
    ...overrides,
  };
}

function campaign(id: string, rewards: DropReward[]): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    rewards,
  };
}

const testMessages: Record<string, string> = {
  actionRequired: "Action required",
  campaignFactWatchTime: "Watch time",
  watchTimeLeftValue: "$1 left",
  watchTimeNeeded: "$1 needed",
  watchTimeOfTotal: "of $1 total",
  earned: "Earned",
  excluded: "Excluded",
  excludeFromFarming: "Exclude from farming",
  farmingLabel: "Farming",
  insufficientTimeRemaining: "Insufficient time remaining",
  left: "Left",
  notEarnableByWatching: "Not earnable by watching",
  qualifyingSubscriptionsRequired: "Requires $1 qualifying subscriptions",
  subscribedRefresh: "I've subscribed — refresh status",
  subscriptionProgressUnknown: "Progress unavailable",
  subscriptionRequired: "Subscription required",
};

const testT: TFunction = (key, substitutions) => {
  const message = testMessages[key] ?? key;
  const values = Array.isArray(substitutions) ? substitutions : [substitutions];
  return values.reduce<string>(
    (translated, value, index) =>
      value == null ? translated : translated.replace(`$${index + 1}`, value),
    message,
  );
};

// The drops panel only auto-expands the campaign it is currently farming, so mark
// the view under test as farming to render its expanded body into static markup.
function expandedView(view: CampaignView): CampaignView {
  return { ...view, farmingChannel: { name: "test-channel" } };
}

// Inline styles are dropped: they carry CSS values (a visually hidden input's
// `inset(50%)`) that the text assertions below would otherwise read as copy.
function renderDrops(campaigns: CampaignView[], refreshing = false): string {
  return renderQueueMarkup(campaigns, refreshing).replace(/ style="[^"]*"/g, "");
}

function renderQueueMarkup(campaigns: CampaignView[], refreshing: boolean): string {
  return renderToStaticMarkup(
    createElement(
      I18nContext.Provider,
      { value: { t: testT, dir: "ltr", locale: "en" } },
      createElement(QueuePanel, {
        campaigns,
        gameMap: {},
        refreshing,
        strategy: "ending_soonest" as const,
        pinnedCount: 0,
        unlinkedCampaigns: "include" as const,
        platform: "twitch" as const,
        rewardFilter: defaultRewardFilter("twitch"),
        showSubscriptionChoice: false,
        onRewardFilterChange: () => {},
        onStrategyChange: () => {},
        onUnpinAll: () => {},
        onUnlinkedCampaignsChange: () => {},
        onRefreshCampaign: () => {},
        onPinChange: () => {},
        campaignMode: "all" as const,
        onCampaignModeChange: () => undefined,
        onTogglePick: () => undefined,
        onToggleExclude: () => {},
        onOpenGames: () => {},
        onOpenSettings: () => {},
      }),
    ),
  );
}

describe("subscription drop popup views", () => {
  it("carries the shared campaign rejection into the popup view model", () => {
    const source = campaign("unlinked", [
      reward({ requiredMinutes: 60, requirement: "watch", isWatchBased: true }),
    ]);
    source.accountLinked = false;
    const currentSettings = mergeSettings(undefined);
    currentSettings.platform.twitch.unlinkedCampaigns = "skip";

    const view = campaignViewFromCampaign(source, idleSession, false, {
      skipUnfinishableRewards: currentSettings.skipUnfinishableRewards,
      deadlineSafetyMarginMinutes: currentSettings.deadlineSafetyMarginMinutes,
      settings: currentSettings,
    });

    expect(view.farmingRejection).toEqual({ farmable: false, code: "unlinked_campaigns_disabled" });
  });

  it("suppresses a stale rejection explanation while the campaign is actively farming", () => {
    const view = campaignViewFromCampaign(
      campaign("active", [
        reward({
          requiredMinutes: 60,
          requirement: "watch",
          isWatchBased: true,
        }),
      ]),
      idleSession,
      false,
    );
    const markup = renderDrops([
      expandedView({
        ...view,
        farmingRejection: { farmable: false, code: "no_farmable_reward" },
      }),
    ]);

    expect(markup).not.toContain("campaignRejectionNoFarmableReward");
    expect(markup).not.toContain("data-farming-rejection-indicator");
  });

  it("marks and explains watch rewards with insufficient time", () => {
    // The campaign is live at the moment the feasibility check runs; pin the
    // clock there too, or by the wall clock it has long since expired.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-07-19T12:00:00.000Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const source = {
      ...campaign("timed", [
        reward({
          requirement: "watch",
          requiredMinutes: 60,
          watchedMinutes: 30,
          status: "in_progress",
        }),
      ]),
      endsAt: "2026-07-19T12:34:59.999Z",
    };

    const view = campaignViewFromCampaign(source, idleSession, false, {
      skipUnfinishableRewards: true,
      deadlineSafetyMarginMinutes: 5,
      now: Date.parse("2026-07-19T12:00:00.000Z"),
    });

    expect(view.rewards[0].ineligibilityReason).toBe("insufficient_time");
    expect(renderDrops([expandedView(view)])).toContain("Insufficient time remaining");

    const disabled = campaignViewFromCampaign(source, idleSession, false, {
      skipUnfinishableRewards: false,
      deadlineSafetyMarginMinutes: 5,
      now: Date.parse("2026-07-19T12:00:00.000Z"),
    });
    expect(disabled.rewards[0].ineligibilityReason).toBeUndefined();
  });

  it("preserves subscription rewards without fabricating progress", () => {
    const source = campaign("subscription-only", [
      reward({
        id: "subscribe-once",
        name: "Subscribe once",
        requirement: "subscription",
        requiredSubs: 1,
      }),
      reward({
        id: "subscribe-twice",
        name: "Subscribe twice",
        requirement: "subscription",
        requiredSubs: 2,
      }),
    ]);

    const view = campaignViewFromCampaign(source, idleSession, false);

    expect(view.rewards).toHaveLength(2);
    expect(view.rewards[0]).toMatchObject({
      requirement: "subscription",
      requiredSubs: 1,
      progress: undefined,
    });
    expect(view.hasSubscriptionRewards).toBe(true);
    expect(view.hasWatchRewards).toBe(false);
    expect(campaignStats(view)).toMatchObject({
      kind: "subscription",
      totalRequired: 0,
      totalFarmed: 0,
      remaining: 0,
      progress: undefined,
      completed: 0,
      totalRewards: 2,
      complete: false,
    });
  });

  it("uses only watch rewards for mixed-campaign minute totals", () => {
    const source = campaign("mixed", [
      reward({
        id: "watch",
        name: "Watch",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 30,
        status: "in_progress",
      }),
      reward({
        id: "subscribe",
        name: "Subscribe",
        requirement: "subscription",
        requiredSubs: 1,
        status: "claimed",
      }),
    ]);

    const view = campaignViewFromCampaign(source, idleSession, false);

    expect(view.rewards).toHaveLength(2);
    expect(view.rewards[1]).toMatchObject({
      requirement: "subscription",
      progress: 100,
      obtained: true,
    });
    expect(view.hasSubscriptionRewards).toBe(true);
    expect(view.hasWatchRewards).toBe(true);
    expect(campaignStats(view)).toMatchObject({
      kind: "mixed",
      totalRequired: 60,
      totalFarmed: 30,
      remaining: 30,
      progress: 50,
      completed: 1,
      totalRewards: 2,
      complete: false,
    });
  });

  it("separates next-reward time from total campaign time", () => {
    const source = campaign("sequential", [
      reward({
        id: "reward-30",
        name: "30 minute reward",
        requirement: "watch",
        requiredMinutes: 30,
      }),
      reward({
        id: "reward-60",
        name: "60 minute reward",
        requirement: "watch",
        requiredMinutes: 60,
      }),
      reward({
        id: "reward-120",
        name: "120 minute reward",
        requirement: "watch",
        requiredMinutes: 120,
      }),
      reward({
        id: "reward-240",
        name: "240 minute reward",
        requirement: "watch",
        requiredMinutes: 240,
      }),
    ]);
    const view = campaignViewFromCampaign(source, idleSession, false);

    expect(campaignStats(view)).toMatchObject({ remaining: 450, nextRewardRemaining: 30 });

    const markup = renderDrops([expandedView(view)]);
    expect(markup).toContain("30m left");
    // Watch rewards count up together from the same viewing, so the campaign
    // is done when its longest reward is, not after the sum of them all.
    expect(markup).toContain(">4h needed<");
    expect(markup).toContain("Watch time");
    expect(markup).not.toContain(">left<");
  });

  it("calculates remaining time for an in-progress next watch reward", () => {
    const source = campaign("in-progress", [
      reward({
        id: "reward-60",
        name: "60 minute reward",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 15,
        status: "in_progress",
      }),
    ]);
    const view = campaignViewFromCampaign(source, idleSession, false);

    expect(campaignStats(view)).toMatchObject({ nextRewardRemaining: 45 });
  });

  it("does not show remaining time for a completed but unclaimed watch reward", () => {
    const source = campaign("claimable-watch", [
      reward({
        id: "reward-60",
        name: "60 minute reward",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 60,
        status: "claimable",
      }),
    ]);
    const view = campaignViewFromCampaign(source, idleSession, false);
    const stats = campaignStats(view);

    expect(stats.nextRewardRemaining).toBeUndefined();
    expect(renderDrops([expandedView(view)])).not.toContain("&lt;1m left");
  });

  it("models action-only campaigns without watch progress", () => {
    const source = campaign("action-only", [
      reward({ id: "purchase", name: "Purchase", requirement: "action", isWatchBased: false }),
    ]);

    const view = campaignViewFromCampaign(source, idleSession, false);

    expect(view.rewards[0]).toMatchObject({ requirement: "action", progress: undefined });
    expect(campaignStats(view)).toMatchObject({
      kind: "action",
      progress: undefined,
      totalRewards: 1,
    });
  });

  it("renders subscription-only campaigns without watch progress or exclusion controls", () => {
    const source = campaign("subscription-only", [
      reward({
        id: "subscribe",
        name: "Subscriber Sword",
        requirement: "subscription",
        requiredSubs: 3,
      }),
    ]);
    const view: CampaignView = {
      ...campaignViewFromCampaign(source, idleSession, false),
      excluded: true,
      farmingChannel: { name: "stale-channel" },
    };
    const markup = renderDrops([view]);

    expect(markup).toContain("Subscription required");
    expect(markup).toContain("Requires 3 qualifying subscriptions");
    expect(markup).toContain("Progress unavailable");
    expect(markup).toContain("Not earnable by watching");
    expect(markup).toContain("subscribed — refresh status");
    expect(markup).not.toContain("0/0");
    expect(markup).not.toContain("0%");
    expect(markup).not.toContain("&lt;1m");
    expect(markup).not.toContain("Exclude from farming");
    expect(markup).not.toContain("Farming");
    expect(markup).not.toContain("Excluded");
  });

  it("leaves the subscription notice to the panel in an open subscription-only card", () => {
    const source = campaign("subscription-only", [
      reward({
        id: "subscribe",
        name: "Subscriber Sword",
        requirement: "subscription",
        requiredSubs: 1,
      }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    // The panel is headed "Subscription required" already; the notices list
    // would only repeat it.
    expect(markup).toContain('data-campaign-flag="subscription"');
    expect(markup).not.toContain("data-campaign-notices");
  });

  it("keeps watch controls and every reward on mixed campaigns", () => {
    const source = campaign("mixed", [
      reward({
        id: "watch",
        name: "Watch Crown",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 30,
        status: "in_progress",
      }),
      reward({
        id: "subscribe",
        name: "Subscriber Cape",
        requirement: "subscription",
        requiredSubs: 2,
      }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    expect(markup).toContain("Subscription required");
    expect(markup).toContain("Watch Crown");
    expect(markup).toContain("Subscriber Cape");
    expect(markup).toContain("Exclude from farming");
    expect(markup).toContain("50%");
    expect(markup).toContain("Progress unavailable");
    expect(markup).not.toContain("&lt;1m");
  });

  it("shows campaign watch time when a non-watch reward is next", () => {
    const source = campaign("mixed", [
      reward({
        id: "subscribe",
        name: "Subscriber Cape",
        requirement: "subscription",
        requiredSubs: 2,
      }),
      reward({ id: "watch", name: "Watch Crown", requirement: "watch", requiredMinutes: 60 }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    expect(markup).toContain("1h");
    expect(markup.match(/Progress unavailable/g)).toHaveLength(1);
  });

  it("shows unknown remaining work after mixed campaign watch minutes are complete", () => {
    const source = campaign("mixed", [
      reward({
        id: "watch",
        name: "Watch Crown",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 60,
        status: "claimed",
      }),
      reward({
        id: "subscribe",
        name: "Subscriber Cape",
        requirement: "subscription",
        requiredSubs: 2,
      }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    expect(markup).not.toContain("&lt;1m");
    expect(markup.match(/Progress unavailable/g)).toHaveLength(2);
  });

  it("labels obtained subscription rewards as earned", () => {
    const source = campaign("earned-subscription", [
      reward({
        id: "subscribe",
        name: "Earned Subscriber Badge",
        requirement: "subscription",
        requiredSubs: 1,
        status: "claimed",
      }),
      reward({
        id: "pending-subscribe",
        name: "Pending Subscriber Badge",
        requirement: "subscription",
        requiredSubs: 2,
      }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    expect(markup).toContain("Earned");
    expect(markup).not.toContain("100%");
  });

  it("renders action campaigns without watch statistics", () => {
    const source = campaign("action-only", [
      reward({
        id: "purchase",
        name: "Purchase Bonus",
        requirement: "action",
        isWatchBased: false,
      }),
    ]);
    const markup = renderDrops([
      expandedView(campaignViewFromCampaign(source, idleSession, false)),
    ]);

    expect(markup).toContain("Action required");
    expect(markup).toContain("Purchase Bonus");
    expect(markup).not.toContain("0%");
    expect(markup).not.toContain("&lt;1m");
    expect(markup).not.toContain("Exclude from farming");
  });

  it("disables the in-card subscription refresh while refreshing", () => {
    const source = campaign("subscription-only", [
      reward({ id: "subscribe", requirement: "subscription", requiredSubs: 1 }),
    ]);
    const markup = renderDrops(
      [expandedView(campaignViewFromCampaign(source, idleSession, false))],
      true,
    );

    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>.*subscribed — refresh status<\/button>/);
  });

  it("categorizes subscription campaigns and keeps them visible regardless of farming", () => {
    const source = campaign("subscription-only", [
      reward({ requirement: "subscription", requiredSubs: 1 }),
    ]);
    const excludedIds = new Set<string>();
    const settings = mergeSettings(undefined);

    expect(campaignFilterCategories(source, excludedIds)).toEqual(["subscription"]);
    // Decoupling: a subscription campaign the user chose not to farm still
    // appears in the popup — in Skipped, with its reason — rather than
    // disappearing, so the Sub badges facet can still find it.
    // A subscription-only campaign has nothing to watch, so it is skipped either
    // way — but the reason changes, and it stays listed so the Sub badges facet
    // can still find it.
    expect(campaignSection(source, settings)).toBe("skipped");
    expect(evaluateCampaignFarming(source, settings)).toMatchObject({
      code: "subscription_required",
    });
    settings.platform.twitch.rewardFilter = {
      kinds: ["item"],
      subscriptions: "skip",
      pinnedKinds: ["item"],
      favouriteKinds: ["item"],
    };
    expect(campaignSection(source, settings)).toBe("skipped");
    expect(evaluateCampaignFarming(source, settings)).toMatchObject({
      code: "reward_type_filtered",
      filteredBy: "subscription",
    });
  });

  // Kick used to drop ended campaigns at parse time, which made these lists
  // empty on that platform; they must behave exactly as on Twitch.
  it("sections a completed Kick campaign into Completed", () => {
    const source: DropCampaign = {
      ...campaign("kick-completed", [reward({ status: "claimed" })]),
      platform: "kick",
      status: "completed",
    };
    const excludedIds = new Set<string>();
    const settings = mergeSettings(undefined);

    expect(campaignFilterCategories(source, excludedIds)).toEqual(["finished"]);
    expect(campaignSection(source, settings)).toBe("completed");
  });

  it("sections an expired Kick campaign into Expired", () => {
    const source: DropCampaign = {
      ...campaign("kick-expired", [reward({ requiredMinutes: 30 })]),
      platform: "kick",
      status: "expired",
    };
    const excludedIds = new Set<string>();
    const settings = mergeSettings(undefined);

    expect(campaignFilterCategories(source, excludedIds)).toEqual(["expired"]);
    expect(campaignSection(source, settings)).toBe("expired");
  });
});

describe("campaign watch timeline", () => {
  const timeline = (rewards: DropReward[]) =>
    campaignTimeline(campaignViewFromCampaign(campaign("timeline", rewards), idleSession, false));
  // A reward that is done never sits ahead of the fill.
  const expectDoneBehindFill = (result: ReturnType<typeof campaignTimeline>) => {
    for (const marker of result!.markers) {
      if (marker.reached) expect(marker.at).toBeLessThanOrEqual(result!.progress + 1e-9);
    }
  };

  it("places rewards that count up together at their own minutes", () => {
    const result = timeline([
      reward({
        id: "hour",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 60,
        status: "claimable",
      }),
      reward({
        id: "two-hours",
        requirement: "watch",
        requiredMinutes: 120,
        watchedMinutes: 60,
        status: "in_progress",
      }),
    ]);

    expect(result).toMatchObject({ totalMinutes: 120, progress: 0.5, remainingMinutes: 60 });
    expect(result!.markers.map((marker) => [marker.at, marker.reached])).toEqual([
      [0.5, true],
      [1, false],
    ]);
    expectDoneBehindFill(result);
  });

  it("places a reward gated on another after it", () => {
    const result = timeline([
      reward({
        id: "first",
        requirement: "watch",
        requiredMinutes: 30,
        watchedMinutes: 30,
        status: "claimed",
      }),
      reward({
        id: "second",
        requirement: "watch",
        requiredMinutes: 90,
        watchedMinutes: 30,
        status: "in_progress",
        preconditionRewardIds: ["first"],
      }),
    ]);

    expect(result).toMatchObject({ totalMinutes: 120, progress: 0.5 });
    expect(result!.markers.map((marker) => marker.at)).toEqual([0.25, 1]);
    expectDoneBehindFill(result);
  });

  it("does not move a gated reward's start forward before its precondition is done", () => {
    const result = timeline([
      reward({
        id: "first",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 15,
        status: "in_progress",
      }),
      reward({
        id: "second",
        requirement: "watch",
        requiredMinutes: 60,
        preconditionRewardIds: ["first"],
      }),
    ]);

    expect(result!.progress).toBe(15 / 120);
  });

  it("counts a claimed reward whose watched minutes reset", () => {
    const result = timeline([
      reward({
        id: "claimed",
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 0,
        status: "claimed",
      }),
      reward({ id: "next", requirement: "watch", requiredMinutes: 240 }),
    ]);

    expect(result!.progress).toBe(0.25);
    expect(result!.markers[0]).toMatchObject({ reached: true, at: 0.25 });
    expectDoneBehindFill(result);
  });

  it("keeps a zero-minute reward at the start", () => {
    const result = timeline([
      reward({ id: "free", requirement: "watch", requiredMinutes: 0 }),
      reward({ id: "hour", requirement: "watch", requiredMinutes: 60 }),
    ]);

    expect(result!.markers.map((marker) => marker.at)).toEqual([0, 1]);
  });

  it("has no timeline when nothing is earned by watching", () => {
    expect(
      timeline([reward({ id: "sub", requirement: "subscription", requiredSubs: 1 })]),
    ).toBeUndefined();
    expect(
      timeline([reward({ id: "free", requirement: "watch", requiredMinutes: 0 })]),
    ).toBeUndefined();
  });
});

describe("the exclude button on a campaign with nothing to watch", () => {
  // A subscription-only campaign cannot be excluded on its own, so the only
  // choice left is blocking its whole game; the button used to say "Exclude
  // from farming" while it did that.
  function render(view: CampaignView): string {
    return renderToStaticMarkup(
      createElement(
        I18nContext.Provider,
        { value: { t: testT, dir: "ltr", locale: "en" } },
        createElement(QueuePanel, {
          campaigns: [view],
          gameMap: {},
          refreshing: false,
          strategy: "ending_soonest" as const,
          pinnedCount: 0,
          unlinkedCampaigns: "include" as const,
          platform: "twitch" as const,
          rewardFilter: defaultRewardFilter("twitch"),
          showSubscriptionChoice: false,
          onRewardFilterChange: () => {},
          onStrategyChange: () => {},
          onUnpinAll: () => {},
          onUnlinkedCampaignsChange: () => {},
          onRefreshCampaign: () => {},
          onPinChange: () => {},
          campaignMode: "all" as const,
          onCampaignModeChange: () => undefined,
          onTogglePick: () => undefined,
          onToggleExclude: () => {},
          onOpenGames: () => {},
          onOpenSettings: () => {},
          onToggleBlockedCategory: () => {},
        }),
      ),
    );
  }
  const source = () => ({
    ...campaign("sub-game", [
      reward({ id: "subscribe", requirement: "subscription", requiredSubs: 1 }),
    ]),
    categoryId: "rust",
    gameName: "Rust",
  });
  const button = (markup: string) =>
    /<button[^>]*data-campaign-exclude[^>]*>(.*?)<\/button>/.exec(markup);

  it("names blocking the game as the action", () => {
    const match = button(
      render(expandedView(campaignViewFromCampaign(source(), idleSession, false))),
    );
    expect(match?.[0]).toContain('aria-pressed="false"');
    expect(match?.[1]).toContain("gamesBlock");
    expect(match?.[1]).not.toContain("Exclude from farming");
  });

  it("names the blocked game once it is blocked", () => {
    const view = {
      ...expandedView(campaignViewFromCampaign(source(), idleSession, false)),
      categoryBlocked: true,
    };
    const match = button(render(view));
    expect(match?.[0]).toContain('aria-pressed="true"');
    expect(match?.[1]).toContain("campaignCategoryBlocked");
  });
});

describe("a campaign finished by its Rewards to farm", () => {
  // A claimed badge beside a subscriber item the filter skips.
  const source = campaign("partly-claimed", [
    reward({
      id: "badge",
      benefits: [{ type: "badge" }],
      requiredMinutes: 60,
      watchedMinutes: 60,
      requirement: "watch",
      isWatchBased: true,
      status: "claimed",
    }),
    reward({ id: "sub", requirement: "subscription", requiredSubs: 1 }),
  ]);
  const withOption = (on: boolean) => {
    const base = mergeSettings(undefined);
    return {
      ...base,
      completedByRewardFilter: on,
      platform: {
        ...base.platform,
        twitch: {
          ...base.platform.twitch,
          rewardFilter: { ...defaultRewardFilter("twitch"), subscriptions: "skip" as const },
        },
      },
    };
  };
  const view = (on: boolean) =>
    campaignViewFromCampaign(source, idleSession, false, {
      skipUnfinishableRewards: true,
      deadlineSafetyMarginMinutes: 0,
      settings: withOption(on),
    });

  it("reads finished, in Completed, while the option is on", () => {
    expect(view(true)).toMatchObject({ section: "completed", lifecycle: "finished" });
  });

  it("stays a skipped campaign with no lifecycle while it is off", () => {
    const off = view(false);
    expect(off.section).toBe("skipped");
    expect(off.lifecycle).toBeUndefined();
  });
});
