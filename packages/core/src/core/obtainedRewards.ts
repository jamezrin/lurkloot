import { accountCampaignKey, storedAccountId } from "@lurkloot/shared/campaignFilters";
import { isRecord } from "@lurkloot/shared/records";
import { isRewardObtained } from "@lurkloot/shared/rewards";
import {
  PLATFORMS,
  type DropReward,
  type ObtainedRewardTimes,
  type Platform,
  type SchedulerState,
} from "@lurkloot/shared/models";

// DropReward.obtainedAt: when Lurkloot first stored a reward as obtained, which
// orders the Completed list (campaignCompletedAt). Every refresh replaces the
// stored campaigns with freshly parsed ones that carry no time, and the
// scheduler empties a platform's campaigns while its sign-in is unavailable or
// it is paused, so the times live in their own record,
// state.obtainedRewardTimes, which no campaign list replaces. The state
// transaction runs this on each commit, against the state it replaces:
// - a reward obtained in the record (or, for state stored before the record
//   existed, on the reward itself or in the campaigns replaced) keeps its time;
// - one obtained for the first time gets `now`;
// - one stored and no longer obtained (the next grant of a repeating reward, a
//   subscription mark taken back) loses it.
// A campaign missing from the stored list keeps its times, so it is in order
// again when it comes back. Rewards are matched by account, campaign and reward id.

// How many campaigns not in the stored list keep their times, per platform.
// The newest are kept.
export const MAX_ABSENT_OBTAINED_CAMPAIGNS = 500;

type CampaignTimes = Record<string, string>;
type PlatformTimes = Record<string, CampaignTimes>;

export function stampObtainedRewards(
  previous: SchedulerState,
  next: SchedulerState,
  now: string = new Date().toISOString(),
): SchedulerState {
  let result = next;
  for (const platform of PLATFORMS) {
    const campaigns = next.campaigns[platform];
    if (!Array.isArray(campaigns)) continue;
    const stored = next.obtainedRewardTimes?.[platform] ?? {};
    const earlier = previous.obtainedRewardTimes?.[platform] ?? {};
    const previousOwner = storedAccountId(previous, platform);
    const owner = storedAccountId(next, platform);
    const replaced = timesOnCampaigns(previous, platform);
    // IDs are opaque, including names inherited by ordinary objects.
    const times: PlatformTimes = Object.assign(Object.create(null), earlier, stored);
    let recordChanged = Object.keys(times).length !== Object.keys(stored).length;
    // Older builds stored bare campaign IDs. Bind them to the previous
    // list's owner before a new account can read or clear those timestamps.
    if (previousOwner) {
      for (const id of Object.keys(times)) {
        if (id.includes("\n")) continue;
        const key = accountCampaignKey(id, previousOwner);
        times[key] ??= times[id]!;
        delete times[id];
        recordChanged = true;
      }
    }
    // State stored before the record existed carries its times only on the
    // rewards. Record them all now, the campaigns this commit drops too: the
    // first commit after an update may be one that empties the list.
    for (const [id, rewardTimes] of replaced) {
      const campaignId = accountCampaignKey(id, previousOwner);
      for (const [rewardId, time] of rewardTimes) {
        if (Object.hasOwn(times[campaignId] ?? {}, rewardId)) continue;
        times[campaignId] = { ...times[campaignId], [rewardId]: time };
        recordChanged = true;
      }
    }
    let campaignsChanged = false;
    const present = new Set<string>();
    const stamped = campaigns.map((campaign) => {
      const key = accountCampaignKey(campaign.id, owner);
      present.add(key);
      let campaignTimes = times[key];
      let rewardsChanged = false;
      const rewards = campaign.rewards.map((reward): DropReward => {
        const recorded =
          campaignTimes && Object.hasOwn(campaignTimes, reward.id)
            ? campaignTimes[reward.id]
            : undefined;
        const time = isRewardObtained(reward) ? (recorded ?? reward.obtainedAt ?? now) : undefined;
        if (time !== recorded) {
          const updated: CampaignTimes = Object.assign(Object.create(null), campaignTimes);
          if (time === undefined) delete updated[reward.id];
          else updated[reward.id] = time;
          campaignTimes = updated;
          recordChanged = true;
        }
        if (time === reward.obtainedAt) return reward;
        rewardsChanged = true;
        if (time !== undefined) return { ...reward, obtainedAt: time };
        const { obtainedAt: _cleared, ...rest } = reward;
        return rest;
      });
      if (campaignTimes !== times[key]) {
        if (campaignTimes && Object.keys(campaignTimes).length > 0) times[key] = campaignTimes;
        else delete times[key];
      }
      if (!rewardsChanged) return campaign;
      campaignsChanged = true;
      return { ...campaign, rewards };
    });
    if (pruneAbsentCampaigns(times, present)) recordChanged = true;
    if (campaignsChanged)
      result = { ...result, campaigns: { ...result.campaigns, [platform]: stamped } };
    if (recordChanged) {
      const record: ObtainedRewardTimes = { ...result.obtainedRewardTimes };
      if (Object.keys(times).length > 0) record[platform] = times;
      else delete record[platform];
      result = {
        ...result,
        obtainedRewardTimes: Object.keys(record).length > 0 ? record : undefined,
      };
    }
  }
  return result;
}

// The times on the rewards of the campaigns `state` stores.
function timesOnCampaigns(
  state: SchedulerState,
  platform: Platform,
): Map<string, Map<string, string>> {
  const known = new Map<string, Map<string, string>>();
  for (const campaign of state.campaigns[platform] ?? []) {
    for (const reward of campaign.rewards) {
      if (!reward.obtainedAt) continue;
      const times = known.get(campaign.id) ?? new Map<string, string>();
      times.set(reward.id, reward.obtainedAt);
      known.set(campaign.id, times);
    }
  }
  return known;
}

function newestTime(times: CampaignTimes): string {
  return Object.values(times).reduce((newest, time) => (time > newest ? time : newest), "");
}

// Drops the oldest campaigns beyond MAX_ABSENT_OBTAINED_CAMPAIGNS that the
// stored list does not hold. True when any were dropped.
function pruneAbsentCampaigns(times: PlatformTimes, present: ReadonlySet<string>): boolean {
  const absent = Object.keys(times).filter((id) => !present.has(id));
  if (absent.length <= MAX_ABSENT_OBTAINED_CAMPAIGNS) return false;
  const newestFirst = absent
    .map((id) => ({ id, newest: newestTime(times[id] ?? {}) }))
    .sort((left, right) => (left.newest < right.newest ? 1 : left.newest > right.newest ? -1 : 0));
  for (const { id } of newestFirst.slice(MAX_ABSENT_OBTAINED_CAMPAIGNS)) delete times[id];
  return true;
}

// The stored record, with anything unreadable left out.
export function normalizeObtainedRewardTimes(
  value: unknown,
): SchedulerState["obtainedRewardTimes"] {
  if (!isRecord(value)) return undefined;
  const normalized: ObtainedRewardTimes = {};
  for (const platform of PLATFORMS) {
    const campaigns = value[platform];
    if (!isRecord(campaigns)) continue;
    const platformTimes: PlatformTimes = Object.create(null);
    for (const [campaignId, rewards] of Object.entries(campaigns)) {
      if (!campaignId || !isRecord(rewards)) continue;
      const campaignTimes: CampaignTimes = Object.create(null);
      for (const [rewardId, time] of Object.entries(rewards)) {
        if (rewardId && typeof time === "string" && Number.isFinite(Date.parse(time)))
          campaignTimes[rewardId] = time;
      }
      if (Object.keys(campaignTimes).length > 0) platformTimes[campaignId] = campaignTimes;
    }
    if (Object.keys(platformTimes).length > 0) normalized[platform] = platformTimes;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
