import { awaitsPick } from "./campaignPicks";
import { campaignPassesCategoryFilter, isCampaignCategoryBlocked } from "./categories";
import type { DropCampaign, DropReward, EngineSettings, RewardFilterMiss } from "./models";
import {
  type CampaignRewardFilter,
  campaignFilterMiss,
  campaignRewardFilter,
  campaignRewardGroup,
  defaultRewardFilter,
  isRewardFilterNarrowed,
  rewardMatchesFilter,
  rewardMatchesTypes,
} from "./rewardFilter";
import {
  canClaimReward,
  isRewardAvailableToEarn,
  isRewardObtained,
  isSubscriptionReward,
  isWatchReward,
  rewardFeasibility,
} from "./rewards";
import { withoutCampaignSkipsPatch } from "./skippedRewards";
import { isCampaignUnlinked } from "./unlinkedCampaigns";

export type CampaignFarmingRejectionCode =
  | "excluded"
  | "upcoming"
  | "expired"
  | "completed"
  | "unlinked_campaigns_disabled"
  | "twitch_link_required"
  | "category_filtered"
  | "category_blocked"
  | "not_pinned"
  | "not_picked"
  | "reward_type_filtered"
  | "reward_types_obtained"
  | "rewards_skipped"
  | "no_rewards"
  | "no_unclaimed_rewards"
  | "reward_prerequisites_unmet"
  | "reward_not_started"
  | "reward_window_ended"
  | "insufficient_time"
  | "subscription_required"
  | "action_required"
  | "no_farmable_reward";

export type CampaignFarmingEvaluation =
  | { farmable: true }
  | {
      farmable: false;
      code: CampaignFarmingRejectionCode;
      rewardId?: string;
      rewardName?: string;
      deadline?: string;
      remainingMinutes?: number;
      availableMinutes?: number;
      marginMinutes?: number;
      // Set only for reward_type_filtered: which half of the filter missed.
      filteredBy?: RewardFilterMiss;
    };

export interface CampaignFarmingEvaluationOptions {
  now?: number;
}

type Rejection = Extract<CampaignFarmingEvaluation, { farmable: false }>;

function rejected(code: CampaignFarmingRejectionCode): Rejection {
  return { farmable: false, code };
}

function rewardRejected(code: CampaignFarmingRejectionCode, reward: DropReward): Rejection {
  return { farmable: false, code, rewardId: reward.id, rewardName: reward.name };
}

const IMMEDIATE_REWARD_BLOCKERS: ReadonlySet<CampaignFarmingRejectionCode> = new Set([
  "insufficient_time",
  "reward_not_started",
  "subscription_required",
  "action_required",
]);

// Pick the earliest relevant reward blocker in platform reward order (#391):
// 1. Immediate/upcoming blockers on rewards whose prerequisites are met and
//    whose window has not ended (preserving platform order across codes).
// 2. Rewards whose window has already ended (root cause when later tiers wait on them).
// 3. Downstream rewards blocked only by unmet prerequisites.
function selectRepresentativeRewardBlocker(blockers: readonly Rejection[]): Rejection {
  return (
    blockers.find((blocker) => IMMEDIATE_REWARD_BLOCKERS.has(blocker.code))
    ?? blockers.find((blocker) => blocker.code === "reward_window_ended")
    ?? blockers.find((blocker) => blocker.code === "reward_prerequisites_unmet")
    ?? rejected("no_farmable_reward")
  );
}

function parsedTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

// The rewards the engine farms toward: the matching ones and every reward they
// wait on (a Twitch precondition), which has to be claimed first. Claiming is
// not narrowed: a reward that is already claimable is claimed whatever the
// filter.
export function rewardsInFarmingScope(
  campaign: Pick<DropCampaign, "rewards">,
  filter: CampaignRewardFilter,
): DropReward[] {
  const byId = new Map(campaign.rewards.map((reward) => [reward.id, reward]));
  const scoped = new Set<string>();
  const visit = (reward: DropReward): void => {
    if (scoped.has(reward.id)) return;
    scoped.add(reward.id);
    for (const id of reward.preconditionRewardIds ?? []) {
      const precondition = byId.get(id);
      if (precondition) visit(precondition);
    }
  };
  campaign.rewards.filter((reward) => rewardMatchesFilter(reward, filter)).forEach(visit);
  return campaign.rewards.filter((reward) => scoped.has(reward.id));
}

// Whether the campaign's Queue group farms nothing (#932) while it is not
// pinned: then only a pin would farm it, so it is judged by the pinned kinds,
// the group a pin would move it into, and "not pinned" names exactly the
// campaigns a pin would start farming (#731).
function awaitsPin(campaign: DropCampaign, settings: EngineSettings): boolean {
  const group = campaignRewardGroup(campaign, settings);
  return group !== "pinned" && campaignRewardFilter(campaign, settings, group).kinds.length === 0;
}

// The reward filter a campaign is judged by: its Queue group's kinds, or the
// pinned kinds while its own group farms nothing (awaitsPin).
export function farmingRewardFilter(
  campaign: DropCampaign,
  settings: EngineSettings,
): CampaignRewardFilter {
  return campaignRewardFilter(
    campaign,
    settings,
    awaitsPin(campaign, settings) ? "pinned" : undefined,
  );
}

// The rewards of the campaign that farming works toward under these settings:
// neither skipped nor of a type left out, plus those a wanted one needs first.
export function farmedRewards(campaign: DropCampaign, settings: EngineSettings): DropReward[] {
  return rewardsInFarmingScope(campaign, farmingRewardFilter(campaign, settings));
}

export function evaluateCampaignFarming(
  campaign: DropCampaign,
  settings: EngineSettings,
  options: CampaignFarmingEvaluationOptions = {},
): CampaignFarmingEvaluation {
  const now = options.now ?? Date.now();
  if (settings.platform[campaign.platform].excludedCampaignIds.includes(campaign.id))
    return rejected("excluded");
  if (campaign.status === "upcoming" || campaign.eligibility === "upcoming")
    return rejected("upcoming");
  if (campaign.status === "expired" || campaign.eligibility === "expired")
    return rejected("expired");
  const campaignEndsAt = parsedTime(campaign.endsAt);
  if (campaignEndsAt !== undefined && campaignEndsAt < now) return rejected("expired");
  if (campaign.status === "completed" || campaign.eligibility === "completed")
    return rejected("completed");
  const platformSettings = settings.platform[campaign.platform];
  // Only "skip" refuses an unlinked campaign. "last" keeps it farmable and
  // leaves its place to the ranking (rankCampaigns).
  if (isCampaignUnlinked(campaign) && platformSettings.unlinkedCampaigns === "skip") {
    return rejected("unlinked_campaigns_disabled");
  }
  if (isCampaignCategoryBlocked(campaign, platformSettings)) {
    return rejected("category_blocked");
  }
  if (!campaignPassesCategoryFilter(campaign, platformSettings)) {
    return rejected("category_filtered");
  }
  // A campaign without rewards has nothing to filter; it is reported as such.
  if (campaign.rewards.length === 0 || campaign.eligibility === "no_rewards")
    return rejected("no_rewards");
  const filter = farmingRewardFilter(campaign, settings);
  const filteredBy = campaignFilterMiss(campaign, filter);
  if (filteredBy) return { farmable: false, code: "reward_type_filtered", filteredBy };
  const unclaimed = rewardsInFarmingScope(campaign, filter).filter(
    (reward) => !isRewardObtained(reward),
  );
  if (unclaimed.length === 0) {
    const left = campaign.rewards.filter((reward) => !isRewardObtained(reward));
    // A reward of a farmed type that is still outside the scope is a skipped one.
    if (left.some((reward) => rewardMatchesTypes(reward, filter)))
      return rejected("rewards_skipped");
    return rejected(
      isRewardFilterNarrowed(filter, campaign.platform) && left.length > 0
        ? "reward_types_obtained"
        : "no_unclaimed_rewards",
    );
  }
  // Its own group farms nothing, but the pinned kinds would farm it: "not
  // pinned", judged after the filter so a campaign no pin would farm says what
  // misses first (#731).
  if (awaitsPin(campaign, settings)) return rejected("not_pinned");

  // Judged last, so "not picked" names exactly the campaigns a pick would start
  // farming, and any other blocker is reported as itself.
  const farmable: CampaignFarmingEvaluation = awaitsPick(campaign.id, platformSettings)
    ? rejected("not_picked")
    : { farmable: true };
  const blockers: Rejection[] = [];
  for (const reward of unclaimed) {
    if (reward.preconditionsMet === false) {
      blockers.push(rewardRejected("reward_prerequisites_unmet", reward));
      continue;
    }
    const startsAt = parsedTime(reward.availableFrom);
    if (startsAt !== undefined && now < startsAt) {
      blockers.push(rewardRejected("reward_not_started", reward));
      continue;
    }
    const endsAt = parsedTime(reward.availableUntil);
    if (endsAt !== undefined && now >= endsAt) {
      blockers.push(rewardRejected("reward_window_ended", reward));
      continue;
    }
    if (canClaimReward(reward, now)) return farmable;
    if (isWatchReward(reward) && isRewardAvailableToEarn(reward, now)) {
      const feasibility = rewardFeasibility(
        campaign,
        reward,
        settings.skipUnfinishableRewards,
        settings.deadlineSafetyMarginMinutes,
        now,
      );
      if (feasibility.kind !== "insufficient_time") return farmable;
      blockers.push({
        ...rewardRejected("insufficient_time", reward),
        deadline: feasibility.deadline,
        remainingMinutes: feasibility.remainingMinutes,
        availableMinutes: feasibility.availableMilliseconds / 60_000,
        marginMinutes: feasibility.marginMinutes,
      });
      continue;
    }
    blockers.push(
      rewardRejected(
        isSubscriptionReward(reward) ? "subscription_required" : "action_required",
        reward,
      ),
    );
  }

  return selectRepresentativeRewardBlocker(blockers);
}

export type CampaignFarmingRejection = Rejection;

// Blockers only the user can clear, on the platform or elsewhere: no setting
// in Lurkloot makes these campaigns farmable (#677).
export const OUTSIDE_ACTION_REJECTION_CODES: ReadonlySet<CampaignFarmingRejectionCode> = new Set([
  "twitch_link_required",
  "reward_prerequisites_unmet",
  "subscription_required",
  "action_required",
]);

// Every blocker a user would meet in turn, fixing each one Lurkloot can fix
// (#677): the evaluation, replayed with each settings blocker lifted. It ends
// at a blocker no setting lifts, or once the campaign would be farmable, so a
// "Pin" or "Include" that is not enough on its own can say what comes next.
// The first entry is always evaluateCampaignFarming's answer.
export function campaignFarmingBlockers(
  campaign: DropCampaign,
  settings: EngineSettings,
  options: CampaignFarmingEvaluationOptions = {},
): Rejection[] {
  const blockers: Rejection[] = [];
  let current: EngineSettings | undefined = settings;
  while (current) {
    const evaluation = evaluateCampaignFarming(campaign, current, options);
    if (evaluation.farmable) break;
    blockers.push(evaluation);
    current = withBlockerLifted(campaign, current, evaluation.code);
  }
  return blockers;
}

// The settings with this campaign's blocker lifted, or undefined when no
// setting can lift it. Each case clears a blocker evaluateCampaignFarming
// checks before it, so the replay always moves on.
function withBlockerLifted(
  campaign: DropCampaign,
  settings: EngineSettings,
  code: CampaignFarmingRejectionCode,
): EngineSettings | undefined {
  const withPlatform = (
    patch: Partial<EngineSettings["platform"][typeof campaign.platform]>,
  ): EngineSettings => ({
    ...settings,
    platform: {
      ...settings.platform,
      [campaign.platform]: { ...settings.platform[campaign.platform], ...patch },
    },
  });
  switch (code) {
    case "excluded":
      return withPlatform({
        excludedCampaignIds: settings.platform[campaign.platform].excludedCampaignIds.filter(
          (id) => id !== campaign.id,
        ),
      });
    case "not_pinned":
      return withPlatform({
        campaignPins: [...settings.platform[campaign.platform].campaignPins, campaign.id],
      });
    case "not_picked":
      return withPlatform({
        pickedCampaignIds: [...settings.platform[campaign.platform].pickedCampaignIds, campaign.id],
      });
    case "reward_type_filtered":
    case "reward_types_obtained":
      // The default filter cannot lift a miss it would make itself (a reward of
      // a kind the platform never farms); ending here keeps the replay finite.
      // Reset clears every group, so it can lift a miss while any part of the
      // filter is narrowed.
      if (
        !isRewardFilterNarrowed(
          settings.platform[campaign.platform].rewardFilter,
          campaign.platform,
        )
      )
        return undefined;
      return withPlatform({ rewardFilter: defaultRewardFilter(campaign.platform) });
    case "rewards_skipped":
      return withPlatform(
        withoutCampaignSkipsPatch(settings.platform[campaign.platform], campaign.id),
      );
    case "unlinked_campaigns_disabled":
      // "Farm last" is the smallest step that farms it: it queues the campaign
      // without moving it ahead of the linked ones.
      return withPlatform({ unlinkedCampaigns: "last" });
    case "category_blocked":
      return withPlatform({ blockedCategories: [] });
    case "category_filtered":
      return withPlatform({ categoryMode: "all" });
    case "insufficient_time":
      return { ...settings, skipUnfinishableRewards: false };
    default:
      return undefined;
  }
}
