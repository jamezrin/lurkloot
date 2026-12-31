import { afterEach, describe, expect, it, vi } from "vitest";
import { TwitchDiscoveryState } from "@lurkloot/core/twitch";
import {
  farmableRewardCampaigns,
  parseTwitchRewardCampaign,
  rewardGroupState,
  type TwitchDropsCampaign,
  type TwitchRewardGroup,
  type TwitchRewardGroupSelf,
} from "@lurkloot/core/twitch/rewardCampaigns";
import { twitchBenefitType, twitchStreamCategoryMatches } from "@lurkloot/core/twitch/parser";
import { preserveClaimedRewards } from "@lurkloot/core/scheduler";
import { evaluateCampaignFarming } from "@lurkloot/shared/campaignFarming";
import {
  campaignForWatching,
  campaignPassesCategoryFilter,
  categoryListIndex,
  isCampaignCategoryBlocked,
} from "@lurkloot/shared/categories";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { isBadgeReward } from "@lurkloot/shared/rewards";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { DropCampaign, ExtensionSettings } from "@lurkloot/shared/models";
import { jsonFetcher, twitchAdapter } from "./helpers/adapters";

// Twitch reward campaigns (#904). The shapes below follow a HAR of Twitch's
// drops page (2026-10-31) and the drops tray's channelDropCampaignsProgress
// selection in Twitch's web bundle; ids are shortened and the viewer id is
// made up.

const NOW = Date.parse("2026-10-31T12:00:00.000Z");
const USER = "viewer-1";

const POKEMON_GO = { id: "490655", displayName: "Pokémon GO" };
const JUST_CHATTING = { id: "509658", displayName: "Just Chatting" };

function watchGroup(id: string, patch: Partial<TwitchRewardGroup> = {}): TwitchRewardGroup {
  return {
    id,
    name: `Group ${id}`,
    track: null,
    lane: null,
    progressCriteria: {
      requirementType: "WATCH",
      requirements: { minutesWatched: 20 },
      repeatableConfig: { repeatableTimes: 3, shouldCompleteAllRepeatsToEarn: false },
      channels: [],
      categories: [POKEMON_GO, JUST_CHATTING],
    },
    rewards: [
      {
        id: `${id}-reward`,
        name: "Pokémon Night Out Themed Poke Ball",
        thumbnailURL: "https://static-cdn.jtvnw.net/ball.png",
        distributionType: "POOL",
        pool: {
          rewards: [
            { id: "gastly", name: "Gastly", dropDetail: { badge: { id: "Z2FzdGx5OzE7" } } },
          ],
        },
      },
    ],
    ...patch,
  };
}

function nightOut(groups: TwitchRewardGroup[] = [watchGroup("g1")]): TwitchDropsCampaign {
  return {
    id: "night-out",
    name: "Pokémon Night Out Campaign",
    status: "ACTIVE",
    brandName: "Pokemon",
    detailsURL: "https://help.twitch.tv/s/article/pokemon-chat-badges",
    imageURL: "https://static-cdn.jtvnw.net/campaign.png",
    startAt: "2026-10-16T17:00:00Z",
    endAt: "2026-11-23T22:59:59.999Z",
    rewardGroups: groups,
  };
}

// A reward campaign tied to one game (#1073). The listing fields follow a HAR
// of Twitch's drops page (2026-12-08), which names the game. The dropsCampaign
// structure below is assumed, not captured: a code reward whose group names no
// categories of its own, so the listing's game stands in.
const FALLOUT_76 = {
  id: "506246",
  slug: "fallout-76",
  displayName: "Fallout 76",
  // The inline listing query gets the URL template, not a sized URL.
  boxArtURL: "https://static-cdn.jtvnw.net/ttv-boxart/506246-{width}x{height}.jpg",
};

function worldPets(): TwitchDropsCampaign {
  return {
    id: "world-pets",
    name: "Fallout 76: World Pets",
    status: "ACTIVE",
    imageURL: "https://static-cdn.jtvnw.net/twitch-quests-assets/CAMPAIGN/world-pets.png",
    startAt: "2026-12-01T17:00:00Z",
    endAt: "2026-12-28T16:59:59.999Z",
    rewardGroups: [
      watchGroup("wp1", {
        name: "World Pets Watch Drops 1",
        progressCriteria: {
          requirementType: "WATCH",
          requirements: { minutesWatched: 60 },
          repeatableConfig: null,
          channels: [],
          categories: [],
        },
        rewards: [{ id: "wp1-reward", name: "World Pets Watch Drops 1", distributionType: "CODE" }],
      }),
    ],
  };
}

const WORLD_PETS_GAME = {
  id: FALLOUT_76.id,
  name: FALLOUT_76.displayName,
  slug: FALLOUT_76.slug,
  boxArtUrl: "https://static-cdn.jtvnw.net/ttv-boxart/506246-144x192.jpg",
};

function inProgress(minutes: number, patch: Partial<TwitchRewardGroupSelf> = {}) {
  return {
    status: "IN_PROGRESS",
    currentMinutesWatched: minutes,
    grantCount: 0,
    nextEligibleAt: null,
    currentWindow: { startedAt: "2026-10-31T00:00:00Z", expiresAt: "2026-11-01T00:00:00Z" },
    ...patch,
  } satisfies TwitchRewardGroupSelf;
}

function parse(
  campaign: TwitchDropsCampaign,
  progress: Record<string, TwitchRewardGroupSelf>,
  equipped: Record<string, string> = {},
): DropCampaign {
  const parsed = parseTwitchRewardCampaign({
    campaign,
    progress: new Map(Object.entries(progress)),
    equippedLanes: new Map(Object.entries(equipped)),
    userId: USER,
    now: NOW,
  });
  if (!parsed) throw new Error("campaign did not parse");
  return parsed;
}

function settings(patch: Partial<ExtensionSettings["platform"]["twitch"]> = {}) {
  return {
    ...DEFAULT_SETTINGS,
    platform: {
      ...DEFAULT_SETTINGS.platform,
      twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true, ...patch },
    },
  } as ExtensionSettings;
}

describe("twitch reward campaign parsing (#904)", () => {
  it("lists campaigns earned by watching, sitewide or tied to a game (#1073)", () => {
    expect(
      farmableRewardCampaigns([
        { id: "first-partners", isSitewide: true, unlockRequirements: { minuteWatchedGoal: 20 } },
        {
          id: "apple-tv",
          isSitewide: true,
          unlockRequirements: { subsGoal: 1, minuteWatchedGoal: 0 },
        },
        {
          id: "world-pets",
          isSitewide: false,
          game: FALLOUT_76,
          unlockRequirements: { subsGoal: 0, minuteWatchedGoal: 60 },
        },
        {
          id: "world-pets-sub",
          isSitewide: false,
          game: FALLOUT_76,
          unlockRequirements: { subsGoal: 1, minuteWatchedGoal: 0 },
        },
      ]),
    ).toEqual([
      { id: "first-partners", sitewide: true },
      { id: "world-pets", sitewide: false, game: WORLD_PETS_GAME },
    ]);
  });

  it("farms a game's reward campaign in that game's category (#1073)", () => {
    const dec10 = Date.parse("2026-12-10T12:00:00Z");
    const atDec10 = parseTwitchRewardCampaign({
      campaign: worldPets(),
      progress: new Map([["wp1", inProgress(12, { currentWindow: null })]]),
      equippedLanes: new Map(),
      game: WORLD_PETS_GAME,
      userId: USER,
      now: dec10,
    });
    expect(atDec10).toMatchObject({
      id: "world-pets",
      sitewide: true,
      gameName: "Fallout 76",
      gameImageUrl: WORLD_PETS_GAME.boxArtUrl,
      categories: [{ id: "506246", name: "Fallout 76" }],
    });
    expect(atDec10?.status).toBe("active");
    expect(atDec10?.rewards[0]).toMatchObject({
      requirement: "watch",
      requiredMinutes: 60,
      watchedMinutes: 12,
      benefits: [{ type: "code" }],
      claimId: `${USER}#world-pets#wp1`,
    });
    expect(evaluateCampaignFarming(atDec10!, settings(), { now: dec10 })).toEqual({
      farmable: true,
    });
    expect(twitchStreamCategoryMatches("506246", atDec10!)).toBe(true);
    expect(twitchStreamCategoryMatches(POKEMON_GO.id, atDec10!)).toBe(false);
  });

  it("farms a group as a watch reward in any of its categories", () => {
    const campaign = parse(nightOut(), { g1: inProgress(5) });
    expect(campaign).toMatchObject({
      id: "night-out",
      platform: "twitch",
      sitewide: true,
      brand: "Pokemon",
      categories: [
        { id: "490655", name: "Pokémon GO" },
        { id: "509658", name: "Just Chatting" },
      ],
      status: "active",
      eligibility: "eligible",
    });
    expect(campaign.categoryId).toBeUndefined();
    expect(campaign.gameName).toBeUndefined();
    const [reward] = campaign.rewards;
    expect(reward).toMatchObject({
      id: "g1",
      requirement: "watch",
      requiredMinutes: 20,
      watchedMinutes: 5,
      status: "in_progress",
      claimId: `${USER}#night-out#g1`,
      claimKey: `${USER}#night-out#g1#0`,
      repeat: { grantCount: 0, times: 3 },
    });
    // A ball that only ever holds badges is a badge reward.
    expect(isBadgeReward(reward!)).toBe(true);
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW })).toEqual({ farmable: true });
  });

  it("never farms a group whose progress no drops tray answered for", () => {
    const campaign = parse(nightOut(), {});
    expect(campaign.rewards[0]).toMatchObject({ requirement: "action", isWatchBased: false });
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW }).farmable).toBe(false);
  });

  it("waits for the next window once today's grant is in", () => {
    const self = inProgress(0, { grantCount: 1, nextEligibleAt: "2026-11-01T00:00:00Z" });
    const campaign = parse(nightOut(), { g1: self });
    expect(campaign.rewards[0]).toMatchObject({
      status: "in_progress",
      availableFrom: "2026-11-01T00:00:00Z",
      claimKey: `${USER}#night-out#g1#1`,
    });
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW })).toMatchObject({
      farmable: false,
      code: "reward_not_started",
    });
    expect(
      evaluateCampaignFarming(campaign, settings(), {
        now: Date.parse("2026-11-01T00:00:01Z"),
      }),
    ).toEqual({ farmable: true });
  });

  it("stops counting minutes from a window that has ended", () => {
    const state = rewardGroupState(
      watchGroup("g1"),
      inProgress(15, {
        currentWindow: { startedAt: "2026-10-30T00:00:00Z", expiresAt: "2026-10-31T00:00:00Z" },
      }),
      NOW,
    );
    expect(state).toMatchObject({ status: "locked", watchedMinutes: 0 });
  });

  it("claims as Twitch's tray does, and only after every grant when the group pays at the end", () => {
    expect(
      rewardGroupState(watchGroup("g1"), inProgress(20, { status: "CLAIMABLE" }), NOW),
    ).toMatchObject({ status: "claimable" });
    const completeAll = watchGroup("g1", {
      progressCriteria: {
        ...watchGroup("g1").progressCriteria,
        repeatableConfig: { repeatableTimes: 3, shouldCompleteAllRepeatsToEarn: true },
      },
    });
    expect(
      rewardGroupState(completeAll, inProgress(20, { status: "CLAIMABLE", grantCount: 1 }), NOW)
        .status,
    ).not.toBe("claimable");
    expect(
      rewardGroupState(completeAll, inProgress(20, { status: "CLAIMABLE", grantCount: 3 }), NOW)
        .status,
    ).toBe("claimable");
    for (const status of ["CLAIMED", "FULFILLED", "EXPIRED"]) {
      expect(rewardGroupState(watchGroup("g1"), inProgress(0, { status }), NOW).status).toBe(
        "claimed",
      );
    }
    expect(rewardGroupState(watchGroup("g1"), inProgress(0, { grantCount: 3 }), NOW).status).toBe(
      "claimed",
    );
  });

  it("earns only the equipped lane of a track and offers the others to pick", () => {
    const haunter = watchGroup("haunter", { name: "Haunter", track: "pokemon#t", lane: "gastly" });
    const ivysaur = watchGroup("ivysaur", {
      name: "Ivysaur",
      track: "pokemon#t",
      lane: "bulbasaur",
    });
    const progress = { haunter: inProgress(0), ivysaur: inProgress(0) };

    const none = parse(nightOut([haunter, ivysaur]), progress);
    expect(none.rewards.map((reward) => reward.requirement)).toEqual(["action", "action"]);
    expect(none.laneChoices).toEqual([
      {
        track: "pokemon#t",
        lanes: [
          expect.objectContaining({ lane: "gastly", name: "Haunter", equipped: false }),
          expect.objectContaining({ lane: "bulbasaur", name: "Ivysaur", equipped: false }),
        ],
      },
    ]);

    const equipped = parse(nightOut([haunter, ivysaur]), progress, { "pokemon#t": "bulbasaur" });
    expect(equipped.rewards.map((reward) => [reward.id, reward.requirement])).toEqual([
      ["haunter", "action"],
      ["ivysaur", "watch"],
    ]);
    expect(equipped.laneChoices?.[0]?.lanes.map((lane) => lane.equipped)).toEqual([false, true]);
  });

  it("does not farm a group limited to channels it can only name by id", () => {
    const group = watchGroup("g1", {
      progressCriteria: { ...watchGroup("g1").progressCriteria, channels: [{ id: "123" }] },
    });
    expect(parse(nightOut([group]), { g1: inProgress(0) }).rewards[0]?.requirement).toBe("action");
  });

  // A reward earned only on one streamer's channel (#1530), as Minecraft's
  // Snowball Showdown rewards were on 2026-12-26. The structure is assumed, not
  // captured: Twitch's schema has `login` on these channels.
  const onChannels = (id: string, logins: string[], patch: Partial<TwitchRewardGroup> = {}) =>
    watchGroup(id, {
      progressCriteria: {
        ...watchGroup(id).progressCriteria,
        repeatableConfig: null,
        channels: logins.map((login) => ({ id: `${login}-id`, login })),
      },
      ...patch,
    });

  it("farms a group on the channels Twitch names, and lists them (#1530)", () => {
    const campaign = parse(nightOut([onChannels("g1", ["Philza"])]), { g1: inProgress(5) });
    expect(campaign).toMatchObject({
      allowedChannels: ["philza"],
      connectionUrls: ["https://www.twitch.tv/philza"],
      isGeneralDrop: false,
      // Its tray is what confirms a channel runs it, whatever the listing says.
      sitewide: false,
      eligibility: "eligible",
    });
    expect(campaign.rewards[0]).toMatchObject({ requirement: "watch", watchedMinutes: 5 });
  });

  it("waits for a named channel while its progress is unread (#1530)", () => {
    const campaign = parse(nightOut([onChannels("g1", ["philza"])]), {});
    expect(campaign.eligibility).toBe("eligible");
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW })).toEqual({ farmable: true });
  });

  it("does not farm a group the tray gave no progress for, beside one it did (#1530)", () => {
    const campaign = parse(nightOut([onChannels("g1", ["philza"]), onChannels("g2", ["philza"])]), {
      g1: inProgress(5),
    });
    expect(campaign.rewards.map((reward) => reward.requirement)).toEqual(["watch", "action"]);
  });

  it("does not farm groups that name different channels (#1530)", () => {
    const apart = parse(nightOut([onChannels("g1", ["philza"]), onChannels("g2", ["willyrex"])]), {
      g1: inProgress(0),
      g2: inProgress(0),
    });
    expect(apart.rewards.map((reward) => reward.requirement)).toEqual(["action", "action"]);
    expect(apart.allowedChannels).toEqual([]);
    // One that counts anywhere is still farmed as before.
    const mixed = parse(nightOut([onChannels("g1", ["philza"]), watchGroup("g2")]), {
      g1: inProgress(0),
      g2: inProgress(0),
    });
    expect(mixed.rewards.map((reward) => reward.requirement)).toEqual(["action", "watch"]);
    expect(mixed.allowedChannels).toEqual([]);
  });

  it("does not take a repeating reward for finished while its progress is unread (#1530)", () => {
    const group = watchGroup("g1", {
      progressCriteria: {
        ...watchGroup("g1").progressCriteria,
        channels: [{ id: "philza-id", login: "philza" }],
      },
    });
    const first = parse(nightOut([group]), { g1: inProgress(20, { status: "CLAIMABLE" }) });
    const claimed = {
      ...first,
      rewards: first.rewards.map((reward) => ({ ...reward, status: "claimed" as const })),
    };
    const [after] = preserveClaimedRewards([parse(nightOut([group]), {})], [claimed]);
    expect(after?.rewards[0]?.status).toBe("locked");
    // One earned once stays finished.
    const once = nightOut([onChannels("g1", ["philza"])]);
    const [kept] = preserveClaimedRewards(
      [parse(once, {})],
      [claimed].map((campaign) => ({
        ...campaign,
        rewards: campaign.rewards.map((reward) => ({ ...reward, claimKey: reward.claimId })),
      })),
    );
    expect(kept?.rewards[0]?.status).toBe("claimed");
  });

  it("does not farm a group in a status it does not know", () => {
    const campaign = parse(nightOut(), { g1: inProgress(5, { status: "PAUSED" }) });
    expect(campaign.rewards[0]).toMatchObject({ requirement: "action" });
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW }).farmable).toBe(false);
  });

  it("gates nothing on a track that has a single lane", () => {
    const ball = watchGroup("g1", { track: "balls#t", lane: "duskball" });
    const campaign = parse(nightOut([ball]), { g1: inProgress(0) });
    expect(campaign.rewards[0]).toMatchObject({ requirement: "watch" });
    expect(campaign.laneChoices).toBeUndefined();
  });

  it("lists a campaign waiting for a lane under Action required, not as empty", () => {
    const haunter = watchGroup("haunter", { name: "Haunter", track: "pokemon#t", lane: "gastly" });
    const ivysaur = watchGroup("ivysaur", {
      name: "Ivysaur",
      track: "pokemon#t",
      lane: "bulbasaur",
    });
    const campaign = parse(nightOut([haunter, ivysaur]), {
      haunter: inProgress(0),
      ivysaur: inProgress(0),
    });
    expect(campaign.eligibility).toBe("eligible");
    expect(evaluateCampaignFarming(campaign, settings(), { now: NOW })).toMatchObject({
      farmable: false,
      code: "action_required",
    });
  });

  it("offers only lanes Twitch has unlocked, as its own Swap list does", () => {
    const haunter = watchGroup("haunter", { name: "Haunter", track: "pokemon#t", lane: "gastly" });
    const ivysaur = watchGroup("ivysaur", {
      name: "Ivysaur",
      track: "pokemon#t",
      lane: "bulbasaur",
    });

    const oneOwned = parse(nightOut([haunter, ivysaur]), { haunter: inProgress(0) });
    expect(oneOwned.laneChoices?.[0]?.lanes.map((lane) => lane.lane)).toEqual(["gastly"]);

    // No badge to evolve: nothing to pick, so nothing waits on the user, even
    // with a locked lane equipped.
    const noneOwned = parse(nightOut([haunter, ivysaur]), {}, { "pokemon#t": "bulbasaur" });
    expect(noneOwned.laneChoices).toBeUndefined();
    expect(evaluateCampaignFarming(noneOwned, settings(), { now: NOW })).toMatchObject({
      farmable: false,
      code: "no_rewards",
    });
  });

  it("keeps a claim of one grant from marking the next one claimed", () => {
    const claimedToday = parse(nightOut(), { g1: inProgress(20, { status: "CLAIMABLE" }) });
    const recorded = {
      ...claimedToday,
      rewards: claimedToday.rewards.map((reward) => ({ ...reward, status: "claimed" as const })),
    };
    // The next refresh: Twitch moved on to grant 1, cooling down until tomorrow.
    const tomorrow = parse(nightOut(), {
      g1: inProgress(0, { grantCount: 1, nextEligibleAt: "2026-11-01T00:00:00Z" }),
    });
    const [kept] = preserveClaimedRewards([tomorrow], [recorded]);
    expect(kept?.rewards[0]?.status).toBe("in_progress");

    // A refresh that still reports the claimed grant keeps it claimed.
    const lagging = parse(nightOut(), { g1: inProgress(20, { status: "CLAIMABLE" }) });
    const [held] = preserveClaimedRewards([lagging], [recorded]);
    expect(held?.rewards[0]?.status).toBe("claimed");
  });
});

describe("twitch benefit types", () => {
  it("maps Twitch's distribution types onto LurkLoot's vocabulary, unknown ones to unknown", () => {
    expect(["BADGE", "EMOTE", "CODE", "DIRECT_ENTITLEMENT", "POOL"].map(twitchBenefitType)).toEqual(
      ["badge", "emote", "code", "item", "pool"],
    );
    expect(twitchBenefitType("SOMETHING_NEW")).toBe("unknown");
    expect(twitchBenefitType(undefined)).toBeUndefined();
    expect(twitchBenefitType("")).toBeUndefined();
  });

  it("parses a reward-campaign benefit of an unknown type as unknown", () => {
    const group = watchGroup("u1", {
      rewards: [{ id: "u1-reward", name: "Mystery", distributionType: "SOMETHING_NEW" }],
    });
    const reward = parse(nightOut([group]), { u1: inProgress(1) }).rewards[0]!;
    expect(reward.benefits?.[0]?.type).toBe("unknown");
  });
});

describe("multi-category campaigns (#904)", () => {
  const campaign = parse(nightOut(), { g1: inProgress(0) });
  const pokemon = { id: "490655", name: "Pokémon GO" };
  const chatting = { id: "509658", name: "Just Chatting" };

  it("matches a stream in any of its categories and nowhere else", () => {
    expect(twitchStreamCategoryMatches("490655", campaign)).toBe(true);
    expect(twitchStreamCategoryMatches("509658", campaign)).toBe(true);
    expect(twitchStreamCategoryMatches("21779", campaign)).toBe(false);
    expect(twitchStreamCategoryMatches(undefined, campaign)).toBe(false);
  });

  it("passes a category filter through any one of its categories", () => {
    expect(categoryListIndex(campaign, [{ id: "x", name: "Other" }, chatting])).toBe(1);
    expect(
      campaignPassesCategoryFilter(campaign, { categoryMode: "include", categories: [pokemon] }),
    ).toBe(true);
    expect(
      campaignPassesCategoryFilter(campaign, {
        categoryMode: "include",
        categories: [{ id: "x", name: "Other" }],
      }),
    ).toBe(false);
  });

  it("does not pass a filter whose selected categories are all blocked", () => {
    // Selected Pokémon GO, but blocked it too: Just Chatting is unblocked but
    // not selected, so no category is left to watch it in.
    expect(
      campaignPassesCategoryFilter(campaign, {
        categoryMode: "include",
        categories: [pokemon],
        blockedCategories: [pokemon],
      }),
    ).toBe(false);
  });

  it("is blocked only when every category is, and is watched in the rest", () => {
    expect(isCampaignCategoryBlocked(campaign, { blockedCategories: [chatting] })).toBe(false);
    expect(isCampaignCategoryBlocked(campaign, { blockedCategories: [chatting, pokemon] })).toBe(
      true,
    );
    expect(
      campaignForWatching(campaign, {
        categoryMode: "all",
        categories: [],
        blockedCategories: [chatting],
      }).categories,
    ).toEqual([pokemon]);
    expect(
      campaignForWatching(campaign, { categoryMode: "include", categories: [chatting] }).categories,
    ).toEqual([chatting]);
  });
});

describe("twitch adapter reward campaigns (#904)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function directory(login: string, id: string) {
    return {
      data: {
        game: {
          streams: {
            edges: [
              {
                node: {
                  id: `${login}-broadcast`,
                  viewersCount: 100,
                  broadcaster: { id, login, displayName: login },
                },
              },
            ],
          },
        },
      },
    };
  }

  function rewardFetcher(
    options: {
      progress?: (channelID: string) => unknown;
      claimStatus?: string | null;
      laneError?: string | null;
      listing?: () => unknown;
      campaigns?: TwitchDropsCampaign[];
      trackSelections?: () => unknown;
      directory?: (slug: string) => unknown;
      streamInfo?: (variables: Record<string, unknown>) => unknown;
    } = {},
  ) {
    const operations: string[] = [];
    const variables: Record<string, unknown>[] = [];
    const handle = (body: Record<string, unknown>): unknown => {
      const op = String(body.operationName);
      operations.push(op);
      variables.push((body.variables ?? {}) as Record<string, unknown>);
      switch (op) {
        case "Inventory":
          return {
            data: { currentUser: { id: USER, inventory: { dropCampaignsInProgress: [] } } },
          };
        case "ViewerDropsDashboard":
          return { data: { currentUser: { id: USER, login: "viewer", dropCampaigns: [] } } };
        case "RewardCampaignsAvailable":
          if (options.listing) return options.listing();
          if (options.campaigns)
            return {
              data: {
                rewardCampaignsAvailableToUser: options.campaigns.map((campaign) => ({
                  id: campaign.id,
                  isSitewide: true,
                  unlockRequirements: { minuteWatchedGoal: 20, subsGoal: 0 },
                })),
              },
            };
          return {
            data: {
              rewardCampaignsAvailableToUser: [
                {
                  id: "night-out",
                  isSitewide: true,
                  game: null,
                  unlockRequirements: { minuteWatchedGoal: 20, subsGoal: 0 },
                },
              ],
            },
          };
        case "RewardCampaignDetails": {
          const id = String((body.variables as { id?: string }).id);
          return {
            data: {
              dropsCampaign:
                options.campaigns?.find((campaign) => campaign.id === id) ?? nightOut(),
            },
          };
        }
        case "RewardTrackSelections":
          return options.trackSelections?.() ?? { data: { trackSelections: [] } };
        case "GameSlugs": {
          const id = String((body.variables as { g0?: string }).g0);
          return { data: { g0: { id, slug: `slug-${id}` } } };
        }
        case "DirectoryPage_Game":
          return (
            options.directory?.(String((body.variables as { slug?: string }).slug))
            ?? directory("trainer", "777")
          );
        case "RewardCampaignProgress": {
          const channelID = String((body.variables as { channelID?: string }).channelID);
          return (
            options.progress?.(channelID) ?? {
              data: {
                channelDropCampaignsProgress: [
                  { id: "night-out", rewardGroups: [{ id: "g1", self: inProgress(7) }] },
                ],
              },
            }
          );
        }
        case "DropsPage_ClaimDropRewards":
          return { data: { claimDropRewards: { status: options.claimStatus ?? null } } };
        case "VideoPlayerStreamInfoOverlayChannel":
          return { data: { user: null } };
        case "StreamInfo":
          if (!options.streamInfo) throw new Error("Unexpected operation StreamInfo");
          return options.streamInfo((body.variables ?? {}) as Record<string, unknown>);
        case "SetRewardTrackSelection":
          return { data: { setTrackSelection: { error: options.laneError ?? null } } };
        default:
          throw new Error(`Unexpected operation ${op}`);
      }
    };
    const fetcher = jsonFetcher((_url, init) => {
      const body = JSON.parse(String(init?.body)) as
        | Record<string, unknown>
        | Record<string, unknown>[];
      return Array.isArray(body) ? body.map(handle) : handle(body);
    });
    return { fetcher, operations, variables };
  }

  it("discovers a reward campaign with progress read from a live channel's drops tray", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { fetcher, operations, variables } = rewardFetcher();
    const discoveryState = new TwitchDiscoveryState();
    const campaigns = await twitchAdapter(fetcher, undefined, {
      discoveryState,
    }).refreshCampaigns();

    const campaign = campaigns.find((item) => item.id === "night-out");
    expect(campaign).toMatchObject({ sitewide: true, eligibility: "eligible" });
    expect(campaign?.rewards[0]).toMatchObject({ watchedMinutes: 7, requirement: "watch" });
    // The probe channel came from the first category's directory.
    const probe = operations.indexOf("RewardCampaignProgress");
    expect(variables[probe]).toEqual({ channelID: "777" });

    // A minute later nothing about the reward campaign is requested again.
    operations.length = 0;
    vi.setSystemTime(NOW + 60_000);
    await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns();
    expect(operations).not.toContain("RewardCampaignsAvailable");
    expect(operations).not.toContain("RewardCampaignDetails");
    expect(operations).not.toContain("RewardCampaignProgress");
  });

  it("discovers a game's reward campaign and probes that game's directory (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
    const slugs: string[] = [];
    const { fetcher, operations, variables } = rewardFetcher({
      campaigns: [worldPets()],
      listing: () => ({
        data: {
          rewardCampaignsAvailableToUser: [
            {
              id: "world-pets",
              isSitewide: false,
              game: FALLOUT_76,
              unlockRequirements: { minuteWatchedGoal: 60, subsGoal: 0 },
            },
            {
              id: "world-pets-sub",
              isSitewide: false,
              game: FALLOUT_76,
              unlockRequirements: { minuteWatchedGoal: 0, subsGoal: 1 },
            },
          ],
        },
      }),
      directory: (slug) => {
        slugs.push(slug);
        return directory("vault-dweller", "888");
      },
      progress: () => ({
        data: {
          channelDropCampaignsProgress: [
            {
              id: "world-pets",
              rewardGroups: [{ id: "wp1", self: inProgress(25, { currentWindow: null }) }],
            },
          ],
        },
      }),
    });
    const campaigns = await twitchAdapter(fetcher, undefined, {
      discoveryState: new TwitchDiscoveryState(),
    }).refreshCampaigns();

    expect(campaigns.map((item) => item.id)).toContain("world-pets");
    expect(campaigns.map((item) => item.id)).not.toContain("world-pets-sub");
    const campaign = campaigns.find((item) => item.id === "world-pets");
    expect(campaign).toMatchObject({
      gameName: "Fallout 76",
      categories: [{ id: "506246", name: "Fallout 76" }],
      eligibility: "eligible",
    });
    expect(campaign?.rewards[0]).toMatchObject({ watchedMinutes: 25, requirement: "watch" });
    // The listing named the slug, so none is resolved, and the probe channel
    // came from the game's own directory.
    expect(operations).not.toContain("GameSlugs");
    expect(slugs).toEqual(["fallout-76"]);
    expect(variables[operations.indexOf("RewardCampaignProgress")]).toEqual({ channelID: "888" });
  });

  // Fallout 76's directory, top stream first. Only the second one runs World
  // Pets (the top one runs a different Fallout 76 drop), as a live log showed
  // on 2026-12-08: the top stream's drops tray did not list the campaign.
  const FALLOUT_STREAMS = [
    { login: "top-streamer", id: "top-id" },
    { login: "participant", id: "participant-id" },
  ];

  function worldPetsFetcher(
    options: {
      failParticipantTray?: () => boolean;
      streams?: Array<{ login: string; id: string }>;
      participantId?: string;
      // Another campaign due on every sweep, whose categories no tray lists.
      crowded?: boolean;
    } = {},
  ) {
    const streams = options.streams ?? FALLOUT_STREAMS;
    const participantId = options.participantId ?? "participant-id";
    const crowded = {
      ...nightOut([
        watchGroup("cr1", {
          progressCriteria: {
            ...watchGroup("cr1").progressCriteria,
            categories: ["c1", "c2", "c3", "c4"].map((id) => ({ id, displayName: id })),
          },
        }),
      ]),
      id: "crowded",
    };
    return rewardFetcher({
      campaigns: options.crowded ? [worldPets(), crowded] : [worldPets()],
      // Every Fallout stream is live in Fallout 76.
      streamInfo: (variables) => {
        const login = String(variables.channel);
        const stream = streams.find((item) => item.login === login);
        return {
          data: {
            user: stream
              ? {
                  id: stream.id,
                  displayName: login,
                  stream: {
                    id: `${login}-broadcast`,
                    game: { id: FALLOUT_76.id, name: FALLOUT_76.displayName },
                    viewersCount: 100,
                  },
                }
              : null,
          },
        };
      },
      listing: () => ({
        data: {
          rewardCampaignsAvailableToUser: [
            {
              id: "world-pets",
              isSitewide: false,
              game: FALLOUT_76,
              unlockRequirements: { minuteWatchedGoal: 60, subsGoal: 0 },
            },
            ...(options.crowded
              ? [
                  {
                    id: "crowded",
                    isSitewide: true,
                    unlockRequirements: { minuteWatchedGoal: 20, subsGoal: 0 },
                  },
                ]
              : []),
          ],
        },
      }),
      directory: (slug) => ({
        data: {
          game: {
            streams: {
              edges: (slug === FALLOUT_76.slug
                ? streams
                : [{ login: `in-${slug}`, id: `in-${slug}` }]
              ).map(({ login, id }) => ({
                node: {
                  id: `${login}-broadcast`,
                  viewersCount: 100,
                  broadcaster: { id, login, displayName: login },
                },
              })),
            },
          },
        },
      }),
      progress: (channelID) => {
        if (channelID === participantId && options.failParticipantTray?.())
          throw new Error("tray unavailable");
        return {
          data: {
            channelDropCampaignsProgress:
              channelID === participantId
                ? [
                    {
                      id: "world-pets",
                      rewardGroups: [{ id: "wp1", self: inProgress(25, { currentWindow: null }) }],
                    },
                  ]
                : [],
          },
        };
      },
    });
  }

  function falloutCandidate({ login, id }: { login: string; id: string }) {
    return {
      platform: "twitch" as const,
      username: login,
      url: `https://www.twitch.tv/${login}`,
      channelId: id,
      broadcastId: `${login}-broadcast`,
      categoryId: FALLOUT_76.id,
      live: true,
      isAclMatch: false,
    };
  }

  it("reads a game campaign's progress from a channel that runs it, past one that does not (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
    const { fetcher, operations, variables } = worldPetsFetcher();
    const campaigns = await twitchAdapter(fetcher, undefined, {
      discoveryState: new TwitchDiscoveryState(),
    }).refreshCampaigns();

    const campaign = campaigns.find((item) => item.id === "world-pets");
    expect(campaign).toMatchObject({ sitewide: false, eligibility: "eligible" });
    expect(campaign?.rewards[0]).toMatchObject({ requirement: "watch", watchedMinutes: 25 });
    const trays = operations
      .map((op, index) => (op === "RewardCampaignProgress" ? variables[index] : undefined))
      .filter(Boolean);
    expect(trays).toEqual([{ channelID: "top-id" }, { channelID: "participant-id" }]);
  });

  it("selects only a channel whose drops tray lists the game campaign (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
    const { fetcher, operations } = worldPetsFetcher();
    const adapter = twitchAdapter(fetcher, undefined, {
      discoveryState: new TwitchDiscoveryState(),
    });
    const campaign = (await adapter.refreshCampaigns()).find((item) => item.id === "world-pets")!;

    operations.length = 0;
    const selection = await adapter.selectCandidateChannel?.(
      FALLOUT_STREAMS.map(falloutCandidate),
      campaign,
    );
    expect(selection?.channel?.username).toBe("participant");
    // Both trays were read during discovery, so selection asks Twitch nothing,
    // and never asks AvailableDrops, which does not list reward campaigns.
    expect(operations).not.toContain("RewardCampaignProgress");
    expect(operations).not.toContain("DropsHighlightService_AvailableDrops");

    // A watched channel whose tray stops listing the campaign is let go.
    const check = await adapter.checkChannel?.(falloutCandidate(FALLOUT_STREAMS[0]!), { campaign });
    expect(check?.campaignMatches).toBe(false);
  });

  it("finds a participating channel far down the game's directory (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-10T12:00:00Z");
    const streams = Array.from({ length: 10 }, (_, index) => ({
      login: `fallout-${index + 1}`,
      id: `fallout-${index + 1}-id`,
    }));
    const { fetcher, operations, variables } = worldPetsFetcher({
      streams,
      participantId: "fallout-8-id",
      crowded: true,
    });
    const discoveryState = new TwitchDiscoveryState();
    let foundAt: number | undefined;
    for (let minute = 0; minute <= 30 && foundAt === undefined; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      const campaign = (
        await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns()
      ).find((item) => item.id === "world-pets");
      if (campaign?.rewards[0]?.requirement === "watch") foundAt = minute;
    }
    expect(foundAt).toBeDefined();
    expect(foundAt).toBeLessThanOrEqual(30);
    // No Fallout channel's tray is read twice on the way down to the eighth.
    const falloutReads = operations.flatMap((op, index) =>
      op === "RewardCampaignProgress"
      && String((variables[index] as { channelID?: string }).channelID).startsWith("fallout-")
        ? [(variables[index] as { channelID: string }).channelID]
        : [],
    );
    expect(falloutReads).toEqual(streams.slice(0, 8).map((stream) => stream.id));
  });

  it("never settles on a channel that does not run the game campaign over hours of ticks (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-10T12:00:00Z");
    // The participant's tray fails now and then, as a real request can.
    let tick = 0;
    const { fetcher, operations } = worldPetsFetcher({ failParticipantTray: () => tick % 7 === 3 });
    const discoveryState = new TwitchDiscoveryState();
    const chosen = new Set<string>();
    let watched: ReturnType<typeof falloutCandidate> | undefined;
    for (tick = 0; tick < 180; tick += 1) {
      vi.setSystemTime(start + tick * 60_000);
      const adapter = twitchAdapter(fetcher, undefined, { discoveryState });
      // While farming, the watched channel's tray is read on every refresh,
      // and the watch is re-checked, as the scheduler does.
      const session = watched
        ? {
            platform: "twitch" as const,
            status: "watching" as const,
            offlineChecks: 0,
            campaignId: "world-pets",
            channel: watched,
          }
        : undefined;
      const campaign = (await adapter.refreshCampaigns(session)).find(
        (item) => item.id === "world-pets",
      );
      if (!campaign || campaign.eligibility !== "eligible") {
        watched = undefined;
        continue;
      }
      if (watched) {
        const check = await adapter.checkChannel?.(watched, { campaign });
        if (check?.campaignMatches === false) watched = undefined;
      }
      if (!watched) {
        const selection = await adapter.selectCandidateChannel?.(
          FALLOUT_STREAMS.map(falloutCandidate),
          campaign,
        );
        const pick = FALLOUT_STREAMS.find(
          (stream) => stream.login === selection?.channel?.username,
        );
        if (pick) watched = falloutCandidate(pick);
      }
      if (watched) chosen.add(watched.username);
    }
    expect([...chosen]).toEqual(["participant"]);
    // Reads: the watched channel's tray once a refresh while farming, a second
    // try on a refresh whose read failed, and the top stream again once its
    // absence expires (hourly). The re-check of the watch reuses the refresh's
    // read. Nothing else.
    const failedTicks = Array.from({ length: 180 }, (_, index) => index).filter(
      (index) => index % 7 === 3,
    ).length;
    const trayReads = operations.filter((op) => op === "RewardCampaignProgress").length;
    expect(trayReads).toBeLessThanOrEqual(180 + failedTicks + 180 / 60 + 4);
  });

  // One streamer's campaign (#1530), beside a game campaign any participating
  // channel runs. `state` is what Twitch would answer at each moment.
  const STREAMER = { login: "philza", id: "philza-id" };
  function namedChannelTwitch(lanes = false) {
    const state = {
      live: false,
      // The streamer's tray: whether it lists the campaign, and its progress.
      lists: true,
      self: inProgress(0, { currentWindow: null }) as TwitchRewardGroupSelf | null,
    };
    const brainFreeze: TwitchDropsCampaign = {
      ...worldPets(),
      id: "brain-freeze",
      name: "Brain Freeze",
      rewardGroups: [
        watchGroup("bf1", {
          progressCriteria: {
            requirementType: "WATCH",
            requirements: { minutesWatched: 15 },
            repeatableConfig: null,
            channels: [{ id: STREAMER.id, login: "Philza" }],
            categories: [],
          },
          rewards: [{ id: "bf1-reward", name: "Brain Freeze", distributionType: "CODE" }],
        }),
      ],
    };
    if (lanes) {
      const first = brainFreeze.rewardGroups![0]!;
      brainFreeze.rewardGroups = ["bf1", "bf2"].map((id) => ({
        ...first,
        id,
        track: "track",
        lane: id,
      }));
    }
    const twitch = rewardFetcher({
      campaigns: [brainFreeze],
      listing: () => ({
        data: {
          rewardCampaignsAvailableToUser: [
            {
              id: "brain-freeze",
              isSitewide: false,
              game: FALLOUT_76,
              unlockRequirements: { minuteWatchedGoal: 15, subsGoal: 0 },
            },
          ],
        },
      }),
      streamInfo: () => ({
        data: {
          user: {
            id: STREAMER.id,
            displayName: "Philza",
            stream: state.live
              ? {
                  id: "philza-broadcast",
                  game: { id: FALLOUT_76.id, name: FALLOUT_76.displayName },
                  viewersCount: 100,
                }
              : null,
          },
        },
      }),
      progress: () => ({
        data: {
          channelDropCampaignsProgress: state.lists
            ? [
                {
                  id: "brain-freeze",
                  rewardGroups: brainFreeze.rewardGroups!.map(({ id }) => ({
                    id,
                    self: state.self,
                  })),
                },
              ]
            : [],
        },
      }),
    });
    const discoveryState = new TwitchDiscoveryState();
    // One refresh and, when the campaign can be farmed, one channel selection.
    const tick = async (at: number) => {
      vi.setSystemTime(at);
      const adapter = twitchAdapter(twitch.fetcher, undefined, { discoveryState });
      const campaign = (await adapter.refreshCampaigns()).find(({ id }) => id === "brain-freeze")!;
      const farmable = evaluateCampaignFarming(campaign, settings(), { now: at }).farmable;
      const candidates = await adapter.listCandidateChannels(campaign);
      const selection = farmable
        ? await adapter.selectCandidateChannel?.(candidates, campaign)
        : undefined;
      return { campaign, farmable, candidates, picked: selection?.channel?.username };
    };
    const trayReads = () =>
      twitch.operations.filter((op) => op === "RewardCampaignProgress").length;
    return { ...twitch, state, tick, trayReads };
  }
  const NAMED_START = Date.parse("2026-12-10T12:00:00Z");

  it("farms a campaign on the channel Twitch names once it is live (#1530)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick, trayReads, operations } = namedChannelTwitch();
    // Offline for hours: it waits, and neither the game's directory nor any
    // drops tray is read for it.
    for (let minute = 0; minute < 180; minute += 1) {
      const offline = await tick(NAMED_START + minute * 60_000);
      expect(offline).toMatchObject({ farmable: true, picked: undefined });
      expect(offline.candidates.map(({ username }) => username)).toEqual(["philza"]);
    }
    expect(trayReads()).toBe(0);
    expect(operations).not.toContain("DirectoryPage_Game");

    // Live: picked within minutes, as nothing said it does not take part.
    state.live = true;
    let picked: string | undefined;
    let minute = 180;
    for (; minute < 185 && !picked; minute += 1)
      picked = (await tick(NAMED_START + minute * 60_000)).picked;
    expect(picked).toBe("philza");
    expect(trayReads()).toBe(1);
  });

  it("discovers the lane picker on a live named channel before selection", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick, trayReads } = namedChannelTwitch(true);
    await tick(NAMED_START);
    expect(trayReads()).toBe(0);
    state.live = true;
    const { campaign, picked } = await tick(NAMED_START + 4 * 60_000);
    expect(campaign.laneChoices?.[0]?.lanes).toHaveLength(2);
    expect(picked).toBeUndefined();
    expect(trayReads()).toBe(1);
  });

  it("does not watch an already claimable group on its named channel", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick } = namedChannelTwitch();
    state.live = true;
    state.self = inProgress(15, { status: "CLAIMABLE" });
    expect((await tick(NAMED_START)).picked).toBeUndefined();
  });

  it("requires progress from the latest named channel tray even on a cache hit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick, trayReads } = namedChannelTwitch();
    state.live = true;
    expect((await tick(NAMED_START)).picked).toBe("philza");
    state.self = null;
    for (const minute of [6, 7])
      expect((await tick(NAMED_START + minute * 60_000)).picked).toBeUndefined();
    expect(trayReads()).toBe(2);
  });

  it("never watches a finished campaign on its named channel (#1530)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick, trayReads } = namedChannelTwitch();
    state.live = true;
    state.self = inProgress(15, { status: "CLAIMED", grantCount: 1 });
    // Its progress is unread at first, so it is looked at, but not picked.
    expect(await tick(NAMED_START)).toMatchObject({ farmable: true, picked: undefined });
    // Then it is known to be finished, however old that reading gets.
    for (let minute = 1; minute < 240; minute += 1) {
      const { campaign, picked } = await tick(NAMED_START + minute * 60_000);
      expect(campaign.status).toBe("completed");
      expect(picked).toBeUndefined();
    }
    expect(trayReads()).toBe(1);
  });

  it.each([
    ["does not list the campaign", { lists: false }],
    ["lists it without progress", { self: null }],
  ])("keeps asking a named channel whose tray %s, within bounds (#1530)", async (_name, patch) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, tick, trayReads } = namedChannelTwitch();
    Object.assign(state, { live: true }, patch);
    for (let minute = 0; minute < 170; minute += 1)
      expect((await tick(NAMED_START + minute * 60_000)).picked).toBeUndefined();
    // One read every five minutes.
    expect(trayReads()).toBeLessThanOrEqual(34);
    // It is picked soon after the tray does answer, not at the next full hour.
    Object.assign(state, { lists: true, self: inProgress(3, { currentWindow: null }) });
    let picked: string | undefined;
    for (let minute = 170; minute < 176 && !picked; minute += 1)
      picked = (await tick(NAMED_START + minute * 60_000)).picked;
    expect(picked).toBe("philza");
  });

  it("claims a game campaign's group with the tray's success statuses (#1073)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
    const { fetcher } = worldPetsFetcher();
    const discoveryState = new TwitchDiscoveryState();
    const campaign = (
      await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns()
    ).find((item) => item.id === "world-pets")!;
    const claim = rewardFetcher({ claimStatus: "LIMITED" });
    await expect(
      twitchAdapter(claim.fetcher, undefined, { discoveryState }).claimReward(
        campaign,
        campaign.rewards[0]!,
      ),
    ).resolves.toBe(true);
  });

  it("reads the farmed campaign's progress from the watched channel on every refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { fetcher, operations, variables } = rewardFetcher({
      progress: (channelID) =>
        channelID === "watched-id"
          ? {
              data: {
                channelDropCampaignsProgress: [
                  { id: "night-out", rewardGroups: [{ id: "g1", self: inProgress(12) }] },
                ],
              },
            }
          : undefined,
    });
    const discoveryState = new TwitchDiscoveryState();
    const session = {
      platform: "twitch" as const,
      status: "watching" as const,
      offlineChecks: 0,
      campaignId: "night-out",
      channel: {
        platform: "twitch" as const,
        username: "watched",
        url: "https://www.twitch.tv/watched",
        channelId: "watched-id",
      },
    };
    const first = await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns(
      session,
    );
    expect(first.find((item) => item.id === "night-out")?.rewards[0]?.watchedMinutes).toBe(12);
    const progressReads = () =>
      operations.flatMap((op, index) =>
        op === "RewardCampaignProgress" ? [variables[index]] : [],
      );
    // The watched channel answered, so no probe channel was needed.
    expect(progressReads()).toEqual([{ channelID: "watched-id" }]);

    // Still read fresh a minute later, while the other caches hold.
    vi.setSystemTime(NOW + 60_000);
    await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns(session);
    expect(progressReads()).toEqual([{ channelID: "watched-id" }, { channelID: "watched-id" }]);
  });

  it("marks the farmed campaign when no drops tray listed it in the refresh (#1448)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    let answers = true;
    const { fetcher } = rewardFetcher({
      progress: () => {
        if (!answers) throw new Error("The tray could not be read");
        return undefined;
      },
    });
    const adapter = twitchAdapter(fetcher, undefined, {
      discoveryState: new TwitchDiscoveryState(),
    });
    const session = {
      platform: "twitch" as const,
      status: "watching" as const,
      offlineChecks: 0,
      campaignId: "night-out",
      channel: {
        platform: "twitch" as const,
        username: "watched",
        url: "https://www.twitch.tv/watched",
        channelId: "watched-id",
      },
    };
    const read = async () => {
      const campaign = (await adapter.refreshCampaigns(session)).find(
        (item) => item.id === "night-out",
      );
      return [campaign?.rewards[0]?.watchedMinutes, campaign?.progressUnread];
    };
    expect(await read()).toEqual([7, undefined]);
    // The last minutes stand in, which says nothing about the watch.
    answers = false;
    vi.setSystemTime(NOW + 60_000);
    expect(await read()).toEqual([7, true]);
    answers = true;
    vi.setSystemTime(NOW + 120_000);
    expect(await read()).toEqual([7, undefined]);
  });

  it("claims a reward group with the tray's success statuses", async () => {
    const campaign = parse(nightOut(), { g1: inProgress(20, { status: "CLAIMABLE" }) });
    const reward = campaign.rewards[0]!;
    for (const claimStatus of ["LIMITED", null]) {
      const { fetcher, variables, operations } = rewardFetcher({ claimStatus });
      await expect(twitchAdapter(fetcher).claimReward(campaign, reward)).resolves.toBe(true);
      expect(variables[operations.indexOf("DropsPage_ClaimDropRewards")]).toEqual({
        input: { dropInstanceID: `${USER}#night-out#g1` },
      });
    }
    const { fetcher } = rewardFetcher({ claimStatus: "NOT_ELIGIBLE" });
    await expect(twitchAdapter(fetcher).claimReward(campaign, reward)).rejects.toThrow(
      /status=NOT_ELIGIBLE/,
    );
  });

  it("equips a lane the campaign offers and reports Twitch's refusal", async () => {
    const campaign = parse(
      nightOut([
        watchGroup("haunter", { track: "pokemon#t", lane: "gastly" }),
        watchGroup("ivysaur", { track: "pokemon#t", lane: "bulbasaur" }),
      ]),
      { haunter: inProgress(0), ivysaur: inProgress(0) },
    );
    const { fetcher, operations, variables } = rewardFetcher();
    await twitchAdapter(fetcher).selectRewardLane(campaign, "pokemon#t", "gastly");
    expect(variables[operations.indexOf("SetRewardTrackSelection")]).toEqual({
      input: { track: "pokemon#t", lane: "gastly" },
    });

    await expect(
      twitchAdapter(rewardFetcher().fetcher).selectRewardLane(campaign, "pokemon#t", "other"),
    ).rejects.toThrow(/no lane other/);
    await expect(
      twitchAdapter(rewardFetcher({ laneError: "NOT_OWNED" }).fetcher).selectRewardLane(
        campaign,
        "pokemon#t",
        "gastly",
      ),
    ).rejects.toThrow(/NOT_OWNED/);
  });

  it("probes a campaign no drops tray lists once per freshness window, not every tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fetcher, operations } = rewardFetcher({
      progress: () => ({ data: { channelDropCampaignsProgress: [] } }),
    });
    const discoveryState = new TwitchDiscoveryState();
    for (let minute = 0; minute < 10; minute += 1) {
      vi.setSystemTime(NOW + minute * 60_000);
      const campaigns = await twitchAdapter(fetcher, undefined, {
        discoveryState,
      }).refreshCampaigns();
      expect(campaigns.find((item) => item.id === "night-out")?.rewards[0]?.requirement).toBe(
        "action",
      );
    }
    const count = (op: string) => operations.filter((item) => item === op).length;
    // Minutes 0, 3, 6 and 9, two categories each.
    expect(count("RewardCampaignProgress")).toBe(8);
    expect(count("GameSlugs")).toBeLessThanOrEqual(2);
  });

  it("counts a campaign the tray lists as answered even where a group has no progress", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { fetcher, operations } = rewardFetcher({
      progress: () => ({
        data: {
          channelDropCampaignsProgress: [
            { id: "night-out", rewardGroups: [{ id: "g1", self: null }] },
          ],
        },
      }),
    });
    const discoveryState = new TwitchDiscoveryState();
    await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns();
    vi.setSystemTime(NOW + 60_000);
    await twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns();
    expect(operations.filter((op) => op === "RewardCampaignProgress")).toHaveLength(1);
  });

  it("retries a failing listing once per window and keeps the drop refresh working", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fetcher, operations } = rewardFetcher({
      listing: () => {
        throw new Error("listing exploded");
      },
    });
    const discoveryState = new TwitchDiscoveryState();
    for (let minute = 0; minute < 10; minute += 1) {
      vi.setSystemTime(NOW + minute * 60_000);
      await expect(
        twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns(),
      ).resolves.toEqual([]);
    }
    expect(operations.filter((op) => op === "RewardCampaignsAvailable")).toHaveLength(2);
  });

  it("stops farming on progress no tray has repeated for several windows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let listed = true;
    const { fetcher } = rewardFetcher({
      progress: () => (listed ? undefined : { data: { channelDropCampaignsProgress: [] } }),
    });
    const discoveryState = new TwitchDiscoveryState();
    const requirementAt = async (minute: number) => {
      vi.setSystemTime(NOW + minute * 60_000);
      const campaigns = await twitchAdapter(fetcher, undefined, {
        discoveryState,
      }).refreshCampaigns();
      return campaigns.find((item) => item.id === "night-out")?.rewards[0]?.requirement;
    };
    expect(await requirementAt(0)).toBe("watch");
    listed = false;
    // The last report stands in for a while, then counts as unknown.
    expect(await requirementAt(5)).toBe("watch");
    expect(await requirementAt(10)).toBe("action");
  });

  function laneCampaign(): TwitchDropsCampaign {
    return nightOut([
      watchGroup("haunter", { track: "pokemon#t", lane: "gastly" }),
      watchGroup("ivysaur", { track: "pokemon#t", lane: "bulbasaur" }),
    ]);
  }

  const laneProgress = () => ({
    data: {
      channelDropCampaignsProgress: [
        {
          id: "night-out",
          rewardGroups: [
            { id: "haunter", self: inProgress(0) },
            { id: "ivysaur", self: inProgress(0) },
          ],
        },
      ],
    },
  });

  const equippedOf = (campaigns: DropCampaign[]) =>
    campaigns
      .find((item) => item.id === "night-out")
      ?.laneChoices?.[0]?.lanes.find((lane) => lane.equipped)?.lane;

  it("never lets a lane read in flight undo a lane the user just picked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    let equipped = "gastly";
    let releaseRead: (() => void) | undefined;
    const { fetcher } = rewardFetcher({
      campaigns: [laneCampaign()],
      progress: laneProgress,
      trackSelections: () => {
        const answer = {
          data: { trackSelections: [{ id: "pokemon#t", track: "pokemon#t", lane: equipped }] },
        };
        // The first read stalls until the pick has gone through.
        if (!releaseRead) return new Promise((resolve) => (releaseRead = () => resolve(answer)));
        return answer;
      },
    });
    const discoveryState = new TwitchDiscoveryState();
    const adapter = () => twitchAdapter(fetcher, undefined, { discoveryState });
    const stalled = adapter().refreshCampaigns();
    await vi.waitFor(() => expect(releaseRead).toBeDefined());
    const picked = parse(
      laneCampaign(),
      { haunter: inProgress(0), ivysaur: inProgress(0) },
      {
        "pokemon#t": "gastly",
      },
    );
    equipped = "bulbasaur";
    await adapter().selectRewardLane(picked, "pokemon#t", "bulbasaur");
    releaseRead!();
    // The stalled refresh answers with what it read; it must not be kept.
    expect(equippedOf(await stalled)).toBe("gastly");
    expect(equippedOf(await adapter().refreshCampaigns())).toBe("bulbasaur");
  });

  it("retries a failed lane read soon and keeps the last lanes meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let failing = false;
    let reads = 0;
    const { fetcher } = rewardFetcher({
      campaigns: [laneCampaign()],
      progress: laneProgress,
      trackSelections: () => {
        reads += 1;
        if (failing) throw new Error("lanes exploded");
        return {
          data: { trackSelections: [{ id: "pokemon#t", track: "pokemon#t", lane: "gastly" }] },
        };
      },
    });
    const discoveryState = new TwitchDiscoveryState();
    const refreshAt = async (ms: number) => {
      vi.setSystemTime(NOW + ms);
      return twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns();
    };
    expect(equippedOf(await refreshAt(0))).toBe("gastly");
    failing = true;
    // Due again after the listing window: the read fails, the lanes stand.
    expect(equippedOf(await refreshAt(5 * 60_000 + 1))).toBe("gastly");
    expect(reads).toBe(2);
    // Tried again within a minute, not after another five.
    failing = false;
    await refreshAt(5 * 60_000 + 40_000);
    expect(reads).toBe(3);
  });

  it("shares the probe limit, so a campaign with many categories cannot starve another", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const crowded = {
      ...nightOut([
        watchGroup("a1", {
          progressCriteria: {
            ...watchGroup("a1").progressCriteria,
            categories: ["c1", "c2", "c3", "c4", "c5"].map((id) => ({ id, displayName: id })),
          },
        }),
      ]),
      id: "crowded",
    };
    const quiet = {
      ...nightOut([
        watchGroup("b1", {
          progressCriteria: {
            ...watchGroup("b1").progressCriteria,
            categories: [{ id: "c9", displayName: "c9" }],
          },
        }),
      ]),
      id: "quiet",
    };
    const { fetcher } = rewardFetcher({
      campaigns: [crowded, quiet],
      directory: (slug) => directory(`streamer-${slug}`, `channel-${slug}`),
      // Only the quiet campaign's channel lists anything.
      progress: (channelID) => ({
        data: {
          channelDropCampaignsProgress:
            channelID === "channel-c9"
              ? [{ id: "quiet", rewardGroups: [{ id: "b1", self: inProgress(3) }] }]
              : [],
        },
      }),
    });
    const discoveryState = new TwitchDiscoveryState();
    const quietReward = async (minute: number) => {
      vi.setSystemTime(NOW + minute * 60_000);
      const campaigns = await twitchAdapter(fetcher, undefined, {
        discoveryState,
      }).refreshCampaigns();
      return campaigns.find((item) => item.id === "quiet")?.rewards[0];
    };
    // Each due campaign gets half of the four probes, so the quiet one is read
    // on the first refresh although the crowded one is listed first.
    expect(await quietReward(0)).toMatchObject({ requirement: "watch", watchedMinutes: 3 });
  });

  it("keeps a read in flight for the old account out of the new account's cache", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const discoveryState = new TwitchDiscoveryState();
    let releaseProgress: (() => void) | undefined;
    const { fetcher } = rewardFetcher({
      progress: () =>
        new Promise((resolve) => {
          releaseProgress = () =>
            resolve({
              data: {
                channelDropCampaignsProgress: [
                  { id: "night-out", rewardGroups: [{ id: "g1", self: inProgress(7) }] },
                ],
              },
            });
        }),
    });
    const refresh = twitchAdapter(fetcher, undefined, { discoveryState }).refreshCampaigns();
    await vi.waitFor(() => expect(releaseProgress).toBeDefined());
    discoveryState.setAuthenticatedUser("someone-else");
    releaseProgress!();
    await refresh;
    expect(discoveryState.rewardCampaigns.knownProgress(["g1"]).size).toBe(0);
    expect(discoveryState.rewardCampaigns.freshListing()).toBeUndefined();
  });

  it("keeps requests bounded over hours of refreshes while the tray and lanes keep failing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fetcher, operations } = rewardFetcher({
      campaigns: [laneCampaign()],
      progress: () => {
        throw new Error("tray exploded");
      },
      trackSelections: () => {
        throw new Error("lanes exploded");
      },
    });
    const discoveryState = new TwitchDiscoveryState();
    const hours = 3;
    for (let minute = 0; minute < hours * 60; minute += 1) {
      vi.setSystemTime(NOW + minute * 60_000);
      const campaigns = await twitchAdapter(fetcher, undefined, {
        discoveryState,
      }).refreshCampaigns();
      // Never farmed: no lane is known to be equipped and no progress is known.
      expect(
        campaigns
          .find((item) => item.id === "night-out")
          ?.rewards.every((reward) => reward.requirement === "action"),
      ).toBe(true);
    }
    const count = (op: string) => operations.filter((item) => item === op).length;
    // One probe round (two categories) per progress window, and one listing
    // and one structure read per their windows.
    expect(count("RewardCampaignProgress")).toBeLessThanOrEqual((hours * 60 * 2) / 3 + 2);
    expect(count("RewardCampaignsAvailable")).toBeLessThanOrEqual((hours * 60) / 5 + 1);
    expect(count("RewardCampaignDetails")).toBeLessThanOrEqual((hours * 60) / 10 + 1);
    // Backed off from 30 seconds up to the listing window.
    expect(count("RewardTrackSelections")).toBeLessThanOrEqual((hours * 60) / 5 + 6);
    expect(count("GameSlugs")).toBeLessThanOrEqual(2);
  });
});

describe("twitch reward campaign ranking (#1118)", () => {
  // A drop campaign that ends a day before the reward campaign, standing in for
  // the 55 campaigns that kept GTA VI's daily badge from ever being watched.
  const sooner: DropCampaign = {
    id: "sooner",
    platform: "twitch",
    name: "Badge drop",
    status: "active",
    endsAt: "2026-11-22T22:59:59.999Z",
    rewards: [],
  };

  it("watches a daily group while its window is open, and gives way once today's grant is in", () => {
    const open = parse(nightOut(), { g1: inProgress(0, { grantCount: 1, currentWindow: null }) });
    expect(rankCampaigns([sooner, open], settings(), NOW).map(({ id }) => id)).toEqual([
      "night-out",
      "sooner",
    ]);

    const granted = parse(nightOut(), {
      g1: inProgress(0, { grantCount: 2, nextEligibleAt: "2026-11-01T00:00:00Z" }),
    });
    expect(rankCampaigns([granted, sooner], settings(), NOW).map(({ id }) => id)).toEqual([
      "sooner",
      "night-out",
    ]);
    expect(
      rankCampaigns([sooner, granted], settings(), Date.parse("2026-11-01T00:00:01Z")).map(
        ({ id }) => id,
      ),
    ).toEqual(["night-out", "sooner"]);
  });
});
