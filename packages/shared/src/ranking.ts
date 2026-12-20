import { evaluateCampaignFarming } from "./campaignFarming";
import { favouriteCategoryIndex } from "./categories";
import type { DropCampaign, DropReward, EngineSettings, RewardKind } from "./models";
import {
  campaignRewardFilter,
  normalizeRewardFilter,
  rewardKinds,
  rewardMatchesFilter,
} from "./rewardFilter";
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

// Whether the engine would work toward this reward now: still to earn, in its
// window, and finishable before the deadline, as the scheduler's activeReward
// judges it. A reward waiting on another one of the campaign still counts when
// farming can unlock it: each unmet prerequisite is obtained, waiting to be
// claimed or itself earnable now. One behind a subscription reward, which watching never earns, does not.
function isRewardEarnableNow(
  campaign: DropCampaign,
  reward: DropCampaign["rewards"][number],
  settings: EngineSettings,
  now: number,
  visiting: Set<string> = new Set(),
): boolean {
  if (
    !isRewardAvailableToEarn(reward, now)
    || rewardFeasibility(
      campaign,
      reward,
      settings.skipUnfinishableRewards,
      settings.deadlineSafetyMarginMinutes,
      now,
    ).kind === "insufficient_time"
  )
    return false;
  if (reward.preconditionsMet !== false) return true;
  // A cycle in the prerequisites never unlocks. `visiting` holds only the
  // path being followed, so two rewards sharing a prerequisite is no cycle.
  if (visiting.has(reward.id)) return false;
  visiting.add(reward.id);
  const unlockable = (reward.preconditionRewardIds ?? []).every((id) => {
    const prerequisite = campaign.rewards.find((candidate) => candidate.id === id);
    if (!prerequisite) return false;
    return (
      isRewardObtained(prerequisite)
      || prerequisite.status === "claimable"
      || isRewardEarnableNow(campaign, prerequisite, settings, now, visiting)
    );
  });
  visiting.delete(reward.id);
  return unlockable;
}

// The best kind, in its platform's reward type order (#1189), among the
// rewards the user farms from the campaign and can earn now: a badge that needs
// a subscription, has not opened or cannot be finished does not lift a
// campaign that would only farm its items. Undefined when the platform has no
// order, or the campaign has nothing to earn now.
export function rewardOrderKind(
  campaign: DropCampaign,
  settings: EngineSettings,
  now = Date.now(),
): RewardKind | undefined {
  const order = normalizeRewardFilter(
    settings.platform[campaign.platform].rewardFilter,
    campaign.platform,
  ).kindOrder;
  if (!order) return undefined;
  const filter = campaignRewardFilter(campaign, settings);
  let best: number | undefined;
  for (const reward of campaign.rewards) {
    if (
      !rewardMatchesFilter(reward, filter)
      || !isRewardEarnableNow(campaign, reward, settings, now)
    )
      continue;
    for (const kind of rewardKinds(reward)) {
      const index = order.indexOf(kind);
      if (index !== -1 && filter.kinds.includes(kind) && (best === undefined || index < best))
        best = index;
    }
  }
  return best === undefined ? undefined : order[best];
}

// The campaign's place in its platform's reward type order: the position of
// rewardOrderKind, after every kind when it has none, and 0 for every campaign
// of a platform without an order.
function rewardKindRank(campaign: DropCampaign, settings: EngineSettings, now: number): number {
  const order = normalizeRewardFilter(
    settings.platform[campaign.platform].rewardFilter,
    campaign.platform,
  ).kindOrder;
  if (!order) return 0;
  const kind = rewardOrderKind(campaign, settings, now);
  return kind === undefined ? order.length : order.indexOf(kind);
}

// The rewards earned once per window (a Twitch reward campaign group earned on
// six days, #1118) whose current window is open now, among the rewards the user
// farms for this campaign. Once the window's grant is in, the platform reports
// when the next one opens (availableFrom), and the reward stops counting until
// then.
function openRepeatRewards(
  campaign: DropCampaign,
  settings: EngineSettings,
  now: number,
): DropReward[] {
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
  if (repeating.length === 0) return repeating;
  const filter = campaignRewardFilter(campaign, settings);
  return repeating.filter((reward) => rewardMatchesFilter(reward, filter));
}

// Whether the campaign has an open once-per-window reward (openRepeatRewards).
// A missed window cannot be made up, so the campaign's end date says nothing
// about how urgent it is.
export function hasOpenRepeatWindow(
  campaign: DropCampaign,
  settings: EngineSettings,
  now = Date.now(),
): boolean {
  return openRepeatRewards(campaign, settings, now).length > 0;
}

// Whether the user asked for a campaign about to end to go ahead of open
// once-a-day windows when it cannot wait for them. Only Twitch has these
// windows, so only Twitch has the setting.
function endingBeforeDailyRewards(campaign: DropCampaign, settings: EngineSettings): boolean {
  return campaign.platform === "twitch" && settings.platform.twitch.endingBeforeDailyRewards;
}

// The watch time a reward still needs before it can be claimed: its own, after
// the longest chain of prerequisites farming still has to earn, timed the way
// orderRewardsByRequirement times them. A prerequisite already obtained or
// waiting to be claimed needs none. Prerequisites count whatever the reward
// filter, since the engine farms every reward a farmed one waits on
// (rewardsInFarmingScope). Undefined when one can never be earned by watching
// now, as isRewardEarnableNow judges, so the reward cannot be reached.
function minutesToEarn(
  campaign: DropCampaign,
  reward: DropReward,
  now: number,
  visiting: Set<string> = new Set(),
): number | undefined {
  const own = Math.max(0, reward.requiredMinutes - reward.watchedMinutes);
  if (reward.preconditionsMet !== false) return own;
  // A cycle in the prerequisites never unlocks.
  if (visiting.has(reward.id)) return undefined;
  visiting.add(reward.id);
  let before: number | undefined = 0;
  for (const id of reward.preconditionRewardIds ?? []) {
    const prerequisite = campaign.rewards.find((candidate) => candidate.id === id);
    if (prerequisite && (isRewardObtained(prerequisite) || prerequisite.status === "claimable"))
      continue;
    const minutes =
      prerequisite && isRewardAvailableToEarn(prerequisite, now)
        ? minutesToEarn(campaign, prerequisite, now, visiting)
        : undefined;
    if (minutes === undefined) {
      before = undefined;
      break;
    }
    before = Math.max(before, minutes);
  }
  visiting.delete(reward.id);
  return before === undefined ? undefined : before + own;
}

// Whether a reward the user farms from the campaign can be finished if farming
// starts now, but no longer once `delayMinutes` of other watching come first.
// A reward behind prerequisites counts with the whole chain (minutesToEarn).
// It uses the deadline safety margin, as Skip rewards that cannot be completed
// does, so it agrees with what the engine thinks it can finish.
function missesRewardAfter(
  campaign: DropCampaign,
  settings: EngineSettings,
  delayMinutes: number,
  now: number,
): boolean {
  if (delayMinutes <= 0) return false;
  const filter = campaignRewardFilter(campaign, settings);
  const later = now + delayMinutes * 60_000;
  return campaign.rewards.some((reward) => {
    if (!isRewardAvailableToEarn(reward, now) || !rewardMatchesFilter(reward, filter)) return false;
    const total = minutesToEarn(campaign, reward, now);
    if (total === undefined) return false;
    // The prerequisites are watched first, so the deadline must also leave
    // room for them: their time is added to the margin.
    const margin =
      settings.deadlineSafetyMarginMinutes
      + total
      - Math.max(0, reward.requiredMinutes - reward.watchedMinutes);
    return (
      rewardFeasibility(campaign, reward, true, margin, now).kind === "feasible"
      && rewardFeasibility(campaign, reward, true, margin, later).kind === "insufficient_time"
    );
  });
}

// The campaigns endingBeforeDailyRewards lifts above the open once-a-day
// windows of their group: those that would miss a reward they can still finish
// if they waited out those windows today.
//
// A group is the set of campaigns the windows can actually pass: a tier, or in
// tier 2 one favourite game. The wait is the watch time each other campaign of
// the group still needs for its open window today (the longest of its open
// rewards, which are watched at the same time). Only campaigns the engine would
// farm count, and only they are lifted: the popup ranks Skipped campaigns too,
// and its order must stay the scheduler's. It is a check per campaign, not a
// schedule: two campaigns lifted together still rank between themselves by the
// reward type order and the strategy.
function liftedBeforeDailyRewards(
  campaigns: DropCampaign[],
  settings: EngineSettings,
  windows: ReadonlyMap<DropCampaign, DropReward[]>,
  now: number,
): Set<DropCampaign> {
  const lifted = new Set<DropCampaign>();
  if (!campaigns.some((campaign) => endingBeforeDailyRewards(campaign, settings))) return lifted;
  const groupOf = (campaign: DropCampaign): string | undefined => {
    const tier = campaignRankTier(campaign, settings);
    if (tier === "pinned") return undefined;
    return tier === "favourite" ? `favourite:${favouriteIndex(campaign, settings)}` : tier;
  };
  const farmable = campaigns.filter(
    (campaign) => evaluateCampaignFarming(campaign, settings, { now }).farmable,
  );
  const windowMinutes = new Map<DropCampaign, number>();
  const groupMinutes = new Map<string, number>();
  for (const campaign of farmable) {
    const open = windows.get(campaign) ?? [];
    if (open.length === 0) continue;
    const minutes = Math.max(
      ...open.map((reward) => Math.max(0, reward.requiredMinutes - reward.watchedMinutes)),
    );
    windowMinutes.set(campaign, minutes);
    const group = groupOf(campaign);
    if (group !== undefined) groupMinutes.set(group, (groupMinutes.get(group) ?? 0) + minutes);
  }
  for (const campaign of farmable) {
    if (!endingBeforeDailyRewards(campaign, settings)) continue;
    const group = groupOf(campaign);
    if (group === undefined) continue;
    const wait = (groupMinutes.get(group) ?? 0) - (windowMinutes.get(campaign) ?? 0);
    if (missesRewardAfter(campaign, settings, wait, now)) lifted.add(campaign);
  }
  return lifted;
}

// The single ranking every surface uses: the scheduler picks what to farm from
// it, the popup renders it, and the keep-watching comparison reads it, so the
// number on a card is the position the engine actually acts on.
//
// Four tiers, in order:
//  1. pinned campaigns, in pin order — an explicit placement by the user;
//  2. campaigns of favourite categories, in the order the user set for them;
//  3. everything else, by the one live strategy;
//  4. with unlinked campaigns set to "last", the unlinked ones left over,
//     by the same strategy, so they are farmed only once no linked campaign
//     above them can be.
//
// Inside tiers 2–4, a campaign whose once-per-window reward has its window
// open (hasOpenRepeatWindow) goes ahead of the strategy: it needs little time
// each window, and a window it misses is lost for good. With Twitch's
// endingBeforeDailyRewards on, a campaign that would miss a reward by waiting
// out those windows goes ahead of them (liftedBeforeDailyRewards). Then, when the
// platform has a reward type order (rewardKindRank), the campaign with the
// better kind goes first (#1189), in a list of one platform. In tier 2 both only break ties within one
// favourite game. Pin order is never changed.
//
// Ranking never decides whether a campaign may be farmed. Eligibility runs
// first (see isEligible/evaluateCampaignFarming), so a pin can never rescue a
// campaign an exclusion, a block or a class filter already refused.
export function rankCampaigns(
  campaigns: DropCampaign[],
  settings: EngineSettings,
  now = Date.now(),
): DropCampaign[] {
  return rankKeys(campaigns, settings, now)
    .sort((left, right) => compareRankKeys(left, right).order)
    .map((key) => key.campaign);
}

// The rule that put a campaign where rankCampaigns placed it, for the card's
// "why this rank" line: its pin, its favourite game, or in tiers 3 and 4 the
// first comparison that sets it above the campaigns below it.
export type RankRule =
  | "pinned"
  | "favourite"
  | "ending_before_daily"
  | "repeat_window"
  | "reward_type"
  | "availability"
  | "ending";

// Which rule placed each campaign of a list in rankCampaigns' order, such as
// the Queue's campaigns, keyed by campaign id. It compares the same keys with
// the same comparison as the ranking, so the reason a card gives is the one the
// engine acts on.
//
// A pinned campaign is placed by its pin and a favourite one by its game. Any
// other is placed by the most significant comparison that sets it above a
// campaign below it in its tier. The list is sorted by those comparisons in
// turn, so that is the comparison with the last campaign of the tier: any
// campaign in between agrees with both up to it. With nothing below it, or only
// its name to set it apart, a campaign is put down to the strategy's own rule.
export function rankRules(
  ranked: DropCampaign[],
  settings: EngineSettings,
  now = Date.now(),
): Map<string, RankRule> {
  const keys = rankKeys(ranked, settings, now);
  const strategy: RankRule =
    settings.priorityMode === "lowest_availability" ? "availability" : "ending";
  const lastOfTier = new Map<CampaignRankTier, RankKey>();
  for (const key of keys) lastOfTier.set(key.tier, key);
  const rules = new Map<string, RankRule>();
  for (const key of keys) {
    if (key.tier === "pinned" || key.tier === "favourite") {
      rules.set(key.campaign.id, key.tier);
      continue;
    }
    const last = lastOfTier.get(key.tier);
    const stage = last && last !== key ? compareRankKeys(key, last).stage : "name";
    rules.set(key.campaign.id, stage === "name" || stage === "tier" ? strategy : stage);
  }
  return rules;
}

// A campaign's place in the order, worked out once per ranking.
interface RankKey {
  campaign: DropCampaign;
  tier: CampaignRankTier;
  pin: number;
  favourite: number;
  // 1 when endingBeforeDailyRewards lifts it above the open windows.
  beforeDaily: number;
  // 1 while a once-per-window reward of it is open (hasOpenRepeatWindow).
  window: number;
  // Its place in the reward type order (rewardKindRank).
  kind: number;
  // Its channel count under the lowest-availability strategy, else 0.
  availability: number;
  end: number;
}

function rankKeys(campaigns: DropCampaign[], settings: EngineSettings, now: number): RankKey[] {
  // Each platform has its own reward type order, so it applies only to a list
  // of one platform, as every caller passes. Comparing by it only between
  // campaigns of the same platform in a mixed list would not be a consistent
  // order: the end date would still decide between platforms, and the two could
  // disagree in a cycle.
  const onePlatform = campaigns.every((campaign) => campaign.platform === campaigns[0]?.platform);
  const lowestAvailability = settings.priorityMode === "lowest_availability";
  const windows = new Map(
    campaigns.map((campaign) => [campaign, openRepeatRewards(campaign, settings, now)]),
  );
  const lifted = liftedBeforeDailyRewards(campaigns, settings, windows, now);
  return campaigns.map((campaign) => {
    const tier = campaignRankTier(campaign, settings);
    // Pin order is all that orders the pinned tier, so the rest is not worked out.
    const pinned = tier === "pinned";
    return {
      campaign,
      tier,
      pin: pinned ? pinIndex(campaign, settings) : 0,
      favourite: tier === "favourite" ? favouriteIndex(campaign, settings) : 0,
      beforeDaily: lifted.has(campaign) ? 1 : 0,
      window: !pinned && (windows.get(campaign)?.length ?? 0) > 0 ? 1 : 0,
      kind: !pinned && onePlatform ? rewardKindRank(campaign, settings, now) : 0,
      availability: lowestAvailability ? availabilityScore(campaign) : 0,
      end: endScore(campaign),
    };
  });
}

type RankStage =
  | "tier"
  | "pinned"
  | "favourite"
  | Exclude<RankRule, "pinned" | "favourite">
  | "name";

// The order of two campaigns, and the comparison that decided it: the tier,
// then within it each rule in turn, then the name and id.
function compareRankKeys(left: RankKey, right: RankKey): { stage: RankStage; order: number } {
  if (left.tier !== right.tier)
    return { stage: "tier", order: TIER_ORDER[left.tier] - TIER_ORDER[right.tier] };
  if (left.pin !== right.pin) return { stage: "pinned", order: left.pin - right.pin };
  if (left.favourite !== right.favourite)
    return { stage: "favourite", order: left.favourite - right.favourite };
  if (left.beforeDaily !== right.beforeDaily)
    return { stage: "ending_before_daily", order: right.beforeDaily - left.beforeDaily };
  if (left.window !== right.window)
    return { stage: "repeat_window", order: right.window - left.window };
  if (left.kind !== right.kind) return { stage: "reward_type", order: left.kind - right.kind };
  if (left.availability !== right.availability)
    return { stage: "availability", order: left.availability - right.availability };
  if (left.end !== right.end) return { stage: "ending", order: left.end - right.end };
  const name = left.campaign.name.localeCompare(right.campaign.name);
  return {
    stage: "name",
    order: name !== 0 ? name : left.campaign.id.localeCompare(right.campaign.id),
  };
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
