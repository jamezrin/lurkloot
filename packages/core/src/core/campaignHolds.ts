import {
  PLATFORMS,
  type CampaignHold,
  type DropCampaign,
  type DropReward,
  type SchedulerState,
} from "@lurkloot/shared/models";
import {
  campaignHoldApplies,
  campaignsSetAside,
  noProgressHoldMs,
  pinsAbove,
  type CampaignHoldScope,
} from "@lurkloot/shared/campaignHolds";
import { isRecord } from "@lurkloot/shared/records";

// What is written to SchedulerState.campaignHolds (#1448): the evidence that a
// campaign's watch time is not credited, and the hold that follows. The
// scheduler is the only caller. When a campaign counts as set aside is read
// through campaignHolds.ts in shared.

// Watch time without credit that sets a campaign aside, together with
// CAMPAIGN_HOLD_MIN_CHANNELS. Platforms report progress late, by a few minutes
// at a time, so it is well past any such gap.
export const CAMPAIGN_HOLD_MIN_UNCREDITED_MS = 15 * 60_000;
// How many channels have to credit nothing first, while the campaign has
// another live one that was not tried.
export const CAMPAIGN_HOLD_MIN_CHANNELS = 3;
// Channels remembered per campaign. The oldest go first, and are tried again.
const MAX_CHANNELS = 50;

// A watch whose reward shows no credit since the last tick.
export interface UncreditedWatch {
  campaignId: string;
  rewardId: string;
  // The highest reading of the reward so far.
  watchedMinutes: number;
  // The watch time that credited nothing. Zero when the reading is not good
  // enough to say so.
  uncreditedMs: number;
  // The channel the watch gave up on this tick, lowercased.
  stalledChannel?: string;
}

// Whether any reward of the campaign has a higher reading than the record's.
export function campaignCredited(campaign: DropCampaign, hold: CampaignHold): boolean {
  return campaign.rewards.some(
    ({ id, watchedMinutes }) => watchedMinutes > (hold.watched[id] ?? 0),
  );
}

// The channels to try after the others: none until the campaign was set aside,
// so a campaign that is only credited late keeps its channel order.
export function triedChannels(hold: CampaignHold | undefined): readonly string[] {
  return hold && hold.holds > 0 ? hold.channels : [];
}

export interface CampaignHoldInput extends CampaignHoldScope {
  campaigns: readonly DropCampaign[];
  // The reward farming the campaign would work toward now, or undefined when
  // the campaign cannot be farmed.
  activeReward: (campaign: DropCampaign) => DropReward | undefined;
  now: number;
}

// The records that still stand. One goes once any reward of the campaign is
// credited a minute, or once its reward is not the one being earned any more:
// claimed, expired, or left out by the user's settings.
export function currentCampaignHolds(
  holds: readonly CampaignHold[] | undefined,
  { campaigns, activeReward, now, ...scope }: CampaignHoldInput,
): CampaignHold[] {
  const running = campaignsSetAside(holds, scope, now);
  return (holds ?? []).filter((hold) => {
    if (!campaignHoldApplies(hold, scope)) return false;
    const campaign = campaigns.find(({ id }) => id === hold.campaignId);
    // One refresh can miss a campaign, so it does not end a running hold.
    if (!campaign) return running.has(hold.campaignId);
    const reward = activeReward(campaign);
    if (reward?.id !== hold.rewardId || campaignCredited(campaign, hold)) return false;
    // A repeating reward starts its next window from zero.
    return !(reward.repeat && reward.watchedMinutes < (hold.watched[reward.id] ?? 0));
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
  // A claim made this tick can have ended the reward since the watch was judged.
  const watched = watch && input.campaigns.find(({ id }) => id === watch.campaignId);
  if (!watched || input.activeReward(watched)?.id !== watch.rewardId) return next;
  const index = next.findIndex(({ campaignId }) => campaignId === watch.campaignId);
  const prior = next[index];
  const { stalledChannel } = watch;
  const channels = (prior?.channels ?? []).filter((login) => login !== stalledChannel);
  if (stalledChannel) channels.push(stalledChannel);
  const count = (prior?.holds ?? 0) + (setAside ? 1 : 0);
  const readings = { ...prior?.watched };
  for (const { id, watchedMinutes } of watched.rewards)
    if (watchedMinutes > (readings[id] ?? 0)) readings[id] = watchedMinutes;
  readings[watch.rewardId] = Math.max(readings[watch.rewardId] ?? 0, watch.watchedMinutes);
  // Watching it as the last resort during a hold is not a retry, so the round
  // after the hold starts from zero.
  const held = campaignsSetAside(current, input, now).has(watch.campaignId);
  const owner = accountId ?? prior?.accountId;
  const record: CampaignHold = {
    campaignId: watch.campaignId,
    rewardId: watch.rewardId,
    ...(owner ? { accountId: owner } : {}),
    watched: readings,
    uncreditedMs: setAside || held ? 0 : (prior?.uncreditedMs ?? 0) + watch.uncreditedMs,
    channels: channels.slice(-MAX_CHANNELS),
    holds: count,
    ...(setAside
      ? { until: new Date(now + noProgressHoldMs(count)).toISOString() }
      : prior?.until
        ? { until: prior.until }
        : {}),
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
    || !Number.isInteger(value.holds)
    || (value.holds as number) < 0
    || !isTextList(value.channels)
  )
    return undefined;
  return {
    campaignId: value.campaignId,
    rewardId: value.rewardId,
    ...(typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
    watched: value.watched as Record<string, number>,
    uncreditedMs: value.uncreditedMs as number,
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
