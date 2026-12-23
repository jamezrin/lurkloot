import { describe, expect, it } from "vitest";
import {
  campaignFarmingBlockers,
  evaluateCampaignFarming,
  rewardsInFarmingScope,
} from "@lurkloot/shared/campaignFarming";
import type {
  DropCampaign,
  ExtensionSettings,
  PlatformSettings,
  RewardFilter,
  RewardKind,
} from "@lurkloot/shared/models";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import { mergeSettings } from "@lurkloot/shared/settings";

const NOW = Date.parse("2026-08-15T10:00:00.000Z");

function settings(
  overrides: Partial<ExtensionSettings> = {},
  twitch: Partial<PlatformSettings> = {},
): ExtensionSettings {
  const base = mergeSettings(undefined);
  const platform = overrides.platform ?? base.platform;
  return {
    ...base,
    ...overrides,
    platform: { ...platform, twitch: { ...platform.twitch, ...twitch } },
  };
}

// Farming only pins (#932): the favourite and other groups farm nothing.
function pinsOnly(
  pinnedKinds: RewardKind[] = ["item", "badge", "emote"],
): Partial<PlatformSettings> {
  return { rewardFilter: { kinds: [], subscriptions: "include", pinnedKinds, favouriteKinds: [] } };
}

function campaign(overrides: Partial<DropCampaign> = {}): DropCampaign {
  return {
    id: "campaign",
    platform: "twitch",
    name: "Campaign",
    status: "active",
    accountLinked: true,
    rewards: [
      {
        id: "reward",
        name: "Reward",
        requiredMinutes: 60,
        watchedMinutes: 0,
        status: "locked",
        requirement: "watch",
        isWatchBased: true,
      },
    ],
    connectionUrls: [],
    ...overrides,
  };
}

describe("evaluateCampaignFarming", () => {
  it.each([
    ["excluded", campaign(), settings({}, { excludedCampaignIds: ["campaign"] })],
    ["upcoming", campaign({ status: "upcoming" }), settings()],
    ["expired", campaign({ status: "expired" }), settings()],
    ["completed", campaign({ status: "completed" }), settings()],
    ["no_rewards", campaign({ rewards: [] }), settings()],
  ] as const)("returns %s for a rejected campaign", (code, source, currentSettings) => {
    expect(evaluateCampaignFarming(source, currentSettings, { now: NOW })).toMatchObject({
      farmable: false,
      code,
    });
  });

  it("farms an unlinked Twitch watch campaign with inventory progress when enabled", () => {
    const source = campaign({
      accountLinked: false,
      eligibility: "account_not_linked",
      rewards: [{ ...campaign().rewards[0]!, watchedMinutes: 1, status: "in_progress" }],
    });
    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toEqual({ farmable: true });
    const disabled = settings({}, { unlinkedCampaigns: "skip" });
    expect(evaluateCampaignFarming(source, disabled, { now: NOW })).toMatchObject({
      farmable: false,
      code: "unlinked_campaigns_disabled",
    });
  });

  it("farms an unlinked campaign set to farm last, and skips one set to skip even when pinned", () => {
    const source = campaign({ accountLinked: false });
    expect(
      evaluateCampaignFarming(source, settings({}, { unlinkedCampaigns: "last" }), { now: NOW }),
    ).toEqual({ farmable: true });
    // Skip means never farm it: a pin ranks, it never makes a campaign eligible.
    const pinnedSkip = settings({}, { campaignPins: ["campaign"], unlinkedCampaigns: "skip" });
    expect(evaluateCampaignFarming(source, pinnedSkip, { now: NOW })).toMatchObject({
      farmable: false,
      code: "unlinked_campaigns_disabled",
    });
  });

  it("lifts a skipped unlinked campaign to farm last, which farms it", () => {
    const source = campaign({ accountLinked: false });
    const blockers = campaignFarmingBlockers(source, settings({}, { unlinkedCampaigns: "skip" }), {
      now: NOW,
    });
    expect(blockers.map((blocker) => blocker.code)).toEqual(["unlinked_campaigns_disabled"]);
  });

  it("distinguishes a disabled unlinked class from Twitch's platform requirement", () => {
    const currentSettings = settings();
    currentSettings.platform.kick = {
      ...currentSettings.platform.kick,
      unlinkedCampaigns: "skip",
    };
    expect(
      evaluateCampaignFarming(
        campaign({ platform: "kick", accountLinked: false }),
        currentSettings,
        { now: NOW },
      ),
    ).toMatchObject({ farmable: false, code: "unlinked_campaigns_disabled" });
  });

  it("returns category_filtered before inspecting rewards in include mode", () => {
    const currentSettings = settings();
    currentSettings.platform.twitch = {
      ...currentSettings.platform.twitch,
      categoryMode: "include",
      categories: [{ id: "other", name: "Other" }],
    };
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "game" }), currentSettings, { now: NOW }),
    ).toMatchObject({ farmable: false, code: "category_filtered" });
  });

  it("returns category_blocked for a blocked game, in either mode", () => {
    const currentSettings = settings();
    currentSettings.platform.twitch = {
      ...currentSettings.platform.twitch,
      blockedCategories: [{ id: "game", name: "Game" }],
    };
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "game" }), currentSettings, { now: NOW }),
    ).toMatchObject({ farmable: false, code: "category_blocked" });
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "other" }), currentSettings, { now: NOW }),
    ).toEqual({ farmable: true });

    currentSettings.platform.twitch = {
      ...currentSettings.platform.twitch,
      categoryMode: "include",
      categories: [{ id: "game", name: "Game" }],
    };
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "game" }), currentSettings, { now: NOW }),
    ).toMatchObject({ farmable: false, code: "category_blocked" });
  });

  it("farms everything when nothing is blocked", () => {
    const currentSettings = settings();
    currentSettings.platform.twitch = { ...currentSettings.platform.twitch, blockedCategories: [] };
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "game" }), currentSettings, { now: NOW }),
    ).toEqual({ farmable: true });
  });

  // #731: while only pins farm, the reward filter must still split the
  // Skipped list into "not what you farm" and "what you farm, waiting for a pin".
  it("judges the pinned kinds before saying not pinned", () => {
    const current = settings({}, pinsOnly(["badge"]));
    const options = { now: NOW };
    const badgeReward = {
      ...campaign().rewards[0],
      id: "badge",
      benefits: [{ id: "b", type: "badge" as const }],
    };

    // Resetting the filter also ends farming only pins, so nothing follows.
    expect(campaignFarmingBlockers(campaign(), current, options).map((b) => b.code)).toEqual([
      "reward_type_filtered",
    ]);
    expect(evaluateCampaignFarming(campaign(), current, options)).toMatchObject({
      filteredBy: "kind",
    });
    expect(
      evaluateCampaignFarming(campaign({ rewards: [badgeReward] }), current, options),
    ).toMatchObject({ farmable: false, code: "not_pinned" });
    expect(
      evaluateCampaignFarming(
        campaign({ rewards: [{ ...badgeReward, status: "claimed" }, campaign().rewards[0]] }),
        current,
        options,
      ),
    ).toMatchObject({ farmable: false, code: "reward_types_obtained" });
  });

  it("returns not_pinned while only pins farm, for the engine and the popup alike", () => {
    const currentSettings = settings({}, pinsOnly());
    expect(evaluateCampaignFarming(campaign(), currentSettings, { now: NOW })).toMatchObject({
      farmable: false,
      code: "not_pinned",
    });
    const pinned = settings({}, { ...pinsOnly(), campaignPins: ["campaign"] });
    expect(evaluateCampaignFarming(campaign(), pinned, { now: NOW })).toEqual({ farmable: true });
  });

  it("judges a pinned campaign by the pinned kinds (#932)", () => {
    const itemsForPins = settings(
      {},
      {
        campaignPins: ["campaign"],
        rewardFilter: {
          kinds: ["badge"],
          subscriptions: "include",
          pinnedKinds: ["item"],
          favouriteKinds: ["badge"],
        },
      },
    );
    expect(evaluateCampaignFarming(campaign(), itemsForPins, { now: NOW })).toEqual({
      farmable: true,
    });
    const unpinned = settings({}, { ...itemsForPins.platform.twitch, campaignPins: [] });
    expect(evaluateCampaignFarming(campaign(), unpinned, { now: NOW })).toMatchObject({
      farmable: false,
      code: "reward_type_filtered",
      filteredBy: "kind",
    });
  });

  it("says not pinned when its group farms nothing and a pin would farm it (#731, #932)", () => {
    // Favourites still farm badges; the rest farm nothing.
    const pinnedOnly = settings(
      {},
      {
        rewardFilter: {
          kinds: [],
          subscriptions: "include",
          pinnedKinds: ["item", "badge", "emote"],
          favouriteKinds: ["badge"],
        },
      },
    );
    expect(evaluateCampaignFarming(campaign(), pinnedOnly, { now: NOW })).toMatchObject({
      farmable: false,
      code: "not_pinned",
    });
    // Pinning it, the one fix offered, farms it.
    const pinned = settings({}, { ...pinnedOnly.platform.twitch, campaignPins: ["campaign"] });
    expect(evaluateCampaignFarming(campaign(), pinned, { now: NOW })).toEqual({ farmable: true });
  });

  it("never lets a pin rescue a campaign eligibility already rejected", () => {
    const currentSettings = settings({}, { ...pinsOnly(), campaignPins: ["campaign"] });
    currentSettings.platform.twitch = {
      ...currentSettings.platform.twitch,
      blockedCategories: [{ id: "game", name: "Game" }],
    };
    expect(
      evaluateCampaignFarming(campaign({ categoryId: "game" }), currentSettings, { now: NOW }),
    ).toMatchObject({ farmable: false, code: "category_blocked" });
  });

  it.each([
    ["reward_prerequisites_unmet", { preconditionsMet: false }],
    ["reward_not_started", { availableFrom: "2026-08-15T11:00:00.000Z" }],
    ["reward_window_ended", { availableUntil: "2026-08-15T09:00:00.000Z" }],
  ] as const)("returns %s with reward context", (code, rewardOverrides) => {
    const source = campaign({ rewards: [{ ...campaign().rewards[0]!, ...rewardOverrides }] });
    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toMatchObject({
      farmable: false,
      code,
      rewardId: "reward",
      rewardName: "Reward",
    });
  });

  it("returns insufficient_time with actionable deadline context", () => {
    const source = campaign({
      endsAt: "2026-08-15T10:30:00.000Z",
      rewards: [{ ...campaign().rewards[0]!, requiredMinutes: 60, watchedMinutes: 10 }],
    });
    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toEqual({
      farmable: false,
      code: "insufficient_time",
      rewardId: "reward",
      rewardName: "Reward",
      deadline: "2026-08-15T10:30:00.000Z",
      remainingMinutes: 50,
      availableMinutes: 30,
      marginMinutes: 5,
    });
  });

  it("returns farmable when any reward can currently be earned", () => {
    expect(evaluateCampaignFarming(campaign(), settings(), { now: NOW })).toEqual({
      farmable: true,
    });
  });

  it("reports an earlier insufficient_time reward ahead of a downstream unmet prerequisite (#391)", () => {
    const baseReward = campaign().rewards[0]!;
    const source = campaign({
      endsAt: "2026-08-15T10:30:00.000Z",
      rewards: [
        { ...baseReward, id: "tier-1", name: "Tier 1", requiredMinutes: 60, watchedMinutes: 10 },
        {
          ...baseReward,
          id: "tier-2",
          name: "Tier 2",
          requiredMinutes: 120,
          preconditionRewardIds: ["tier-1"],
          preconditionsMet: false,
        },
      ],
    });

    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toEqual({
      farmable: false,
      code: "insufficient_time",
      rewardId: "tier-1",
      rewardName: "Tier 1",
      deadline: "2026-08-15T10:30:00.000Z",
      remainingMinutes: 50,
      availableMinutes: 30,
      marginMinutes: 5,
    });
    expect(
      campaignFarmingBlockers(source, settings({ skipUnfinishableRewards: true }), {
        now: NOW,
      }).map((blocker) => blocker.code),
    ).toEqual(["insufficient_time"]);
  });

  it("reports the root insufficient_time reward even when a dependent tier appears first (#391)", () => {
    const baseReward = campaign().rewards[0]!;
    const source = campaign({
      endsAt: "2026-08-15T10:30:00.000Z",
      rewards: [
        {
          ...baseReward,
          id: "tier-2",
          name: "Tier 2",
          requiredMinutes: 120,
          preconditionRewardIds: ["tier-1"],
          preconditionsMet: false,
        },
        { ...baseReward, id: "tier-1", name: "Tier 1", requiredMinutes: 60, watchedMinutes: 10 },
      ],
    });

    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toMatchObject({
      farmable: false,
      code: "insufficient_time",
      rewardId: "tier-1",
      rewardName: "Tier 1",
    });
  });

  it("preserves platform reward order across immediate and upcoming blockers (#391)", () => {
    const baseReward = campaign().rewards[0]!;
    const insufficient = {
      ...baseReward,
      id: "tight",
      name: "Tight",
      requiredMinutes: 60,
      watchedMinutes: 10,
      availableUntil: "2026-08-15T10:30:00.000Z",
    };
    const notStarted = {
      ...baseReward,
      id: "later",
      name: "Later",
      availableFrom: "2026-08-15T11:00:00.000Z",
    };
    const subOnly = {
      ...baseReward,
      id: "sub",
      name: "Sub",
      requiredMinutes: 0,
      requiredSubs: 1,
      requirement: "subscription" as const,
      isWatchBased: false,
    };
    const locked = {
      ...baseReward,
      id: "locked",
      name: "Locked",
      preconditionsMet: false,
    };

    expect(
      evaluateCampaignFarming(campaign({ rewards: [insufficient, notStarted] }), settings(), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "insufficient_time", rewardId: "tight" });

    expect(
      evaluateCampaignFarming(campaign({ rewards: [notStarted, insufficient] }), settings(), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "reward_not_started", rewardId: "later" });

    expect(
      evaluateCampaignFarming(campaign({ rewards: [subOnly, locked] }), settings(), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "subscription_required", rewardId: "sub" });
  });

  it("prefers an upcoming blocker over an ended window, and an ended window over unmet prerequisites (#391)", () => {
    const baseReward = campaign().rewards[0]!;
    const ended = {
      ...baseReward,
      id: "day-1",
      name: "Day 1",
      availableUntil: "2026-08-15T09:00:00.000Z",
    };
    const upcoming = {
      ...baseReward,
      id: "day-2",
      name: "Day 2",
      availableFrom: "2026-08-15T11:00:00.000Z",
    };
    const locked = {
      ...baseReward,
      id: "tier-2",
      name: "Tier 2",
      preconditionRewardIds: ["day-1"],
      preconditionsMet: false,
    };

    expect(
      evaluateCampaignFarming(campaign({ rewards: [ended, upcoming] }), settings(), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "reward_not_started", rewardId: "day-2" });

    expect(
      evaluateCampaignFarming(campaign({ rewards: [ended, locked] }), settings(), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "reward_window_ended", rewardId: "day-1" });
  });

  it("still returns farmable when any reward can be earned or claimed alongside blocked rewards (#391)", () => {
    const baseReward = campaign().rewards[0]!;
    const tight = {
      ...baseReward,
      id: "tight",
      name: "Tight",
      requiredMinutes: 60,
      availableUntil: "2026-08-15T10:30:00.000Z",
    };
    const locked = {
      ...baseReward,
      id: "locked",
      name: "Locked",
      preconditionsMet: false,
    };
    const earnable = {
      ...baseReward,
      id: "earnable",
      name: "Earnable",
      requiredMinutes: 15,
    };
    const claimable = {
      ...baseReward,
      id: "claimable",
      name: "Claimable",
      status: "claimable" as const,
      watchedMinutes: 60,
    };

    expect(
      evaluateCampaignFarming(campaign({ rewards: [tight, locked, earnable] }), settings(), {
        now: NOW,
      }),
    ).toEqual({ farmable: true });

    expect(
      evaluateCampaignFarming(campaign({ rewards: [tight, locked, claimable] }), settings(), {
        now: NOW,
      }),
    ).toEqual({ farmable: true });
  });
});

describe("campaignFarmingBlockers (#677)", () => {
  const subscription = {
    id: "sub",
    name: "Sub badge",
    requiredMinutes: 0,
    requiredSubs: 1,
    watchedMinutes: 0,
    status: "locked" as const,
    requirement: "subscription" as const,
  };

  it("lists each blocker a user meets in turn, ending at one no setting lifts", () => {
    const current = settings({}, { ...pinsOnly(), excludedCampaignIds: ["campaign"] });
    const blockers = campaignFarmingBlockers(campaign({ rewards: [subscription] }), current, {
      now: NOW,
    });

    expect(blockers.map((blocker) => blocker.code)).toEqual([
      "excluded",
      "not_pinned",
      "subscription_required",
    ]);
    expect(blockers[0]).toEqual(
      evaluateCampaignFarming(campaign({ rewards: [subscription] }), current, { now: NOW }),
    );
  });

  it("stops once the campaign would be farmable", () => {
    const blockers = campaignFarmingBlockers(
      campaign(),
      settings({}, { excludedCampaignIds: ["campaign"] }),
      { now: NOW },
    );

    expect(blockers.map((blocker) => blocker.code)).toEqual(["excluded"]);
  });

  it("lifts an unfinishable-reward skip and ends there", () => {
    const tight = campaign({ endsAt: new Date(NOW + 10 * 60_000).toISOString() });
    const blockers = campaignFarmingBlockers(tight, settings({ skipUnfinishableRewards: true }), {
      now: NOW,
    });

    // With the skip off the reward is farmable again, so the chain stops.
    expect(blockers.map((blocker) => blocker.code)).toEqual(["insufficient_time"]);
  });

  it("is empty for a farmable campaign", () => {
    expect(campaignFarmingBlockers(campaign(), settings(), { now: NOW })).toEqual([]);
  });
});

describe("rewardFilter", () => {
  const filtered = (filter: Partial<RewardFilter>): ExtensionSettings =>
    settings({}, { rewardFilter: { ...defaultRewardFilter("twitch"), ...filter } });
  const watch = campaign().rewards[0]!;
  const badge = {
    ...watch,
    id: "badge",
    benefits: [{ id: "b", type: "badge" as const }],
  };
  const subscription = {
    ...watch,
    id: "sub",
    requiredSubs: 1,
    requiredMinutes: 30,
    requirement: "subscription" as const,
    isWatchBased: false,
  };
  const scope = (source: DropCampaign, filter: Partial<RewardFilter>) =>
    rewardsInFarmingScope(source, { ...defaultRewardFilter("twitch"), ...filter }).map(
      (reward) => reward.id,
    );

  it("rejects a campaign with no reward of a selected kind, saying it was the kind", () => {
    expect(
      evaluateCampaignFarming(campaign(), filtered({ kinds: ["badge"] }), { now: NOW }),
    ).toEqual({ farmable: false, code: "reward_type_filtered", filteredBy: "kind" });
  });

  it("rejects a campaign whose kinds match but every one needs a skipped subscription", () => {
    expect(
      evaluateCampaignFarming(
        campaign({ rewards: [subscription] }),
        filtered({ subscriptions: "skip" }),
        { now: NOW },
      ),
    ).toEqual({ farmable: false, code: "reward_type_filtered", filteredBy: "subscription" });
  });

  it("farms the free rewards of a mixed campaign under skip", () => {
    const mixed = campaign({
      rewards: [
        { ...watch, id: "first" },
        { ...watch, id: "free", preconditionRewardIds: ["first"] },
        subscription,
      ],
    });
    expect(
      evaluateCampaignFarming(mixed, filtered({ subscriptions: "skip" }), { now: NOW }),
    ).toEqual({ farmable: true });
    expect(scope(mixed, { subscriptions: "skip" })).toEqual(["first", "free"]);
  });

  it("lifting a reward-filter rejection restores the platform default", () => {
    const blockers = campaignFarmingBlockers(campaign(), filtered({ kinds: ["badge"] }), {
      now: NOW,
    });
    expect(blockers).toEqual([
      { farmable: false, code: "reward_type_filtered", filteredBy: "kind" },
    ]);
    const kick = settings();
    kick.platform.kick = {
      ...kick.platform.kick,
      rewardFilter: {
        kinds: ["item"],
        subscriptions: "only",
        pinnedKinds: ["item"],
        favouriteKinds: ["item"],
      },
    };
    expect(
      campaignFarmingBlockers(campaign({ platform: "kick" }), kick, { now: NOW }).map(
        (blocker) => blocker.code,
      ),
    ).toEqual(["reward_type_filtered"]);
  });

  it("ends the blocker replay when the default filter misses too", () => {
    // Kick farms items only, so a badge-only reward misses its default filter;
    // lifting to that default must not loop.
    const badgeOnly = campaign({ platform: "kick", rewards: [badge] });
    expect(campaignFarmingBlockers(badgeOnly, settings(), { now: NOW })).toEqual([
      { farmable: false, code: "reward_type_filtered", filteredBy: "kind" },
    ]);
  });

  it("scopes the whole campaign under the default filter", () => {
    const source = campaign({ rewards: [watch, badge, subscription] });
    expect(scope(source, {})).toEqual(["reward", "badge", "sub"]);
  });

  it("is done with a campaign once its matching rewards are earned, others left or not", () => {
    const source = campaign({
      rewards: [{ ...badge, status: "claimed", watchedMinutes: 60 }, watch],
    });
    expect(
      evaluateCampaignFarming(source, filtered({ kinds: ["badge"] }), { now: NOW }),
    ).toMatchObject({ farmable: false, code: "reward_types_obtained" });
    expect(evaluateCampaignFarming(source, settings(), { now: NOW })).toEqual({ farmable: true });
  });

  it("reports a campaign without rewards as such rather than filtered", () => {
    expect(
      evaluateCampaignFarming(campaign({ rewards: [] }), filtered({ kinds: ["badge"] }), {
        now: NOW,
      }),
    ).toMatchObject({ farmable: false, code: "no_rewards" });
  });

  it("reads a stored filter per platform, normalizing what the platform lacks", () => {
    const platform = mergeSettings({
      platform: {
        twitch: { rewardFilter: { kinds: ["badge", "nope"], subscriptions: "skip" } },
        kick: { rewardFilter: { kinds: ["badge"], subscriptions: "bogus" } },
      },
    } as never).platform;
    expect(platform.twitch.rewardFilter).toEqual({
      kinds: ["badge"],
      subscriptions: "skip",
      pinnedKinds: ["badge"],
      favouriteKinds: ["badge"],
    });
    expect(platform.kick.rewardFilter).toEqual(defaultRewardFilter("kick"));
  });
});

describe("only the campaigns the user picks", () => {
  const picked: Partial<PlatformSettings> = { campaignMode: "picked" };
  const code = (source: DropCampaign, twitch: Partial<PlatformSettings>): string => {
    const result = evaluateCampaignFarming(source, settings({}, twitch), { now: NOW });
    return result.farmable ? "farmable" : result.code;
  };

  it("farms a campaign only once it is picked", () => {
    expect(code(campaign(), picked)).toBe("not_picked");
    expect(code(campaign(), { ...picked, pickedCampaignIds: ["campaign"] })).toBe("farmable");
    expect(code(campaign(), { campaignMode: "all" })).toBe("farmable");
  });

  it("lets an exclusion win over a pick", () => {
    expect(
      code(campaign(), {
        ...picked,
        pickedCampaignIds: ["campaign"],
        excludedCampaignIds: ["campaign"],
      }),
    ).toBe("excluded");
  });

  it("does not farm an unpicked campaign for a pin", () => {
    expect(code(campaign(), { ...picked, campaignPins: ["campaign"] })).toBe("not_picked");
  });

  it("holds back an unpicked campaign whose reward is ready", () => {
    const [reward] = campaign().rewards;
    const ready = campaign({
      rewards: [{ ...reward!, status: "claimable", watchedMinutes: 60 }],
    });
    expect(code(ready, picked)).toBe("not_picked");
  });

  it("gives any other reason first, then the missing pick", () => {
    const blockers = campaignFarmingBlockers(
      campaign(),
      settings({}, { ...picked, ...pinsOnly() }),
      { now: NOW },
    );
    expect(blockers.map((blocker) => blocker.code)).toEqual(["not_pinned", "not_picked"]);
  });

  it("keeps a blocked game's reason after its campaign is picked", () => {
    expect(
      code(campaign({ gameName: "Rust" }), {
        ...picked,
        pickedCampaignIds: ["campaign"],
        blockedCategories: [{ id: "1", name: "Rust" }],
      }),
    ).toBe("category_blocked");
  });

  it("names what a pick would not fix", () => {
    const [reward] = campaign().rewards;
    const subscription = campaign({
      rewards: [
        { ...reward!, requiredMinutes: 0, requirement: "subscription", isWatchBased: false },
      ],
    });
    expect(code(subscription, picked)).toBe("subscription_required");
    const hopeless = campaign({ endsAt: new Date(NOW + 10 * 60_000).toISOString() });
    expect(code(hopeless, picked)).toBe("insufficient_time");
  });
});
