import type {
  CategorySelection,
  ChannelPointsBalances,
  DropCampaign,
  EngineSettings,
  ExtensionSettings,
  Platform,
  PlatformAuthHealth,
  RewardFilter,
  WatchSession,
  WatchlistStatusPoll,
} from "@lurkloot/shared/models";
import {
  channelPointsBalanceView,
  type ChannelPointsBalanceView,
} from "@lurkloot/shared/channelPointsBalances";
import { signedInAccountOnly } from "@lurkloot/shared/platformState";
import { channelPointsOff, freshWatchlistStatus } from "@lurkloot/shared/watchlistStatus";
import type { WatchStreakRow } from "@lurkloot/shared/watchStreaks";
import type { WatchStreakRowView } from "./types";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import {
  NO_CATEGORY_ID,
  categoryListIndex,
  favouriteCategoryIndex,
  isCampaignCategoryBlocked,
  isUncategorizedCampaign,
  twitchCategoryDropsUrl,
} from "@lurkloot/shared/categories";
import {
  applySubscriptionMarks,
  campaignHasSubscriptionRewards,
  campaignHasWatchRewards,
  canMarkSubscription,
  isRewardObtained,
  isWatchReward,
  rewardBadgeBenefit,
  rewardRequirementType,
  rewardFeasibility,
  rewardRequiresSubscription,
} from "@lurkloot/shared/rewards";
import {
  canRemoveFromCompleted,
  isCampaignExpired,
  isCampaignOver,
  isCampaignFinished,
  isCampaignFinishedForDisplay,
} from "@lurkloot/shared/campaignFilters";
import {
  campaignFarmingBlockers,
  farmingRewardFilter,
  OUTSIDE_ACTION_REJECTION_CODES,
  rewardsInFarmingScope,
} from "@lurkloot/shared/campaignFarming";
export {
  campaignFilterCategories,
  campaignSection,
  campaignsWithHistory,
} from "@lurkloot/shared/campaignFilters";
import { CAMPAIGN_TINTS, GAME_ACCENTS, NO_CATEGORY_ACCENT, REWARD_TINTS } from "./constants";
import { initials } from "./format";
import type {
  CampaignLifecycleState,
  CampaignStats,
  CampaignTimeline,
  CampaignView,
  ChannelLink,
  FarmingChannelView,
  GameItem,
  RewardView,
  StreamerItem,
  TFunction,
} from "./types";

const KICK_ASSET_BASE = "https://ext.kick.com";

function kickRewardImageUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  return `${KICK_ASSET_BASE}/${value.replace(/^\/+/, "")}`;
}

// The popup renders exactly what the scheduler ranks: same function, same
// settings, so the rank on a card is the position the engine acts on.
export {
  rankCampaigns,
  pinCampaignAt,
  unpinCampaign,
  platformPins,
  replacePlatformPins,
  type CampaignRankTier,
  type RankRule,
} from "@lurkloot/shared/ranking";
import {
  campaignRankTier,
  type RankRule,
  rankRules,
  rewardOrderKind,
} from "@lurkloot/shared/ranking";

// What placed each Queue campaign above the ones below it there (rankRules),
// from the list in rankCampaigns' order, judged at the same instant. Only the
// Queue's campaigns count: a card's reason compares it with the cards below it.
export function queueRankRules(
  ranked: DropCampaign[],
  settings: EngineSettings,
  now: number,
): Map<string, RankRule> {
  return rankRules(
    ranked.filter((campaign) => campaignSection(campaign, settings) === "queue"),
    settings,
    now,
  );
}
import { campaignRewardKinds, rewardMatchesTypes } from "@lurkloot/shared/rewardFilter";
import { campaignCompletedAt, campaignSection } from "@lurkloot/shared/campaignFilters";

export function gameItemsFromCampaigns(campaigns: DropCampaign[], t: TFunction): GameItem[] {
  const discovered = new Map<string, GameItem>();
  campaigns.forEach((campaign, index) => {
    // A campaign that spans several categories offers each real one, never
    // its brand: only a real category can be selected, starred or blocked.
    if (campaign.categories?.length) {
      for (const category of campaign.categories) {
        const id = category.id.trim().toLowerCase();
        if (!discovered.has(id))
          discovered.set(id, {
            id,
            name: category.name,
            short: initials(category.name),
            accent: GAME_ACCENTS[index % GAME_ACCENTS.length],
          });
      }
      return;
    }
    const id = gameId(campaign);
    const existing = discovered.get(id);
    if (existing) {
      if (id !== NO_CATEGORY_ID && !existing.imageUrl && campaign.gameImageUrl) {
        discovered.set(id, { ...existing, imageUrl: campaign.gameImageUrl });
      }
      return;
    }
    discovered.set(
      id,
      id === NO_CATEGORY_ID
        ? { id, name: t("noCategory"), short: "–", accent: NO_CATEGORY_ACCENT }
        : {
            id,
            name: campaign.gameName ?? campaign.brand ?? t("unknownGame"),
            short: initials(campaign.gameName ?? campaign.brand ?? campaign.name),
            accent: GAME_ACCENTS[index % GAME_ACCENTS.length],
            imageUrl: campaign.gameImageUrl,
          },
    );
  });
  return [...discovered.values()].sort((left, right) => left.name.localeCompare(right.name));
}

// The campaign's category as the settings lists store it: the platform id with
// the display name beside it, so a game starred or blocked from a campaign row
// renders in Games even once no campaign of it is running. Uncategorized
// campaigns have nothing to star or block.
function campaignCategory(campaign: DropCampaign): CategorySelection | undefined {
  // A campaign that spans several categories has no one game to star or block.
  if (isUncategorizedCampaign(campaign) || campaign.categories) return undefined;
  const name = campaign.gameName ?? campaign.categoryId ?? campaign.name;
  return {
    id: campaign.categoryId ?? name,
    name,
    ...(campaign.gameImageUrl ? { imageUrl: campaign.gameImageUrl } : {}),
  };
}

function gameId(campaign: DropCampaign): string {
  if (isUncategorizedCampaign(campaign)) return NO_CATEGORY_ID;
  return (campaign.categoryId ?? campaign.gameName ?? campaign.brand ?? campaign.name)
    .trim()
    .toLowerCase();
}

export function fallbackGame(
  campaign: DropCampaign | CampaignView,
  index: number,
  t: TFunction,
): GameItem {
  const id = "gameId" in campaign ? campaign.gameId : gameId(campaign);
  const name =
    "title" in campaign
      ? (campaign.brand ?? t("dropsCampaign"))
      : (campaign.gameName ?? campaign.brand ?? t("dropsCampaign"));
  const short =
    "thumbnail" in campaign
      ? campaign.thumbnail
      : initials(campaign.gameName ?? campaign.brand ?? campaign.name);
  return { id, name, short, accent: GAME_ACCENTS[Math.max(0, index) % GAME_ACCENTS.length] };
}

// The rewards a campaign's numbers count: all but the skipped ones, unless one
// is farmed all the same. Once every reward is skipped they all count again, as
// the card then says why it is not farmed.
function countedRewards(campaign: CampaignView): RewardView[] {
  const counted = campaign.rewards.filter((reward) => !reward.skipped || reward.skippedButNeeded);
  return counted.length > 0 ? counted : campaign.rewards;
}

export function campaignStats(campaign: CampaignView): CampaignStats {
  const rewards = countedRewards(campaign);
  const watchRewards = rewards.filter(isWatchReward);
  const requirementKinds = new Set(rewards.map(rewardRequirementType));
  const kind =
    requirementKinds.size > 1 ? "mixed" : (requirementKinds.values().next().value ?? "watch");
  const totalRequired = watchRewards.reduce((sum, reward) => sum + reward.requiredMinutes, 0);
  const totalFarmed = watchRewards.reduce(
    (sum, reward) => sum + (reward.requiredMinutes * (reward.progress ?? 0)) / 100,
    0,
  );
  const remaining = Math.max(totalRequired - totalFarmed, 0);
  const progress = totalRequired ? Math.min(100, (totalFarmed / totalRequired) * 100) : undefined;
  const completed = rewards.filter(rewardComplete).length;
  const nextIncompleteReward = rewards.find((reward) => !rewardComplete(reward));
  const nextReward = nextIncompleteReward ?? rewards.at(-1);
  const nextRewardRemaining =
    nextIncompleteReward?.requirement === "watch"
      ? Math.max(
          nextIncompleteReward.requiredMinutes * (1 - (nextIncompleteReward.progress ?? 0) / 100),
          0,
        )
      : undefined;
  const complete = rewards.length > 0 && rewards.every((reward) => reward.obtained);
  return {
    kind,
    totalRequired,
    totalFarmed,
    remaining,
    progress,
    completed,
    totalRewards: rewards.length,
    nextReward,
    nextRewardRemaining,
    complete,
  };
}

/** The campaign's watch rewards laid out on one timeline of watched minutes.
 * Watch rewards count up together from the same viewing, so a reward sits at
 * its own required minutes; one gated on others (a Twitch precondition) starts
 * counting only once the last of them is claimable, so it sits after them. The
 * fill comes from the same timeline, so a reward that is done never sits ahead
 * of it. Undefined when nothing in the campaign is earned by watching. */
export function campaignTimeline(campaign: CampaignView): CampaignTimeline | undefined {
  const watchRewards = countedRewards(campaign).filter(isWatchReward);
  if (watchRewards.length === 0) return undefined;
  // Every watch reward, so one counted still sits after a skipped one it waits on.
  const byId = new Map(campaign.rewards.filter(isWatchReward).map((reward) => [reward.id, reward]));
  const starts = new Map<string, number>();
  const claimAt = (reward: RewardView, seen: Set<string>): number =>
    start(reward, seen) + Math.max(0, reward.requiredMinutes);
  function start(reward: RewardView, seen: Set<string>): number {
    const known = starts.get(reward.id);
    if (known !== undefined) return known;
    // A cycle in the data would recurse forever; treat the repeat as free.
    if (seen.has(reward.id)) return 0;
    seen.add(reward.id);
    const value = Math.max(
      0,
      ...(reward.preconditionIds ?? []).flatMap((id) => {
        const precondition = byId.get(id);
        return precondition ? [claimAt(precondition, seen)] : [];
      }),
    );
    starts.set(reward.id, value);
    return value;
  }
  const at = watchRewards.map((reward) => claimAt(reward, new Set()));
  const totalMinutes = Math.max(...at);
  if (totalMinutes <= 0) return undefined;
  // How far the viewing has got: the furthest point any reward has reached. A
  // done reward counts its whole span even when its watched minutes read 0
  // after the claim; one that has not started yet says nothing. `starts` holds
  // the rewards above and every one they wait on, skipped ones included.
  const position = Math.min(
    totalMinutes,
    Math.max(
      0,
      ...[...starts].map(([id, startsAt]) => {
        const reward = byId.get(id)!;
        if (rewardComplete(reward)) return startsAt + Math.max(0, reward.requiredMinutes);
        const watched = (reward.requiredMinutes * (reward.progress ?? 0)) / 100;
        return watched > 0 ? startsAt + watched : 0;
      }),
    ),
  );
  return {
    progress: position / totalMinutes,
    totalMinutes,
    remainingMinutes: totalMinutes - position,
    markers: watchRewards.map((reward, index) => ({
      id: reward.id,
      name: reward.name,
      at: at[index]! / totalMinutes,
      reached: rewardComplete(reward) || position >= at[index]!,
    })),
  };
}

function indexOrUndefined(index: number): number | undefined {
  return index === -1 ? undefined : index;
}

function rewardComplete(reward: RewardView): boolean {
  return reward.obtained || (reward.progress ?? 0) >= 100;
}

const PLATFORM_HOSTS: Record<Platform, string> = { twitch: "twitch.tv", kick: "kick.com" };

// The site a campaign's page is on, when that is not the campaign's own
// platform. Twitch campaigns can point at a publisher's site, and the card
// says so instead of sending the user there unannounced.
function offPlatformHost(campaign: DropCampaign): string | undefined {
  if (!campaign.url) return undefined;
  let hostname: string;
  try {
    hostname = new URL(campaign.url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const platformHost = PLATFORM_HOSTS[campaign.platform];
  if (hostname === platformHost || hostname.endsWith(`.${platformHost}`)) return undefined;
  return hostname.replace(/^www\./, "");
}

// A short string's FNV-1a hash: stable across runs and spread evenly enough
// to pick from a handful of colours.
function stringHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The gradient behind a campaign's thumbnail when it has no image. It follows
 * what the thumbnail shows (the game, else the brand or name), never the
 * campaign's place in a list: pinning or reordering one campaign leaves every
 * other card's colours, and so its view, as they were, and a game's campaigns
 * share one colour. */
export function campaignTint(campaign: DropCampaign): string {
  const key = (campaign.gameName ?? campaign.brand ?? campaign.name).trim().toLowerCase();
  return CAMPAIGN_TINTS[stringHash(key) % CAMPAIGN_TINTS.length]!;
}

export function campaignViewFromCampaign(
  source: DropCampaign,
  session: WatchSession,
  excluded: boolean,
  feasibility?: {
    skipUnfinishableRewards: boolean;
    deadlineSafetyMarginMinutes: number;
    now?: number;
    settings?: ExtensionSettings;
    // What placed each Queue campaign (rankRules), by id.
    rankRules?: ReadonlyMap<string, RankRule>;
    // Until when each campaign is set aside (campaignsSetAside), by id.
    setAside?: ReadonlyMap<string, string>;
  },
): CampaignView {
  const settings = feasibility?.settings;
  // The engine applies the same marks on its next check; applying them here too
  // shows a toggle at once.
  const campaign = settings
    ? applySubscriptionMarks(source, settings.platform[source.platform].subscribedRewardMarks ?? [])
    : source;
  const now = feasibility?.now ?? Date.now();
  const farmingBlockers = feasibility?.settings
    ? campaignFarmingBlockers(campaign, feasibility.settings, { now: feasibility.now })
    : [];
  // The same filter campaignFarmingBlockers judged it by, so a skip names the
  // kinds that skipped it.
  const rewardFilter = settings ? farmingRewardFilter(campaign, settings) : undefined;
  const farmed = new Set(
    rewardFilter ? rewardsInFarmingScope(campaign, rewardFilter).map(({ id }) => id) : [],
  );
  return {
    id: campaign.id,
    gameId: gameId(campaign),
    ...(campaign.brand ? { brand: campaign.brand } : {}),
    title: campaign.name,
    status: campaign.status,
    lifecycle: campaignLifecycleState(campaign, settings),
    pinned: settings
      ? settings.platform[campaign.platform].campaignPins.includes(campaign.id)
      : false,
    pinIndex: settings
      ? indexOrUndefined(settings.platform[campaign.platform].campaignPins.indexOf(campaign.id))
      : undefined,
    category: campaignCategory(campaign),
    rewardFilter,
    favouriteIndex: settings
      ? indexOrUndefined(favouriteCategoryIndex(campaign, settings.platform[campaign.platform]))
      : undefined,
    categoryBlocked: settings
      ? isCampaignCategoryBlocked(campaign, settings.platform[campaign.platform])
      : false,
    // Starred, whether or not a block currently stops the star from ranking.
    favourited: settings
      ? categoryListIndex(campaign, settings.platform[campaign.platform].favouriteCategories) !== -1
      : false,
    rankTier: settings ? campaignRankTier(campaign, settings) : "strategy",
    rewardKinds: campaignRewardKinds(campaign, settings),
    rewardOrderKind: settings ? rewardOrderKind(campaign, settings, now) : undefined,
    rankRule: feasibility?.rankRules?.get(campaign.id),
    setAsideUntil: feasibility?.setAside?.get(campaign.id),
    section: settings ? campaignSection(campaign, settings) : "queue",
    completedAt: settings ? campaignCompletedAt(campaign, settings) : undefined,
    canRemove: settings ? canRemoveFromCompleted(campaign, settings) : isCampaignOver(campaign),
    linked: campaign.accountLinked !== false,
    linkUrl: campaign.accountLinkUrl || undefined,
    pageUrl: campaign.url || undefined,
    pageHost: offPlatformHost(campaign),
    categoryDropsUrl:
      campaign.platform === "twitch" && campaign.slug
        ? twitchCategoryDropsUrl(campaign.slug)
        : undefined,
    excluded,
    picked:
      !excluded
      && Boolean(settings?.platform[campaign.platform].pickedCampaignIds.includes(campaign.id)),
    starts:
      campaign.startsAt
      ?? campaign.rewards.find((reward) => reward.availableFrom)?.availableFrom
      ?? "",
    ends:
      campaign.endsAt
      ?? campaign.rewards.find((reward) => reward.availableUntil)?.availableUntil
      ?? "",
    channels: channelLinks(campaign),
    farmingChannel:
      session.campaignId === campaign.id ? channelViewFromSession(session) : undefined,
    thumbnail: initials(campaign.gameName ?? campaign.brand ?? campaign.name),
    tint: campaignTint(campaign),
    imageUrl: campaign.gameImageUrl,
    rewards: campaign.rewards.map((reward, rewardIndex) => {
      const requirement = rewardRequirementType(reward);
      const progress =
        isWatchReward(reward) && reward.requiredMinutes > 0
          ? Math.min(
              100,
              (Math.min(reward.watchedMinutes, reward.requiredMinutes) / reward.requiredMinutes)
                * 100,
            )
          : isRewardObtained(reward)
            ? 100
            : undefined;
      const claimGuidance = safeClaimGuidance(reward.claimGuidance ?? campaign.claimGuidance);
      const deadlineFeasibility = feasibility
        ? rewardFeasibility(
            campaign,
            reward,
            feasibility.skipUnfinishableRewards,
            feasibility.deadlineSafetyMarginMinutes,
            feasibility.now,
          )
        : undefined;
      const badgeBenefit = rewardBadgeBenefit(reward);
      // Earned or ready to claim, a reward is past skipping.
      const open = !isRewardObtained(reward) && reward.status !== "claimable";
      const skipped = open && (rewardFilter?.skippedRewardIds?.includes(reward.id) ?? false);
      return {
        id: reward.id,
        name: reward.name,
        progress,
        requiredMinutes: reward.requiredMinutes,
        requiredSubs: reward.requiredSubs,
        requirement,
        obtained: isRewardObtained(reward),
        status: reward.status,
        ...(badgeBenefit ? { badge: badgeBenefit.name ? { name: badgeBenefit.name } : {} } : {}),
        subscriptionMarked: reward.subscriptionMarked === true,
        canMarkSubscription: canMarkSubscription(reward),
        ...(skipped ? { skipped, skippedButNeeded: farmed.has(reward.id) } : {}),
        // A reward of a type the user does not farm has nothing to skip.
        canSkip:
          open
          && !isCampaignOver(campaign)
          && (skipped || (rewardFilter !== undefined && rewardMatchesTypes(reward, rewardFilter))),
        art: initials(reward.name).slice(0, 8),
        tint: REWARD_TINTS[rewardIndex % REWARD_TINTS.length],
        imageUrl:
          campaign.platform === "kick" ? kickRewardImageUrl(reward.imageUrl) : reward.imageUrl,
        claimGuidance,
        ineligibilityReason:
          deadlineFeasibility?.kind === "insufficient_time" ? "insufficient_time" : undefined,
        preconditionIds: reward.preconditionRewardIds?.length
          ? reward.preconditionRewardIds
          : undefined,
        ...(reward.repeat ? { repeat: reward.repeat } : {}),
        ...(reward.repeat && reward.availableFrom && Date.parse(reward.availableFrom) > now
          ? { nextWindowAt: reward.availableFrom }
          : {}),
        ...(reward.lane && isLaneUnequipped(campaign, reward.lane) ? { laneUnequipped: true } : {}),
      };
    }),
    ...(campaign.laneChoices?.length ? { laneChoices: campaign.laneChoices } : {}),
    hasWatchRewards: campaignHasWatchRewards(campaign),
    hasSubscriptionRewards: campaignHasSubscriptionRewards(campaign),
    farmingRejection: farmingBlockers[0],
    laterBlockers: farmingBlockers.slice(1),
    needsOutsideAction:
      farmingBlockers[0] !== undefined
      && OUTSIDE_ACTION_REJECTION_CODES.has(farmingBlockers[0].code),
  };
}

// Whether the reward's lane is one the picker offers but is not equipped.
// Read from the picker's own data, so the tile and the picker never disagree:
// a lane the picker does not offer (Twitch has not started it) is locked, not
// waiting for the user.
function isLaneUnequipped(
  campaign: DropCampaign,
  lane: NonNullable<DropCampaign["rewards"][number]["lane"]>,
): boolean {
  const option = campaign.laneChoices
    ?.find((choice) => choice.track === lane.track)
    ?.lanes.find((candidate) => candidate.lane === lane.lane);
  return option !== undefined && !option.equipped;
}

function safeClaimGuidance(guidance: DropCampaign["claimGuidance"]): DropCampaign["claimGuidance"] {
  if (guidance?.kind !== "link_required") return undefined;
  try {
    return new URL(guidance.url).protocol === "https:" ? guidance : undefined;
  } catch {
    return undefined;
  }
}

// Whether the subscription question is worth asking: some campaign has a
// reward that needs a subscription, or the user already narrowed it and must
// always be able to undo that.
export function showsSubscriptionChoice(
  campaigns: readonly DropCampaign[],
  filter: RewardFilter,
): boolean {
  return (
    filter.subscriptions !== "include"
    || campaigns.some((campaign) => campaign.rewards.some(rewardRequiresSubscription))
  );
}

// Finished as the popup lists it (campaignSection), so a campaign under
// Completed reads finished wherever it shows, search results included.
function campaignLifecycleState(
  campaign: DropCampaign,
  settings: ExtensionSettings | undefined,
): CampaignLifecycleState | undefined {
  if (settings ? isCampaignFinishedForDisplay(campaign, settings) : isCampaignFinished(campaign))
    return "finished";
  if (isCampaignExpired(campaign)) return "expired";
  if (campaign.status === "upcoming") return "upcoming";
  return undefined;
}

// URL of a channel's page on its platform.
export function channelUrl(platform: Platform, name: string): string {
  const base = platform === "kick" ? "https://kick.com/" : "https://www.twitch.tv/";
  return `${base}${name}`;
}

// Every channel a restricted drop is tied to, each linked to its page. Empty for
// general drops (any channel in the category qualifies).
function channelLinks(campaign: DropCampaign): ChannelLink[] {
  if (campaign.isGeneralDrop || !campaign.allowedChannels?.length) return [];
  return campaign.allowedChannels.map((name) => ({
    name,
    url: channelUrl(campaign.platform, name),
  }));
}

export function channelViewFromSession(session: WatchSession): FarmingChannelView | undefined {
  if (session.status !== "watching") return undefined;
  const channel = session.channel;
  if (!channel) return undefined;
  return {
    name: channel.displayName ?? channel.username,
    category: channel.categoryName,
    viewers: channel.viewerCount,
    url: channel.url || channelUrl(channel.platform, channel.username),
  };
}

// What a Watchlist row says of the account's channel points: only ever the
// signed-in account's, and "not read yet" only while they are being read.
export function watchlistPointsView(
  balances: ChannelPointsBalances | undefined,
  auth: PlatformAuthHealth,
  enabled: boolean,
  username: string,
  now: number,
): ChannelPointsBalanceView | undefined {
  const view = channelPointsBalanceView(signedInAccountOnly(balances, auth), username, now);
  return view.kind === "unread" && !(enabled && auth.status === "healthy") ? undefined : view;
}

export function streamerItemFromFallback(
  username: string,
  session: WatchSession,
  t: TFunction,
  watchlistStatus?: WatchlistStatusPoll,
  now = Date.now(),
  // The login of the channel watched beside the session's, if there is one.
  alsoWatched?: string,
  points?: ChannelPointsBalanceView,
  // Whether the platform is on. While it is off nobody asks about its channels.
  platformOn = true,
): StreamerItem {
  const channel = session.channel;
  const entry = watchlistStatus?.channels[username.trim().toLowerCase()];
  const watched =
    channel != null
    && channel.username.toLowerCase() === username.toLowerCase()
    && session.status === "watching";
  // A picture does not go stale the way a live badge does, so the row keeps the
  // last one read whatever the age of the answer it came with.
  const imageUrl = safeHttpsUrl(entry?.imageUrl ?? (watched ? channel.profileImageUrl : undefined));
  // Kept like the picture: a channel's points setting does not go stale.
  // Its mark stands in for the balance.
  const kept = {
    ...(imageUrl ? { imageUrl } : {}),
    ...(entry?.pointsEnabled === false ? { pointsOff: true } : points ? { points } : {}),
  };
  // The channel being watched has the freshest numbers: the session's own.
  if (watched) {
    return {
      id: username,
      name: channel.displayName ?? username,
      live: true,
      subtitle: channel.categoryName,
      viewers: channel.viewerCount,
      ...(channel.url ? { url: channel.url } : {}),
      ...(channel.aliases ? { aliases: channel.aliases } : {}),
      ...kept,
    };
  }
  // An answer is shown only while fresh: reads stop when the platform is turned
  // off, and the last answer must not stay up as if it were current.
  const status = freshWatchlistStatus(entry, now);
  const url = safeHttpsUrl(status?.url);
  const identity = {
    ...(url ? { url } : {}),
    ...(status?.aliases ? { aliases: status.aliases } : {}),
  };
  if (!status?.live) {
    // A channel nobody has asked about yet may well be live, so it is not called
    // offline: it is being checked, or with the platform off, nothing is said.
    const unread = platformOn ? t("automationChecking") : undefined;
    return {
      id: username,
      name: status?.displayName ?? username,
      live: false,
      subtitle: entry ? t("watchlistChannel") : unread,
      ...(status?.notFound ? { notFound: true } : {}),
      ...identity,
      ...kept,
    };
  }
  return {
    id: username,
    name: status.displayName ?? username,
    live: true,
    subtitle: status.categoryName,
    viewers: status.viewerCount,
    ...identity,
    ...kept,
    ...(alsoWatched === username.toLowerCase() ? { alsoWatched: true } : {}),
  };
}

// A Watchlist channel without a streak is not in the platform's streak list,
// so its row comes without a picture. The Watchlist status read keeps one for
// every Watchlist channel, the one the Channels tab shows: use it there. A
// picture the streak list sent stays. The read also says when a channel has
// turned channel points off, which its Streaks row shows too.
export function withWatchlistPictures(
  rows: WatchStreakRow[] | undefined,
  watchlistStatus?: WatchlistStatusPoll,
  // The Watchlist now: only its channels are marked as having points off.
  watchlistChannels: readonly string[] = [],
): WatchStreakRowView[] | undefined {
  if (!watchlistStatus) return rows;
  return rows?.map((row) => {
    const entry = watchlistStatus.channels[row.login.toLowerCase()];
    const imageUrl = row.imageUrl ? undefined : safeHttpsUrl(entry?.imageUrl);
    const pointsOff = channelPointsOff(watchlistStatus, row.login, watchlistChannels);
    if (!imageUrl && !pointsOff) return row;
    return { ...row, ...(imageUrl ? { imageUrl } : {}), ...(pointsOff ? { pointsOff } : {}) };
  });
}

/** Structural equality for plain view data: objects, arrays and primitives. */
function sameViewData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) =>
    sameViewData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

/** The value a render should hand down: the previous one when nothing in it
 * changed, so memoised children see the same reference and skip. */
export function reuseIfUnchanged<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && sameViewData(previous, next) ? previous : next;
}

/** Campaign views carried across a snapshot poll. Every poll builds fresh view
 * objects; a campaign whose view is unchanged keeps its previous object, and a
 * list with no change at all keeps its previous array, so a card re-renders
 * only when something it shows actually changed. */
export function reuseUnchangedViews(
  previous: CampaignView[] | undefined,
  next: CampaignView[],
): CampaignView[] {
  if (!previous) return next;
  const byId = new Map(previous.map((view) => [view.id, view]));
  let changed = previous.length !== next.length;
  const shared = next.map((view, index) => {
    const before = byId.get(view.id);
    const kept = before && sameViewData(before, view) ? before : view;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? shared : previous;
}

// The Completed view's order (newest first). Finished: by when Lurkloot saw
// each campaign finished, one with no time yet (it finished since the engine
// last stored the campaigns) on top. Expired: by when each ended. Ties, such
// as the campaigns already finished when the times were first recorded, go by
// end time, then keep their order.
export function completedTabOrder(
  rows: readonly CampaignView[],
  tab: "finished" | "expired",
): CampaignView[] {
  const time = (value: string | undefined, missing: number): number => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isNaN(parsed) ? missing : parsed;
  };
  const ended = (row: CampaignView) => time(row.ends, Number.NEGATIVE_INFINITY);
  const finished = (row: CampaignView) => time(row.completedAt, Number.POSITIVE_INFINITY);
  const byNewest = (left: number, right: number) => (left === right ? 0 : left > right ? -1 : 1);
  return [...rows].sort(
    (left, right) =>
      (tab === "finished" ? byNewest(finished(left), finished(right)) : 0)
      || byNewest(ended(left), ended(right)),
  );
}
