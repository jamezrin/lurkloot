import { describe, expect, it } from "vitest";
import type { DropCampaign, DropReward, EngineSettings } from "@lurkloot/shared/models";
import { mergeEngineSettings } from "@lurkloot/shared/settings";
import {
  campaignRankTier,
  pinCampaignAt,
  platformPins,
  rankCampaigns,
  rankRules,
  replacePlatformPins,
  unpinCampaign,
} from "@lurkloot/shared/ranking";

const hour = 60 * 60 * 1000;
const now = Date.parse("2026-09-20T00:00:00.000Z");

function campaign(id: string, patch: Partial<DropCampaign> = {}): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    rewards: [],
    ...patch,
  };
}

// Platform blocks are given as partials; mergeEngineSettings fills the rest.
function settings(patch: Record<string, unknown> = {}): EngineSettings {
  return mergeEngineSettings(patch as Partial<EngineSettings>);
}

function ids(campaigns: DropCampaign[]): string[] {
  return campaigns.map((entry) => entry.id);
}

const endingSoon = campaign("ending-soon", {
  endsAt: new Date(now + 2 * hour).toISOString(),
  gameName: "Rust",
});
const endingLate = campaign("ending-late", {
  endsAt: new Date(now + 200 * hour).toISOString(),
  gameName: "Warframe",
});
const scarce = campaign("scarce", {
  endsAt: new Date(now + 100 * hour).toISOString(),
  gameName: "Delta Force",
  allowedChannels: ["one"],
});

describe("rankCampaigns", () => {
  it("ranks by the ending-soonest strategy when nothing is pinned or favourite", () => {
    const ranked = rankCampaigns([endingLate, scarce, endingSoon], settings());
    expect(ids(ranked)).toEqual(["ending-soon", "scarce", "ending-late"]);
  });

  it("ranks by fewest channels under the lowest-availability strategy", () => {
    const ranked = rankCampaigns(
      [endingSoon, endingLate, scarce],
      settings({ priorityMode: "lowest_availability" }),
    );
    expect(ids(ranked)).toEqual(["scarce", "ending-soon", "ending-late"]);
  });

  it("puts pinned campaigns first, in pin order", () => {
    const ranked = rankCampaigns(
      [endingSoon, endingLate, scarce],
      settings({ platform: { twitch: { campaignPins: ["ending-late", "scarce"] } } }),
    );
    expect(ids(ranked)).toEqual(["ending-late", "scarce", "ending-soon"]);
  });

  it("ranks favourite games above the strategy and below pins", () => {
    const ranked = rankCampaigns(
      [endingSoon, endingLate, scarce],
      settings({
        platform: {
          twitch: {
            campaignPins: ["ending-late"],
            favouriteCategories: [{ id: "delta", name: "Delta Force" }],
          },
        },
      }),
    );
    expect(ids(ranked)).toEqual(["ending-late", "scarce", "ending-soon"]);
  });

  it("ranks favourite games in the order the user set", () => {
    const ranked = rankCampaigns(
      [endingSoon, endingLate, scarce],
      settings({
        platform: {
          twitch: {
            favouriteCategories: [
              { id: "warframe", name: "Warframe" },
              { id: "delta", name: "Delta Force" },
            ],
          },
        },
      }),
    );
    expect(ids(ranked)).toEqual(["ending-late", "scarce", "ending-soon"]);
  });

  it("never ranks a blocked game as a favourite", () => {
    const ranked = rankCampaigns(
      [endingSoon, scarce],
      settings({
        platform: {
          twitch: {
            favouriteCategories: [{ id: "delta", name: "Delta Force" }],
            blockedCategories: [{ id: "delta", name: "Delta Force" }],
          },
        },
      }),
    );
    expect(ids(ranked)).toEqual(["ending-soon", "scarce"]);
  });

  it("breaks ties by name so the order is stable", () => {
    const later = campaign("b-campaign", {
      name: "Beta",
      endsAt: new Date(now + hour).toISOString(),
    });
    const earlier = campaign("a-campaign", {
      name: "Alpha",
      endsAt: new Date(now + hour).toISOString(),
    });
    expect(ids(rankCampaigns([later, earlier], settings()))).toEqual(["a-campaign", "b-campaign"]);
  });

  it("sorts a malformed end time like a missing one, keeping the tie-breakers", () => {
    const broken = campaign("broken", { name: "Zeta", endsAt: "not a date" });
    const missing = campaign("missing", { name: "Alpha" });
    // Both score as "no deadline", so the name tie-break decides rather than a
    // NaN comparison silently leaving the order to the sort implementation.
    expect(ids(rankCampaigns([broken, missing], settings()))).toEqual(["missing", "broken"]);
    expect(ids(rankCampaigns([missing, broken], settings()))).toEqual(["missing", "broken"]);
    expect(ids(rankCampaigns([broken, endingSoon], settings()))).toEqual(["ending-soon", "broken"]);
  });

  it("reports which tier ranked a campaign", () => {
    const configured = settings({
      platform: {
        twitch: {
          campaignPins: ["ending-late"],
          favouriteCategories: [{ id: "delta", name: "Delta Force" }],
        },
      },
    });
    expect(campaignRankTier(endingLate, configured)).toBe("pinned");
    expect(campaignRankTier(scarce, configured)).toBe("favourite");
    expect(campaignRankTier(endingSoon, configured)).toBe("strategy");
  });

  it("ranks a newly discovered campaign of a favourite game above older campaigns", () => {
    const configured = settings({
      platform: { twitch: { favouriteCategories: [{ id: "delta", name: "Delta Force" }] } },
    });
    const flashDrop = campaign("flash", {
      gameName: "Delta Force",
      endsAt: new Date(now + 500 * hour).toISOString(),
    });
    expect(ids(rankCampaigns([endingSoon, flashDrop], configured))).toEqual([
      "flash",
      "ending-soon",
    ]);
  });
});

describe("rankCampaigns with unlinked campaigns farmed last", () => {
  const unlinkedSoon = campaign("unlinked-soon", {
    endsAt: new Date(now + hour).toISOString(),
    gameName: "Rust",
    accountLinked: false,
  });
  const unlinkedLate = campaign("unlinked-late", {
    endsAt: new Date(now + 300 * hour).toISOString(),
    gameName: "Delta Force",
    eligibility: "account_not_linked",
  });
  const all = [unlinkedSoon, endingSoon, unlinkedLate, endingLate];
  const last = (patch: Record<string, unknown> = {}, twitch: Record<string, unknown> = {}) =>
    settings({ ...patch, platform: { twitch: { unlinkedCampaigns: "last", ...twitch } } });

  it("leaves unlinked campaigns where the strategy puts them when they are included", () => {
    expect(ids(rankCampaigns(all, settings()))).toEqual([
      "unlinked-soon",
      "ending-soon",
      "ending-late",
      "unlinked-late",
    ]);
  });

  it("ranks every unlinked campaign below every linked one, by the same strategy", () => {
    const configured = last();
    expect(ids(rankCampaigns(all, configured))).toEqual([
      "ending-soon",
      "ending-late",
      "unlinked-soon",
      "unlinked-late",
    ]);
    expect(campaignRankTier(unlinkedSoon, configured)).toBe("unlinked");
    expect(campaignRankTier(endingSoon, configured)).toBe("strategy");
  });

  it("keeps a pinned or favourite unlinked campaign in its own tier", () => {
    const configured = last(
      {},
      { campaignPins: ["unlinked-late"], favouriteCategories: [{ id: "rust", name: "Rust" }] },
    );
    // ending-soon is also a Rust campaign, so it shares the favourite tier.
    expect(ids(rankCampaigns(all, configured))).toEqual([
      "unlinked-late",
      "unlinked-soon",
      "ending-soon",
      "ending-late",
    ]);
    expect(campaignRankTier(unlinkedLate, configured)).toBe("pinned");
    expect(campaignRankTier(unlinkedSoon, configured)).toBe("favourite");
  });

  it("applies only to the platform set to farm last", () => {
    const kickUnlinked = campaign("kick-unlinked", { platform: "kick", accountLinked: false });
    expect(campaignRankTier(kickUnlinked, last())).toBe("strategy");
  });
});

// One pin list serves both platforms; the Queue's controls act on one of them.
describe("platform pins", () => {
  const twitchIds = new Set(["t1", "t2", "t3"]);
  // Kick's k1/k2 interleaved with Twitch's, plus an ended campaign no list reports.
  const pins = ["k1", "t1", "gone", "k2", "t2"];

  it("reads only the platform's pins, in pin order", () => {
    expect(platformPins(pins, twitchIds)).toEqual(["t1", "t2"]);
  });

  it("unpins all on one platform and keeps the other's pins and unknown ids", () => {
    expect(replacePlatformPins(pins, twitchIds, [])).toEqual(["k1", "gone", "k2"]);
  });

  it("keeps an unreported pin in its slot when a pin is added", () => {
    // t-missing was skipped by this discovery; it must still rank above t2 when
    // it comes back.
    const stored = ["t1", "t-missing", "t2"];
    const next = replacePlatformPins(stored, twitchIds, ["t1", "t2", "t3"]);
    expect(next).toEqual(["t1", "t-missing", "t2", "t3"]);
    expect(platformPins(next, new Set([...twitchIds, "t-missing"]))).toEqual([
      "t1",
      "t-missing",
      "t2",
      "t3",
    ]);
  });

  it("places a drag by its position among the platform's own pins", () => {
    const next = replacePlatformPins(
      pins,
      twitchIds,
      pinCampaignAt(platformPins(pins, twitchIds), "t3", 1),
    );
    expect(platformPins(next, twitchIds)).toEqual(["t1", "t3", "t2"]);
    expect(platformPins(next, new Set(["k1", "k2"]))).toEqual(["k1", "k2"]);
  });

  it("unpins one campaign without touching the other platform", () => {
    const next = replacePlatformPins(
      pins,
      twitchIds,
      unpinCampaign(platformPins(pins, twitchIds), "t1"),
    );
    expect(next).toEqual(["k1", "t2", "gone", "k2"]);
  });
});

// A Twitch reward campaign earned once a day (#1118): GTA VI's 1 h on six days.
describe("rankCampaigns with rewards earned once per window", () => {
  const day = 24 * hour;
  const dailyReward = (patch: Partial<DropReward> = {}): DropReward => ({
    id: "daily",
    name: "GTA DVD Chest",
    benefits: [{ id: "chest", name: "GTA DVD Chest", type: "badge" }],
    requiredMinutes: 60,
    requirement: "watch",
    isWatchBased: true,
    watchedMinutes: 0,
    status: "locked",
    repeat: { grantCount: 1, times: 6 },
    ...patch,
  });
  const daily = (patch: Partial<DropReward> = {}, campaignPatch: Partial<DropCampaign> = {}) =>
    campaign("daily-campaign", {
      endsAt: new Date(now + 7 * day).toISOString(),
      categories: [{ id: "gta", name: "Grand Theft Auto VI" }],
      sitewide: true,
      rewards: [dailyReward(patch)],
      ...campaignPatch,
    });

  it("ranks a campaign whose window is open ahead of campaigns that end sooner", () => {
    expect(ids(rankCampaigns([endingSoon, scarce, daily()], settings(), now))).toEqual([
      "daily-campaign",
      "ending-soon",
      "scarce",
    ]);
    expect(
      ids(rankCampaigns([scarce, daily()], settings({ priorityMode: "lowest_availability" }), now)),
    ).toEqual(["daily-campaign", "scarce"]);
  });

  it("drops back to its end date once today's grant is in, and climbs again when the next window opens", () => {
    const nextWindow = new Date(now + 20 * hour).toISOString();
    const waiting = daily({
      status: "in_progress",
      availableFrom: nextWindow,
      repeat: { grantCount: 2, times: 6 },
    });
    expect(ids(rankCampaigns([waiting, endingLate, endingSoon], settings(), now))).toEqual([
      "ending-soon",
      "daily-campaign",
      "ending-late",
    ]);
    expect(
      ids(rankCampaigns([endingLate, endingSoon, waiting], settings(), now + 20 * hour + 1)),
    ).toEqual(["daily-campaign", "ending-soon", "ending-late"]);
  });

  it("stops promoting a campaign once every grant is in", () => {
    const finished = daily({ status: "claimed", repeat: { grantCount: 6, times: 6 } });
    expect(ids(rankCampaigns([finished, endingSoon], settings(), now))).toEqual([
      "ending-soon",
      "daily-campaign",
    ]);
  });

  it("does not promote a window the engine would skip as unfinishable", () => {
    // 30 minutes left of the campaign, 60 needed: the scheduler skips it.
    const lastDay = daily({}, { endsAt: new Date(now + 30 * 60_000).toISOString() });
    const sooner = campaign("sooner", { endsAt: new Date(now + 10 * 60_000).toISOString() });
    expect(ids(rankCampaigns([lastDay, sooner], settings(), now))).toEqual([
      "sooner",
      "daily-campaign",
    ]);
    // With the check off, the window is promoted again.
    expect(
      ids(rankCampaigns([lastDay, sooner], settings({ skipUnfinishableRewards: false }), now)),
    ).toEqual(["daily-campaign", "sooner"]);
  });

  it("ignores rewards earned only once, and subscription rewards", () => {
    const once = daily({ repeat: undefined });
    const subscription = daily({
      requirement: "subscription",
      isWatchBased: false,
      requiredSubs: 1,
    });
    expect(ids(rankCampaigns([once, endingSoon], settings(), now))).toEqual([
      "ending-soon",
      "daily-campaign",
    ]);
    expect(ids(rankCampaigns([subscription, endingSoon], settings(), now))).toEqual([
      "ending-soon",
      "daily-campaign",
    ]);
  });

  it("ignores a window reward outside the rewards the user farms", () => {
    const itemsOnly = settings({
      platform: {
        twitch: {
          rewardFilter: {
            kinds: ["item"],
            subscriptions: "include",
            pinnedKinds: ["item"],
            favouriteKinds: ["item"],
          },
        },
      },
    });
    expect(ids(rankCampaigns([daily(), endingSoon], itemsOnly, now))).toEqual([
      "ending-soon",
      "daily-campaign",
    ]);
  });

  it("never moves a campaign above pins or out of its tier", () => {
    const configured = settings({
      platform: {
        twitch: {
          campaignPins: ["ending-late"],
          favouriteCategories: [{ id: "delta", name: "Delta Force" }],
        },
      },
    });
    expect(ids(rankCampaigns([daily(), endingSoon, scarce, endingLate], configured, now))).toEqual([
      "ending-late",
      "scarce",
      "daily-campaign",
      "ending-soon",
    ]);
  });

  // A campaign about to end, with one 15-minute badge, and a daily window that
  // still needs `windowMinutes` today. The default safety margin is 5 minutes.
  describe("with endingBeforeDailyRewards", () => {
    const minute = 60_000;
    const endingBadge = (endsInMinutes: number, patch: Partial<DropReward> = {}) =>
      campaign("ending-badge", {
        endsAt: new Date(now + endsInMinutes * minute).toISOString(),
        categories: [{ id: "megaman", name: "Mega Man" }],
        sitewide: true,
        rewards: [
          {
            id: "badge",
            name: "Badge",
            benefits: [{ id: "badge", name: "Badge", type: "badge" }],
            requiredMinutes: 15,
            requirement: "watch",
            isWatchBased: true,
            watchedMinutes: 0,
            status: "locked",
            ...patch,
          },
        ],
      });
    const window = (id: string, minutes: number) =>
      campaign(id, { ...daily({ requiredMinutes: minutes }), id, name: id });
    const on = (patch: Record<string, unknown> = {}) =>
      settings({ platform: { twitch: { endingBeforeDailyRewards: true, ...patch } } });

    it("keeps an open window first while the setting is off", () => {
      expect(ids(rankCampaigns([endingBadge(76), daily()], settings(), now))).toEqual([
        "daily-campaign",
        "ending-badge",
      ]);
    });

    it("puts a campaign first when waiting out the window would leave too little time", () => {
      // 76 minutes left; after the 60-minute window only 16, short of 15 + 5.
      expect(ids(rankCampaigns([daily(), endingBadge(76)], on(), now))).toEqual([
        "ending-badge",
        "daily-campaign",
      ]);
    });

    it("keeps the window first when there is time for both", () => {
      // After a 20-minute window, 56 minutes are left for the badge's 20.
      expect(
        ids(rankCampaigns([endingBadge(76), window("daily-campaign", 20)], on(), now)),
      ).toEqual(["daily-campaign", "ending-badge"]);
      // Only the watching still needed today counts.
      expect(
        ids(rankCampaigns([endingBadge(76, { watchedMinutes: 14 }), daily()], on(), now)),
      ).toEqual(["daily-campaign", "ending-badge"]);
    });

    it("adds up the windows open in the campaign's tier", () => {
      const both = [window("first-daily", 20), window("second-daily", 20), endingBadge(55)];
      // One window leaves 35 minutes for the badge's 20; two leave 15.
      expect(ids(rankCampaigns(both.slice(1), on(), now))).toEqual([
        "second-daily",
        "ending-badge",
      ]);
      expect(ids(rankCampaigns(both, on(), now))).toEqual([
        "ending-badge",
        "first-daily",
        "second-daily",
      ]);
    });

    it("does not lift a campaign it could not finish anyway", () => {
      // 15 minutes left, 20 needed: the badge is already lost.
      expect(ids(rankCampaigns([daily(), endingBadge(15)], on(), now))).toEqual([
        "daily-campaign",
        "ending-badge",
      ]);
    });

    it("ignores windows of campaigns the engine would not farm", () => {
      const excluded = on({ excludedCampaignIds: ["daily-campaign"] });
      expect(ids(rankCampaigns([daily(), endingBadge(76)], excluded, now))).toEqual([
        "daily-campaign",
        "ending-badge",
      ]);
    });

    // A 5-minute item unlocks the 15-minute badge: 20 minutes for the chain.
    const chain = (endsInMinutes: number, item: Partial<DropReward> = {}) =>
      campaign("chain", {
        endsAt: new Date(now + endsInMinutes * minute).toISOString(),
        categories: [{ id: "megaman", name: "Mega Man" }],
        sitewide: true,
        rewards: [
          {
            id: "unlock",
            name: "Unlock",
            benefits: [{ id: "unlock", name: "Unlock", type: "item" }],
            requiredMinutes: 5,
            requirement: "watch",
            isWatchBased: true,
            watchedMinutes: 0,
            status: "locked",
            ...item,
          },
          {
            id: "badge",
            name: "Badge",
            benefits: [{ id: "badge", name: "Badge", type: "badge" }],
            requiredMinutes: 15,
            requirement: "watch",
            isWatchBased: true,
            watchedMinutes: 0,
            status: "locked",
            preconditionsMet: false,
            preconditionRewardIds: ["unlock"],
          },
        ],
      });
    const badgesOnly = (patch: Record<string, unknown> = {}) =>
      on({
        rewardFilter: {
          kinds: ["badge"],
          subscriptions: "include",
          pinnedKinds: ["badge"],
          favouriteKinds: ["badge"],
        },
        ...patch,
      });

    it("counts the prerequisites farming earns first, even of another reward type", () => {
      // 70 minutes left: 20 + 5 fit now, but not the 10 left after the window.
      expect(ids(rankCampaigns([daily(), chain(70)], badgesOnly(), now))).toEqual([
        "chain",
        "daily-campaign",
      ]);
      // With 90 left, 30 remain after the window: enough for the chain.
      expect(ids(rankCampaigns([daily(), chain(90)], badgesOnly(), now))).toEqual([
        "daily-campaign",
        "chain",
      ]);
      // An item already claimed leaves only the badge's 15 minutes, which fit.
      expect(
        ids(rankCampaigns([daily(), chain(85, { status: "claimed" })], badgesOnly(), now)),
      ).toEqual(["daily-campaign", "chain"]);
    });

    it("checks the item's own deadline with the margin, including when skipping is off", () => {
      const configured = { ...badgesOnly(), skipUnfinishableRewards: false };
      const order = (ends: number, unlockEnds: number) =>
        ids(
          rankCampaigns(
            [
              daily(),
              chain(ends, { availableUntil: new Date(now + unlockEnds * minute).toISOString() }),
            ],
            configured,
            now,
          ),
        );
      // The item needs five minutes plus the five-minute margin.
      expect(order(70, 9)).toEqual(["daily-campaign", "chain"]);
      expect(order(120, 69)).toEqual(["chain", "daily-campaign"]);
      expect(order(120, 70)).toEqual(["daily-campaign", "chain"]);
    });

    it("does not lift a badge whose prerequisite cannot be earned by watching", () => {
      const subscription = chain(70, {
        requirement: "subscription",
        isWatchBased: false,
        requiredSubs: 1,
      });
      expect(ids(rankCampaigns([daily(), subscription], badgesOnly(), now))).toEqual([
        "daily-campaign",
        "chain",
      ]);
    });

    it("tells the card the deadline placed it, under Low availability first too", () => {
      // Two channels against the daily's one: the channel count is not why.
      const twoChannels = campaign("ending-badge", {
        ...endingBadge(76),
        sitewide: false,
        allowedChannels: ["first", "second"],
      });
      const oneChannel = campaign("daily-campaign", {
        ...daily(),
        sitewide: false,
        allowedChannels: ["only"],
      });
      const lowest = settings({
        priorityMode: "lowest_availability",
        platform: { twitch: { endingBeforeDailyRewards: true } },
      });
      const ranked = rankCampaigns([oneChannel, twoChannels], lowest, now);
      expect(ids(ranked)).toEqual(["ending-badge", "daily-campaign"]);
      expect(rankRules(ranked, lowest, now).get("ending-badge")).toBe("ending_before_daily");
    });

    it("never moves a campaign out of its tier", () => {
      const favouriteDaily = on({
        favouriteCategories: [{ id: "gta", name: "Grand Theft Auto VI" }],
      });
      expect(ids(rankCampaigns([endingBadge(76), daily()], favouriteDaily, now))).toEqual([
        "daily-campaign",
        "ending-badge",
      ]);
    });
  });
});

// Reward type order (#1189): a badge campaign in a game nobody starred goes
// ahead of in-game loot that ends sooner, in whatever order the user set.
describe("rankCampaigns with a reward type order", () => {
  const reward = (
    id: string,
    type: "badge" | "emote" | "item",
    patch: Partial<DropReward> = {},
  ): DropReward => ({
    id,
    name: id,
    benefits: [{ id, name: id, type }],
    requiredMinutes: 60,
    requirement: "watch",
    isWatchBased: true,
    watchedMinutes: 0,
    status: "locked",
    ...patch,
  });
  const loot = campaign("loot", {
    endsAt: new Date(now + 2 * hour).toISOString(),
    rewards: [reward("loot-item", "item")],
  });
  const emote = campaign("emote", {
    endsAt: new Date(now + 10 * hour).toISOString(),
    rewards: [reward("emote-reward", "emote")],
  });
  const badge = campaign("badge", {
    endsAt: new Date(now + 20 * hour).toISOString(),
    rewards: [reward("badge-item", "item"), reward("badge-reward", "badge")],
  });
  const laterBadge = campaign("later-badge", {
    endsAt: new Date(now + 30 * hour).toISOString(),
    rewards: [reward("later-badge-reward", "badge")],
  });
  const ordered = (kindOrder: string[], twitch: Record<string, unknown> = {}) =>
    settings({ platform: { twitch: { rewardFilter: { kindOrder }, ...twitch } } });

  it("leaves the order to the strategy while no order is set", () => {
    expect(ids(rankCampaigns([laterBadge, badge, emote, loot], settings(), now))).toEqual([
      "loot",
      "emote",
      "badge",
      "later-badge",
    ]);
  });

  it("ranks by the order, then by the strategy", () => {
    expect(
      ids(
        rankCampaigns([loot, laterBadge, emote, badge], ordered(["badge", "emote", "item"]), now),
      ),
    ).toEqual(["badge", "later-badge", "emote", "loot"]);
  });

  it("puts items first when the user orders them first", () => {
    expect(
      ids(
        rankCampaigns([laterBadge, emote, badge, loot], ordered(["item", "emote", "badge"]), now),
      ),
    ).toEqual(["loot", "badge", "emote", "later-badge"]);
  });

  it("uses the strategy after the order", () => {
    const scarce = campaign("scarce-badge", {
      endsAt: new Date(now + 40 * hour).toISOString(),
      allowedChannels: ["one"],
      rewards: [reward("scarce-badge-reward", "badge")],
    });
    const lowest = settings({
      priorityMode: "lowest_availability",
      platform: { twitch: { rewardFilter: { kindOrder: ["badge", "emote", "item"] } } },
    });
    expect(ids(rankCampaigns([loot, laterBadge, scarce], lowest, now))).toEqual([
      "scarce-badge",
      "later-badge",
      "loot",
    ]);
  });

  it("ranks a campaign by what is left once its badge is claimed", () => {
    const claimed = campaign("badge", {
      ...badge,
      rewards: [
        reward("badge-item", "item"),
        reward("badge-reward", "badge", { status: "claimed" }),
      ],
    });
    expect(
      ids(rankCampaigns([claimed, loot, emote], ordered(["badge", "emote", "item"]), now)),
    ).toEqual(["emote", "loot", "badge"]);
  });

  it("does not lift a campaign by a badge it cannot earn now", () => {
    const subscriptionBadge = campaign("subscription-badge", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("sub-item", "item"),
        reward("sub-badge", "badge", {
          requiredMinutes: 0,
          requiredSubs: 1,
          requirement: "subscription",
          isWatchBased: false,
        }),
      ],
    });
    const laterWindow = campaign("later-window", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("window-item", "item"),
        reward("window-badge", "badge", { availableFrom: new Date(now + 5 * hour).toISOString() }),
      ],
    });
    const unfinishable = campaign("unfinishable", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("short-item", "item"),
        reward("long-badge", "badge", { requiredMinutes: 50 * 60 }),
      ],
    });
    expect(
      ids(
        rankCampaigns(
          [unfinishable, laterWindow, subscriptionBadge, emote, loot],
          ordered(["badge", "emote", "item"]),
          now,
        ),
      ),
    ).toEqual(["emote", "loot", "later-window", "subscription-badge", "unfinishable"]);
  });

  it("ignores reward kinds the user does not farm", () => {
    const withoutBadges = settings({
      platform: {
        twitch: {
          rewardFilter: { kinds: ["item", "emote"], kindOrder: ["badge", "emote", "item"] },
        },
      },
    });
    expect(ids(rankCampaigns([badge, emote, loot], withoutBadges, now))).toEqual([
      "emote",
      "loot",
      "badge",
    ]);
  });

  it("never moves a campaign above pins, or across favourite games", () => {
    const favouriteLoot = campaign("favourite-loot", {
      endsAt: new Date(now + 3 * hour).toISOString(),
      categories: [{ id: "rust", name: "Rust" }],
      rewards: [reward("favourite-loot-item", "item")],
    });
    const favouriteBadge = campaign("favourite-badge", {
      endsAt: new Date(now + 30 * hour).toISOString(),
      categories: [{ id: "rust", name: "Rust" }],
      rewards: [reward("favourite-badge-reward", "badge")],
    });
    const secondFavouriteBadge = campaign("second-favourite-badge", {
      endsAt: new Date(now + 30 * hour).toISOString(),
      categories: [{ id: "delta", name: "Delta Force" }],
      rewards: [reward("second-favourite-badge-reward", "badge")],
    });
    const result = rankCampaigns(
      [badge, secondFavouriteBadge, favouriteLoot, favouriteBadge, emote, loot],
      ordered(["badge", "emote", "item"], {
        campaignPins: ["loot"],
        favouriteCategories: [
          { id: "rust", name: "Rust" },
          { id: "delta", name: "Delta Force" },
        ],
      }),
      now,
    );
    expect(ids(result)).toEqual([
      "loot",
      // Within one favourite game the order breaks the tie; across games the
      // user's game order stands.
      "favourite-badge",
      "favourite-loot",
      "second-favourite-badge",
      "badge",
      "emote",
    ]);
  });

  it("orders a list of several platforms consistently, without the reward type order", () => {
    const day = 24 * hour;
    const twitchBadge = campaign("twitch-badge", {
      endsAt: new Date(now + 3 * day).toISOString(),
      rewards: [reward("twitch-badge-reward", "badge")],
    });
    const twitchItem = campaign("twitch-item", {
      endsAt: new Date(now + 1 * day).toISOString(),
      rewards: [reward("twitch-item-reward", "item")],
    });
    const kickItem = campaign("kick-item", {
      platform: "kick",
      endsAt: new Date(now + 2 * day).toISOString(),
      rewards: [reward("kick-item-reward", "item")],
    });
    // Twitch's order alone would put its badge above its item, while the end
    // date puts the item above Kick's and Kick's above the badge: a cycle, so a
    // mixed list compares by the strategy alone, whatever order it comes in.
    const lists = [
      [twitchBadge, twitchItem, kickItem],
      [twitchItem, kickItem, twitchBadge],
      [kickItem, twitchBadge, twitchItem],
      [kickItem, twitchItem, twitchBadge],
    ];
    for (const list of lists) {
      expect(ids(rankCampaigns(list, ordered(["badge", "emote", "item"]), now))).toEqual([
        "twitch-item",
        "kick-item",
        "twitch-badge",
      ]);
    }
  });

  it("counts a badge behind a watch reward farming can earn", () => {
    const chained = campaign("chained-badge", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("chain-item", "item"),
        reward("chain-badge", "badge", {
          preconditionRewardIds: ["chain-item"],
          preconditionsMet: false,
        }),
      ],
    });
    expect(ids(rankCampaigns([loot, chained], ordered(["badge", "emote", "item"]), now))).toEqual([
      "chained-badge",
      "loot",
    ]);
  });

  it("counts a badge whose prerequisites share one", () => {
    const locked = { preconditionsMet: false } as const;
    const shared = campaign("shared-chain", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("d", "item"),
        reward("c", "item", { ...locked, preconditionRewardIds: ["d"] }),
        reward("b", "item", { ...locked, preconditionRewardIds: ["c"] }),
        reward("r", "badge", { ...locked, preconditionRewardIds: ["c", "b"] }),
      ],
    });
    expect(ids(rankCampaigns([loot, shared], ordered(["badge", "emote", "item"]), now))).toEqual([
      "shared-chain",
      "loot",
    ]);
  });

  it("does not count a badge in a prerequisite cycle", () => {
    const locked = { preconditionsMet: false } as const;
    const cyclic = campaign("cyclic", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("cyclic-item", "item"),
        reward("x", "item", { ...locked, preconditionRewardIds: ["y"] }),
        reward("y", "badge", { ...locked, preconditionRewardIds: ["x"] }),
      ],
    });
    expect(ids(rankCampaigns([cyclic, loot], ordered(["badge", "emote", "item"]), now))).toEqual([
      "loot",
      "cyclic",
    ]);
  });

  it("does not count a badge behind a subscription reward", () => {
    const gated = campaign("gated-badge", {
      endsAt: new Date(now + 20 * hour).toISOString(),
      rewards: [
        reward("gate-sub", "item", {
          requirement: "subscription",
          isWatchBased: false,
          requiredMinutes: 0,
        }),
        reward("gate-watch", "item"),
        reward("gate-badge", "badge", {
          preconditionRewardIds: ["gate-sub"],
          preconditionsMet: false,
        }),
      ],
    });
    // Only its watch item can be farmed, and the loot ends sooner.
    expect(ids(rankCampaigns([gated, loot], ordered(["badge", "emote", "item"]), now))).toEqual([
      "loot",
      "gated-badge",
    ]);
  });
});

// Which rule of the ranking placed each campaign, for the card's reason line:
// judged with the ranking's own comparison, so the UI never rebuilds it.
describe("rankRules", () => {
  const reward = (
    id: string,
    type: "badge" | "item",
    patch: Partial<DropReward> = {},
  ): DropReward => ({
    id,
    name: id,
    benefits: [{ id, name: id, type }],
    requiredMinutes: 60,
    requirement: "watch",
    isWatchBased: true,
    watchedMinutes: 0,
    status: "locked",
    ...patch,
  });
  const ending = (id: string, hours: number, patch: Partial<DropCampaign> = {}) =>
    campaign(id, {
      endsAt: new Date(now + hours * hour).toISOString(),
      rewards: [reward(`${id}-reward`, "item")],
      ...patch,
    });
  const ruled = (campaigns: DropCampaign[], configured: EngineSettings) =>
    Object.fromEntries(rankRules(rankCampaigns(campaigns, configured, now), configured, now));

  it("names the end date when campaigns with as many channels end at different times", () => {
    const lowest = settings({ priorityMode: "lowest_availability" });
    const sooner = ending("sooner", 2, { allowedChannels: ["one", "two"] });
    const later = ending("later", 5, { allowedChannels: ["three", "four"] });
    const scarce = ending("scarce", 9, { allowedChannels: ["five"] });
    expect(ruled([later, sooner, scarce], lowest)).toEqual({
      scarce: "availability",
      sooner: "ending",
      later: "availability",
    });
  });

  it("names the most significant rule over any campaign below", () => {
    const daily = ending("daily", 100, {
      rewards: [reward("daily-reward", "item", { repeat: { grantCount: 1, times: 6 } })],
    });
    const badge = ending("badge", 50, { rewards: [reward("badge-reward", "badge")] });
    const soon = ending("soon", 2);
    const later = ending("later", 3);
    const badgesFirst = settings({
      platform: { twitch: { rewardFilter: { kindOrder: ["badge", "emote", "item"] } } },
    });
    // The daily is over campaigns of either kind and either end: its open window is what
    // sets it above them all. The badge is over item campaigns that end sooner.
    expect(ids(rankCampaigns([later, soon, badge, daily], badgesFirst, now))).toEqual([
      "daily",
      "badge",
      "soon",
      "later",
    ]);
    expect(ruled([later, soon, badge, daily], badgesFirst)).toEqual({
      daily: "repeat_window",
      badge: "reward_type",
      soon: "ending",
      later: "ending",
    });
  });

  it("names the pin and the favourite game for their tiers, and judges the unlinked tier alone", () => {
    const configured = settings({
      platform: {
        twitch: {
          campaignPins: ["pinned"],
          favouriteCategories: [{ id: "fav", name: "Favourite Game" }],
          unlinkedCampaigns: "last",
        },
      },
    });
    const daily = ending("daily", 100, {
      rewards: [reward("daily-reward", "item", { repeat: { grantCount: 1, times: 6 } })],
    });
    const unlinkedSoon = ending("unlinked-soon", 1, { accountLinked: false });
    const unlinkedLate = ending("unlinked-late", 2, { accountLinked: false });
    expect(
      ruled(
        [
          ending("pinned", 9),
          ending("favourite", 9, { categories: [{ id: "fav", name: "Favourite Game" }] }),
          daily,
          unlinkedLate,
          unlinkedSoon,
        ],
        configured,
      ),
    ).toEqual({
      pinned: "pinned",
      favourite: "favourite",
      // Alone in its tier: the unlinked campaigns below are another tier.
      daily: "ending",
      "unlinked-soon": "ending",
      "unlinked-late": "ending",
    });
  });
});
