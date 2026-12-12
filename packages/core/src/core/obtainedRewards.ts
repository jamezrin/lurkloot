import { isRewardObtained } from "@lurkloot/shared/rewards";
import { PLATFORMS, type DropReward, type SchedulerState } from "@lurkloot/shared/models";

// DropReward.obtainedAt: when Lurkloot first stored a reward as obtained, which
// orders the Completed list (campaignCompletedAt). Every refresh replaces the
// stored campaigns with freshly parsed ones that carry no time, so the state
// transaction runs this on each commit, against the state it replaces: a
// reward obtained there keeps its time, one obtained for the first time gets
// `now`, and one that is no longer obtained (the next grant of a repeating
// reward, a subscription mark taken back) loses it. Rewards are matched by
// campaign and reward id.
export function stampObtainedRewards(
  previous: SchedulerState,
  next: SchedulerState,
  now: string = new Date().toISOString(),
): SchedulerState {
  let result = next;
  for (const platform of PLATFORMS) {
    const campaigns = next.campaigns[platform];
    if (!Array.isArray(campaigns)) continue;
    const known = new Map<string, Map<string, string>>();
    for (const campaign of previous.campaigns[platform] ?? []) {
      for (const reward of campaign.rewards) {
        if (!reward.obtainedAt) continue;
        const times = known.get(campaign.id) ?? new Map<string, string>();
        times.set(reward.id, reward.obtainedAt);
        known.set(campaign.id, times);
      }
    }
    let changed = false;
    const stamped = campaigns.map((campaign) => {
      let rewardsChanged = false;
      const rewards = campaign.rewards.map((reward): DropReward => {
        const time = isRewardObtained(reward)
          ? (reward.obtainedAt ?? known.get(campaign.id)?.get(reward.id) ?? now)
          : undefined;
        if (time === reward.obtainedAt) return reward;
        rewardsChanged = true;
        if (time !== undefined) return { ...reward, obtainedAt: time };
        const { obtainedAt: _cleared, ...rest } = reward;
        return rest;
      });
      if (!rewardsChanged) return campaign;
      changed = true;
      return { ...campaign, rewards };
    });
    if (changed) result = { ...result, campaigns: { ...result.campaigns, [platform]: stamped } };
  }
  return result;
}
