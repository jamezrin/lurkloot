import type { DropCampaign, PlatformSettings, SkippedReward } from "./models";
import { asRecord } from "./records";

// Far above what a user skips by hand; it only bounds a list that nothing else
// shortens (skips of campaigns without an end).
export const MAX_SKIPPED_REWARDS = 500;

// Rewards can stay claimable for a day after the campaign's end.
const FORGET_AFTER_END_MS = 24 * 60 * 60_000;

export type SkippedRewardSettings = Pick<PlatformSettings, "skippedRewards">;
type SkippedRewardPatch = Required<SkippedRewardSettings>;

const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

// Ids are matched verbatim, so they are trimmed but never lowercased. An entry
// missing either id is dropped, and one with an unreadable end loses the end.
export function normalizeSkippedRewards(value: unknown): SkippedReward[] {
  if (!Array.isArray(value)) return [];
  const skips: SkippedReward[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = asRecord(entry);
    const campaignId = trimmed(record?.campaignId);
    const rewardId = trimmed(record?.rewardId);
    const key = `${campaignId}\n${rewardId}`;
    if (!campaignId || !rewardId || seen.has(key)) continue;
    seen.add(key);
    const endsAt = trimmed(record?.endsAt);
    skips.push({
      campaignId,
      rewardId,
      ...(Number.isNaN(Date.parse(endsAt)) ? {} : { endsAt }),
    });
  }
  return skips.slice(-MAX_SKIPPED_REWARDS);
}

export function skippedRewardIds(settings: SkippedRewardSettings, campaignId: string): string[] {
  return (settings.skippedRewards ?? [])
    .filter((skip) => skip.campaignId === campaignId)
    .map(({ rewardId }) => rewardId);
}

// The Skip button on a reward, and its Undo.
export function toggleSkippedRewardPatch(
  settings: SkippedRewardSettings,
  campaign: Pick<DropCampaign, "id" | "endsAt">,
  rewardId: string,
): SkippedRewardPatch {
  const skips = settings.skippedRewards ?? [];
  const others = skips.filter(
    (skip) => skip.campaignId !== campaign.id || skip.rewardId !== rewardId,
  );
  if (others.length < skips.length) return { skippedRewards: others };
  const skip = { campaignId: campaign.id, rewardId, endsAt: campaign.endsAt };
  return { skippedRewards: normalizeSkippedRewards([...others, skip]) };
}

// Undoes every skip of one campaign.
export function withoutCampaignSkipsPatch(
  settings: SkippedRewardSettings,
  campaignId: string,
): SkippedRewardPatch {
  return {
    skippedRewards: (settings.skippedRewards ?? []).filter(
      (skip) => skip.campaignId !== campaignId,
    ),
  };
}

// Whether the campaign of a skip ended long enough ago to be gone. One stored
// without an end never is.
export function hasSkipExpired({ endsAt }: SkippedReward, now: number): boolean {
  return endsAt !== undefined && Date.parse(endsAt) + FORGET_AFTER_END_MS <= now;
}

// The skips without those of campaigns that are gone: expired, and listed
// nowhere (`listedCampaignIds`). Absence alone proves nothing, since a failed
// refresh or a lost sign-in empties the list; nor does the end, which a platform
// can move.
export function forgetSkippedRewards(
  skips: readonly SkippedReward[],
  listedCampaignIds: ReadonlySet<string>,
  now: number,
): SkippedReward[] {
  return skips.filter(
    (skip) => !hasSkipExpired(skip, now) || listedCampaignIds.has(skip.campaignId),
  );
}
