import {
  PLATFORMS,
  type CampaignHold,
  type DropCampaign,
  type DropReward,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { isCampaignExpired } from "@lurkloot/shared/campaignFilters";
import {
  campaignHoldApplies,
  campaignsSetAside,
  noProgressHoldMs,
  pinsAbove,
  type CampaignHoldScope,
} from "@lurkloot/shared/campaignHolds";
import { isRecord } from "@lurkloot/shared/records";
import { isRewardObtained, isWatchReward } from "@lurkloot/shared/rewards";

// What is written to SchedulerState.campaignHolds (#1448): the evidence that a
// campaign's watch time is not credited, and the hold that follows. The
// scheduler is the only caller. When a campaign counts as set aside is read
// through campaignHolds.ts in shared.

// Watch time without credit that sets a campaign aside, together with
// CAMPAIGN_HOLD_MIN_CHANNELS. Platforms report progress late, by a few minutes
// at a time, so it is well past any such gap. The watch gives up on a channel
// every few checks, so with the default settings this comes to 20 minutes.
export const CAMPAIGN_HOLD_MIN_UNCREDITED_MS = 18 * 60_000;
// The longest watch time one reading answers for. A longer gap can hide a
// computer that slept, or a platform that was down.
const MAX_UNCREDITED_MS_PER_READING = 5 * 60_000;
// A reading below the highest one comes from the platform's slower inventory,
// which can stand still for a while as the campaign earns. It takes this many
// times as long to say the same: 54 minutes.
const LOWER_READING_FACTOR = 3;
// How many channels have to credit nothing first, while the campaign has
// another live one that was not tried.
export const CAMPAIGN_HOLD_MIN_CHANNELS = 3;
// Channels remembered per campaign. The oldest go first, and are tried again.
const MAX_CHANNELS = 50;
// How long the record of a campaign without an end date outlives its last watch
// or hold while refreshes miss the campaign.
const KEEP_WITHOUT_END_MS = 24 * 60 * 60_000;

// A watch whose reward shows no credit since the last tick.
export interface UncreditedWatch {
  campaignId: string;
  rewardId: string;
  // The reading of the reward on this channel before, if there was one.
  lastWatchedMinutes?: number;
  // The time it was really watched since the last tick.
  watchedMs: number;
  // Whether the progress was read since then.
  read: boolean;
  // The channel the watch gave up on this tick, lowercased.
  stalledChannel?: string;
}

// Whether a reading of the record's reward is the highest from its source: of
// all readings, or of the lower ones, which come from the slower inventory. One
// that only alternates between the two sources is neither.
export function minutesRose(minutes: number, hold: CampaignHold): boolean {
  const highest = hold.watched[hold.rewardId] ?? 0;
  return minutes > highest || (minutes < highest && minutes > (hold.lowerMinutes ?? -1));
}

// A repeating reward starts each window from zero. A reading that is only a
// little lower is not a new window, and neither is a reward that lost its
// minutes because the platform did not list them.
function startsNewWindow(reward: DropReward, highest: number): boolean {
  return (
    reward.repeat !== undefined && isWatchReward(reward) && reward.watchedMinutes * 2 < highest
  );
}

// The evidence with a watch added. Its minutes wait for the next good reading,
// on whichever channel that comes: when nothing rose they credited nothing. A
// rise starts it over, and so does the first lower reading, because what the
// other source said before does not add to it.
export function withUncredited(
  prior: CampaignHold | undefined,
  watch: UncreditedWatch,
  campaign: DropCampaign,
): Pick<CampaignHold, "watched" | "lowerMinutes" | "uncreditedMs" | "uncheckedMs"> {
  const watched = { ...prior?.watched };
  for (const { id, watchedMinutes } of campaign.rewards)
    if (watchedMinutes > (watched[id] ?? 0)) watched[id] = watchedMinutes;
  const minutes = campaign.rewards.find(({ id }) => id === watch.rewardId)?.watchedMinutes ?? 0;
  const highest = Math.max(watched[watch.rewardId] ?? 0, watch.lastWatchedMinutes ?? 0);
  watched[watch.rewardId] = highest;
  const lower = minutes < highest;
  const same = prior?.rewardId === watch.rewardId ? prior : undefined;
  const lowerMinutes = lower ? Math.max(same?.lowerMinutes ?? 0, minutes) : same?.lowerMinutes;
  const evidence = { watched, ...(lowerMinutes === undefined ? {} : { lowerMinutes }) };
  if (same && minutesRose(minutes, same)) return { ...evidence, uncreditedMs: 0 };
  const uncreditedMs = prior?.uncreditedMs ?? 0;
  const uncheckedMs = Math.min(
    (prior?.uncheckedMs ?? 0) + watch.watchedMs,
    MAX_UNCREDITED_MS_PER_READING,
  );
  if (!watch.read) return { ...evidence, uncreditedMs, uncheckedMs };
  return {
    ...evidence,
    uncreditedMs: uncreditedMs + uncheckedMs / (lower ? LOWER_READING_FACTOR : 1),
  };
}

// Whether any reward of the campaign has a higher reading than the record's.
export function campaignCredited(campaign: DropCampaign, hold: CampaignHold): boolean {
  return campaign.rewards.some(
    ({ id, watchedMinutes }) => watchedMinutes > (hold.watched[id] ?? 0),
  );
}

// Whether it is likely that the campaign is not credited: there is enough
// evidence, or it was set aside before. Until then nothing about its channels
// changes, because platforms report progress late.
export function campaignDoubted(hold: CampaignHold | undefined): hold is CampaignHold {
  return (
    hold !== undefined && (hold.holds > 0 || hold.uncreditedMs >= CAMPAIGN_HOLD_MIN_UNCREDITED_MS)
  );
}

// The channels to try after the others.
export function triedChannels(hold: CampaignHold | undefined): readonly string[] {
  return campaignDoubted(hold) ? hold.channels : [];
}

export interface CampaignHoldInput extends CampaignHoldScope {
  campaigns: readonly DropCampaign[];
  // The reward farming the campaign would work toward now, or undefined when
  // the campaign cannot be farmed.
  activeReward: (campaign: DropCampaign) => DropReward | undefined;
  now: number;
}

// The records that still stand. One goes once any reward of the campaign is
// credited a minute, once its reward is claimed, expired or gone, and when that
// starts a new window. A campaign that cannot be farmed for a while, or that
// refreshes miss before it ends, keeps its record: that is no reason to try it
// sooner.
export function currentCampaignHolds(
  holds: readonly CampaignHold[] | undefined,
  { campaigns, now, ...scope }: Omit<CampaignHoldInput, "activeReward">,
): CampaignHold[] {
  return (holds ?? []).filter((hold) => {
    if (!campaignHoldApplies(hold, scope)) return false;
    const campaign = campaigns.find(({ id }) => id === hold.campaignId);
    if (!campaign) return hold.endsAt !== undefined && Date.parse(hold.endsAt) > now;
    const reward = campaign.rewards.find(({ id }) => id === hold.rewardId);
    if (!reward || isRewardObtained(reward) || isCampaignExpired(campaign)) return false;
    if (reward.availableUntil && Date.parse(reward.availableUntil) <= now) return false;
    return (
      !campaignCredited(campaign, hold) && !startsNewWindow(reward, hold.watched[reward.id] ?? 0)
    );
  });
}

// The records once a campaign on the platform is credited. Several campaigns
// set aside with no credit in between point to an outage rather than to the
// campaigns, so the holds it left end, once per campaign. Each keeps its count:
// a campaign that credits nothing again waits longer than before.
function afterCredit(
  current: readonly CampaignHold[],
  holds: readonly CampaignHold[],
  scope: CampaignHoldScope,
): CampaignHold[] {
  const outage =
    holds.filter((hold) => hold.maybeOutage && campaignHoldApplies(hold, scope)).length > 1;
  return current.map(({ maybeOutage, ...hold }) => {
    if (!outage || !maybeOutage || hold.retriedEarly) return hold;
    const { until: _until, ...ended } = hold;
    return { ...ended, retriedEarly: true };
  });
}

// The records after a tick: the ones that still stand, with what the watch
// credited nothing for added to its campaign's.
export function nextCampaignHolds(
  holds: readonly CampaignHold[] | undefined,
  input: CampaignHoldInput,
  watch: UncreditedWatch | undefined,
  // The watch's campaign is set aside this tick.
  setAside: boolean,
  // The campaign watched until now was credited since the last tick.
  credited: boolean,
): CampaignHold[] {
  const standing = currentCampaignHolds(holds, input);
  const current = credited ? afterCredit(standing, holds ?? [], input) : standing;
  const { pins, accountId, now } = input;
  const above = (campaignId: string) => {
    const ids = pinsAbove(campaignId, pins);
    return ids ? { pinsAbove: ids } : {};
  };
  const next = current.map(({ pinsAbove: _before, ...hold }) => ({
    ...hold,
    ...above(hold.campaignId),
  }));
  // The time in which any of its rewards was credited is no evidence.
  if (credited) return next;
  // A claim made this tick can have ended the reward since the watch was judged.
  const watched = watch && input.campaigns.find(({ id }) => id === watch.campaignId);
  if (!watched || input.activeReward(watched)?.id !== watch.rewardId) return next;
  const index = next.findIndex(({ campaignId }) => campaignId === watch.campaignId);
  const prior = next[index];
  const { stalledChannel } = watch;
  const channels = (prior?.channels ?? []).filter((login) => login !== stalledChannel);
  if (stalledChannel) channels.push(stalledChannel);
  const count = (prior?.holds ?? 0) + (setAside ? 1 : 0);
  const { uncheckedMs, ...evidence } = withUncredited(prior, watch, watched);
  // Watching it as the last resort during a hold is not a retry, so the round
  // after the hold starts from zero.
  const held = campaignsSetAside(current, input, now).has(watch.campaignId);
  const owner = accountId ?? prior?.accountId;
  const until = setAside ? new Date(now + noProgressHoldMs(count)).toISOString() : prior?.until;
  const lastUse = Math.max(now, until ? Date.parse(until) : 0);
  const record: CampaignHold = {
    campaignId: watch.campaignId,
    rewardId: watch.rewardId,
    ...(owner ? { accountId: owner } : {}),
    endsAt: watched.endsAt ?? new Date(lastUse + KEEP_WITHOUT_END_MS).toISOString(),
    ...evidence,
    ...(setAside || held ? { uncreditedMs: 0 } : uncheckedMs ? { uncheckedMs } : {}),
    channels: channels.slice(-MAX_CHANNELS),
    holds: count,
    ...(until ? { until } : {}),
    ...(setAside || prior?.maybeOutage ? { maybeOutage: true } : {}),
    ...(prior?.retriedEarly ? { retriedEarly: true } : {}),
    ...above(watch.campaignId),
  };
  if (index < 0) next.push(record);
  else next[index] = record;
  return next;
}

function normalizeCampaignHold(value: unknown): CampaignHold | undefined {
  if (
    !isRecord(value)
    || typeof value.campaignId !== "string"
    || typeof value.rewardId !== "string"
    || !isRecord(value.watched)
    || !Object.values(value.watched).every(Number.isFinite)
    || !Number.isFinite(value.uncreditedMs)
    || !(value.lowerMinutes === undefined || Number.isFinite(value.lowerMinutes))
    || !(value.uncheckedMs === undefined || Number.isFinite(value.uncheckedMs))
    || !Number.isInteger(value.holds)
    || (value.holds as number) < 0
    || !isTextList(value.channels)
  )
    return undefined;
  return {
    campaignId: value.campaignId,
    rewardId: value.rewardId,
    ...(typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
    ...(typeof value.endsAt === "string" ? { endsAt: value.endsAt } : {}),
    watched: value.watched as Record<string, number>,
    ...(value.lowerMinutes === undefined ? {} : { lowerMinutes: value.lowerMinutes as number }),
    uncreditedMs: value.uncreditedMs as number,
    ...(value.uncheckedMs === undefined ? {} : { uncheckedMs: value.uncheckedMs as number }),
    channels: value.channels,
    holds: value.holds as number,
    ...(typeof value.until === "string" && !Number.isNaN(Date.parse(value.until))
      ? { until: value.until }
      : {}),
    ...(value.maybeOutage === true ? { maybeOutage: true } : {}),
    ...(value.retriedEarly === true ? { retriedEarly: true } : {}),
    ...(isTextList(value.pinsAbove) ? { pinsAbove: value.pinsAbove } : {}),
  };
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

// The stored records, with anything unreadable left out.
export function normalizeCampaignHolds(value: unknown): SchedulerState["campaignHolds"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["campaignHolds"]> = {};
  for (const platform of PLATFORMS) {
    const stored = value[platform];
    if (!Array.isArray(stored)) continue;
    const holds = stored.map(normalizeCampaignHold).filter((hold) => hold !== undefined);
    if (holds.length > 0) normalized[platform] = holds;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
