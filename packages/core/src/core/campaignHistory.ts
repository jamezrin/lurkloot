import { isCampaignFinished } from "@lurkloot/shared/campaignFilters";
import { isRecord } from "@lurkloot/shared/records";
import { isRewardObtained } from "@lurkloot/shared/rewards";
import {
  PLATFORMS,
  type CampaignHistoryEntry,
  type DropCampaign,
  type Platform,
  type SchedulerState,
} from "@lurkloot/shared/models";

// Campaigns the platform stopped reporting after the account earned from them.
// Twitch reports a campaign only while it runs or while the account is part way
// through it, so one that is finished and over leaves every refresh, and with
// it the Completed list. The state transaction runs this on each commit,
// against the state it replaces: a campaign that leaves the stored list with a
// reward obtained, or finished, is kept here, under the account whose list it
// was, and one that account's list stores again is taken out, so an account's
// campaign is never in both. Another account seeing the same campaign leaves
// the entry alone: campaigns are the same for everyone, rewards are not. The
// popup lists the signed-in account's kept ones in Completed
// (campaignsWithHistory); farming never reads them.
//
// With keepFinishedCampaigns off nothing is kept, and what was kept is deleted.
// The transaction reads that setting only when a commit has a campaign to keep
// (hasCampaignsToKeep), and deletes the history when the setting is saved off.
//
// A platform whose sign-in is unavailable, or that is paused, has its list
// emptied, so its running campaigns land here too. They show only once they are
// finished or over, and leave again when the platform reports them.
//
// Each kept campaign carries the account it was earned on. Auth health carries
// the account id only while the sign-in is healthy, so campaignAccounts
// remembers the last one, for campaigns that leave after it was dropped.

// How many campaigns are kept per platform. The most recently finished are
// kept: the latest time a reward was obtained, or the end of the campaign.
export const MAX_CAMPAIGN_HISTORY = 100;

function hasHistory(campaign: DropCampaign): boolean {
  return isCampaignFinished(campaign) || campaign.rewards.some(isRewardObtained);
}

// The campaigns of `previous` that `next` no longer stores for the same account
// and that are worth keeping, by platform. A commit works them out once, for
// the settings read and the history both. A platform whose list is the same
// array has none, which skips most commits: they leave the lists alone.
//
// When the list changes hands (another account's refresh replaces it), every
// campaign worth keeping leaves, even one the new list has too: the new list
// holds the new account's rewards for it, not the old one's. A refresh of the
// same account's list lets go only of the campaigns it no longer has.
export type CampaignsLeaving = Partial<Record<Platform, DropCampaign[]>>;

export function campaignsLeaving(previous: SchedulerState, next: SchedulerState): CampaignsLeaving {
  const leaving: CampaignsLeaving = {};
  for (const platform of PLATFORMS) {
    const before = previous.campaigns[platform];
    const after = next.campaigns[platform];
    if (before === after || !Array.isArray(after) || !before?.length) continue;
    const from = previousOwner(previous, platform);
    const to = listOwner(previous, next, platform);
    const handedOver = from !== undefined && to !== undefined && from !== to;
    const present = new Set(after.map(({ id }) => id));
    const left = before.filter(
      (campaign) => (handedOver || !present.has(campaign.id)) && hasHistory(campaign),
    );
    if (left.length > 0) leaving[platform] = left;
  }
  return leaving;
}

// Whether a commit keeps a campaign, so whether it needs to know if keeping is
// on.
export function hasCampaignsToKeep(leaving: CampaignsLeaving): boolean {
  return PLATFORMS.some((platform) => (leaving[platform]?.length ?? 0) > 0);
}

// Whether `entry` is `accountId`'s. One kept while no account id was known is
// anyone's; with no account id known, only such an entry is.
export function isHistoryOf(entry: CampaignHistoryEntry, accountId: string | undefined): boolean {
  return entry.accountId === undefined || entry.accountId === accountId;
}

// The campaign without what only farming reads. The channel list is most of a
// Twitch campaign's size.
function trimmed({
  allowedChannels: _allowedChannels,
  connectionUrls: _connectionUrls,
  ...campaign
}: DropCampaign): DropCampaign {
  return campaign;
}

// When the campaign was last earned from, for the cap's order.
function historyTime({ campaign }: CampaignHistoryEntry): string {
  let latest = "";
  for (const { obtainedAt } of campaign.rewards) {
    if (obtainedAt && obtainedAt > latest) latest = obtainedAt;
  }
  return latest || campaign.endsAt || "";
}

function newestFirst(entries: CampaignHistoryEntry[]): CampaignHistoryEntry[] {
  return entries
    .map((entry) => ({ entry, time: historyTime(entry) }))
    .sort((left, right) => (left.time < right.time ? 1 : left.time > right.time ? -1 : 0))
    .map(({ entry }) => entry);
}

function sameCampaigns(left: readonly DropCampaign[], right: readonly DropCampaign[]): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

// Whose the replaced list was: what campaigns leaving it are kept under.
function previousOwner(previous: SchedulerState, platform: Platform): string | undefined {
  return previous.campaignAccounts?.[platform] ?? previous.authHealth[platform]?.accountId;
}

// Whose campaigns `state` stores once committed. The owner changes only with
// the list: a check that finds another account signed in leaves the list, and
// its owner, as they are until a refresh replaces it. With none recorded yet,
// it is the account auth health carries, now or before this commit.
function listOwner(
  previous: SchedulerState,
  state: SchedulerState,
  platform: Platform,
): string | undefined {
  const recorded = state.campaignAccounts?.[platform];
  const current = state.authHealth[platform]?.accountId;
  if (!recorded) return current ?? previous.authHealth[platform]?.accountId;
  return current
    && current !== recorded
    && !sameCampaigns(previous.campaigns[platform] ?? [], state.campaigns[platform] ?? [])
    ? current
    : recorded;
}

// `state` with campaignAccounts naming whose campaigns each platform stores
// (listOwner).
function withCampaignAccounts(previous: SchedulerState, state: SchedulerState): SchedulerState {
  let accounts = state.campaignAccounts;
  for (const platform of PLATFORMS) {
    const recorded = accounts?.[platform];
    const accountId = listOwner(previous, state, platform);
    if (accountId && recorded !== accountId) accounts = { ...accounts, [platform]: accountId };
  }
  return accounts === state.campaignAccounts ? state : { ...state, campaignAccounts: accounts };
}

export function recordCampaignHistory(
  previous: SchedulerState,
  next: SchedulerState,
  keep: boolean,
  leaving: CampaignsLeaving = campaignsLeaving(previous, next),
): SchedulerState {
  const owned = withCampaignAccounts(previous, next);
  if (!keep) return owned.campaignHistory ? { ...owned, campaignHistory: undefined } : owned;
  let result = owned;
  for (const platform of PLATFORMS) {
    const stored = next.campaignHistory?.[platform] ?? [];
    const campaigns = next.campaigns[platform];
    if (!Array.isArray(campaigns)) continue;
    const left = leaving[platform] ?? [];
    // Nothing left, and neither the list nor the history changed: no kept
    // campaign can have come back.
    if (
      left.length === 0
      && (stored.length === 0
        || (campaigns === previous.campaigns[platform]
          && stored === previous.campaignHistory?.[platform]))
    )
      continue;
    // A campaign the new list's account has again leaves the history. Another
    // account's copy stays.
    const owner = result.campaignAccounts?.[platform];
    const present = new Set(campaigns.map(({ id }) => id));
    const kept = stored.filter(
      (entry) => !(present.has(entry.campaign.id) && isHistoryOf(entry, owner)),
    );
    if (left.length === 0 && kept.length === stored.length) continue;
    // Kept under the replaced list's account, before the new list's owner is
    // recorded.
    const accountId = previousOwner(previous, platform);
    const leftIds = new Set(left.map(({ id }) => id));
    let entries = [
      ...kept.filter((entry) => !(leftIds.has(entry.campaign.id) && isHistoryOf(entry, accountId))),
      ...left.map((campaign) => ({
        campaign: trimmed(campaign),
        ...(accountId ? { accountId } : {}),
      })),
    ];
    if (entries.length > MAX_CAMPAIGN_HISTORY)
      entries = newestFirst(entries).slice(0, MAX_CAMPAIGN_HISTORY);
    const history = { ...result.campaignHistory };
    if (entries.length > 0) history[platform] = entries;
    else delete history[platform];
    result = {
      ...result,
      campaignHistory: Object.keys(history).length > 0 ? history : undefined,
    };
  }
  return result;
}

// The stored account ids, with anything unreadable left out.
export function normalizeCampaignAccounts(value: unknown): SchedulerState["campaignAccounts"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["campaignAccounts"]> = {};
  for (const platform of PLATFORMS) {
    const accountId = value[platform];
    if (typeof accountId === "string" && accountId) normalized[platform] = accountId;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

// Whether a stored reward has what the popup reads to place its campaign.
function isReadableReward(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && typeof value.name === "string"
    && typeof value.status === "string"
    && typeof value.requiredMinutes === "number"
    && typeof value.watchedMinutes === "number"
  );
}

// The stored history, with anything unreadable left out. A campaign is checked
// only for what the popup needs to list it.
export function normalizeCampaignHistory(value: unknown): SchedulerState["campaignHistory"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["campaignHistory"]> = {};
  for (const platform of PLATFORMS) {
    const entries = value[platform];
    if (!Array.isArray(entries)) continue;
    // One entry per account and campaign.
    const byKey = new Map<string, CampaignHistoryEntry>();
    for (const entry of entries as unknown[]) {
      if (!isRecord(entry) || !isRecord(entry.campaign)) continue;
      const campaign = entry.campaign as Partial<DropCampaign>;
      if (
        typeof campaign.id !== "string"
        || !campaign.id
        || typeof campaign.name !== "string"
        || !Array.isArray(campaign.rewards)
        || !campaign.rewards.every(isReadableReward)
        || campaign.platform !== platform
      )
        continue;
      const accountId =
        typeof entry.accountId === "string" && entry.accountId ? entry.accountId : undefined;
      byKey.set(`${accountId ?? ""}\n${campaign.id}`, {
        campaign: campaign as DropCampaign,
        ...(accountId ? { accountId } : {}),
      });
    }
    const kept = [...byKey.values()];
    if (kept.length > MAX_CAMPAIGN_HISTORY)
      normalized[platform] = newestFirst(kept).slice(0, MAX_CAMPAIGN_HISTORY);
    else if (kept.length > 0) normalized[platform] = kept;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
