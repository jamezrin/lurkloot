import { favouriteCategoryIndex } from "./categories";
import type { DropCampaign, EngineSettings, RewardKind } from "./models";
import { campaignRewardFilter, rewardKinds, rewardMatchesFilter } from "./rewardFilter";
import { isRewardAvailableToEarn, isRewardObtained, rewardFeasibility } from "./rewards";
import { isCampaignUnlinked } from "./unlinkedCampaigns";

// Which layer placed a campaign in the list. The popup labels its group
// dividers from this, so "why is this campaign here" has one answer shared by
// the engine and the UI.
export type CampaignRankTier = "pinned" | "favourite" | "strategy" | "unlinked";

const TIER_ORDER: Record<CampaignRankTier, number> = {
  pinned: 0,
  favourite: 1,
  strategy: 2,
  unlinked: 3,
};

export function campaignRankTier(
  campaign: DropCampaign,
  settings: EngineSettings,
): CampaignRankTier {
  if (pinIndex(campaign, settings) !== -1) return "pinned";
  if (favouriteIndex(campaign, settings) !== -1) return "favourite";
  // Checked after pins and favourites, so a campaign the user placed by hand
  // or whose game they starred keeps that rank even when it is unlinked.
  if (
    settings.platform[campaign.platform].unlinkedCampaigns === "last"
    && isCampaignUnlinked(campaign)
  )
    return "unlinked";
  return "strategy";
}

// Position among the pinned campaigns, or -1. Pins are sparse: a campaign the
// user never placed by hand is ranked by the tiers below, which is what lets a
// newly discovered campaign surface without a reordering of the whole list.
export function pinIndex(campaign: DropCampaign, settings: EngineSettings): number {
  return settings.platform[campaign.platform].campaignPins.indexOf(campaign.id);
}

function favouriteIndex(campaign: DropCampaign, settings: EngineSettings): number {
  return favouriteCategoryIndex(campaign, settings.platform[campaign.platform]);
}

function availabilityScore(campaign: DropCampaign): number {
  return campaign.allowedChannels?.length
    ? campaign.allowedChannels.length
    : Number.MAX_SAFE_INTEGER;
}

function endScore(campaign: DropCampaign): number {
  if (!campaign.endsAt) return Number.MAX_SAFE_INTEGER;
  const endsAt = Date.parse(campaign.endsAt);
  // NaN compares false against everything, which would silently drop the
  // name/id tie-breakers and leave the order up to the sort implementation.
  return Number.isFinite(endsAt) ? endsAt : Number.MAX_SAFE_INTEGER;
}

// The "reward_type" strategy's order (#1189): a badge first, then an emote,
// then an in-game item.
const REWARD_KIND_RANK: Record<RewardKind, number> = { badge: 0, emote: 1, item: 2 };

// The rank of the best reward kind still left to earn in the campaign, among
// the rewards the user farms for it. Only rewards not yet obtained count, so a
// campaign whose badge is already claimed ranks by what it still offers. A
// campaign with nothing left that matches its filter ranks last.
function rewardKindScore(campaign: DropCampaign, settings: EngineSettings): number {
  const filter = campaignRewardFilter(campaign, settings);
  let best = Number.MAX_SAFE_INTEGER;
  for (const reward of campaign.rewards) {
    if (isRewardObtained(reward) || !rewardMatchesFilter(reward, filter)) continue;
    for (const kind of rewardKinds(reward)) {
      if (filter.kinds.includes(kind)) best = Math.min(best, REWARD_KIND_RANK[kind]);
    }
  }
  return best;
}

// Whether the campaign has a reward earned once per window (a Twitch reward
// campaign group earned on six days, #1118) whose current window is open now,
// among the rewards the user farms for this campaign. A missed window cannot
// be made up, so the campaign's end date says nothing about how urgent it is.
// Once the window's grant is in, the platform reports when the next one opens
// (availableFrom), and the reward stops counting until then.
export function hasOpenRepeatWindow(
  campaign: DropCampaign,
  settings: EngineSettings,
  now = Date.now(),
): boolean {
  const repeating = campaign.rewards.filter(
    (reward) =>
      reward.repeat !== undefined
      && reward.repeat.times > 1
      && reward.repeat.grantCount < reward.repeat.times
      && reward.preconditionsMet !== false
      && isRewardAvailableToEarn(reward, now)
      // As the scheduler's activeReward judges it, so the popup never ranks
      // first a window the engine would skip as unfinishable.
      && rewardFeasibility(
        campaign,
        reward,
        settings.skipUnfinishableRewards,
        settings.deadlineSafetyMarginMinutes,
        now,
      ).kind !== "insufficient_time",
  );
  if (repeating.length === 0) return false;
  const filter = campaignRewardFilter(campaign, settings);
  return repeating.some((reward) => rewardMatchesFilter(reward, filter));
}

// The single ranking every surface uses: the scheduler picks what to farm from
// it, the popup renders it, and the keep-watching comparison reads it, so the
// number on a card is the position the engine actually acts on.
//
// Four tiers, in order:
//  1. pinned campaigns, in pin order — an explicit placement by the user;
//  2. campaigns of favourite categories, in the order the user set for them;
//  3. everything else, by the one live strategy (ending soonest, fewest
//     channels, or best reward kind then ending soonest);
//  4. with unlinked campaigns set to "last", the unlinked ones left over,
//     by the same strategy, so they are farmed only once no linked campaign
//     above them can be.
//
// Inside tiers 2–4, a campaign whose once-per-window reward has its window
// open (hasOpenRepeatWindow) goes ahead of the strategy: it needs little time
// each window, and a window it misses is lost for good. Pin order is never
// changed.
//
// Ranking never decides whether a campaign may be farmed. Eligibility runs
// first (see isEligible/evaluateCampaignFarming), so a pin can never rescue a
// campaign an exclusion, a block or a class filter already refused.
export function rankCampaigns(
  campaigns: DropCampaign[],
  settings: EngineSettings,
  now = Date.now(),
): DropCampaign[] {
  const openWindow = new Map<string, boolean>();
  const windowOpen = (campaign: DropCampaign): boolean => {
    let open = openWindow.get(campaign.id);
    if (open === undefined) {
      open = hasOpenRepeatWindow(campaign, settings, now);
      openWindow.set(campaign.id, open);
    }
    return open;
  };
  const kindScores = new Map<string, number>();
  const kindScore = (campaign: DropCampaign): number => {
    let score = kindScores.get(campaign.id);
    if (score === undefined) {
      score = rewardKindScore(campaign, settings);
      kindScores.set(campaign.id, score);
    }
    return score;
  };
  return [...campaigns].sort((left, right) => {
    const leftTier = campaignRankTier(left, settings);
    const rightTier = campaignRankTier(right, settings);
    if (leftTier !== rightTier) return TIER_ORDER[leftTier] - TIER_ORDER[rightTier];

    if (leftTier === "pinned") return pinIndex(left, settings) - pinIndex(right, settings);
    if (leftTier === "favourite") {
      const favourites = favouriteIndex(left, settings) - favouriteIndex(right, settings);
      if (favourites !== 0) return favourites;
    }

    const windows = Number(windowOpen(right)) - Number(windowOpen(left));
    if (windows !== 0) return windows;

    if (settings.priorityMode === "lowest_availability") {
      const availability = availabilityScore(left) - availabilityScore(right);
      if (availability !== 0) return availability;
    }
    if (settings.priorityMode === "reward_type") {
      const kinds = kindScore(left) - kindScore(right);
      if (kinds !== 0) return kinds;
    }
    const ends = endScore(left) - endScore(right);
    if (ends !== 0) return ends;
    const name = left.name.localeCompare(right.name);
    return name !== 0 ? name : left.id.localeCompare(right.id);
  });
}

// The pin list after dragging `campaignId` to `position` among the pins. Only
// the dragged campaign moves: every other campaign keeps whatever tier it had,
// which is what stops one drag from freezing the entire list.
export function pinCampaignAt(pins: string[], campaignId: string, position: number): string[] {
  const without = pins.filter((id) => id !== campaignId);
  const index = Math.max(0, Math.min(position, without.length));
  return [...without.slice(0, index), campaignId, ...without.slice(index)];
}

export function unpinCampaign(pins: string[], campaignId: string): string[] {
  return pins.filter((id) => id !== campaignId);
}

// Every pin control acts on the Queue's live campaigns: its positions, its
// count, its "Unpin all". A control reads the pins of the campaigns it can act
// on and writes back only those, so it never drops or reorders any other id in
// the platform's list: a finished campaign's, one discovery skipped this time,
// or one migration 11 copied in from the old shared list that belongs to the
// other platform. Those keep their slots, so a campaign that comes back still
// ranks where it did.
export function platformPins(pins: string[], campaignIds: ReadonlySet<string>): string[] {
  return pins.filter((id) => campaignIds.has(id));
}

// `next` fills the scoped slots in order; extra ids go last, and slots left
// over when `next` is shorter are dropped.
export function replacePlatformPins(
  pins: string[],
  campaignIds: ReadonlySet<string>,
  next: string[],
): string[] {
  const queue = [...next];
  const result: string[] = [];
  for (const id of pins) {
    if (!campaignIds.has(id)) result.push(id);
    else if (queue.length > 0) result.push(queue.shift()!);
  }
  return [...result, ...queue];
}
