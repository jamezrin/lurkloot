import type { DropCampaign, PlatformSettings, SkippedReward } from "./models";
import { asRecord } from "./records";

// Far above what a user skips by hand; it only bounds a list that nothing else
// shortens (skips of campaigns without an end).
export const MAX_SKIPPED_REWARDS = 500;

// Long, because a campaign can be extended while no save notes its new end. A
// skip kept too long costs nothing, but one forgotten too early farms what the
// user refused.
const FORGET_AFTER_END_MS = 30 * 24 * 60 * 60_000;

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

// The skips as they stand now. One whose campaign is listed (`listedEnds`, its
// end by campaign id) takes over that end, since a platform can move it. One
// whose campaign is listed nowhere goes once that end is long past. Neither is
// proof on its own: a failed refresh or a lost sign-in empties the list too. An
// unchanged list is returned as it was.
export function refreshSkippedRewards(
  skips: SkippedReward[],
  listedEnds: ReadonlyMap<string, string | undefined>,
  now: number,
): SkippedReward[] {
  const kept = skips.flatMap((skip): SkippedReward[] => {
    if (!listedEnds.has(skip.campaignId)) {
      const gone = skip.endsAt && Date.parse(skip.endsAt) + FORGET_AFTER_END_MS <= now;
      return gone ? [] : [skip];
    }
    const endsAt = listedEnds.get(skip.campaignId);
    if (!endsAt || endsAt === skip.endsAt || Number.isNaN(Date.parse(endsAt))) return [skip];
    return [{ ...skip, endsAt }];
  });
  return kept.length === skips.length && kept.every((skip, index) => skip === skips[index])
    ? skips
    : kept;
}
