import { completedCampaignOwner } from "@lurkloot/shared/campaignFilters";
import { campaignsSetAside } from "@lurkloot/shared/campaignHolds";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { settingsOf } from "./accountSettings";
import { useRenderAt } from "./campaignHistoryClock";

// Until when each campaign of the viewed account is set aside, by campaign id.
export function shownCampaignHolds(
  snapshot: RuntimeSnapshot | null,
  platform: Platform,
  now: number,
): ReadonlyMap<string, string> {
  const holds = snapshot?.state.campaignHolds?.[platform];
  if (!snapshot || !holds?.length) return new Map();
  const { campaignPins } = mergeSettings(settingsOf(snapshot, platform)).platform[platform];
  const accountId = completedCampaignOwner(snapshot.state, platform);
  return campaignsSetAside(holds, { pins: campaignPins, accountId }, now);
}

// Re-renders when a campaign stops being set aside, which changes nothing in
// the snapshot while farming is paused.
export function useCampaignHoldClock(snapshot: RuntimeSnapshot | null, platform: Platform): void {
  const ends = [...shownCampaignHolds(snapshot, platform, Date.now()).values()].map(Date.parse);
  useRenderAt(ends.length > 0 ? Math.min(...ends) : undefined);
}
