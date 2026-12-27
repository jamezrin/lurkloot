import { describe, expect, it } from "vitest";
import {
  campaignFarmingBlockers,
  evaluateCampaignFarming,
  farmingRewardFilter,
  rewardsInFarmingScope,
} from "@lurkloot/shared/campaignFarming";
import { campaignCompletedAt, campaignSection } from "@lurkloot/shared/campaignFilters";
import type {
  DropCampaign,
  DropReward,
  EngineSettings,
  PlatformSettings,
  SkippedReward,
} from "@lurkloot/shared/models";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { campaignRewardFilter, isRewardFilterNarrowed } from "@lurkloot/shared/rewardFilter";
import { applySettingsPatch, mergeEngineSettings, mergeSettings } from "@lurkloot/shared/settings";
import {
  buildSettingsExportPayload,
  parseSettingsImportPayload,
} from "@lurkloot/shared/settingsExport";
import {
  MAX_SKIPPED_REWARDS,
  normalizeSkippedRewards,
  refreshSkippedRewards,
  toggleSkippedRewardPatch,
  withoutCampaignSkipsPatch,
} from "@lurkloot/shared/skippedRewards";

// Skipping one reward of a campaign (#1459): the same rule as Rewards to farm,
// for one reward instead of a type.

const DAY = 24 * 60 * 60_000;
const ENDS = "2999-01-01T00:00:00.000Z";

const reward = (id: string, patch: Partial<DropReward> = {}): DropReward => ({
  id,
  name: id,
  requiredMinutes: 60,
  watchedMinutes: 0,
  status: "locked",
  requirement: "watch",
  isWatchBased: true,
  ...patch,
});
const claimed = (id: string, patch: Partial<DropReward> = {}): DropReward =>
  reward(id, { status: "claimed", watchedMinutes: 60, ...patch });

const campaign = (rewards: DropReward[], patch: Partial<DropCampaign> = {}): DropCampaign => ({
  id: "campaign",
  platform: "twitch",
  name: "Campaign",
  status: "active",
  accountLinked: true,
  endsAt: ENDS,
  rewards,
  ...patch,
});

function settings(
  skipped: string[],
  twitch: Partial<PlatformSettings> = {},
  engine: Partial<EngineSettings> = {},
): EngineSettings {
  const base = mergeEngineSettings(undefined);
  const skippedRewards = skipped.map((rewardId) => ({ campaignId: "campaign", rewardId }));
  return {
    ...base,
    ...engine,
    platform: { ...base.platform, twitch: { ...base.platform.twitch, skippedRewards, ...twitch } },
  };
}

const scopeIds = (source: DropCampaign, current: EngineSettings): string[] =>
  rewardsInFarmingScope(source, farmingRewardFilter(source, current)).map(({ id }) => id);
const itemsOnly = {
  rewardFilter: {
    kinds: ["item" as const],
    subscriptions: "include" as const,
    pinnedKinds: ["item" as const],
    favouriteKinds: ["item" as const],
  },
};

describe("the farming rule for a skipped reward", () => {
  it("leaves the skipped reward out and farms the others", () => {
    const source = campaign([reward("wanted"), reward("unwanted")]);
    expect(scopeIds(source, settings(["unwanted"]))).toEqual(["wanted"]);
    expect(evaluateCampaignFarming(source, settings(["unwanted"]))).toEqual({ farmable: true });
  });

  it("does not touch another campaign that has a reward with the same id", () => {
    const other = campaign([reward("unwanted")], { id: "other" });
    expect(scopeIds(other, settings(["unwanted"]))).toEqual(["unwanted"]);
  });

  it("still farms a skipped reward that a wanted one needs first", () => {
    const source = campaign([
      reward("first"),
      reward("second", { preconditionRewardIds: ["first"], preconditionsMet: false }),
    ]);
    expect(scopeIds(source, settings(["first"]))).toEqual(["first", "second"]);
    expect(evaluateCampaignFarming(source, settings(["first"]))).toEqual({ farmable: true });
    // With the reward that needs it skipped too, nothing asks for it any more.
    expect(evaluateCampaignFarming(source, settings(["first", "second"]))).toMatchObject({
      code: "rewards_skipped",
    });
  });

  it("takes a campaign out of the Queue once only skipped rewards are left, and says so", () => {
    const source = campaign([claimed("wanted"), reward("unwanted")]);
    const current = settings(["unwanted"], {}, { completedByRewardFilter: false });
    expect(evaluateCampaignFarming(source, current)).toEqual({
      farmable: false,
      code: "rewards_skipped",
    });
    expect(campaignSection(source, current)).toBe("skipped");
    // Skipping every reward is the same reason, though nothing was earned.
    expect(
      evaluateCampaignFarming(campaign([reward("a"), reward("b")]), settings(["a", "b"])),
    ).toMatchObject({ code: "rewards_skipped" });
  });

  it("names the wanted reward's own blocker while one is left", () => {
    const source = campaign([
      reward("unwanted"),
      reward("sub", { requiredSubs: 1, requirement: "subscription", isWatchBased: false }),
    ]);
    expect(evaluateCampaignFarming(source, settings(["unwanted"]))).toMatchObject({
      code: "subscription_required",
    });
  });

  it("keeps the reward type reasons about types", () => {
    const badge = reward("badge", { benefits: [{ type: "badge" }] });
    // No reward of a farmed type, skipped or not.
    expect(evaluateCampaignFarming(campaign([badge]), settings(["badge"], itemsOnly))).toEqual({
      farmable: false,
      code: "reward_type_filtered",
      filteredBy: "kind",
    });
    // The skipped item is what is left of the farmed types, not the badge.
    expect(
      evaluateCampaignFarming(
        campaign([claimed("wanted"), reward("item"), badge]),
        settings(["item"], itemsOnly),
      ),
    ).toMatchObject({ code: "rewards_skipped" });
    // A skipped reward of a type that is not farmed anyway is no reason.
    expect(
      evaluateCampaignFarming(campaign([claimed("wanted"), badge]), settings(["badge"], itemsOnly)),
    ).toMatchObject({ code: "reward_types_obtained" });
  });

  it("does not count as a narrowed reward filter", () => {
    const source = campaign([reward("unwanted")]);
    const filter = campaignRewardFilter(source, settings(["unwanted"]));
    expect(isRewardFilterNarrowed(filter, "twitch")).toBe(false);
  });

  it("replays past the skip to what blocks the campaign next", () => {
    const source = campaign([reward("unwanted")]);
    const current = settings(["unwanted"], { campaignMode: "picked" });
    expect(campaignFarmingBlockers(source, current).map(({ code }) => code)).toEqual([
      "rewards_skipped",
      "not_picked",
    ]);
  });
});

describe("finishing a campaign by its skips", () => {
  const source = campaign([
    claimed("wanted", { obtainedAt: "2026-12-01T10:00:00.000Z" }),
    reward("unwanted"),
  ]);

  it("lists it under Completed while Finish campaigns by Rewards to farm is on", () => {
    const current = settings(["unwanted"], {}, { completedByRewardFilter: true });
    expect(campaignSection(source, current)).toBe("completed");
    expect(campaignCompletedAt(source, current)).toBe("2026-12-01T10:00:00.000Z");
    expect(campaignSection(source, settings([], {}, { completedByRewardFilter: true }))).toBe(
      "queue",
    );
  });

  it("does not finish one whose every reward is skipped", () => {
    const current = settings(["a", "b"], {}, { completedByRewardFilter: true });
    expect(campaignSection(campaign([reward("a"), reward("b")]), current)).toBe("skipped");
  });
});

it("returns to its place in the Queue when the skip is undone", () => {
  const soon = campaign([reward("a"), reward("b")], { endsAt: "2990-01-01T00:00:00.000Z" });
  const later = campaign([reward("c")], { id: "later" });
  const order = (current: EngineSettings) =>
    rankCampaigns([later, soon], current).map(({ id }) => id);
  const before = order(settings([]));
  const patch = toggleSkippedRewardPatch({ skippedRewards: [] }, soon, "a");
  expect(order(settings([], patch))).toEqual(before);
  expect(order(settings([], toggleSkippedRewardPatch(patch, soon, "a")))).toEqual(before);
});

describe("the stored list", () => {
  const source = { id: "campaign", endsAt: ENDS };

  it("skips with the campaign's end and undoes in one step", () => {
    const skipped = toggleSkippedRewardPatch({}, source, "reward");
    expect(skipped).toEqual({
      skippedRewards: [{ campaignId: "campaign", rewardId: "reward", endsAt: ENDS }],
    });
    expect(toggleSkippedRewardPatch(skipped, source, "reward")).toEqual({ skippedRewards: [] });
    // A campaign without an end is stored without one.
    expect(toggleSkippedRewardPatch({}, { id: "campaign" }, "reward")).toEqual({
      skippedRewards: [{ campaignId: "campaign", rewardId: "reward" }],
    });
  });

  it("clears every skip of one campaign", () => {
    const skippedRewards = [
      { campaignId: "campaign", rewardId: "a" },
      { campaignId: "other", rewardId: "a" },
      { campaignId: "campaign", rewardId: "b" },
    ];
    expect(withoutCampaignSkipsPatch({ skippedRewards }, "campaign")).toEqual({
      skippedRewards: [{ campaignId: "other", rewardId: "a" }],
    });
  });

  it("normalizes what storage, an import or a config file holds", () => {
    expect(normalizeSkippedRewards(undefined)).toEqual([]);
    expect(
      normalizeSkippedRewards([
        { campaignId: " Camp ", rewardId: " Reward ", endsAt: ENDS, extra: 1 },
        { campaignId: "Camp", rewardId: "Reward" },
        { campaignId: "camp", rewardId: "Reward", endsAt: "soon" },
        { campaignId: "", rewardId: "Reward" },
        { campaignId: "Camp" },
        "Camp:Reward",
        null,
      ]),
    ).toEqual([
      { campaignId: "Camp", rewardId: "Reward", endsAt: ENDS },
      { campaignId: "camp", rewardId: "Reward" },
    ]);
  });

  it("is bounded, and keeps the newest skips", () => {
    const many = Array.from({ length: MAX_SKIPPED_REWARDS + 5 }, (_, index) => ({
      campaignId: "campaign",
      rewardId: String(index),
    }));
    const kept = normalizeSkippedRewards(many);
    expect(kept).toHaveLength(MAX_SKIPPED_REWARDS);
    expect(kept.at(-1)?.rewardId).toBe(String(MAX_SKIPPED_REWARDS + 4));
    expect(
      toggleSkippedRewardPatch({ skippedRewards: kept }, source, "new").skippedRewards,
    ).toEqual([...kept.slice(1), { campaignId: "campaign", rewardId: "new", endsAt: ENDS }]);
  });

  it("defaults to none, survives patches of other settings, and travels with an export", () => {
    const base = mergeSettings(undefined);
    expect(base.platform.twitch.skippedRewards).toEqual([]);
    expect(base.platform.kick.skippedRewards).toEqual([]);
    const skippedRewards = [{ campaignId: "campaign", rewardId: "reward", endsAt: ENDS }];
    const skipped = applySettingsPatch(base, { platform: { twitch: { skippedRewards } } });
    expect(skipped.platform.kick.skippedRewards).toEqual([]);
    const later = applySettingsPatch(skipped, { platform: { twitch: { enabled: true } } });
    expect(later.platform.twitch.skippedRewards).toEqual(skippedRewards);
    const file = JSON.parse(JSON.stringify(buildSettingsExportPayload(later)));
    expect(parseSettingsImportPayload(file).settings.platform.twitch.skippedRewards).toEqual(
      skippedRewards,
    );
  });
});

describe("bringing the stored skips up to date", () => {
  const now = Date.parse("2026-12-20T00:00:00.000Z");
  const skip = (campaignId: string, endsAt?: string): SkippedReward => ({
    campaignId,
    rewardId: "reward",
    ...(endsAt ? { endsAt } : {}),
  });
  const at = (offset: number) => new Date(now + offset).toISOString();

  it("forgets a campaign that ended over a month ago and is listed nowhere", () => {
    const skips = [skip("gone", at(-31 * DAY)), skip("running", at(DAY))];
    expect(refreshSkippedRewards(skips, new Map(), now)).toEqual([skip("running", at(DAY))]);
  });

  it("keeps the very list while nothing changed", () => {
    // Kept in Completed, missing from one refresh, or without an end.
    const old = at(-90 * DAY);
    const skips = [skip("listed", old), skip("missing", at(-29 * DAY)), skip("noEnd")];
    expect(refreshSkippedRewards(skips, new Map([["listed", old]]), now)).toBe(skips);
  });

  it("takes over the end a listed campaign was moved to, and never loses one", () => {
    const skips = [skip("moved", at(-DAY)), skip("noEnd"), skip("unreadable", at(DAY))];
    const listed = new Map([
      ["moved", at(9 * DAY)],
      ["noEnd", undefined],
      ["unreadable", "soon"],
    ]);
    expect(refreshSkippedRewards(skips, listed, now)).toEqual([
      skip("moved", at(9 * DAY)),
      skip("noEnd"),
      skip("unreadable", at(DAY)),
    ]);
  });
});
