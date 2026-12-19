import {
  appliesToAccount,
  completedCampaignOwner,
  isCampaignFinishedForDisplay,
  isCampaignOver,
  accountCampaignKey,
  removalsOf,
  removedAccountId,
  removedCampaignId,
  shownAccountId,
  storedAccountId,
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
// account's copy of it, stored or kept, alone. The record's id carries the
// account (accountCampaignKey), so an older build that reads it cannot merge it
// into a record for every account.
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

// What tells one claim from another: its key, else its claim id, as
// preserveClaimedRewards matches them. Two accounts' claims on the same reward
// have different keys, so a record keeps both.
function claimIdentity({ id, claimKey, claimId }: ClaimedRewardRecord): string {
  return claimKey ? `key:${claimKey}` : claimId ? `id:${claimId}` : `reward:${id}`;
}

// The campaigns `removed` lets through: all but the removed ones that are over.
export function withoutRemovedCampaigns(
  campaigns: DropCampaign[],
  removed: readonly RemovedCampaign[] | undefined,
): DropCampaign[] {
  if (!removed?.length) return campaigns;
  const ids = new Set(removed.map(removedCampaignId));
  const kept = campaigns.filter((campaign) => !(ids.has(campaign.id) && isCampaignOver(campaign)));
  return kept.length === campaigns.length ? campaigns : kept;
}

function recordFor(
  campaignId: string,
  accountId: string | undefined,
  claimed: ClaimedRewardRecord[],
): RemovedCampaign {
  return { id: accountCampaignKey(campaignId, accountId), claimed };
}

// Whether `records` already keep the campaign out for the account: its own
// record, or one without an account.
function isRecorded(
  records: readonly RemovedCampaign[],
  campaignId: string,
  accountId: string | undefined,
): boolean {
  return records.some((record) => {
    const account = removedAccountId(record);
    return (
      removedCampaignId(record) === campaignId && (account === undefined || account === accountId)
    );
  });
}

// The named campaigns with the account each is removed for, and the campaign
// that account has under the id: the stored one, else its kept copy. A
// campaign whose owner is not the one the popup listed it under (`owners`) is
// left out: the list changed hands since. Any id neither stored nor kept for
// its owner is left out too.
function removalTargets(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
  owners: Readonly<Record<string, string>> | undefined,
): { campaign: DropCampaign; accountId: string | undefined }[] {
  const targets: { campaign: DropCampaign; accountId: string | undefined }[] = [];
  const accountId = completedCampaignOwner(state, platform);
  for (const id of new Set(ids)) {
    if (owners && owners[id] !== accountId) continue;
    const campaign =
      state.campaigns[platform].find((stored) => stored.id === id)
      ?? state.campaignHistory?.[platform]?.find(
        (entry) => entry.campaign.id === id && isHistoryOf(entry, accountId),
      )?.campaign;
    if (campaign) targets.push({ campaign, accountId });
  }
  return targets;
}

// Deletes every removed campaign that is over from the stored campaigns and the
// campaign history. The state transaction runs it on each commit, so no writer
// can store one again. A record drops only the campaigns of its own account
// (appliesToAccount): the stored ones while their list is that account's, and
// the kept ones kept under it. A record without an account drops every
// account's. A campaign's claims move to each record that drops it (see
// rememberedClaims).
export function dropRemovedCampaigns(state: SchedulerState): SchedulerState {
  let next = state;
  for (const platform of PLATFORMS) {
    const records = state.removedCampaigns?.[platform];
    if (!records?.length) continue;
    const owner = storedAccountId(state, platform);
    const campaigns = state.campaigns[platform];
    const kept = withoutRemovedCampaigns(campaigns, removalsOf(records, owner));
    const history = state.campaignHistory?.[platform] ?? [];
    const drops = (record: RemovedCampaign, campaignId: string, accountId: string | undefined) =>
      removedCampaignId(record) === campaignId
      && appliesToAccount(removedAccountId(record), accountId);
    const keptHistory = history.filter(
      ({ campaign, accountId }) =>
        !isCampaignOver(campaign)
        || !records.some((record) => drops(record, campaign.id, accountId)),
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
          // The claims of the campaigns this record drops, by the same test
          // that drops them, so none is deleted without its claims kept.
          const sources = [
            ...droppedHistory
              .filter((entry) => drops(record, entry.campaign.id, entry.accountId))
              .map(({ campaign }) => campaign),
            ...droppedStored.filter((campaign) => drops(record, campaign.id, owner)),
          ];
          if (sources.length === 0) return record;
          const claimed = new Map(record.claimed.map((reward) => [claimIdentity(reward), reward]));
          for (const campaign of sources)
            for (const reward of campaign.rewards) {
              if (reward.status === "claimed" && (reward.claimKey || reward.claimId))
                claimed.set(claimIdentity(reward), claimedRecord(reward));
            }
          return { ...record, claimed: [...claimed.values()] };
        }),
      },
    };
  }
  return next;
}

// Removes the named campaigns, each for the account it belongs to
// (removalTargets). One that is not over is ignored: the popup may have listed
// it a moment ago.
export function removeCampaigns(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
  owners?: Readonly<Record<string, string>>,
): SchedulerState {
  const records = state.removedCampaigns?.[platform] ?? [];
  const over = removalTargets(state, platform, ids, owners).filter(({ campaign }) =>
    isCampaignOver(campaign),
  );
  if (over.length === 0) return state;
  return dropRemovedCampaigns({
    ...state,
    removedCampaigns: {
      ...state.removedCampaigns,
      [platform]: [
        ...records,
        ...over
          .filter(({ campaign, accountId }) => !isRecorded(records, campaign.id, accountId))
          .map(({ campaign, accountId }) => recordFor(campaign.id, accountId, [])),
      ],
    },
  });
}

// A new sign-in can precede replacement of the stored campaigns. Only
// carry claims forward from a list belonging to the refresh's account.
export function campaignsForAccount(
  state: SchedulerState,
  platform: Platform,
  accountId: string | undefined,
): DropCampaign[] {
  return storedAccountId(state, platform) === accountId ? state.campaigns[platform] : [];
}

// The claims an earlier check recorded, for preserveClaimedRewards: those of
// the stored campaigns, of the kept ones and of the removed ones. Twitch can
// stop reporting a claim, and without the removed ones' a finished campaign
// would then read as unfinished and come back. A stored campaign's own claims
// win, then a kept one's. Only the signed-in account's kept campaigns and
// removal records count: another account's claims are not this one's. With
// keepFinishedCampaigns off the kept ones count for nothing, even before a
// failed deletion is retried.
export function rememberedClaims(
  state: SchedulerState,
  platform: Platform,
  settings: Pick<EngineSettings, "keepFinishedCampaigns">,
  accountId = shownAccountId(state, platform),
): ClaimHistory[] {
  return [
    ...(removalsOf(state.removedCampaigns?.[platform], accountId) ?? []).map(({ claimed }) => ({
      rewards: claimed.map((reward) => ({ ...reward, status: "claimed" as const })),
    })),
    ...(settings.keepFinishedCampaigns ? (state.campaignHistory?.[platform] ?? []) : [])
      .filter((entry) => isHistoryOf(entry, accountId))
      .map(({ campaign }) => campaign),
    ...campaignsForAccount(state, platform, accountId),
  ];
}

// The stored records, with anything unreadable left out. A record written with
// its account in a field of its own, as a build before accountCampaignKey did, has
// it moved into its id.
export function normalizeRemovedCampaigns(value: unknown): SchedulerState["removedCampaigns"] {
  if (!value || typeof value !== "object") return undefined;
  const normalized: NonNullable<SchedulerState["removedCampaigns"]> = {};
  for (const platform of PLATFORMS) {
    const entries = (value as Partial<Record<Platform, unknown>>)[platform];
    if (!Array.isArray(entries)) continue;
    // One record per account and campaign.
    const records = new Map<string, RemovedCampaign>();
    for (const entry of entries as (
      | (Partial<RemovedCampaign> & { accountId?: unknown })
      | null
    )[]) {
      if (typeof entry?.id !== "string" || !entry.id) continue;
      const claimed = Array.isArray(entry.claimed) ? entry.claimed : [];
      const accountId =
        removedAccountId({ id: entry.id })
        ?? (typeof entry.accountId === "string" && entry.accountId ? entry.accountId : undefined);
      const record = recordFor(
        removedCampaignId({ id: entry.id }),
        accountId,
        claimed.filter((reward) => typeof reward?.id === "string").map(claimedRecord),
      );
      records.set(record.id, record);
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
// platform has stopped reporting it. Each is recorded for the account it
// belongs to (removalTargets), and any other id is ignored. The record keeps
// the claims known now, as the history may lose the campaign first (its cap,
// or keepFinishedCampaigns turned off); dropRemovedCampaigns adds later ones.
export function removeCampaignsFinishedByChoices(
  state: SchedulerState,
  platform: Platform,
  ids: readonly string[],
  settings: EngineSettings,
  owners?: Readonly<Record<string, string>>,
): SchedulerState {
  const records = state.removedCampaigns?.[platform] ?? [];
  // Judged with the subscription marks applied, as the popup lists it: a kept
  // campaign never has them stored, and a stored one only after the next check.
  const marks = settings.platform[platform].subscribedRewardMarks ?? [];
  const finished = removalTargets(state, platform, ids, owners).filter(
    ({ campaign, accountId }) =>
      !isRecorded(records, campaign.id, accountId)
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
        ...finished.map(({ campaign, accountId }) =>
          recordFor(
            campaign.id,
            accountId,
            campaign.rewards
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
