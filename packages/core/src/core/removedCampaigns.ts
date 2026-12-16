import {
  appliesToAccount,
  isCampaignFinishedForDisplay,
  isCampaignOver,
  removalsOf,
} from "@lurkloot/shared/campaignFilters";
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
// Records are per account: removing a campaign on one account leaves another
// account's copy of it, stored or kept, alone.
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

// The signed-in account, else (a lost sign-in, a sign-out) the one whose
// campaigns were stored last: the account the popup shows, so the one a removal
// is recorded for and whose claims the next refresh reads.
export function shownAccountId(state: SchedulerState, platform: Platform): string | undefined {
  return state.authHealth[platform]?.accountId ?? state.campaignAccounts?.[platform];
}

// The account whose list is stored. It differs from the signed-in one only
// while a check has found another account signed in and no refresh has
// replaced the list yet.
function storedAccountId(state: SchedulerState, platform: Platform): string | undefined {
  return state.campaignAccounts?.[platform] ?? state.authHealth[platform]?.accountId;
}

// The ids recorded as removed for an account: its own records, and those
// without an account.
function recordedFor(
  records: readonly RemovedCampaign[],
  accountId: string | undefined,
): Set<string> {
  return new Set(
    records
      .filter((record) => record.accountId === undefined || record.accountId === accountId)
      .map(({ id }) => id),
  );
}

function recordFor(id: string, accountId: string | undefined, claimed: ClaimedRewardRecord[]) {
  return { id, claimed, ...(accountId ? { accountId } : {}) };
}

// Deletes every removed campaign that is over from the stored campaigns and the
// campaign history. The state transaction runs it on each commit, so no writer
// can store one again. A record drops only the campaigns of its own account
// (appliesToAccount): the stored ones while their list is that account's, and
// the kept ones kept under it. A campaign's claims move to its record as it goes
// (see rememberedClaims).
export function dropRemovedCampaigns(state: SchedulerState): SchedulerState {
  let next = state;
  for (const platform of PLATFORMS) {
    const records = state.removedCampaigns?.[platform];
    if (!records?.length) continue;
    const owner = storedAccountId(state, platform);
    const campaigns = state.campaigns[platform];
    const kept = withoutRemovedCampaigns(campaigns, removalsOf(records, owner));
    const history = state.campaignHistory?.[platform] ?? [];
    const keptHistory = history.filter(
      ({ campaign, accountId }) =>
        !isCampaignOver(campaign)
        || !records.some(
          (record) => record.id === campaign.id && appliesToAccount(record.accountId, accountId),
        ),
    );
    if (kept === campaigns && keptHistory.length === history.length) continue;
    const keptStored = new Set(kept);
    const droppedStored = campaigns.filter((campaign) => !keptStored.has(campaign));
    const keptEntries = new Set(keptHistory);
    const droppedHistory = history.filter((entry) => !keptEntries.has(entry));
    if (droppedHistory.length > 0) {
      const campaignHistory = { ...next.campaignHistory };
      if (keptHistory.length > 0) campaignHistory[platform] = keptHistory;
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
          // The claims of the campaigns this record dropped, of its own account
          // (or the stored list's, for a record without one). A stored campaign
          // comes last, so its claims win over a kept copy's.
          const account = record.accountId ?? owner;
          const sources = [
            ...droppedHistory
              .filter((entry) => entry.campaign.id === record.id && isHistoryOf(entry, account))
              .map(({ campaign }) => campaign),
            ...(appliesToAccount(record.accountId, owner)
              ? droppedStored.filter(({ id }) => id === record.id)
              : []),
          ];
          if (sources.length === 0) return record;
          const claimed = new Map(record.claimed.map((reward) => [reward.id, reward]));
          for (const campaign of sources)
            for (const reward of campaign.rewards) {
              if (reward.status === "claimed" && (reward.claimKey || reward.claimId))
                claimed.set(reward.id, claimedRecord(reward));
            }
          return { ...record, claimed: [...claimed.values()] };
        }),
      },
    };
  }
  return next;
}

// Removes the named campaigns for the account shown. An id that is not a stored
// campaign, or one kept for that account, that is over is ignored: the popup may
// have listed it a moment ago.
export function removeCampaigns(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
): SchedulerState {
  const requested = new Set(ids);
  const accountId = shownAccountId(state, platform);
  const records = state.removedCampaigns?.[platform] ?? [];
  const recorded = recordedFor(records, accountId);
  const over = new Set(
    [
      ...state.campaigns[platform],
      ...(state.campaignHistory?.[platform] ?? [])
        .filter((entry) => isHistoryOf(entry, accountId))
        .map(({ campaign }) => campaign),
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
        ...[...over].filter((id) => !recorded.has(id)).map((id) => recordFor(id, accountId, [])),
      ],
    },
  });
}

// The claims an earlier check recorded, for preserveClaimedRewards: those of
// the stored campaigns, of the kept ones and of the removed ones. Twitch can
// stop reporting a claim, and without the removed ones' a finished campaign
// would then read as unfinished and come back. A stored campaign's own claims
// win, then a kept one's. Only the signed-in account's kept campaigns and
// removal records count: another account's claims are not this one's.
export function rememberedClaims(state: SchedulerState, platform: Platform): ClaimHistory[] {
  const accountId = shownAccountId(state, platform);
  return [
    ...(removalsOf(state.removedCampaigns?.[platform], accountId) ?? []).map(({ claimed }) => ({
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
    // One record per account and campaign.
    const records = new Map<string, RemovedCampaign>();
    for (const entry of entries as (Partial<RemovedCampaign> | null)[]) {
      if (typeof entry?.id !== "string" || !entry.id) continue;
      const claimed = Array.isArray(entry.claimed) ? entry.claimed : [];
      const accountId =
        typeof entry.accountId === "string" && entry.accountId ? entry.accountId : undefined;
      records.set(
        `${accountId ?? ""}\n${entry.id}`,
        recordFor(
          entry.id,
          accountId,
          claimed.filter((reward) => typeof reward?.id === "string").map(claimedRecord),
        ),
      );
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
  const accountId = shownAccountId(state, platform);
  const records = state.removedCampaigns?.[platform] ?? [];
  const recorded = recordedFor(records, accountId);
  // Judged with the subscription marks applied, as the popup lists it: a kept
  // campaign never has them stored, and a stored one only after the next check.
  const marks = settings.platform[platform].subscribedRewardMarks ?? [];
  // One per id, a stored campaign before a kept copy of it.
  const candidates = new Map<string, DropCampaign>();
  for (const campaign of [
    ...state.campaigns[platform],
    ...(state.campaignHistory?.[platform] ?? [])
      .filter((entry) => isHistoryOf(entry, accountId))
      .map(({ campaign }) => campaign),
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
        ...finished.map(({ id, rewards }) =>
          recordFor(
            id,
            accountId,
            rewards
              .filter(
                ({ status, claimKey, claimId }) => status === "claimed" && (claimKey || claimId),
              )
              .map(claimedRecord),
          ),
        ),
      ],
    },
  };
}
