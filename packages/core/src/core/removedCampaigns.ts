import { isCampaignFinishedForDisplay, isCampaignOver } from "@lurkloot/shared/campaignFilters";
import { applySubscriptionMarks } from "@lurkloot/shared/rewards";
import { isHistoryOf } from "./campaignHistory";
import {
  PLATFORMS,
  type ClaimedRewardRecord,
  type DropCampaign,
  type DropReward,
  type EngineSettings,
  type Platform,
  type RemovedCampaign,
  type SchedulerState,
} from "@lurkloot/shared/models";

// Campaigns the user removed from Completed (#1238). Removing one deletes it
// from the stored campaigns, or from the campaign history (campaignHistory.ts),
// and records its id, because the platform may report it again: a refresh
// would otherwise store it again.
//
// A record only ever keeps out a campaign that is finished or expired. One that
// has a reward to earn again is stored like any other, so Lurkloot never skips
// a reward without showing it, and it is dropped again once it ends.

// What preserveClaimedRewards reads from the campaigns of an earlier check.
export interface ClaimHistory {
  readonly rewards: readonly Pick<DropReward, "id" | "status" | "claimKey" | "claimId">[];
}

function claimedRecord({ id, claimKey, claimId }: ClaimedRewardRecord): ClaimedRewardRecord {
  return { id, ...(claimKey ? { claimKey } : {}), ...(claimId ? { claimId } : {}) };
}

// The campaigns `removed` lets through: all but the removed ones that are over.
export function withoutRemovedCampaigns(
  campaigns: DropCampaign[],
  removed: readonly RemovedCampaign[] | undefined,
): DropCampaign[] {
  if (!removed?.length) return campaigns;
  const ids = new Set(removed.map(({ id }) => id));
  const kept = campaigns.filter((campaign) => !(ids.has(campaign.id) && isCampaignOver(campaign)));
  return kept.length === campaigns.length ? campaigns : kept;
}

// Deletes every removed campaign that is over from the stored campaigns and the
// campaign history. The state transaction runs it on each commit, so no writer
// can store one again. A campaign's claims move to its record as it goes (see
// rememberedClaims).
export function dropRemovedCampaigns(state: SchedulerState): SchedulerState {
  let next = state;
  for (const platform of PLATFORMS) {
    const records = state.removedCampaigns?.[platform];
    const campaigns = state.campaigns[platform];
    const kept = withoutRemovedCampaigns(campaigns, records);
    const history = state.campaignHistory?.[platform] ?? [];
    const keptHistory = withoutRemovedCampaigns(
      history.map(({ campaign }) => campaign),
      records,
    );
    if (!records || (kept === campaigns && keptHistory.length === history.length)) continue;
    const keptIds = new Set([...kept, ...keptHistory].map(({ id }) => id));
    // A stored campaign wins over a kept copy of it, which may be another
    // account's.
    const dropped = new Map(
      [...history.map(({ campaign }) => campaign), ...campaigns]
        .filter(({ id }) => !keptIds.has(id))
        .map((campaign) => [campaign.id, campaign]),
    );
    if (keptHistory.length !== history.length) {
      const remaining = history.filter(({ campaign }) => keptIds.has(campaign.id));
      const campaignHistory = { ...next.campaignHistory };
      if (remaining.length > 0) campaignHistory[platform] = remaining;
      else delete campaignHistory[platform];
      next = {
        ...next,
        campaignHistory: Object.keys(campaignHistory).length > 0 ? campaignHistory : undefined,
      };
    }
    next = {
      ...next,
      campaigns: { ...next.campaigns, [platform]: kept },
      removedCampaigns: {
        ...next.removedCampaigns,
        [platform]: records.map((record) => {
          const campaign = dropped.get(record.id);
          if (!campaign) return record;
          const claimed = new Map(record.claimed.map((reward) => [reward.id, reward]));
          for (const reward of campaign.rewards) {
            if (reward.status === "claimed" && (reward.claimKey || reward.claimId))
              claimed.set(reward.id, claimedRecord(reward));
          }
          return { id: record.id, claimed: [...claimed.values()] };
        }),
      },
    };
  }
  return next;
}

// Removes the named campaigns. An id that is not a stored or kept campaign that
// is over is ignored: the popup may have listed it a moment ago.
export function removeCampaigns(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
): SchedulerState {
  const requested = new Set(ids);
  const records = state.removedCampaigns?.[platform] ?? [];
  const recorded = new Set(records.map(({ id }) => id));
  const over = new Set(
    [
      ...state.campaigns[platform],
      ...(state.campaignHistory?.[platform] ?? []).map(({ campaign }) => campaign),
    ]
      .filter((campaign) => requested.has(campaign.id) && isCampaignOver(campaign))
      .map(({ id }) => id),
  );
  if (over.size === 0) return state;
  return dropRemovedCampaigns({
    ...state,
    removedCampaigns: {
      ...state.removedCampaigns,
      [platform]: [
        ...records,
        ...[...over].filter((id) => !recorded.has(id)).map((id) => ({ id, claimed: [] })),
      ],
    },
  });
}

// The claims an earlier check recorded, for preserveClaimedRewards: those of
// the stored campaigns, of the kept ones and of the removed ones. Twitch can
// stop reporting a claim, and without the removed ones' a finished campaign
// would then read as unfinished and come back. A stored campaign's own claims
// win, then a kept one's. Only the signed-in account's kept campaigns count:
// another account's claims are not this one's.
export function rememberedClaims(state: SchedulerState, platform: Platform): ClaimHistory[] {
  const accountId = state.authHealth[platform]?.accountId ?? state.campaignAccounts?.[platform];
  return [
    ...(state.removedCampaigns?.[platform] ?? []).map(({ claimed }) => ({
      rewards: claimed.map((reward) => ({ ...reward, status: "claimed" as const })),
    })),
    ...(state.campaignHistory?.[platform] ?? [])
      .filter((entry) => isHistoryOf(entry, accountId))
      .map(({ campaign }) => campaign),
    ...state.campaigns[platform],
  ];
}

// The stored records, with anything unreadable left out.
export function normalizeRemovedCampaigns(value: unknown): SchedulerState["removedCampaigns"] {
  if (!value || typeof value !== "object") return undefined;
  const normalized: NonNullable<SchedulerState["removedCampaigns"]> = {};
  for (const platform of PLATFORMS) {
    const entries = (value as Partial<Record<Platform, unknown>>)[platform];
    if (!Array.isArray(entries)) continue;
    const records = new Map<string, RemovedCampaign>();
    for (const entry of entries as (Partial<RemovedCampaign> | null)[]) {
      if (typeof entry?.id !== "string" || !entry.id) continue;
      const claimed = Array.isArray(entry.claimed) ? entry.claimed : [];
      records.set(entry.id, {
        id: entry.id,
        claimed: claimed.filter((reward) => typeof reward?.id === "string").map(claimedRecord),
      });
    }
    if (records.size > 0) normalized[platform] = [...records.values()];
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

// Records as removed the named campaigns the Rewards to farm choices finish
// (completedByRewardFilter) while they still run. Unlike one that is over, such
// a campaign stays stored and farmed like any other: the popup hides it only
// while those choices finish it (isRemovedFromCompleted), so a change of choices
// that leaves it a reward to farm brings it back to the Queue, and
// dropRemovedCampaigns deletes it once it is over. A kept campaign
// (campaignHistory.ts) counts too: Completed lists it while it runs, once the
// platform has stopped reporting it. Any other id is ignored. The record keeps
// the claims known now, as the history may lose the campaign first (its cap,
// or keepFinishedCampaigns turned off); dropRemovedCampaigns adds later ones.
export function removeCampaignsFinishedByChoices(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
  settings: EngineSettings,
): SchedulerState {
  const requested = new Set(ids);
  const records = state.removedCampaigns?.[platform] ?? [];
  const recorded = new Set(records.map(({ id }) => id));
  // Judged with the subscription marks applied, as the popup lists it: a kept
  // campaign never has them stored, and a stored one only after the next check.
  const marks = settings.platform[platform].subscribedRewardMarks ?? [];
  // One per id, a stored campaign before a kept copy of it.
  const candidates = new Map<string, DropCampaign>();
  for (const campaign of [
    ...state.campaigns[platform],
    ...(state.campaignHistory?.[platform] ?? []).map(({ campaign }) => campaign),
  ])
    if (!candidates.has(campaign.id)) candidates.set(campaign.id, campaign);
  const finished = [...candidates.values()].filter(
    (campaign) =>
      requested.has(campaign.id)
      && !recorded.has(campaign.id)
      && !isCampaignOver(campaign)
      && isCampaignFinishedForDisplay(applySubscriptionMarks(campaign, marks), settings),
  );
  if (finished.length === 0) return state;
  return {
    ...state,
    removedCampaigns: {
      ...state.removedCampaigns,
      [platform]: [
        ...records,
        ...finished.map(({ id, rewards }) => ({
          id,
          claimed: rewards
            .filter(
              ({ status, claimKey, claimId }) => status === "claimed" && (claimKey || claimId),
            )
            .map(claimedRecord),
        })),
      ],
    },
  };
}
