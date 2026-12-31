import type { CampaignMode, DropCampaign, PlatformSettings } from "./models";
import { isRewardObtained } from "./rewards";

export const CAMPAIGN_MODES: readonly CampaignMode[] = ["all", "picked"];

export const DEFAULT_CAMPAIGN_MODE: CampaignMode = "all";

export function normalizeCampaignMode(value: unknown): CampaignMode {
  return CAMPAIGN_MODES.find((mode) => mode === value) ?? DEFAULT_CAMPAIGN_MODE;
}

export type CampaignChoiceSettings = Pick<
  PlatformSettings,
  "campaignMode" | "pickedCampaignIds" | "excludedCampaignIds" | "campaignPins"
>;
export type CampaignChoicePatch = Partial<CampaignChoiceSettings>;

// Whether the campaign is held back until the user picks it. An exclusion is
// checked separately and wins over a pick.
export function awaitsPick(
  campaignId: string,
  settings: Pick<PlatformSettings, "campaignMode" | "pickedCampaignIds">,
): boolean {
  return settings.campaignMode === "picked" && !settings.pickedCampaignIds.includes(campaignId);
}

const without = (ids: readonly string[], id: string): string[] =>
  ids.filter((entry) => entry !== id);

// The Farm button. Picking lifts an exclusion, so the two lists never hold the
// same campaign; an id in both (a hand-edited config) is excluded, so Farm
// picks it rather than un-picking it.
export function togglePickPatch(settings: CampaignChoiceSettings, id: string): CampaignChoicePatch {
  const picked =
    settings.pickedCampaignIds.includes(id) && !settings.excludedCampaignIds.includes(id);
  const others = without(settings.pickedCampaignIds, id);
  return {
    pickedCampaignIds: picked ? others : [...others, id],
    excludedCampaignIds: without(settings.excludedCampaignIds, id),
  };
}

// The Exclude button. It drops the pick both ways: undoing an exclusion leaves
// the campaign undecided.
export function toggleExclusionPatch(
  settings: CampaignChoiceSettings,
  id: string,
): CampaignChoicePatch {
  const others = without(settings.excludedCampaignIds, id);
  return {
    pickedCampaignIds: without(settings.pickedCampaignIds, id),
    excludedCampaignIds: settings.excludedCampaignIds.includes(id) ? others : [...others, id],
  };
}

// Switching to "picked" also picks what the user pinned or already started, so
// work under way is not dropped. `openCampaigns` are the platform's campaigns
// that are neither completed nor expired. Switching back keeps both lists.
export function campaignModePatch(
  settings: CampaignChoiceSettings,
  mode: CampaignMode,
  openCampaigns: readonly Pick<DropCampaign, "id" | "rewards">[],
): CampaignChoicePatch {
  if (mode !== "picked") return { campaignMode: mode };
  const underWay = openCampaigns
    .filter(
      ({ id, rewards }) =>
        !settings.excludedCampaignIds.includes(id)
        && (settings.campaignPins.includes(id)
          || rewards.some((reward) => reward.watchedMinutes > 0 || isRewardObtained(reward))),
    )
    .map(({ id }) => id);
  return {
    campaignMode: mode,
    pickedCampaignIds: [...new Set([...settings.pickedCampaignIds, ...underWay])],
  };
}
