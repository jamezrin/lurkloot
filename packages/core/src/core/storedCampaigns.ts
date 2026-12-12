import {
  type DropCampaign,
  type DropReward,
  REWARD_BENEFIT_TYPES,
  type RewardBenefit,
  type RewardBenefitType,
  type SchedulerState,
} from "@lurkloot/shared/models";

// Campaigns stored before LurkLoot had its own benefit vocabulary (#1073) carry
// each benefit's type in Twitch's spelling as `distributionType`, and the first
// benefit's type again on the reward as `benefitType` (campaigns stored before
// `benefits` existed carry only that). They are converted here, where both the
// extension and the CLI load their state (mergeSchedulerState), so nothing else
// ever reads the old shape. A campaign already in the current shape comes out
// unchanged; the next refresh replaces it with a freshly parsed one anyway.

// Frozen: the spellings older builds stored, not a live platform mapping.
const STORED_BENEFIT_TYPES: Readonly<Record<string, RewardBenefitType>> = {
  BADGE: "badge",
  EMOTE: "emote",
  CODE: "code",
  DIRECT_ENTITLEMENT: "item",
  POOL: "pool",
  UNKNOWN: "unknown",
};

type StoredBenefit = Omit<RewardBenefit, "type"> & { type?: string; distributionType?: string };
type StoredReward = Omit<DropReward, "benefits"> & {
  benefits?: StoredBenefit[];
  benefitType?: string;
};

function benefitType(stored: string | undefined): RewardBenefitType | undefined {
  if (!stored) return undefined;
  if ((REWARD_BENEFIT_TYPES as readonly string[]).includes(stored))
    return stored as RewardBenefitType;
  return STORED_BENEFIT_TYPES[stored] ?? "unknown";
}

function normalizeBenefit({ distributionType, type, ...benefit }: StoredBenefit): RewardBenefit {
  const normalized = benefitType(type ?? distributionType);
  return { ...benefit, ...(normalized ? { type: normalized } : {}) };
}

function normalizeReward({ benefitType: legacy, benefits, ...reward }: StoredReward): DropReward {
  const legacyType = benefitType(legacy);
  const normalized =
    benefits?.map(normalizeBenefit)
    ?? (legacyType
      ? [
          {
            name: reward.name,
            ...(reward.imageUrl ? { imageUrl: reward.imageUrl } : {}),
            type: legacyType,
          },
        ]
      : undefined);
  return { ...reward, ...(normalized ? { benefits: normalized } : {}) };
}

function normalizeCampaign(campaign: DropCampaign): DropCampaign {
  const rewards = campaign.rewards as unknown as StoredReward[] | undefined;
  return Array.isArray(rewards) ? { ...campaign, rewards: rewards.map(normalizeReward) } : campaign;
}

export function normalizeStoredCampaigns(
  campaigns: SchedulerState["campaigns"],
): SchedulerState["campaigns"] {
  return Object.fromEntries(
    Object.entries(campaigns).map(([platform, list]) => [
      platform,
      Array.isArray(list) ? list.map(normalizeCampaign) : list,
    ]),
  ) as SchedulerState["campaigns"];
}
