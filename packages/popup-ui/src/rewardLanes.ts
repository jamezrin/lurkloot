import type { DropCampaign, Platform } from "@lurkloot/shared/models";

// A lane the user picked (#904), shown as equipped before the campaign says so.
export interface PendingRewardLane {
  platform: Platform;
  campaignId: string;
  track: string;
  lane: string;
  // Tells a pick from a later one on the same track.
  requestId: number;
  // When the platform took the lane. Until then the pick is in flight.
  selectedAt?: number;
}

// How long a taken lane is shown over a campaign that still names another.
// The refresh that follows the pick normally lands within seconds; past this,
// what the platform last reported wins again.
export const PENDING_REWARD_LANE_MS = 120_000;

// Drops each pick the snapshot has caught up with: its lane shows as equipped,
// its campaign or track is gone, or it was taken too long ago. Returns the same
// object when nothing changed, so a poll with nothing to settle re-renders
// nothing.
export function settlePendingRewardLanes(
  pending: Readonly<Record<string, PendingRewardLane>>,
  campaigns: Readonly<Record<Platform, readonly DropCampaign[]>>,
  now: number,
): Readonly<Record<string, PendingRewardLane>> {
  let settled: Record<string, PendingRewardLane> | undefined;
  for (const [key, pick] of Object.entries(pending)) {
    const choice = campaigns[pick.platform]
      .find((campaign) => campaign.id === pick.campaignId)
      ?.laneChoices?.find((item) => item.track === pick.track);
    const caughtUp =
      !choice
      || choice.lanes.some((lane) => lane.lane === pick.lane && lane.equipped)
      || (pick.selectedAt !== undefined && now - pick.selectedAt > PENDING_REWARD_LANE_MS);
    if (!caughtUp) continue;
    settled ??= { ...pending };
    delete settled[key];
  }
  return settled ?? pending;
}
