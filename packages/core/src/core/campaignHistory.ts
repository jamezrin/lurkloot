import { isCampaignFinished } from "@lurkloot/shared/campaignFilters";
import { isRecord } from "@lurkloot/shared/records";
import { isRewardObtained } from "@lurkloot/shared/rewards";
import {
  PLATFORMS,
  type CampaignHistoryEntry,
  type DropCampaign,
  type SchedulerState,
} from "@lurkloot/shared/models";

// Campaigns the platform stopped reporting after the account earned from them.
// Twitch reports a campaign only while it runs or while the account is part way
// through it, so one that is finished and over leaves every refresh, and with
// it the Completed list. The state transaction runs this on each commit,
// against the state it replaces: a campaign that leaves the stored list with a
// reward obtained, or finished, is kept here, and one that is stored again is
// taken out, so a campaign is never in both. The popup lists the kept ones in
// Completed (campaignsWithHistory); farming never reads them.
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

// The campaigns of `previous` that `next` no longer stores and that are worth
// keeping, by platform.
function leavingCampaigns(
  previous: SchedulerState,
  next: SchedulerState,
  platform: (typeof PLATFORMS)[number],
): DropCampaign[] {
  const campaigns = next.campaigns[platform];
  if (!Array.isArray(campaigns)) return [];
  const present = new Set(campaigns.map(({ id }) => id));
  return (previous.campaigns[platform] ?? []).filter(
    (campaign) => !present.has(campaign.id) && hasHistory(campaign),
  );
}

// Whether committing `next` over `previous` would keep a campaign, so whether
// the commit needs to know if keeping is on.
export function hasCampaignsToKeep(previous: SchedulerState, next: SchedulerState): boolean {
  return PLATFORMS.some((platform) => leavingCampaigns(previous, next, platform).length > 0);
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

// `state` with campaignAccounts naming whose campaigns each platform stores.
// The owner changes only with the list: a check that finds another account
// signed in leaves the list, and its owner, as they are until a refresh
// replaces it. With none recorded yet, it is the account auth health carries,
// now or before this commit.
function withCampaignAccounts(previous: SchedulerState, state: SchedulerState): SchedulerState {
  let accounts = state.campaignAccounts;
  for (const platform of PLATFORMS) {
    const recorded = accounts?.[platform];
    const current = state.authHealth[platform]?.accountId;
    const accountId = !recorded
      ? (current ?? previous.authHealth[platform]?.accountId)
      : current
          && current !== recorded
          && !sameCampaigns(previous.campaigns[platform] ?? [], state.campaigns[platform] ?? [])
        ? current
        : recorded;
    if (accountId && recorded !== accountId) accounts = { ...accounts, [platform]: accountId };
  }
  return accounts === state.campaignAccounts ? state : { ...state, campaignAccounts: accounts };
}

export function recordCampaignHistory(
  previous: SchedulerState,
  next: SchedulerState,
  keep: boolean,
): SchedulerState {
  const owned = withCampaignAccounts(previous, next);
  if (!keep) return owned.campaignHistory ? { ...owned, campaignHistory: undefined } : owned;
  let result = owned;
  for (const platform of PLATFORMS) {
    const stored = next.campaignHistory?.[platform] ?? [];
    const campaigns = next.campaigns[platform];
    if (!Array.isArray(campaigns)) continue;
    const present = new Set(campaigns.map(({ id }) => id));
    const left = leavingCampaigns(previous, next, platform);
    const kept = stored.filter(({ campaign }) => !present.has(campaign.id));
    if (left.length === 0 && kept.length === stored.length) continue;
    // Whose the replaced list was: kept under that account, before the new
    // list's owner is recorded.
    const accountId =
      previous.campaignAccounts?.[platform] ?? previous.authHealth[platform]?.accountId;
    const leftIds = new Set(left.map(({ id }) => id));
    let entries = [
      ...kept.filter(({ campaign }) => !leftIds.has(campaign.id)),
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
    const byId = new Map<string, CampaignHistoryEntry>();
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
      byId.set(campaign.id, {
        campaign: campaign as DropCampaign,
        ...(typeof entry.accountId === "string" && entry.accountId
          ? { accountId: entry.accountId }
          : {}),
      });
    }
    const kept = [...byId.values()];
    if (kept.length > MAX_CAMPAIGN_HISTORY)
      normalized[platform] = newestFirst(kept).slice(0, MAX_CAMPAIGN_HISTORY);
    else if (kept.length > 0) normalized[platform] = kept;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
