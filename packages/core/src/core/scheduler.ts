import { watchlistGoalOrder } from "@lurkloot/shared/channelPointsBalances";
import {
  channelCandidateForLogin as fallbackChannel,
  type ClaimedChallenge,
  type PlatformAdapter,
} from "../platforms/adapter";
import {
  PLATFORMS,
  type CampaignHold,
  type CampaignSearchBackoff,
  type ChannelCandidate,
  type DropCampaign,
  type DropReward,
  type EngineSettings,
  type ManagedWatchTab,
  type Platform,
  type PlaybackTelemetry,
  type PreparedWatchTab,
  type SchedulerManagedPageContexts,
  type SchedulerState,
  type SupplementalWatchTarget,
  type WatchDecision,
  type WatchReasonCode,
  type WatchSession,
  type WatchSourceId,
  type WatchTabStopOutcome,
} from "@lurkloot/shared/models";
import { campaignForWatching, campaignPassesCategoryFilter } from "@lurkloot/shared/categories";
import { streamLanguageRank, type StreamLanguage } from "@lurkloot/shared/streamLanguages";
import { pinIndex, rankCampaigns } from "@lurkloot/shared/ranking";
import {
  campaignFilterMiss,
  campaignRewardFilter,
  farmsPinnedOnly,
} from "@lurkloot/shared/rewardFilter";
import {
  evaluateCampaignFarming,
  farmedRewards,
  farmingRewardFilter,
  rewardsInFarmingScope,
  type CampaignFarmingEvaluation,
  type CampaignFarmingRejectionCode,
} from "@lurkloot/shared/campaignFarming";
import {
  campaignFarmable,
  campaignPassesFarmingEligibility,
  hasCampaignEnded,
  removalsOf,
  shownAccountId,
} from "@lurkloot/shared/campaignFilters";
import {
  campaignHoldApplies,
  campaignsSetAside,
  noProgressHoldMs,
} from "@lurkloot/shared/campaignHolds";
import { awaitsPick } from "@lurkloot/shared/campaignPicks";
import { isCampaignUnlinked } from "@lurkloot/shared/unlinkedCampaigns";
import {
  applySubscriptionMarks,
  isRewardAvailableToEarn,
  isRewardDeadlineFeasible,
  isRewardObtained,
  isSubscriptionReward,
  isWatchReward,
  reconcileCampaignAfterClaims,
  rewardFeasibility,
} from "@lurkloot/shared/rewards";
import {
  autoClaimChallengesFor,
  autoClaimChannelPointsFor,
  isFarmingActive,
} from "@lurkloot/shared/settings";
import { normalizeWatchSourcePriority } from "@lurkloot/shared/watchSources";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import type {
  EngineEvent,
  EventEmitter,
  FarmingStopReason,
  PageContextCloseReason,
} from "@lurkloot/shared/events";
import { perform } from "./effectExecutor";
import {
  campaignRewardData,
  challengeRewardData,
  claimChannel,
  type ClaimReadyRewardEvent,
} from "./rewardClaims";
import type { LogLevel } from "@lurkloot/shared/logging";
import { authHealthFromError, isSafeFetchError, SafeFetchError } from "./fetchError";
import { UnusableWatchTabError, WatchTabPreparationError } from "./watchTabError";
import { applyPlatformAuthHealth } from "./authHealth";
import { rememberedClaims, withoutRemovedCampaigns, type ClaimHistory } from "./removedCampaigns";
import type { CriticalHealthObservation } from "./criticalHealth";
import {
  holdManagedTabBreaker,
  isManagedTabBreakerOpen,
  observeCriticalHealth,
  recordManagedTabOpen,
} from "./criticalHealth";
import { isTimestampStale, PLAYBACK_TELEMETRY_MAX_AGE_MS } from "./timestamps";
import { pausedForManualWatch } from "./manualWatch";
import { pausedBySchedule } from "./watchPause";
import { heartbeatContextKey, validTablessHeartbeatCadence } from "./heartbeatCadence";
import { selectionAdapterFromDiscoverySnapshot, type DiscoverySnapshot } from "./discoverySnapshot";
import {
  channelEarned,
  heldLoginGroups,
  heldLogins,
  languagesForReward,
  noProgressEntries,
  withEarnedLanguage,
} from "./noProgressHold";
import {
  CAMPAIGN_HOLD_MIN_CHANNELS,
  CAMPAIGN_HOLD_MIN_UNCREDITED_MS,
  campaignCredited,
  campaignDoubted,
  currentCampaignHolds,
  minutesRose,
  nextCampaignHolds,
  triedChannels,
  withUncredited,
  type CampaignHoldInput,
  type UncreditedWatch,
} from "./campaignHolds";
import { errorMessage } from "@lurkloot/shared/errors";

const MAX_PLATFORM_BACKOFF_MINUTES = 30;
export { MANUAL_WATCH_TTL_MS } from "./manualWatch";

// Kick's daily challenge window is hours long, so a ten-minute poll is far more
// than responsive enough while keeping the request count negligible.
export const CHALLENGE_POLL_INTERVAL_MS = 10 * 60 * 1000;

export function challengePollDue(state: SchedulerState, platform: Platform, now: number): boolean {
  const lastCheckedAt = state.gamification?.[platform]?.lastCheckedAt;
  if (!lastCheckedAt) return true;
  const last = Date.parse(lastCheckedAt);
  // A stamp in the future means the clock moved backwards (NTP correction, a
  // suspended VM). Treat it as stale rather than letting it suppress claiming
  // until the clock catches up.
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= CHALLENGE_POLL_INTERVAL_MS;
}

function activeReward(campaign: DropCampaign, settings: EngineSettings): DropReward | undefined {
  const earnable = rewardsInFarmingScope(campaign, campaignRewardFilter(campaign, settings)).filter(
    (reward) =>
      reward.preconditionsMet !== false
      && isRewardAvailableToEarn(reward)
      && isRewardDeadlineFeasible(
        campaign,
        reward,
        settings.skipUnfinishableRewards,
        settings.deadlineSafetyMarginMinutes,
      ),
  );
  return (
    earnable.find((reward) => reward.status === "in_progress")
    ?? earnable.find((reward) => reward.status === "locked")
  );
}

// Decides whether to farm this channel without a tab. Always on when the host
// cannot open watch tabs, so tabless is derived there rather than configured.
// Otherwise off unless tabless mode is enabled and the platform supports it;
// falls back to a tab (returns false) when we deliberately switched to a tab for
// this same channel and that fallback has not expired, or when tabless
// heartbeats have been failing past the tabless fallback limit.
function chooseTablessWatch(
  previous: WatchSession,
  settings: EngineSettings,
  host: { supportsTabless?: boolean; watchTabs: boolean },
  sameChannel: boolean,
): boolean {
  if (!host.watchTabs) return true;
  if (!settings.tablessMode || !host.supportsTabless) return false;
  if (
    sameChannel
    && previous.watchMode === "tab"
    && previous.tablessFallback
    && !tablessFallbackExpired(previous, Date.now())
  )
    return false;
  if (
    sameChannel
    && previous.watchMode === "tabless"
    && (previous.heartbeatChecks ?? 0) >= settings.tablessFallbackFailureLimit
  )
    return false;
  return true;
}

export const TABLESS_FALLBACK_RETRY_BASE_MS = 10 * 60_000;
// The fallback that reaches this count is final for the channel: a tabless
// watch that keeps failing settles on its tab instead of reopening forever.
export const TABLESS_FALLBACK_MAX_ATTEMPTS = 3;

function tablessFallbackExpired(session: WatchSession, now: number): boolean {
  const attempts = session.tablessFallbackAttempts ?? 1;
  if (attempts >= TABLESS_FALLBACK_MAX_ATTEMPTS) return false;
  const since = Date.parse(session.tablessFallbackAt ?? "");
  if (!Number.isFinite(since)) return false;
  return now - since >= TABLESS_FALLBACK_RETRY_BASE_MS * 2 ** (attempts - 1);
}

function isEligible(campaign: DropCampaign, settings: EngineSettings): boolean {
  // campaignFarmable is the single shared definition of "is this campaign
  // farmable" (shared with the popup's campaignSection, so display and farming
  // never drift apart). Farming only pins is part of it: the favourite and
  // other groups farm no reward kinds (#932).
  return campaignFarmable(campaign, settings);
}

// Reason codes that mean the watch stopped accruing for an explainable reason
// rather than because the extension is broken. The detector treats them as
// evidence the platform is NOT in a continuous no-value episode, so a channel
// going offline or a target switch never counts towards the critical prompt.
const ACCRUAL_PRECONDITION_BREAK_REASONS = new Set<WatchReasonCode>([
  "channel_offline",
  "channel_mismatch",
  "watch_unhealthy",
  "manual_watch",
  "target_changed",
  "channel_switched",
  "higher_priority_reward",
  "higher_priority_watchlist",
]);

function preconditionBreakObservation(): CriticalHealthObservation {
  return { at: Date.now(), failing: false, progressed: false, preconditionBroke: true };
}

// The tick reached no conclusion about this platform. Not "healthy": it carries no
// watchedMinutes and no record, it only keeps the detector's time-based pruning
// and breaker release running. `inconclusive` is what separates it from a clean
// tick that simply did not accrue — the other three booleans are identical — so
// the reducer can decline to advance the failing-time clock from it.
function neutralObservation(): CriticalHealthObservation {
  return {
    at: Date.now(),
    failing: false,
    progressed: false,
    preconditionBroke: false,
    inconclusive: true,
  };
}

// A failing observation with a breadcrumb built from the error's SafeFetchFailure
// when it carries one, and from the plain message otherwise.
function apiErrorObservation(error: unknown): CriticalHealthObservation {
  const failure =
    isSafeFetchError(error) || error instanceof UnusableWatchTabError ? error.failure : undefined;
  return {
    at: Date.now(),
    failing: true,
    progressed: false,
    preconditionBroke: false,
    record: {
      kind: "api_error",
      code: failure?.kind ?? "unknown_error",
      ...(failure?.status === undefined ? {} : { status: failure.status }),
      detail: errorMessage(error),
    },
  };
}

// The reward the session claims to be watching, if it is still present in the
// freshly-read campaign list. Returns undefined when nothing is being farmed,
// which the detector reads as "no watch session sustained".
function activeRewardFor(
  campaigns: readonly DropCampaign[],
  session: WatchSession,
): DropReward | undefined {
  if (session.status !== "watching" || !session.campaignId || !session.rewardId) return undefined;
  const campaign = campaigns.find((candidate) => candidate.id === session.campaignId);
  return campaign?.rewards.find((reward) => reward.id === session.rewardId);
}

function isPinned(campaign: DropCampaign, settings: EngineSettings): boolean {
  return pinIndex(campaign, settings) !== -1;
}

// Ranks candidates the user has a relationship with above anonymous directory
// channels: an explicit Watchlist entry first, then a followed channel. The
// preferred stream languages rank the channels this leaves equal.
// Purely a tie-break among channels that already qualify for the campaign, so it
// never changes *what* is farmed, only *where* it is farmed.
function channelPreferenceScore(
  candidate: ChannelCandidate,
  idleWatchlist: ReadonlySet<string>,
  followed: ReadonlySet<string>,
): number {
  const username = candidate.username.toLowerCase();
  if (idleWatchlist.has(username)) return 0;
  if (followed.has(username)) return 1;
  return 2;
}

// The Watchlist logins "Prefer followed and Watchlist channels" ranks first,
// empty when the setting is off.
function preferredWatchlist(platform: Platform, settings: EngineSettings): ReadonlySet<string> {
  if (!settings.preferKnownChannels) return new Set<string>();
  return new Set(
    settings.platform[platform].watchlistChannels
      .map((username) => username.trim().toLowerCase())
      .filter(Boolean),
  );
}

// The followed logins the same setting ranks second. A platform without the
// capability, or a failed lookup, degrades to no preference rather than losing
// the tick. When the setting is off, the adapter method is never called at all,
// so a user who disables it pays no extra request for it.
async function preferredFollowedChannels(
  settings: EngineSettings,
  adapter: Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  if (!settings.preferKnownChannels || !adapter.listFollowedChannels) return new Set<string>();
  try {
    const logins = await adapter.listFollowedChannels({ signal });
    return new Set(logins.map((login) => login.trim().toLowerCase()).filter(Boolean));
  } catch (error) {
    if (signal?.aborted) throw error;
    return new Set<string>();
  }
}

// Whether the channel preferences rank `candidate` above the channel the
// current drop is farmed on: "Prefer followed and Watchlist channels" first,
// then "Preferred stream languages". Selection applies that ranking when it
// picks a channel; this applies it to a watch already running, so a preferred
// channel that goes live for the same campaign takes over from one the user
// has less reason to want. Drop progress belongs to the account, not the
// channel, so the move costs no watched minutes. It is only ever strictly
// better, so two channels of the same rank never trade places back and forth.
function preferredChannelRanking(
  previous: WatchSession,
  settings: EngineSettings,
  adapter: Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): {
  // Whether any channel could outrank the current one at all.
  canBeOutranked: () => Promise<boolean>;
  // The stop that hands the watch to `candidate`, or undefined to stay.
  outranks: (candidate: ChannelCandidate) => Promise<KeepWatchingResult | undefined>;
} {
  const watchlist = preferredWatchlist(previous.platform, settings);
  const currentLogin = previous.channel?.username.toLowerCase();
  // A preferred channel the no-progress rotation just moved away from does not
  // get the watch back while its hold lasts.
  const stalls = noProgressEntries(previous.noProgressChannels, previous);
  const stalled = new Set(heldLogins(stalls, Date.now()));
  let followed: Promise<ReadonlySet<string>> | undefined;
  const followedLogins = () => {
    followed ??= preferredFollowedChannels(settings, adapter, signal);
    return followed;
  };
  const preferred = languagesForReward(settings.preferredStreamLanguages, stalls);
  const languageRank = (channel: ChannelCandidate | undefined) =>
    streamLanguageRank(channel?.language, preferred);
  // A current channel whose language nobody has read yet may well be in the
  // best one, so it is not left for its language.
  const currentLanguageRank = previous.channel?.language ? languageRank(previous.channel) : 0;
  return {
    async canBeOutranked() {
      if (currentLogin === undefined) return false;
      if (currentLanguageRank > 0) return true;
      if (!settings.preferKnownChannels || watchlist.has(currentLogin)) return false;
      if (watchlist.size > 0) return true;
      const logins = await followedLogins();
      return logins.size > 0 && !logins.has(currentLogin);
    },
    async outranks(candidate) {
      if (currentLogin === undefined) return undefined;
      const login = candidate.username.toLowerCase();
      if (login === currentLogin || stalled.has(login)) return undefined;
      // The allow list outranks preference in selection too: a channel outside
      // it may not earn the drop at all, so it never takes over from one inside.
      if (previous.channel?.isAclMatch && !candidate.isAclMatch) return undefined;
      const watchlisted = watchlist.has(login);
      if (watchlisted !== watchlist.has(currentLogin)) {
        if (!watchlisted) return undefined;
        return stopWatching(
          `Watchlist channel ${candidate.username} is live for the current campaign`,
          "higher_priority_watchlist",
        );
      }
      if (!watchlisted) {
        const logins = await followedLogins();
        if (logins.has(login) !== logins.has(currentLogin)) {
          if (!logins.has(login)) return undefined;
          return stopWatching(
            `Followed channel ${candidate.username} is live for the current campaign`,
            "target_changed",
          );
        }
      }
      if (languageRank(candidate) >= currentLanguageRank) return undefined;
      return stopWatching(
        `Channel ${candidate.username} is live for the current campaign in a preferred language`,
        "target_changed",
      );
    },
  };
}

export async function chooseCampaignDecision(
  platform: Platform,
  campaigns: DropCampaign[],
  settings: EngineSettings,
  adapter: Pick<
    PlatformAdapter,
    | "listCandidateChannels"
    | "campaignScopedCandidates"
    | "selectCandidateChannel"
    | "checkChannel"
    | "listFollowedChannels"
  >,
  signal?: AbortSignal,
  reportMetrics?: (metrics: { campaignsChecked: number; candidatesChecked: number }) => void,
  // Lowercased usernames to pass over this tick because they failed to earn
  // progress, for every campaign or (as a function) per campaign and reward.
  // Advisory, not an exclusion: a campaign whose only candidate is skipped
  // keeps it, since rotating to nothing is worse than a slow channel. The
  // function returns them in groups, tried in that order.
  skipChannelsFor?:
    | ReadonlySet<string>
    | ((campaign: DropCampaign, reward: DropReward) => readonly ReadonlySet<string>[]),
  includeIdleWatchlist = true,
  // The caller already tried the Watchlist when it is ordered ahead of Drops.
  watchlistAheadChecked = false,
  // Campaigns set aside because watching them credits nothing (#1448).
  holds: CampaignHoldView = NO_CAMPAIGN_HOLDS,
  languagesFor: (campaign: DropCampaign, reward: DropReward) => readonly StreamLanguage[] = () =>
    settings.preferredStreamLanguages,
): Promise<WatchDecision> {
  const sorted = rankForWatching(campaigns, settings, holds.setAside);
  const noCampaignReason = noEligibleCampaignReason(campaigns, settings);
  const waitingForSubscription = onlyWaitingSubscriptionCampaigns(campaigns, settings);
  const subscriptionOnly = onlySubscriptionCampaigns(campaigns, settings);
  let campaignsChecked = 0;
  let candidatesChecked = 0;
  const generalCandidatesByCategory = new Map<string, ChannelCandidate[]>();
  const idleWatchlist = preferredWatchlist(platform, settings);
  // Resolved at most once per decision (campaigns are looped, and the follow list
  // does not change between them) and only when a candidate list is long enough
  // for the preference to matter.
  let followedChannels: ReadonlySet<string> | undefined;
  const resolveFollowedChannels = async (): Promise<ReadonlySet<string>> => {
    followedChannels ??= await preferredFollowedChannels(settings, adapter, signal);
    return followedChannels;
  };
  const finish = (decision: WatchDecision): WatchDecision => {
    reportMetrics?.({ campaignsChecked, candidatesChecked });
    return decision;
  };

  const watchlistFirst = watchlistBeforeDrops(platform, settings);
  const countWatchlistCheck = () => {
    candidatesChecked += 1;
  };
  if (includeIdleWatchlist && watchlistFirst && !watchlistAheadChecked) {
    const ahead = await chooseIdleWatchlistDecision(
      platform,
      settings,
      adapter,
      signal,
      countWatchlistCheck,
    );
    if (ahead) return finish(ahead);
  }

  for (const campaign of sorted) {
    const reward = activeReward(campaign, settings);
    if (!reward) continue;
    campaignsChecked += 1;
    // What channel lookups and checks see: a campaign that spans several
    // categories keeps only the ones the settings allow (#904).
    const watchCampaign = campaignForWatching(campaign, settings.platform[platform]);

    const excludedChannels = settings.platform[platform].excludedChannels ?? [];
    signal?.throwIfAborted();
    const reusableDirectoryKey =
      adapter.campaignScopedCandidates || campaign.allowedChannels?.length
        ? undefined
        : (campaign.categoryId ?? campaign.slug);
    let listedCandidates = reusableDirectoryKey
      ? generalCandidatesByCategory.get(reusableDirectoryKey)
      : undefined;
    if (!listedCandidates) {
      listedCandidates = await adapter.listCandidateChannels(watchCampaign, { signal });
      if (reusableDirectoryKey && listedCandidates.length > 0) {
        generalCandidatesByCategory.set(reusableDirectoryKey, listedCandidates);
      }
    }
    const deduplicated = [
      ...new Map(
        listedCandidates
          .filter((candidate) => !isChannelBlocked(excludedChannels, candidate))
          .map((candidate) => ({
            ...candidate,
            campaignId: campaign.id,
            categoryId: campaign.categoryId ?? candidate.categoryId,
            categoryName: campaign.gameName ?? candidate.categoryName,
          }))
          .map((candidate) => [candidate.username.toLowerCase(), candidate] as const),
      ).values(),
    ];
    // Channels that just stalled go last rather than being dropped. Validation
    // below can reject every other candidate — all offline, wrong category — and
    // a stalled channel still beats no channel, so they stay reachable as a last
    // resort instead of costing the campaign the whole tick.
    const skipGroups =
      typeof skipChannelsFor === "function"
        ? skipChannelsFor(campaign, reward)
        : skipChannelsFor
          ? [skipChannelsFor]
          : [];
    const inGroup = (group: ReadonlySet<string>, { username }: ChannelCandidate) =>
      group.has(username.toLowerCase());
    const preferred = deduplicated.filter(
      (candidate) => !skipGroups.some((group) => inGroup(group, candidate)),
    );
    // Only worth asking the platform who the user follows when more than one
    // candidate could win the campaign.
    const followed =
      deduplicated.length > 1
        ? await resolveFollowedChannels()
        : (followedChannels ?? new Set<string>());
    const languages = languagesFor(campaign, reward);
    // Once it is likely that a campaign is not credited, the channels it was
    // already watched on go after the rest, the one tried longest ago first, so
    // each new round goes on with channels it has not tried.
    const tried = holds.triedChannels(campaign, reward);
    const rank = (list: ChannelCandidate[], tried: readonly string[] = []) =>
      list.sort((left, right) => {
        const attempts =
          tried.indexOf(left.username.toLowerCase()) - tried.indexOf(right.username.toLowerCase());
        if (attempts !== 0) return attempts;
        // ACL stays the strongest key: for an ACL-restricted campaign a followed
        // channel outside the allow list cannot earn the drop at all.
        const acl = Number(Boolean(right.isAclMatch)) - Number(Boolean(left.isAclMatch));
        if (acl !== 0) return acl;
        const preference =
          channelPreferenceScore(left, idleWatchlist, followed)
          - channelPreferenceScore(right, idleWatchlist, followed);
        if (preference !== 0) return preference;
        const language =
          streamLanguageRank(left.language, languages)
          - streamLanguageRank(right.language, languages);
        if (language !== 0) return language;
        return (right.viewerCount ?? 0) - (left.viewerCount ?? 0);
      });

    const countCheck = () => {
      candidatesChecked += 1;
    };
    // Stalled channels are only validated once everything else has failed, so
    // the common case still costs exactly one selection pass.
    let channel = await firstValidCandidate(
      rank(preferred, tried),
      watchCampaign,
      adapter,
      excludedChannels,
      signal,
      countCheck,
    );
    for (const group of skipGroups) {
      if (channel) break;
      const skipped = deduplicated.filter((candidate) => inGroup(group, candidate));
      if (skipped.length > 0)
        channel = await firstValidCandidate(
          rank(skipped),
          watchCampaign,
          adapter,
          excludedChannels,
          signal,
          countCheck,
        );
    }
    if (channel) {
      return finish({
        platform,
        action: "watch",
        campaign,
        reward,
        channel,
        reason: "Eligible campaign selected",
        reasonCode: "eligible_campaign",
      });
    }
  }

  // Only subscription campaigns are left: the Watchlist below Drops stays
  // suppressed.
  if (includeIdleWatchlist && !watchlistFirst && !subscriptionOnly) {
    const fallback = await chooseIdleWatchlistDecision(
      platform,
      settings,
      adapter,
      signal,
      countWatchlistCheck,
    );
    if (fallback) return finish(fallback);
  }

  if (subscriptionOnly) {
    return finish({
      platform,
      action: "idle",
      reason: noCampaignReason,
      reasonCode: "campaign_ineligible",
    });
  }

  return finish({
    platform,
    action: "idle",
    reason: `${noCampaignReason} and no Watchlist channels`,
    reasonCode: waitingForSubscription ? "campaign_ineligible" : "no_eligible_channel",
  });
}

// What the campaign holds change about a selection.
export interface CampaignHoldView {
  setAside: ReadonlySet<string>;
  // The logins `reward` was watched on without credit, oldest first.
  triedChannels: (campaign: DropCampaign, reward: DropReward) => readonly string[];
}

const NO_CAMPAIGN_HOLDS: CampaignHoldView = { setAside: new Set(), triedChannels: () => [] };

// The campaigns that can be farmed, in the order they are tried: the user's
// ranking, with the ones set aside after all the others. They stay in the list
// because a campaign that credits nothing still beats watching nothing.
function rankForWatching(
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  setAside: ReadonlySet<string>,
): DropCampaign[] {
  const ranked = rankCampaigns(
    campaigns.filter((campaign) => isEligible(campaign, settings)),
    settings,
  );
  if (setAside.size === 0) return ranked;
  return [
    ...ranked.filter(({ id }) => !setAside.has(id)),
    ...ranked.filter(({ id }) => setAside.has(id)),
  ];
}

async function chooseIdleWatchlistDecision(
  platform: Platform,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
  signal?: AbortSignal,
  onCheck?: () => void,
  channels = settings.platform[platform].watchlistChannels,
): Promise<WatchDecision | undefined> {
  const blocked = settings.platform[platform].excludedChannels;
  const channel = await firstValidCandidate(
    channels
      .map((username) => username.trim().toLowerCase())
      .filter((username) => username && !isChannelBlocked(blocked, username))
      .map((username) => fallbackChannel(platform, username)),
    undefined,
    adapter,
    blocked,
    signal,
    onCheck,
  );
  if (!channel) return undefined;
  return {
    platform,
    action: "fallback",
    channel,
    reason: "Watchlist channel selected by watch-source priority",
    reasonCode: "watchlist_selected",
  };
}

// Whether the user put the Watchlist ahead of Drops. Selection paths that
// resolve Drops themselves try it on the side it is on.
export function watchlistBeforeDrops(platform: Platform, settings: EngineSettings): boolean {
  const order = normalizeWatchSourcePriority(
    platform,
    settings.platform[platform].watchSourcePriority,
  );
  return order.indexOf("watchlist") < order.indexOf("drops");
}

function noEligibleCampaignReason(campaigns: DropCampaign[], settings: EngineSettings): string {
  if (campaigns.length === 0) return "No campaigns discovered";
  const notExcluded = campaigns.filter(
    (campaign) => !settings.platform[campaign.platform].excludedCampaignIds.includes(campaign.id),
  );
  if (notExcluded.length === 0) return "All campaigns are excluded";
  if (
    notExcluded.every(
      (campaign) => campaign.status === "upcoming" || campaign.eligibility === "upcoming",
    )
  ) {
    return "Only upcoming campaigns are available";
  }
  if (
    notExcluded.every(
      (campaign) => campaign.status === "expired" || campaign.eligibility === "expired",
    )
  ) {
    return "Only expired campaigns are available";
  }
  if (
    notExcluded.every(
      (campaign) => campaign.status === "completed" || campaign.eligibility === "completed",
    )
  ) {
    return "All campaigns are completed";
  }
  if (
    notExcluded.every((campaign) => {
      const evaluation = evaluateCampaignFarming(campaign, settings);
      return !evaluation.farmable && evaluation.code === "rewards_skipped";
    })
  ) {
    return "Only skipped rewards are left";
  }
  if (onlyWaitingSubscriptionCampaigns(campaigns, settings)) {
    return "Waiting for a qualifying subscription";
  }
  if (
    notExcluded.every(
      (campaign) => campaign.eligibility === "no_rewards" || campaign.rewards.length === 0,
    )
  ) {
    return "Campaigns have no time-based rewards";
  }
  // Placed before the account-linked reason so a user who set
  // unlinkedCampaigns to "skip" is told about their eligibility setting rather
  // than about the link state that setting keys off. Otherwise unlinked
  // campaigns pass this predicate and the more specific reason below still wins.
  if (
    notExcluded.every(
      (campaign) =>
        !campaignPassesFarmingEligibility(campaign, settings.platform[campaign.platform]),
    )
  ) {
    return "All campaigns are skipped by your farming eligibility settings";
  }
  if (notExcluded.every((campaign) => isCampaignUnlinked(campaign))) {
    return "Campaign accounts are not linked";
  }
  if (
    notExcluded.every(
      (campaign) => !campaignPassesCategoryFilter(campaign, settings.platform[campaign.platform]),
    )
  ) {
    return "No campaigns match the categories filter";
  }
  if (
    notExcluded.every(
      (campaign) =>
        campaignFilterMiss(campaign, farmingRewardFilter(campaign, settings)) !== undefined,
    )
  ) {
    return "No campaigns have rewards your reward filter allows";
  }
  // Only picked campaigns farm, and at least one waits for nothing but a pick.
  // Before the pins-only reason, which a pinned campaign awaiting a pick would
  // otherwise get.
  if (
    notExcluded.some((campaign) => {
      const evaluation = evaluateCampaignFarming(campaign, settings);
      return !evaluation.farmable && evaluation.code === "not_picked";
    })
  ) {
    return notExcluded.every((campaign) =>
      awaitsPick(campaign.id, settings.platform[campaign.platform]),
    )
      ? "No campaigns picked"
      : "No picked campaigns are eligible";
  }
  // Only pins farm (#932): every campaign's platform farms pins only, and each
  // campaign either waits on a pin or is a pin that is not eligible. With pins
  // that have all expired, "no pinned campaigns are eligible" is the accurate
  // and more actionable reason. Without pins-only, a pinned campaign that is
  // not eligible gets its own reason below (a deadline, say).
  if (
    notExcluded.every((campaign) => {
      if (!farmsPinnedOnly(settings.platform[campaign.platform].rewardFilter, campaign.platform))
        return false;
      const evaluation = evaluateCampaignFarming(campaign, settings);
      return (
        !evaluation.farmable && (evaluation.code === "not_pinned" || isPinned(campaign, settings))
      );
    })
  ) {
    return "No pinned campaigns are eligible";
  }
  const relevantCampaigns = notExcluded.filter(
    (campaign) => campaign.status === "active" && !hasCampaignEnded(campaign),
  );
  if (
    relevantCampaigns.length > 0
    && relevantCampaigns.every(
      (campaign) =>
        campaign.rewards.some(
          (reward) => reward.preconditionsMet !== false && isRewardAvailableToEarn(reward),
        )
        && !campaign.rewards.some(
          (reward) =>
            reward.preconditionsMet !== false
            && isRewardAvailableToEarn(reward)
            && isRewardDeadlineFeasible(
              campaign,
              reward,
              settings.skipUnfinishableRewards,
              settings.deadlineSafetyMarginMinutes,
            ),
        ),
    )
  ) {
    return "Available rewards cannot be completed before their deadline";
  }
  return "No eligible campaigns";
}

function onlyWaitingSubscriptionCampaigns(
  campaigns: DropCampaign[],
  settings: EngineSettings,
): boolean {
  const notExcluded = campaigns.filter(
    (campaign) => !settings.platform[campaign.platform].excludedCampaignIds.includes(campaign.id),
  );
  return (
    notExcluded.length > 0
    && notExcluded.every(
      (campaign) =>
        campaign.eligibility === "waiting_for_subscription"
        && campaign.rewards.length > 0
        && campaign.rewards.every(isSubscriptionReward)
        // A subscription the user marked is not waited for.
        && campaign.rewards.some(
          (reward) => !isRewardObtained(reward) && !reward.subscriptionMarked,
        ),
    )
  );
}

function onlySubscriptionCampaigns(campaigns: DropCampaign[], settings: EngineSettings): boolean {
  const notExcluded = campaigns.filter(
    (campaign) => !settings.platform[campaign.platform].excludedCampaignIds.includes(campaign.id),
  );
  return (
    notExcluded.length > 0
    && notExcluded.every((campaign) => {
      // A subscription the user marked counts as done here too. A reward the user
      // skipped, or leaves out by type, does not count at all.
      const remainingRewards = farmedRewards(campaign, settings).filter(
        (reward) => !isRewardObtained(reward) && reward.status !== "claimable",
      );
      return remainingRewards.length > 0 && remainingRewards.every(isSubscriptionReward);
    })
  );
}

// The first candidate that can be watched. The callers leave out the ones they
// know to be blocked. `blocked` catches the rest: a check can be the first to
// say another name of the channel, such as the address of a Watchlist entry.
async function firstValidCandidate(
  candidates: ChannelCandidate[],
  campaign: DropCampaign | undefined,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
  blocked: readonly string[] | undefined,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<ChannelCandidate | undefined> {
  if (adapter.selectCandidateChannel) {
    const selection = await adapter.selectCandidateChannel(candidates, campaign, { signal });
    for (let index = 0; index < selection.checked; index += 1) onCheck?.();
    return selection.channel;
  }
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    onCheck?.();
    const check = await adapter.checkChannel(candidate, { campaign, signal });
    if (check.live && check.categoryMatches && check.campaignMatches !== false) {
      const channel = channelFromCheck(candidate, check);
      if (!isChannelBlocked(blocked, channel)) return channel;
    }
  }
  return undefined;
}

function channelFromCheck(
  candidate: ChannelCandidate,
  check: { live: boolean; candidate: ChannelCandidate },
): ChannelCandidate {
  return {
    ...candidate,
    live: check.live,
    // The check can find the channel's page elsewhere than its name says.
    url: check.candidate.url || candidate.url,
    aliases: check.candidate.aliases ?? candidate.aliases,
    displayName: check.candidate.displayName ?? candidate.displayName,
    categoryId: check.candidate.categoryId ?? candidate.categoryId,
    categoryName: check.candidate.categoryName ?? candidate.categoryName,
    viewerCount: check.candidate.viewerCount ?? candidate.viewerCount,
    title: check.candidate.title ?? candidate.title,
    language: check.candidate.language ?? candidate.language,
    pageLanguage: check.candidate.pageLanguage ?? candidate.pageLanguage,
    profileImageUrl: check.candidate.profileImageUrl ?? candidate.profileImageUrl,
    broadcastId: check.candidate.broadcastId ?? candidate.broadcastId,
    channelId: check.candidate.channelId ?? candidate.channelId,
  };
}

// The channel, tab, playback, and heartbeat are gone. Status, message, and
// reason come from the caller. A counter the caller does not pass keeps the
// previous session's value: an auth pause leaves errorChecks, an idle decision
// clears watchTabOpenedAt, and the fields cleared below stay cleared.
function clearedWatchSession(
  previous: WatchSession,
  patch: Pick<WatchSession, "status" | "message" | "reasonCode"> &
    Partial<Pick<WatchSession, "errorChecks" | "retryAfter" | "watchTabOpenedAt">>,
): WatchSession {
  return {
    ...previous,
    ...patch,
    channel: undefined,
    campaignId: undefined,
    rewardId: undefined,
    tabId: undefined,
    tabManagedByExtension: undefined,
    playback: undefined,
    playbackChecks: 0,
    watchMode: undefined,
    tablessFallback: undefined,
    tablessFallbackAt: undefined,
    tablessFallbackAttempts: undefined,
    heartbeatChecks: 0,
    lastHeartbeatAt: undefined,
    lastHeartbeatOk: undefined,
    tablessHeartbeat: undefined,
    channelSwitch: undefined,
  };
}

function sessionForDecision(
  decision: WatchDecision,
  previous: WatchSession,
  keepStatus?: { keep: boolean; playbackChecks: number },
): WatchSession {
  if (decision.action === "idle") {
    return clearedWatchSession(previous, {
      status: "idle",
      message: decision.reason,
      reasonCode: decision.reasonCode,
      watchTabOpenedAt: undefined,
    });
  }

  const sameChannel =
    previous.channel?.url === decision.channel?.url && previous.status === "watching";
  const keepPlayback = sameChannel && keepStatus?.keep === true;
  const next: WatchSession = {
    ...previous,
    status: "watching",
    channel: decision.channel,
    campaignId: decision.campaign?.id,
    rewardId: decision.reward?.id,
    startedAt: keepPlayback ? previous.startedAt : new Date().toISOString(),
    message: decision.reason,
    reasonCode: decision.reasonCode,
    playback: keepPlayback ? previous.playback : undefined,
    playbackChecks: keepStatus?.playbackChecks ?? 0,
  };
  return retainTablessHeartbeat(previous, next);
}

// The no-progress record for the session `next` (read by preferredChannelRanking,
// selectWatchTarget and discovery). A channel the rotation moves away from this
// tick cannot take the watch back for a while. Not for the whole reward: a
// stall is offlineRetryLimit flat progress readings (three by default), and
// platforms report progress late often enough that a channel which earns gets
// marked too. Each further stall on the same channel for the same reward
// doubles the hold, up to a cap (noProgressHoldMs): a campaign can earn on
// fewer channels than its allow list says (one restricted only in its
// description, "Tune into <channel>'s stream"), and retrying such a channel
// every half hour cost minutes each time. A channel the watch stays on, because
// nothing else qualified, gets none: the watch never left it. The channel
// watched since the last reading loses its entry once that reward earned a
// minute on it, even when the watch moves away on the same tick. A channel
// the user switched away from (#1456) gets the shortest hold and no stall: it
// did nothing wrong, so its next stall is not held longer for it.
function nextNoProgressChannels(
  previous: WatchSession,
  retention: Pick<WatchRetention, "reasonCode">,
  next: WatchSession,
  campaigns: readonly DropCampaign[],
  switched = false,
  now = Date.now(),
): WatchSession["noProgressChannels"] {
  const { campaignId, rewardId } = next;
  // Nothing farmed this tick, for example while every channel is offline: the
  // record keeps its own scope, and the next watch keeps it only when that is
  // the same reward. What the watch that ends here earned still counts.
  if (next.status !== "watching" || !campaignId || !rewardId) {
    const record = previous.noProgressChannels;
    const own = noProgressEntries(record, previous);
    return record && own.length > 0
      ? { ...record, channels: withEarnedLanguage(own, previous, campaigns) }
      : record;
  }
  const entries = new Map(
    noProgressEntries(previous.noProgressChannels, next).map(
      (entry) => [entry.login, entry] as const,
    ),
  );
  const sameReward = previous.campaignId === campaignId && previous.rewardId === rewardId;
  const leaving = previous.channel?.username.toLowerCase();
  const moved = previous.channel?.url !== next.channel?.url;
  if (retention.reasonCode === "no_progress" && leaving && sameReward && moved) {
    const prior = entries.get(leaving);
    const stalls = (typeof prior?.stalls === "number" ? prior.stalls : 0) + 1;
    entries.set(leaving, {
      login: leaving,
      until: new Date(now + noProgressHoldMs(stalls)).toISOString(),
      stalls,
      // A channel that earned during this watch says nothing against its language.
      ...(previous.channel?.language && !channelEarned(previous, campaigns)
        ? { language: previous.channel.language }
        : {}),
    });
  }
  // lastWatchedMinutes is only carried while the channel stays the same, so
  // progress since that reading was earned on `leaving`.
  if (leaving && sameReward && watchProgress(campaigns, previous).advanced) entries.delete(leaving);
  if (sameReward)
    for (const entry of withEarnedLanguage([...entries.values()], previous, campaigns))
      entries.set(entry.login, entry);
  if (leaving && moved && switched) {
    const prior = entries.get(leaving);
    const until = Math.max(now + noProgressHoldMs(1), Date.parse(prior?.until ?? "") || 0);
    entries.set(leaving, {
      stalls: 0,
      ...prior,
      login: leaving,
      until: new Date(until).toISOString(),
    });
  }
  return entries.size > 0 ? { campaignId, rewardId, channels: [...entries.values()] } : undefined;
}

function retainTablessHeartbeat(previous: WatchSession, next: WatchSession): WatchSession {
  const previousContextKey = heartbeatContextKey(previous);
  const nextContextKey = heartbeatContextKey(next);
  if (
    previous.status !== "watching"
    || next.status !== "watching"
    || previousContextKey === undefined
    || previousContextKey !== nextContextKey
    || validTablessHeartbeatCadence(previous) === undefined
  ) {
    return { ...next, tablessHeartbeat: undefined };
  }
  return next;
}

export interface WatchRetention {
  keep: boolean;
  offlineChecks: number;
  playbackChecks: number;
  noProgressChecks?: number;
  lastWatchedMinutes?: number;
  reason: string;
  reasonCode: WatchReasonCode;
  channel?: ChannelCandidate;
}

export interface SnapshotSelectionResult {
  decision: WatchDecision;
  retention: WatchRetention;
  campaignsChecked: number;
  candidatesChecked: number;
  fastPath: boolean;
  // What this selection made of the user's request to leave the channel:
  // "answered" when it moves nothing for it. Absent when it did not evaluate the
  // request, which then stays for the next tick.
  channelSwitch?: "moved" | "answered";
  // The campaign watched until now is to be set aside (#1448), and the last
  // watch time that credited it nothing.
  setAside?: UncreditedWatch;
  backoff?: CampaignSearchBackoff;
  backoffSkippedMs?: number;
  // The first campaign this selection asked for whose channels the refresh did
  // not look up (DiscoveryCampaignObservation.skipped). The rest of the result
  // is then only the choice among the others. Without it, the result is the one a
  // refresh that looked up every campaign would give: nothing that was left out
  // was asked for.
  needs?: string;
}

export const TWITCH_NEGATIVE_SEARCH_BACKOFF_MS = 5 * 60 * 1000;

// What a selection reads the campaign holds with (#1448).
interface CampaignHoldContext {
  holds: readonly CampaignHold[] | undefined;
  accountId: string | undefined;
  // When the campaigns were read, or undefined for this very tick.
  observedAt?: number;
}

function campaignHoldInput(
  platform: Platform,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  accountId: string | undefined,
  now: number,
): CampaignHoldInput {
  return {
    campaigns,
    pins: settings.platform[platform].campaignPins,
    accountId,
    activeReward: (campaign) =>
      isEligible(campaign, settings) ? activeReward(campaign, settings) : undefined,
    now,
  };
}

// The campaign holds as the selection reads them. `setAside` belongs to the
// caller, which can add a campaign that this very tick sets aside.
function readCampaignHolds(
  platform: Platform,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  context: CampaignHoldContext,
) {
  const input = campaignHoldInput(platform, campaigns, settings, context.accountId, Date.now());
  const holds = currentCampaignHolds(context.holds, input);
  const holdOf = (campaignId: string | undefined) =>
    holds.find((hold) => hold.campaignId === campaignId);
  const setAside = new Set(campaignsSetAside(holds, input, input.now).keys());
  const holdView: CampaignHoldView = {
    setAside,
    triedChannels: (campaign) => triedChannels(holdOf(campaign.id)),
  };
  return { holdOf, setAside, holdView };
}

// The preferred languages that count for a reward: none once its watch stalled
// on enough channels in them. `stalling` is the channel that stalls right now
// on the previous watch's reward, which no record holds yet.
function languagesForSelection(
  previous: WatchSession,
  settings: EngineSettings,
  stalling?: ChannelCandidate,
) {
  return (campaign: DropCampaign, reward: DropReward): readonly StreamLanguage[] =>
    languagesForReward(
      settings.preferredStreamLanguages,
      // Scoped by the record itself, which outlives an idle stretch.
      noProgressEntries(previous.noProgressChannels, {
        campaignId: campaign.id,
        rewardId: reward.id,
      }),
      campaign.id === previous.campaignId && reward.id === previous.rewardId ? stalling : undefined,
    );
}

// What this check adds to the evidence that the campaign is not credited, or
// undefined when it says nothing: the reading rose, there is none to compare
// it with yet, or the watch left for another reason. Time in which the channel
// was offline or the heartbeat or playback not healthy was not really watched.
// Nothing is watched while farming is paused, signed out or backing off, so
// none of that ever counts. A reading the adapter could not take, or one from
// before the last check, leaves the time to the next good one.
function uncreditedWatch(
  previous: WatchSession,
  campaigns: readonly DropCampaign[],
  hold: CampaignHold | undefined,
  keep: Pick<WatchRetention, "reasonCode" | "offlineChecks">,
  observedAt: number | undefined,
  now = Date.now(),
): UncreditedWatch | undefined {
  // The tick of a press comes seconds after another one, so it reads nothing.
  if (previous.channelSwitch) return undefined;
  const { campaignId, rewardId, lastWatchedMinutes } = previous;
  const stalled = keep.reasonCode === "no_progress";
  if (!campaignId || !rewardId || (!stalled && keep.reasonCode !== "keeping_current_watch"))
    return undefined;
  const progress = watchProgress(campaigns, previous, hold);
  // The record has its own readings to compare with, from any channel.
  if (progress.watchedMinutes === undefined || !(hold || progress.observable)) return undefined;
  if (!hold && progress.advanced) return undefined;
  const lastCheckedAt = Date.parse(previous.lastCheckedAt ?? "");
  const sinceMs = now - lastCheckedAt;
  const watched = sinceMs > 0 && keep.offlineChecks === 0 && isSessionHealthy(previous);
  if (!hold && !watched) return undefined;
  return {
    campaignId,
    rewardId,
    ...(lastWatchedMinutes === undefined ? {} : { lastWatchedMinutes }),
    watchedMs: watched ? sinceMs : 0,
    read:
      (observedAt === undefined || observedAt > lastCheckedAt)
      && !campaigns.find(({ id }) => id === campaignId)?.progressUnread,
    ...(stalled && watched ? { stalledChannel: previous.channel?.username.toLowerCase() } : {}),
  };
}

/** Pure provider-I/O-free selection when paired with a committed snapshot adapter. */
async function selectWatchTarget(
  platform: Platform,
  previous: WatchSession,
  campaigns: DropCampaign[],
  settings: EngineSettings,
  adapter: Pick<
    PlatformAdapter,
    | "listCandidateChannels"
    | "campaignScopedCandidates"
    | "selectCandidateChannel"
    | "checkChannel"
    | "listFollowedChannels"
  >,
  holdContext: CampaignHoldContext,
  signal?: AbortSignal,
  includeIdleWatchlist = true,
): Promise<SnapshotSelectionResult> {
  if (previous.supplementalWatch || (!includeIdleWatchlist && !previous.campaignId))
    previous = {
      ...previous,
      status: "idle",
      channel: undefined,
      campaignId: undefined,
      rewardId: undefined,
    };
  const { holdOf, setAside, holdView } = readCampaignHolds(
    platform,
    campaigns,
    settings,
    holdContext,
  );
  const previousHold = holdOf(previous.campaignId);
  // A retained drop is an optimization within its source. A Watchlist ordered
  // ahead of Drops must be checked before taking that optimization.
  let candidatesChecked = 0;
  const preferredIdle =
    includeIdleWatchlist && watchlistBeforeDrops(platform, settings)
      ? await chooseIdleWatchlistDecision(platform, settings, adapter, signal, () => {
          candidatesChecked += 1;
        })
      : undefined;
  const currentWatch = preferredIdle
    ? undefined
    : await evaluateCurrentWatch(
        previous,
        campaigns,
        settings,
        adapter,
        setAside,
        previousHold,
        signal,
      );
  let decision: WatchDecision;
  let retention: WatchRetention;
  let uncredited: UncreditedWatch | undefined;
  let campaignsChecked = 0;
  if (preferredIdle) {
    decision = preferredIdle;
    retention = await shouldKeepWatching(
      previous,
      decision,
      campaigns,
      settings,
      adapter,
      signal,
      previousHold,
    );
  } else if (currentWatch?.top && currentWatch.keep.keep) {
    decision = currentWatch.decision;
    retention = currentWatch.keep;
    candidatesChecked += 1;
  } else {
    // The channel that just stalled goes last for every campaign. For the
    // reward it stalled on, so does every channel whose no-progress hold has
    // not expired, so the hold applies to selection and not only to takeover.
    // Channels the user left come before both (heldLoginGroups).
    const justStalled =
      currentWatch?.keep.reasonCode === "no_progress" && previous.channel
        ? previous.channel.username.toLowerCase()
        : undefined;
    // Scoped by the record itself, which outlives an idle stretch.
    const record = previous.noProgressChannels;
    const languagesFor = languagesForSelection(
      previous,
      settings,
      justStalled && !channelEarned(previous, campaigns) ? previous.channel : undefined,
    );
    const stalled = (campaign: DropCampaign, reward: DropReward) =>
      heldLoginGroups(
        noProgressEntries(record, { campaignId: campaign.id, rewardId: reward.id }),
        Date.now(),
        justStalled,
      );
    // The campaign gives up its place once watching it credited nothing for
    // long enough, on a few channels or on every one that is live.
    if (currentWatch && justStalled && !setAside.has(currentWatch.decision.campaign.id)) {
      const { campaign } = currentWatch.decision;
      const watch = uncreditedWatch(
        previous,
        campaigns,
        previousHold,
        currentWatch.keep,
        holdContext.observedAt,
      );
      const tried = new Set([...(previousHold?.channels ?? []), justStalled]);
      const untriedChannelLive = async () => {
        const { channel } = await chooseCampaignDecision(
          platform,
          [campaign],
          settings,
          adapter,
          signal,
          undefined,
          stalled,
          false,
          true,
          holdView,
          languagesFor,
        );
        return channel !== undefined && !tried.has(channel.username.toLowerCase());
      };
      // This check need not have read the progress when good readings before it
      // are enough: a channel stalls every few checks, and with reads that
      // succeed every few checks the two could miss each other forever.
      if (
        watch
        && withUncredited(previousHold, watch, campaign).uncreditedMs
          >= CAMPAIGN_HOLD_MIN_UNCREDITED_MS
        && (tried.size >= CAMPAIGN_HOLD_MIN_CHANNELS || !(await untriedChannelLive()))
      ) {
        uncredited = watch;
        setAside.add(campaign.id);
      }
    }
    decision = await chooseCampaignDecision(
      platform,
      campaigns,
      settings,
      adapter,
      signal,
      (metrics) => {
        campaignsChecked = metrics.campaignsChecked;
        candidatesChecked += metrics.candidatesChecked;
      },
      stalled,
      includeIdleWatchlist,
      true,
      holdView,
      languagesFor,
    );
    retention =
      currentWatch && (currentWatch.top || uncredited)
        ? currentWatch.keep
        : await shouldKeepWatching(
            previous,
            decision,
            campaigns,
            settings,
            adapter,
            signal,
            previousHold,
          );
  }
  if (retention.keep && previous.channel) {
    decision = {
      platform,
      action: previous.campaignId ? "watch" : "fallback",
      campaign: campaigns.find((campaign) => campaign.id === previous.campaignId),
      reward: campaigns
        .find((campaign) => campaign.id === previous.campaignId)
        ?.rewards.find((reward) => reward.id === previous.rewardId),
      channel: retention.channel ?? previous.channel,
      reason: retention.reason,
      reasonCode: retention.reasonCode,
    };
  } else if (
    previous.status === "watching"
    && previous.channel
    && retention.reason !== "No existing watch session"
  ) {
    decision = { ...decision, reason: retention.reason, reasonCode: retention.reasonCode };
  }
  return {
    decision,
    retention,
    campaignsChecked,
    candidatesChecked,
    fastPath: currentWatch?.top === true && currentWatch.keep.keep,
    ...(uncredited ? { setAside: uncredited } : {}),
  };
}

// Resolve sources lazily in user order. A failing source yields independently,
// so a lower source's channel lookup cannot block a higher provider. Preserve
// ordinary selection's existing metrics, reward ranking and retention policy.
async function* selectWatchSources(
  platform: Platform,
  previous: WatchSession,
  settings: EngineSettings,
  supportsTabless: boolean,
  resolveOrdinary: (source: "drops" | "watchlist") => Promise<SnapshotSelectionResult>,
  // Supplemental sources are only consulted when the host offers them; each one
  // is resolved through a selectSupplementalTarget effect.
  supplementalState: SchedulerState | undefined,
  emit: EventEmitter,
  signal: AbortSignal | undefined,
  completedGoals: ReadonlySet<string>,
  dropsUndecided = false,
): AsyncGenerator<
  SchedulerEffect,
  { selection: SnapshotSelectionResult; supplemental?: SupplementalWatchTarget },
  unknown
> {
  let lastResort: SnapshotSelectionResult | undefined;
  let ordinary: SnapshotSelectionResult | undefined;
  let ordinaryFailed = false;
  let ordinaryError: unknown;
  // With Drops undecided, a source below it may only keep what it is already
  // watching: starting it would be undone as soon as discovery completes.
  const currentSource: string | undefined =
    previous.status !== "watching"
      ? undefined
      : (previous.supplementalWatch?.id ?? (previous.campaignId ? "drops" : "watchlist"));
  let pastDrops = false;
  for (const source of normalizeWatchSourcePriority(
    platform,
    settings.platform[platform].watchSourcePriority,
  )) {
    signal?.throwIfAborted();
    if (pastDrops && dropsUndecided && source !== currentSource) continue;
    if (source === "drops") pastDrops = true;
    if (source === "drops" || source === "watchlist") {
      try {
        const resolved = await resolveOrdinary(source);
        const resolvedSource =
          resolved.decision.action === "watch"
            ? "drops"
            : resolved.decision.action === "fallback"
              ? "watchlist"
              : undefined;
        // Even when Watchlist comes first, a completed goal yields to other
        // watch sources. Keep its live candidate if none of them has work.
        if (
          source === "watchlist"
          && resolvedSource === source
          && resolved.decision.channel
          && completedGoals.has(resolved.decision.channel.username.toLowerCase())
        ) {
          lastResort = resolved;
          continue;
        }
        if (resolvedSource === source) return { selection: resolved };
        ordinary = resolved;
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        ordinaryFailed = true;
        ordinaryError = error;
      }
      continue;
    }
    if (!supplementalState || !supportsTabless) continue;
    try {
      const target = yield* perform<SchedulerEffects, "selectSupplementalTarget">({
        type: "selectSupplementalTarget",
        platform,
        state: supplementalState,
        source,
      });
      signal?.throwIfAborted();
      if (
        !target
        || target.id !== source
        || target.tablessOnly !== true
        || target.channel.platform !== platform
        || target.channel.live !== true
        || isChannelBlocked(settings.platform[platform].excludedChannels, target.channel)
      )
        continue;
      const decision: WatchDecision = {
        platform,
        action: "fallback",
        channel: target.channel,
        reason: "Supplemental rewards selected by watch-source priority",
        reasonCode: "supplemental_watch",
      };
      return {
        supplemental: target,
        selection: {
          decision,
          retention: {
            keep:
              previous.status === "watching"
              && previous.supplementalWatch?.id === target.id
              && previous.channel?.url === target.channel.url,
            offlineChecks: 0,
            playbackChecks: 0,
            reason: decision.reason,
            reasonCode: decision.reasonCode,
          },
          campaignsChecked: 0,
          candidatesChecked: 0,
          fastPath: false,
        },
      };
    } catch {
      signal?.throwIfAborted();
      emitDiagnostic(
        emit,
        platform,
        "warn",
        "Supplemental rewards selection unavailable; checking the next watch source",
      );
    }
  }
  if (lastResort) return { selection: lastResort };
  if (ordinaryFailed) throw ordinaryError;
  // A complete order always evaluates an ordinary source, whose idle decision
  // explains why no source won.
  return { selection: ordinary! };
}

// Answers the user's request to leave the channel being watched (#1456), on top
// of an ordinary selection. The ordinary one decides first: a reward that is
// finished, a campaign that ended or a higher-ranked one is handled as on any
// tick, and only the drop the user asked about, while it would still be farmed
// on that channel, is moved. The
// channel ranking is the ordinary one too, without the channel being left and
// those on hold for the reward: offering a held channel would hand back one the
// user just left. With no other channel the selection stands, so the current
// watch is never given up for nothing.
async function answerChannelSwitch(
  selection: SnapshotSelectionResult,
  snapshot: DiscoverySnapshot,
  previous: WatchSession,
  settings: EngineSettings,
  adapter: ReturnType<typeof selectionAdapterFromDiscoverySnapshot>,
  holdContext: CampaignHoldContext,
  signal?: AbortSignal,
): Promise<SnapshotSelectionResult> {
  const request = previous.channelSwitch;
  if (!request) return selection;
  const { from } = request;
  const answered: SnapshotSelectionResult = { ...selection, channelSwitch: "answered" };
  // Left over from a watch that has since ended.
  if (previous.channel?.username.toLowerCase() !== from) return answered;
  const { action, campaign, reward, channel } = selection.decision;
  // The drop ended, or gave way to another, which nobody asked to move.
  if (
    action !== "watch"
    || !campaign
    || !reward
    || campaign.id !== request.campaignId
    || reward.id !== request.rewardId
  )
    return answered;
  if (channel?.username.toLowerCase() !== from) return { ...selection, channelSwitch: "moved" };
  // The snapshot did not look for another channel.
  if (snapshot.switchId !== request.id) return selection;
  const scope = { campaignId: campaign.id, rewardId: reward.id };
  const passedOver = new Set([
    from,
    ...heldLogins(noProgressEntries(previous.noProgressChannels, scope), Date.now()),
  ]);
  const { channel: other } = await chooseCampaignDecision(
    snapshot.platform,
    [campaign],
    settings,
    {
      ...adapter,
      listCandidateChannels: async (candidatesOf, options) =>
        (await adapter.listCandidateChannels(candidatesOf, options)).filter(
          ({ username }) => !passedOver.has(username.toLowerCase()),
        ),
    },
    signal,
    undefined,
    undefined,
    false,
    true,
    // Channels this campaign was watched on without credit go last here too.
    readCampaignHolds(snapshot.platform, [campaign], settings, holdContext).holdView,
    languagesForSelection(previous, settings),
  );
  if (!other) return answered;
  const reason = "The user asked for another channel";
  // When the ordinary selection already ended the previous watch, that stays the
  // reason it ended.
  return {
    ...selection,
    decision: {
      ...selection.decision,
      channel: other,
      ...(selection.retention.keep ? { reason, reasonCode: "channel_switched" as const } : {}),
    },
    retention: selection.retention.keep
      ? stopWatching(reason, "channel_switched")
      : selection.retention,
    fastPath: false,
    channelSwitch: "moved",
  };
}

export interface SnapshotSelectionInput {
  snapshot: DiscoverySnapshot;
  // A `channelSwitch` on it counts as asked, so the caller removes one that is
  // not of this process.
  previous: WatchSession;
  previousCampaigns: readonly ClaimHistory[];
  settings: EngineSettings;
  signal?: AbortSignal;
  previousBackoff?: CampaignSearchBackoff;
  bypassBackoff?: boolean;
  campaignHolds?: readonly CampaignHold[];
}

function stableHash(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function campaignSearchFingerprint(
  campaign: DropCampaign,
  settings: EngineSettings,
): string {
  return stableHash({
    campaign,
    settings: {
      priorityMode: settings.priorityMode,
      preferKnownChannels: settings.preferKnownChannels,
      preferredStreamLanguages: settings.preferredStreamLanguages,
      // Carries this platform's pins and exclusions.
      platform: settings.platform[campaign.platform],
    },
  });
}

export function campaignSearchBackoffApplies(
  campaign: DropCampaign,
  settings: EngineSettings,
  session: WatchSession,
  backoff: CampaignSearchBackoff | undefined,
  bypass = false,
  currentCampaign?: DropCampaign,
): boolean {
  return (
    campaign.platform === "twitch"
    && !bypass
    && session.status === "watching"
    && isSessionHealthy(session)
    && (session.noProgressChecks ?? 0) < settings.offlineRetryLimit
    && currentCampaign !== undefined
    && isEligible(currentCampaign, settings)
    && activeReward(currentCampaign, settings)?.id === session.rewardId
    && backoff?.campaignId === campaign.id
    && backoff.fingerprint === campaignSearchFingerprint(campaign, settings)
    && Date.parse(backoff.retryAt) > Date.now()
  );
}

function authoritativeUnavailableCampaign(
  snapshot: DiscoverySnapshot,
  campaigns: DropCampaign[],
  previous: WatchSession,
  settings: EngineSettings,
  onSkipped: (campaignId: string) => void,
): DropCampaign | undefined {
  if (
    snapshot.platform !== "twitch"
    || previous.status !== "watching"
    || !isSessionHealthy(previous)
  )
    return undefined;
  const eligible = rankCampaigns(
    campaigns.filter((campaign) => isEligible(campaign, settings)),
    settings,
  );
  const currentIndex = eligible.findIndex((campaign) => campaign.id === previous.campaignId);
  if (currentIndex <= 0) return undefined;
  return eligible.slice(0, currentIndex).find((campaign) => {
    const observation = snapshot.campaigns.find(
      ({ campaign: candidate }) => candidate.id === campaign.id,
    );
    if (observation?.skipped) onSkipped(campaign.id);
    return (
      observation !== undefined
      && !observation.unread
      && observation.candidates.length > 0
      && observation.candidates.every(
        (candidate) =>
          !candidate.live || !candidate.categoryMatches || candidate.eligible === false,
      )
    );
  });
}

export async function selectWatchTargetFromSnapshot({
  snapshot,
  previous,
  previousCampaigns,
  settings,
  signal,
  previousBackoff,
  bypassBackoff = false,
  campaignHolds,
}: SnapshotSelectionInput): Promise<SnapshotSelectionResult> {
  const campaigns = preserveClaimedRewards(
    snapshot.campaigns.map(({ campaign }) => campaign),
    previousCampaigns,
  );
  const backedOffCampaign = previousBackoff
    ? snapshot.campaigns.find(({ campaign }) => campaign.id === previousBackoff.campaignId)
        ?.campaign
    : undefined;
  const currentCampaign = snapshot.campaigns.find(
    ({ campaign }) => campaign.id === previous.campaignId,
  )?.campaign;
  const retryAt = previousBackoff ? Date.parse(previousBackoff.retryAt) : Number.NaN;
  const mayReuseBackoff =
    snapshot.platform === "twitch"
    && !bypassBackoff
    && backedOffCampaign !== undefined
    && campaignSearchBackoffApplies(
      backedOffCampaign,
      settings,
      previous,
      previousBackoff,
      bypassBackoff,
      currentCampaign,
    );
  const selectionCampaigns = mayReuseBackoff
    ? campaigns.filter((campaign) => campaign.id !== previousBackoff?.campaignId)
    : campaigns;
  let needs: string | undefined;
  const onSkipped = (campaignId: string) => {
    needs ??= campaignId;
  };
  const selectionView = selectionAdapterFromDiscoverySnapshot(snapshot, previous, onSkipped);
  const holdContext: CampaignHoldContext = {
    holds: campaignHolds,
    accountId: snapshot.accountId,
    observedAt: snapshot.observedAt,
  };
  const ordinary = await selectWatchTarget(
    snapshot.platform,
    previous,
    selectionCampaigns,
    settings,
    selectionView,
    holdContext,
    signal,
    true,
  );
  const answered = await answerChannelSwitch(
    ordinary,
    snapshot,
    previous,
    settings,
    selectionView,
    holdContext,
    signal,
  );
  const result = needs === undefined ? answered : { ...answered, needs };
  if (mayReuseBackoff) {
    return { ...result, backoff: previousBackoff, backoffSkippedMs: retryAt - Date.now() };
  }
  if (result.decision.campaign?.id !== previous.campaignId) return result;
  const unavailable = authoritativeUnavailableCampaign(
    snapshot,
    campaigns,
    previous,
    settings,
    onSkipped,
  );
  if (needs !== undefined) return { ...result, needs };
  if (!unavailable) return result;
  return {
    ...result,
    backoff: {
      campaignId: unavailable.id,
      retryAt: new Date(Date.now() + TWITCH_NEGATIVE_SEARCH_BACKOFF_MS).toISOString(),
      fingerprint: campaignSearchFingerprint(
        snapshot.campaigns.find(({ campaign }) => campaign.id === unavailable.id)?.campaign
          ?? unavailable,
        settings,
      ),
    },
  };
}

function retainHealthyWatchOnAmbiguousDiscovery(
  previous: WatchSession,
  campaigns: DropCampaign[],
  settings: EngineSettings,
  onDecline?: (reason: string) => void,
): SnapshotSelectionResult | undefined {
  if (
    previous.supplementalWatch
    || !previous.campaignId
    || previous.status !== "watching"
    || !previous.channel
  )
    return undefined;
  const decline = (reason: string): undefined => {
    onDecline?.(`Not keeping current watch while discovery is incomplete: ${reason}`);
    return undefined;
  };
  // A watch armed moments ago has no heartbeat yet; that is new, not broken,
  // and dropping it here would stop it only for the next tick to restart it.
  const justStarted = previous.watchMode === "tabless" && !previous.lastHeartbeatAt;
  if (!justStarted && !isSessionHealthy(previous)) return decline("the watch is unhealthy");
  const campaign = campaigns.find((candidate) => candidate.id === previous.campaignId);
  const reward = campaign?.rewards.find((candidate) => candidate.id === previous.rewardId);
  if (!campaign) return decline("its campaign is no longer known");
  if (!isEligible(campaign, settings))
    return decline("its campaign is no longer eligible under the current settings");
  if (activeReward(campaign, settings)?.id !== previous.rewardId)
    return decline("its reward is no longer the campaign's active reward");
  if (isChannelBlocked(settings.platform[previous.platform].excludedChannels, previous.channel))
    return decline("its channel is blocked");
  const decision: WatchDecision = {
    platform: previous.platform,
    action: "watch",
    campaign,
    reward,
    channel: previous.channel,
    reason: "Keeping healthy current watch while discovery is incomplete",
    reasonCode: "keeping_current_watch",
  };
  return {
    decision,
    retention: {
      keep: true,
      offlineChecks: previous.offlineChecks,
      playbackChecks: previous.playbackChecks ?? 0,
      noProgressChecks: previous.noProgressChecks,
      lastWatchedMinutes: previous.lastWatchedMinutes,
      channel: previous.channel,
      reason: decision.reason,
      reasonCode: decision.reasonCode,
    },
    campaignsChecked: 0,
    candidatesChecked: 0,
    fastPath: true,
  };
}

export interface SchedulerTickResult {
  state: SchedulerState;
  decisions: WatchDecision[];
  events: EngineEvent[];
}

// Closing managed page-context tabs is browser-bound, so it is injected. The
// default forgets them from state only (no tab API) — enough for headless and
// test runs; the extension injects the browser-backed variant that also removes
// the real tabs.
export type StopPageContextTabs = (
  contexts: SchedulerManagedPageContexts,
  options?: {
    platforms?: readonly Platform[];
    reason?: PageContextCloseReason;
    emit?: EventEmitter;
  },
) => Promise<SchedulerManagedPageContexts> | SchedulerManagedPageContexts;

// Every side effect a scheduler tick can ask for (#599). The tick only names
// them; the effect executor runs each through its one registered handler,
// outside the tick's decisions, and resumes the tick with the result.
export type SchedulerEffects = {
  // Stops the watch tab `session` describes. A tab the extension manages is
  // closed under the host's close policy, or always with `closeManagedTab`;
  // otherwise it is handed back to the user. `still_open` reports a managed
  // close that failed, so the caller can keep owning the tab.
  stopWatchTab: {
    effect: {
      type: "stopWatchTab";
      platform: Platform;
      session: WatchSession;
      closeManagedTab?: true;
    };
    result: WatchTabStopOutcome;
  };
  // Releases the platform's managed page context. With `forgetOnFailure`, a
  // failed release is reported and the context is forgotten anyway.
  releasePageContexts: {
    effect: {
      type: "releasePageContexts";
      platform: Platform;
      contexts: SchedulerManagedPageContexts;
      reason: PageContextCloseReason;
      forgetOnFailure?: boolean;
    };
    result: SchedulerManagedPageContexts;
  };
  claimChallenges: {
    effect: { type: "claimChallenges"; platform: Platform };
    result: ClaimedChallenge[];
  };
  // Claims every ready reward in `campaigns`. `waitingRewardIds` is the tick's
  // own copy of the rewards already waiting for their claim to be released.
  claimRewards: {
    effect: {
      type: "claimRewards";
      platform: Platform;
      campaigns: DropCampaign[];
      waitingRewardIds: Set<string>;
    };
    result: { campaigns: DropCampaign[]; events: ClaimReadyRewardEvent[] };
  };
  selectSupplementalTarget: {
    effect: {
      type: "selectSupplementalTarget";
      platform: Platform;
      state: SchedulerState;
      source: WatchSourceId;
    };
    result: SupplementalWatchTarget | undefined;
  };
  // Opens or reuses the watch tab for `channel`.
  openWatchTab: {
    effect: {
      type: "openWatchTab";
      platform: Platform;
      channel: ChannelCandidate;
      session: WatchSession;
      managedTab?: ManagedWatchTab;
    };
    result: PreparedWatchTab;
  };
  claimChannelPoints: {
    effect: { type: "claimChannelPoints"; platform: Platform; channel: ChannelCandidate };
    result: boolean;
  };
};

export type SchedulerEffectType = keyof SchedulerEffects;
export type SchedulerEffect = SchedulerEffects[SchedulerEffectType]["effect"];

// What the tick selects channels from: the committed discovery snapshot, read
// in memory (selectionAdapterFromDiscoverySnapshot). Never a provider.
export type SelectionView = Pick<
  PlatformAdapter,
  | "listCandidateChannels"
  | "campaignScopedCandidates"
  | "selectCandidateChannel"
  | "checkChannel"
  | "listFollowedChannels"
>;

// What the platform's host can do, declared rather than probed from an adapter.
export interface PlatformTickCapabilities {
  supportsTabless: boolean;
  // The host can open watch tabs (capability `browserTabs`). Without it every
  // watch is tabless, whatever `tablessMode` says (#598).
  watchTabs: boolean;
  claimChallenges: boolean;
  claimChannelPoints: boolean;
}

export interface SchedulerTickDiscovery {
  accountId?: string;
  campaigns: DropCampaign[];
  // When the campaigns were read. A tick can run again on the ones it already
  // had. Absent when they were read for this tick.
  observedAt?: number;
  complete: boolean;
  // The refresh was thrown away (settings changed mid-flight), not failed:
  // nothing is known about channels, so Drops is undecided rather than
  // unavailable and no lower source may take over from it this tick.
  discarded?: boolean;
  // The latest refresh threw. `campaigns` (and `complete`) may still come from
  // an older snapshot, so this is what tells the tick discovery is failing.
  failure?: unknown;
}

export interface SchedulerTickInput {
  state: SchedulerState;
  settings: EngineSettings;
  platforms?: readonly Platform[];
  // Required for every ticked platform: the tick never discovers campaigns.
  discovery: Partial<Record<Platform, SchedulerTickDiscovery>>;
  selectionViews: Partial<Record<Platform, SelectionView>>;
  capabilities: Partial<Record<Platform, PlatformTickCapabilities>>;
  // The host offers supplemental watch sources (selectSupplementalTarget).
  supplementalSources?: boolean;
  waitingClaimRewardIds?: Partial<Record<Platform, Set<string>>>;
  emit?: EventEmitter;
  signal?: AbortSignal;
  // Mutable, instance-owned diagnostic cache. The background controller keeps
  // it in memory so unchanged minute ticks stay quiet, while a worker restart
  // naturally emits a fresh snapshot for the next exported diagnostic log.
  campaignEvaluationFingerprints?: Partial<Record<Platform, string>>;
  selections?: Partial<Record<Platform, SnapshotSelectionResult>>;
  selectionIsCurrent?: Partial<Record<Platform, () => boolean>>;
  // The request to leave the channel that a press waits on (#1456). Any other
  // one on a session is nobody's.
  runningSwitchIds?: Partial<Record<Platform, string>>;
}

// A tick in progress: the draft next state, its decisions and its events. The
// platforms' deciding generators share it, in platform order.
export interface SchedulerTickDraft {
  state: SchedulerState;
  readonly decisions: WatchDecision[];
  readonly events: EngineEvent[];
  readonly emit: EventEmitter;
}

const CAMPAIGN_REJECTION_LABELS: Record<CampaignFarmingRejectionCode, string> = {
  excluded: "excluded",
  upcoming: "upcoming",
  expired: "expired",
  completed: "completed",
  unlinked_campaigns_disabled: "unlinked campaigns disabled",
  twitch_link_required: "Twitch account linking required",
  category_filtered: "category filtered",
  category_blocked: "game blocked",
  not_pinned: "not pinned",
  not_picked: "not picked",
  reward_type_filtered: "no reward of the types being farmed",
  reward_types_obtained: "rewards of the types being farmed already earned",
  rewards_skipped: "only skipped rewards left",
  no_rewards: "no rewards",
  no_unclaimed_rewards: "no unclaimed rewards",
  reward_prerequisites_unmet: "reward prerequisites unmet",
  reward_not_started: "reward not started",
  reward_window_ended: "reward window ended",
  insufficient_time: "insufficient time",
  subscription_required: "subscription required",
  action_required: "action required",
  no_farmable_reward: "no currently farmable reward",
};

function campaignEvaluationFingerprint(
  evaluations: ReadonlyArray<{ campaign: DropCampaign; evaluation: CampaignFarmingEvaluation }>,
): string {
  return evaluations
    .map(({ campaign, evaluation }) =>
      evaluation.farmable
        ? `${campaign.id}:farmable`
        : [
            campaign.id,
            evaluation.code,
            evaluation.rewardId,
            evaluation.deadline,
            evaluation.remainingMinutes,
            evaluation.marginMinutes,
          ].join(":"),
    )
    .sort()
    .join("|");
}

function emitCampaignEvaluationDiagnostics(
  emit: EventEmitter,
  platform: Platform,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  fingerprints: Partial<Record<Platform, string>> | undefined,
): void {
  const evaluations = campaigns.map((campaign) => ({
    campaign,
    evaluation: evaluateCampaignFarming(campaign, settings),
  }));
  const fingerprint = campaignEvaluationFingerprint(evaluations);
  if (fingerprints?.[platform] === fingerprint) return;
  if (fingerprints) fingerprints[platform] = fingerprint;

  const counts = new Map<"farmable" | CampaignFarmingRejectionCode, number>();
  for (const { evaluation } of evaluations) {
    const key = evaluation.farmable ? "farmable" : evaluation.code;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [`${campaigns.length} discovered`];
  const farmable = counts.get("farmable") ?? 0;
  parts.push(`${farmable} farmable`);
  for (const [code, label] of Object.entries(CAMPAIGN_REJECTION_LABELS) as Array<
    [CampaignFarmingRejectionCode, string]
  >) {
    const count = counts.get(code) ?? 0;
    if (count > 0) parts.push(`${count} ${label}`);
  }
  emitDiagnostic(emit, platform, "debug", `Campaign farming evaluation: ${parts.join(", ")}`);

  for (const { campaign, evaluation } of evaluations) {
    if (evaluation.farmable || ["upcoming", "expired", "completed"].includes(evaluation.code))
      continue;
    const reward = evaluation.rewardId
      ? `, reward=${evaluation.rewardName ?? evaluation.rewardId} (${evaluation.rewardId})`
      : "";
    const deadline = evaluation.deadline
      ? `, deadline=${evaluation.deadline}, remaining=${evaluation.remainingMinutes}m, available=${evaluation.availableMinutes}m, margin=${evaluation.marginMinutes}m`
      : "";
    emitDiagnostic(
      emit,
      platform,
      "debug",
      `Campaign rejected: ${campaign.name} (${campaign.id}), reason=${evaluation.code}${reward}${deadline}`,
    );
  }
}

export function startSchedulerTick(input: SchedulerTickInput): SchedulerTickDraft {
  input.signal?.throwIfAborted();
  for (const platform of input.platforms ?? PLATFORMS) {
    if (
      !input.discovery[platform]
      || !input.selectionViews[platform]
      || !input.capabilities[platform]
    ) {
      throw new Error(
        `Scheduler tick for ${platform} is missing its discovery, selection or capability input`,
      );
    }
  }
  const { state } = input;
  const events: EngineEvent[] = [];
  return {
    state: {
      ...state,
      campaigns: { ...state.campaigns },
      sessions: { ...state.sessions },
      managedWatchTabs: { ...state.managedWatchTabs },
      managedPageContextTabs: { ...state.managedPageContextTabs },
      deadlineInfeasibleRewardIds: { ...state.deadlineInfeasibleRewardIds },
      lastTickAt: new Date().toISOString(),
    },
    decisions: [],
    events,
    emit: (event) => {
      events.push(event);
      input.emit?.(event);
    },
  };
}

function yieldEffect<K extends SchedulerEffectType>(
  effect: SchedulerEffects[K]["effect"] & { type: K },
) {
  return perform<SchedulerEffects, K>(effect);
}

async function* suspendPlatformForAuthentication(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
): AsyncGenerator<SchedulerEffect, void, unknown> {
  const tab = yield* stopWatchTab(tick, platform, previous);
  tick.state.sessions[platform] = {
    ...clearedWatchSession(previous, {
      status: "paused",
      retryAfter: undefined,
      message: "Authentication unavailable",
      reasonCode: "authentication_unhealthy",
    }),
    ...tab,
  };
  tick.state.campaigns[platform] = [];
  tick.state.managedPageContextTabs = yield* yieldEffect({
    type: "releasePageContexts",
    platform,
    contexts: tick.state.managedPageContextTabs ?? {},
    reason: "authentication_unhealthy",
    forgetOnFailure: true,
  });
}

// One platform's share of a scheduler tick. It decides from committed inputs
// only and names every side effect it needs as a yielded SchedulerEffect; the
// driver performs it and resumes the tick with its result, or throws its error
// at the yield. The platform's page-context registry and managed-tab breaker
// are mirrored by the driver before the first platform and after each one.
export async function* decidePlatformTick(
  tick: SchedulerTickDraft,
  platform: Platform,
  input: SchedulerTickInput,
): AsyncGenerator<SchedulerEffect, void, unknown> {
  const { settings, state, signal } = input;
  const emit = tick.emit;
  signal?.throwIfAborted();
  // Reassigned once, when the daily watch pause stops the watch below, so every
  // later exit (backoff, a thrown error, the pause itself) starts from a session
  // that no longer holds it.
  let previous = tick.state.sessions[platform];
  const platformSettings = settings.platform[platform];
  const capabilities = input.capabilities[platform]!;
  const selectionView = input.selectionViews[platform]!;
  // Seeded neutral so every exit — including the paths that never reach the
  // farming work — still applies a truthful observation. That matters because
  // observeCriticalHealth is what prunes the tab-churn window and releases the
  // managed-tab breaker: a platform that only ever takes an early exit (signed
  // out, disabled) must still be able to recover from an open breaker.
  // Overwritten below as the tick learns what actually happened.
  let observation: CriticalHealthObservation = neutralObservation();
  // Runs in the `finally` below, so every exit — early return, thrown error, or
  // normal completion — reaches the detector exactly once.
  const applyObservation = (): void => {
    if (!settings.criticalFailurePromptEnabled) return;
    const transition = observeCriticalHealth(tick.state, platform, observation);
    tick.state = transition.state;
    // This runs inside a `finally`, so a throwing listener here would replace
    // the in-flight error and abort the remaining platforms. Health reporting
    // is never worth that.
    if (transition.event) {
      try {
        emit(transition.event);
      } catch {
        // Ignored on purpose: see above.
      }
    }
  };

  try {
    // The user closed the watch tab LurkLoot opened. That is an explicit stop
    // gesture, so stay paused until they resume from the popup rather than
    // recovering on this (or any later) tick. Checked before every other gate
    // so nothing re-opens a tab behind the user's back.
    if (tick.state.manualClosePause?.[platform]) {
      const tab = yield* stopWatchTab(tick, platform, previous);
      tick.state.sessions[platform] = {
        ...clearedWatchSession(previous, {
          status: "paused",
          errorChecks: 0,
          retryAfter: undefined,
          message: "Farming tab closed",
          reasonCode: "manual_tab_close",
        }),
        ...tab,
      };
      tick.state.managedPageContextTabs = yield* yieldEffect({
        type: "releasePageContexts",
        platform,
        contexts: tick.state.managedPageContextTabs ?? {},
        reason: "manual_tab_close",
      });
      emitDiagnostic(
        emit,
        platform,
        "info",
        "Farming tab was closed manually; staying paused until the user resumes",
      );
      return;
    }

    if (pausedForManualWatch(settings, tick.state, platform)) {
      const tab = yield* stopWatchTab(tick, platform, previous);
      tick.state.sessions[platform] = {
        ...clearedWatchSession(previous, {
          status: "paused",
          errorChecks: 0,
          retryAfter: undefined,
          message: "Manual watch detected",
          reasonCode: "manual_watch",
        }),
        ...tab,
      };
      tick.state.managedPageContextTabs = yield* yieldEffect({
        type: "releasePageContexts",
        platform,
        contexts: tick.state.managedPageContextTabs ?? {},
        reason: "manual_watch",
      });
      observation = preconditionBreakObservation();
      emitDiagnostic(
        emit,
        platform,
        "info",
        "Manual watch detected; pausing farming for this platform",
      );
      return;
    }

    if (!platformSettings.enabled) {
      // With no master switch, "automation is off" simply means no platform is
      // enabled; this one being off while the other still farms stays a
      // platform-scoped stop. Both reason codes remain meaningful.
      const automationOff = !isFarmingActive(settings);
      const tab = yield* stopWatchTab(tick, platform, previous);
      tick.state.campaigns[platform] = [];
      tick.state.sessions[platform] = {
        ...clearedWatchSession(previous, {
          status: "paused",
          errorChecks: 0,
          retryAfter: undefined,
          message: "Automation disabled",
          reasonCode: automationOff ? "automation_disabled" : "platform_disabled",
        }),
        ...tab,
      };
      tick.state.managedPageContextTabs = yield* yieldEffect({
        type: "releasePageContexts",
        platform,
        contexts: tick.state.managedPageContextTabs ?? {},
        reason: automationOff ? "automation_disabled" : "platform_disabled",
      });
      // Said once, when the platform becomes disabled: its tick job keeps
      // firing on every host, and a disabled platform has nothing new to say.
      const reasonCode = automationOff ? "automation_disabled" : "platform_disabled";
      if (previous.status !== "paused" || previous.reasonCode !== reasonCode) {
        emitDiagnostic(
          emit,
          platform,
          "info",
          automationOff ? "Automation disabled" : "Platform disabled",
        );
      }
      return;
    }

    // The daily watch pause window (#1162), read once so the whole tick sees
    // one answer. The watch stops here, ahead of the auth challenge, the error
    // backoff and the farming work, each of which can end the tick before the
    // pause decision further down: none of them may leave a stream playing
    // into the window. The account-level work that follows still runs.
    const scheduledPause = pausedBySchedule(settings);
    if (scheduledPause) {
      previous = yield* stopWatchForScheduledPause(tick, platform, previous);
      tick.state.sessions[platform] = previous;
    }

    const health = tick.state.authHealth[platform];
    const authChallenge = health.reasonCode === "request_challenged";
    // A probe skipped during backoff can still be the last observed health
    // if the retry deadline passed while this tick was being prepared.
    const inBackoff =
      isInBackoff(previous)
      || (authChallenge
        && Date.parse(health.checkedAt ?? "") < Date.parse(previous.retryAfter ?? ""));
    if (authChallenge && !inBackoff) {
      throw new SafeFetchError({
        kind: "request_challenged",
        reason: "Identity request challenged",
      });
    }
    if (health.status !== "healthy" && !authChallenge) {
      yield* suspendPlatformForAuthentication(tick, platform, previous);
      return;
    }

    // Account-level, so it runs whether or not this platform ends up watching:
    // the watch-time threshold is usually met by a session that has already
    // stopped. Failures are swallowed — gamification is strictly additive to
    // farming and must never fail the tick or trip the error backoff.
    const challengesDue =
      !authChallenge
      && autoClaimChallengesFor(settings, platform)
      && capabilities.claimChallenges
      && challengePollDue(tick.state, platform, Date.now());
    if (challengesDue) {
      // Stamped on attempt, not on success, so a persistently failing endpoint
      // is retried on the next interval instead of on every tick.
      tick.state.gamification = {
        ...tick.state.gamification,
        [platform]: { lastCheckedAt: new Date().toISOString() },
      };
      try {
        for (const challenge of yield* yieldEffect({ type: "claimChallenges", platform })) {
          emit({
            category: "activity",
            code: "reward_obtained",
            level: "info",
            platform,
            data: challengeRewardData(platform, challenge),
          });
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        emitDiagnostic(
          emit,
          platform,
          "warn",
          error instanceof Error ? error.message : "Challenge claim failed",
        );
      }
    }

    if (inBackoff) {
      tick.state.sessions[platform] = {
        ...previous,
        status: "error",
        lastCheckedAt: new Date().toISOString(),
        message: `Waiting until ${previous.retryAfter} before retrying after platform errors`,
        reasonCode: "platform_backoff",
        tablessHeartbeat: undefined,
      };
      observation = {
        at: Date.now(),
        failing: true,
        progressed: false,
        preconditionBroke: false,
        record: { kind: "api_error", code: "platform_backoff" },
      };
      emitDiagnostic(
        emit,
        platform,
        "warn",
        tick.state.sessions[platform].message ?? "Platform retry deferred",
      );
      return;
    }

    const committedDiscovery = input.discovery[platform]!;
    const discoveryDiscarded =
      committedDiscovery.discarded === true && !committedDiscovery.complete;
    let campaigns = reconcileRefreshedCampaigns(
      committedDiscovery.campaigns,
      rememberedClaims(state, platform, settings, committedDiscovery.accountId),
      settings.platform[platform].subscribedRewardMarks ?? [],
    );
    const discoveryFailed = !committedDiscovery.complete;
    if (!discoveryFailed) {
      tick.state.campaigns[platform] = campaigns;
      if (committedDiscovery.accountId) {
        tick.state.campaignAccounts = {
          ...tick.state.campaignAccounts,
          [platform]: committedDiscovery.accountId,
        };
      }
      emitCampaignEvaluationDiagnostics(
        emit,
        platform,
        campaigns,
        settings,
        input.campaignEvaluationFingerprints,
      );
      // The accrual arm. Fresh progress data is in hand, so record the active
      // reward's watched minutes and compare them with the last observation.
      //
      // Its value is `watchedMinutes`: persisting it as `lastWatchedMinutes`
      // puts "was this platform actually accruing?" in the failure report, which
      // is what whoever triages the issue needs. `progressed` itself is inert —
      // this is the only producer and it always reports `failing: false`, which
      // resets on its own, so the flag can never change the outcome.
      //
      // That is deliberate. The prompt fires only on sustained API failure or
      // managed-tab churn, the cases we can be certain about; a healthy API that
      // accrues nothing belongs to the stuck detector (#53), not here. Do NOT
      // make a healthy tick report `failing: true` to "activate" this.
      const activeWatchReward = activeRewardFor(campaigns, tick.state.sessions[platform]);
      const previousWatchedMinutes = tick.state.criticalHealth?.[platform]?.lastWatchedMinutes;
      const watchedMinutes = activeWatchReward?.watchedMinutes;
      observation = {
        at: Date.now(),
        failing: false,
        progressed:
          watchedMinutes !== undefined
          && previousWatchedMinutes !== undefined
          && watchedMinutes > previousWatchedMinutes,
        preconditionBroke: false,
        watchedMinutes,
      };
      // Compared as they are stored, or a removed campaign would count as new
      // on every tick.
      if (
        campaignDiagnosticFingerprint(
          withoutRemovedCampaigns(
            campaigns,
            removalsOf(
              state.removedCampaigns?.[platform],
              committedDiscovery.accountId ?? shownAccountId(state, platform),
            ),
          ),
        ) !== campaignDiagnosticFingerprint(state.campaigns[platform])
      ) {
        emitDiagnostic(
          emit,
          platform,
          "debug",
          `Campaign inventory changed (${campaigns.length} discovered)`,
        );
        const eligibleCount = campaigns.filter((campaign) => isEligible(campaign, settings)).length;
        emitDiagnostic(
          emit,
          platform,
          "debug",
          `${eligibleCount} of ${campaigns.length} campaigns eligible after filtering`,
        );
      }
    }
    // A refresh that threw is a failing tick, even while an older snapshot keeps
    // the tick farming: its progress numbers are stale, so the accrual arm above
    // proves nothing. That holds for a rejected sign-in too (#1482): only a tick
    // whose own sign-in check passed gets here, so auth health has nothing to
    // report and this detector is the only one that can. An accrual precondition
    // break later in the tick still overrides this.
    if (committedDiscovery.failure !== undefined) {
      observation = apiErrorObservation(committedDiscovery.failure);
    }

    const previousInfeasibleRewardIds = new Set(state.deadlineInfeasibleRewardIds?.[platform]);
    const currentInfeasibleRewardIds: string[] = [];
    for (const campaign of campaigns) {
      for (const reward of campaign.rewards) {
        const feasibility = rewardFeasibility(
          campaign,
          reward,
          settings.skipUnfinishableRewards,
          settings.deadlineSafetyMarginMinutes,
        );
        if (feasibility.kind !== "insufficient_time") continue;
        const diagnosticId = `${campaign.id}:${reward.id}`;
        currentInfeasibleRewardIds.push(diagnosticId);
        if (previousInfeasibleRewardIds.has(diagnosticId)) continue;
        const availableMinutes = feasibility.availableMilliseconds / 60_000;
        emit({
          category: "diagnostic",
          platform,
          level: "info",
          code: "reward_insufficient_time",
          message:
            `${campaign.name} / ${reward.name} has insufficient time: `
            + `${feasibility.remainingMinutes} watch minutes remain, `
            + `${availableMinutes.toFixed(2)} minutes are available before ${feasibility.deadline}, `
            + `margin ${feasibility.marginMinutes} minutes`,
          data: {
            campaignId: campaign.id,
            rewardId: reward.id,
            remainingMinutes: feasibility.remainingMinutes,
            availableMinutes,
            deadline: feasibility.deadline,
            marginMinutes: feasibility.marginMinutes,
          },
        });
      }
    }
    tick.state.deadlineInfeasibleRewardIds = {
      ...tick.state.deadlineInfeasibleRewardIds,
      [platform]: currentInfeasibleRewardIds,
    };

    // Claims come before the watch decision: a claim can satisfy the next
    // reward's precondition, which this same tick may then select.
    if (settings.autoClaim) {
      const claimResult = yield* yieldEffect({
        type: "claimRewards",
        platform,
        campaigns,
        waitingRewardIds: input.waitingClaimRewardIds?.[platform] ?? new Set<string>(),
      });
      campaigns = claimResult.campaigns;
      if (!discoveryFailed) {
        tick.state.campaigns[platform] = campaigns;
      }
      for (const event of claimResult.events) {
        if (event.claimed) {
          const { level: _level, message: _message, claimed: _claimed, ...data } = event;
          const channel = claimChannel(tick.state.sessions[platform], data.campaignId);
          emit({
            category: "activity",
            platform,
            level: "info",
            code: "reward_claimed",
            data: { ...data, method: "automatic", ...(channel ? { channel } : {}) },
          });
        } else {
          emitDiagnostic(emit, platform, event.level, event.message);
        }
      }
    }

    // The daily watch pause window (#1162). The watch already stopped above;
    // this ends the tick after claims and the account-level work, which the
    // window leaves alone, and before anything that starts or keeps a watch.
    // Page contexts stay: discovery and claims still use them. The window
    // derives from the clock, so the first tick past its end resumes from here
    // with no state to clear.
    if (scheduledPause) {
      tick.state.sessions[platform] = {
        ...previous,
        status: "paused",
        errorChecks: 0,
        retryAfter: undefined,
        message: "Daily watch pause",
        reasonCode: "scheduled_pause",
      };
      observation = preconditionBreakObservation();
      if (previous.status !== "paused" || previous.reasonCode !== "scheduled_pause") {
        emitDiagnostic(
          emit,
          platform,
          "info",
          "Daily watch pause started; not watching until it ends",
        );
      }
      return;
    }

    const selectionStartedAt = Date.now();
    const retentionCampaigns = discoveryFailed
      ? [
          ...new Map(
            [...tick.state.campaigns[platform], ...campaigns].map((campaign) => [
              campaign.id,
              campaign,
            ]),
          ).values(),
        ]
      : campaigns;
    const ambiguousRetention = discoveryFailed
      ? retainHealthyWatchOnAmbiguousDiscovery(previous, retentionCampaigns, settings, (message) =>
          emitDiagnostic(emit, platform, "debug", message),
        )
      : undefined;
    const sourceOrder = normalizeWatchSourcePriority(
      platform,
      platformSettings.watchSourcePriority,
    );
    const goals = watchlistGoalOrder(tick.state, platform, platformSettings);
    const { selection, supplemental } = yield* selectWatchSources(
      platform,
      previous,
      settings,
      capabilities.supportsTabless,
      async (source) => {
        const prepared = input.selections?.[platform];
        if (source === "drops") {
          if (prepared && prepared.decision.action !== "fallback") return prepared;
          return (
            ambiguousRetention
            ?? (await selectWatchTarget(
              platform,
              previous,
              campaigns,
              settings,
              selectionView,
              {
                holds: tick.state.campaignHolds?.[platform],
                accountId: committedDiscovery.accountId,
                observedAt: committedDiscovery.observedAt,
              },
              signal,
              false,
            ))
          );
        }

        // Keep the established subscription-only fallback suppression when
        // Drops precedes Idle. An explicit Watchlist-first order remains eligible.
        const idleSuppressed =
          sourceOrder.indexOf("drops") < sourceOrder.indexOf("watchlist")
          && onlySubscriptionCampaigns(campaigns, settings);
        let candidatesChecked = 0;
        const idle = idleSuppressed
          ? undefined
          : await chooseIdleWatchlistDecision(
              platform,
              settings,
              selectionView,
              signal,
              () => {
                candidatesChecked += 1;
              },
              goals.channels,
            );
        let decision: WatchDecision = idle ?? {
          platform,
          action: "idle",
          reason: idleSuppressed
            ? noEligibleCampaignReason(campaigns, settings)
            : `${noEligibleCampaignReason(campaigns, settings)} and no Watchlist channels`,
          reasonCode:
            idleSuppressed || onlyWaitingSubscriptionCampaigns(campaigns, settings)
              ? "campaign_ineligible"
              : "no_eligible_channel",
        };
        const retention = await shouldKeepWatching(
          previous,
          decision,
          campaigns,
          settings,
          selectionView,
          signal,
        );
        if (previous.status === "watching" && previous.channel) {
          decision = { ...decision, reason: retention.reason, reasonCode: retention.reasonCode };
        }
        return { decision, retention, campaignsChecked: 0, candidatesChecked, fastPath: false };
      },
      input.supplementalSources ? tick.state : undefined,
      emit,
      signal,
      goals.reached,
      discoveryDiscarded,
    );
    let { decision } = selection;
    if (discoveryDiscarded && decision.action === "idle") {
      decision = { ...decision, reason: "Waiting for campaign discovery after a settings change" };
    }
    const shouldKeep = selection.retention;
    if (input.selectionIsCurrent?.[platform]?.() === false) {
      emitDiagnostic(
        emit,
        platform,
        "debug",
        "Snapshot selection discarded after target health changed",
      );
      return;
    }
    const campaignSearchBackoffs = { ...tick.state.campaignSearchBackoffs };
    if (selection.backoff) campaignSearchBackoffs[platform] = selection.backoff;
    else delete campaignSearchBackoffs[platform];
    tick.state.campaignSearchBackoffs = campaignSearchBackoffs;
    updateCampaignHolds(
      tick,
      platform,
      previous,
      retentionCampaigns,
      settings,
      {
        accountId: committedDiscovery.accountId,
        // A failed refresh read nothing, but the watch went on.
        observedAt: discoveryFailed ? 0 : committedDiscovery.observedAt,
      },
      shouldKeep,
      selection.setAside,
    );
    if (selection.fastPath) {
      emitDiagnostic(
        emit,
        platform,
        "debug",
        `Campaign selection fast path retained current watch in ${Date.now() - selectionStartedAt}ms (${countLabel(selection.candidatesChecked, "candidate")} checked)`,
      );
    } else {
      emitDiagnostic(
        emit,
        platform,
        "debug",
        `Campaign selection finished in ${Date.now() - selectionStartedAt}ms (${countLabel(selection.campaignsChecked, "campaign")} checked, ${countLabel(selection.candidatesChecked, "candidate")} checked)`,
      );
    }
    // The single site where a stop reason is decided for an existing watch, so
    // the precondition-break arm is set here rather than at every consumer.
    if (
      !shouldKeep.keep
      && previous.status === "watching"
      && ACCRUAL_PRECONDITION_BREAK_REASONS.has(shouldKeep.reasonCode)
    ) {
      observation = preconditionBreakObservation();
    }
    if (!shouldKeep.keep && previous.status === "watching") {
      const signalName = previous.watchMode === "tabless" ? "heartbeat" : "playback";
      const signalState =
        previous.watchMode === "tabless" && !previous.lastHeartbeatAt
          ? "not yet observed"
          : isSessionHealthy(previous)
            ? "healthy"
            : "unhealthy";
      emitDiagnostic(
        emit,
        platform,
        "debug",
        `Switching watch target (${shouldKeep.reason}); ${signalName} ${signalState}`,
      );
    }
    const decisionChanged =
      previous.campaignId !== decision.campaign?.id
      || previous.rewardId !== decision.reward?.id
      || previous.channel?.url !== decision.channel?.url
      || actionForSession(previous) !== decision.action
      || normalizedPreviousReasonCode(previous, decision) !== decision.reasonCode;

    tick.decisions.push(decision);
    if (decisionChanged) {
      const decisionLevel =
        decision.action === "idle"
        || ["channel_offline", "watch_unhealthy", "platform_error"].includes(decision.reasonCode)
          ? "warn"
          : "debug";
      emitDiagnostic(
        emit,
        platform,
        decisionLevel,
        `Campaign decision: ${decision.action}${decision.channel ? ` → ${decision.channel.displayName ?? decision.channel.username}` : ""} (${decision.reason})`,
      );
      emitDiagnostic(emit, platform, decisionLevel, decision.reason);
    }
    const session = sessionForDecision(decision, previous, shouldKeep);
    if (decision.action === "idle") {
      Object.assign(session, yield* stopWatchTab(tick, platform, previous));
    }
    session.noProgressChannels = nextNoProgressChannels(
      previous,
      shouldKeep,
      session,
      campaigns,
      selection.channelSwitch === "moved",
    );
    // A request stays until a selection has evaluated it. One left by a process
    // that is gone, or without a drop to move, goes at once.
    if (
      selection.channelSwitch
      || !session.campaignId
      || session.channelSwitch?.id !== input.runningSwitchIds?.[platform]
    )
      session.channelSwitch = undefined;
    session.supplementalWatch = supplemental
      ? { id: supplemental.id, tablessOnly: true }
      : undefined;
    if (decision.channel && decision.action !== "idle") {
      // The breaker is open: a managed tab kept reopening for this platform.
      // Opening another is exactly the user-hostile loop we detected, so the
      // platform is parked rather than switched to tabless — the product
      // decision is to pause, not to change watch modes behind the user's back.
      // The `finally` below still applies the tick's observation, which is what
      // prunes the churn window and eventually releases the breaker.
      if (settings.criticalFailurePromptEnabled && isManagedTabBreakerOpen(tick.state, platform)) {
        const tab = yield* stopWatchTab(tick, platform, previous);
        tick.state.sessions[platform] = {
          ...session,
          status: "idle",
          lastCheckedAt: new Date().toISOString(),
          message: "Paused after repeated tab reopening",
          reasonCode: "critical_failure",
          ...tab,
          watchMode: undefined,
          tablessHeartbeat: undefined,
        };
        emitDiagnostic(emit, platform, "warn", "Paused: a managed tab kept reopening");
        return;
      }
      const sameChannel = previous.channel?.url === decision.channel.url;
      const useTabless =
        supplemental !== undefined
        || chooseTablessWatch(previous, settings, capabilities, sameChannel);
      // Never reuse a failed preparation. Cleanup must not look like a healthy
      // tick between two failed attempts, or the breaker can never trip.
      if (!useTabless && tick.state.managedWatchTabs?.[platform]?.pendingClose) {
        const tab = yield* stopWatchTab(tick, platform, previous);
        const message =
          tab.tabId === undefined ? "Watch tab cleanup completed" : "Waiting for watch tab cleanup";
        observation = apiErrorObservation(new Error(message));
        tick.state.sessions[platform] = {
          // Keep the channel and failed heartbeat history. Forgetting them
          // would restart tabless watching and reset the fallback backoff.
          ...previous,
          status: tab.tabId === undefined ? "idle" : "error",
          reasonCode: "platform_error",
          message,
          retryAfter: undefined,
          ...tab,
          lastCheckedAt: new Date().toISOString(),
        };
        return;
      }
      session.offlineChecks = shouldKeep.keep ? shouldKeep.offlineChecks : 0;
      session.playbackChecks = useTabless ? 0 : shouldKeep.playbackChecks;
      // Both reset when the watch moves, so a fresh channel never inherits the
      // previous one's stall count or its minutes baseline.
      session.noProgressChecks =
        shouldKeep.keep && sameChannel ? (shouldKeep.noProgressChecks ?? 0) : 0;
      const sameWatch =
        shouldKeep.keep
        && sameChannel
        && previous.campaignId === session.campaignId
        && previous.rewardId === session.rewardId;
      session.startMinutes = sameWatch
        ? previous.startMinutes
        : watchProgress(campaigns, session).watchedMinutes;
      session.earned = (sameWatch && channelEarned(previous, campaigns)) || undefined;
      session.lastWatchedMinutes =
        shouldKeep.keep && sameChannel ? shouldKeep.lastWatchedMinutes : undefined;

      if (useTabless) {
        // Tabless: no video tab. Close any tab we previously opened for this
        // platform; the controller starts/keeps the heartbeat watcher.
        const tab = yield* stopWatchTab(tick, platform, previous);
        session.watchMode = "tabless";
        session.playback = undefined;
        session.tablessFallback = false;
        session.tablessFallbackAt = undefined;
        // A retry keeps the count, so a watch that keeps failing reaches the
        // final fallback; a healthy heartbeat on this channel clears it.
        const recovered = previous.watchMode === "tabless" && previous.lastHeartbeatOk === true;
        session.tablessFallbackAttempts =
          sameChannel && !recovered ? previous.tablessFallbackAttempts : undefined;
        Object.assign(session, tab);
        session.watchTabOpenedAt = undefined;
        // Carry heartbeat health across the same tabless channel. A switch or a
        // retry from a fallback tab starts over, so the failures that caused
        // the fallback cannot send the retry straight back to a tab.
        const continuesTabless = sameChannel && previous.watchMode === "tabless";
        session.heartbeatChecks = continuesTabless ? (previous.heartbeatChecks ?? 0) : 0;
        session.lastHeartbeatAt = continuesTabless ? previous.lastHeartbeatAt : undefined;
        session.lastHeartbeatOk = continuesTabless ? previous.lastHeartbeatOk : undefined;
        if (sameChannel && previous.watchMode === "tab" && previous.tablessFallback) {
          emitDiagnostic(
            emit,
            platform,
            "info",
            `Tab fallback expired; retrying tabless watching for ${decision.channel.displayName ?? decision.channel.username}`,
          );
        } else if (!sameChannel || previous.watchMode !== "tabless") {
          emitDiagnostic(
            emit,
            platform,
            "debug",
            `Tabless watch armed for ${decision.channel.displayName ?? decision.channel.username}`,
          );
        }
      } else {
        // Tab policy (mute / keep-unmuted / auto-close) is owned by the host's
        // injected WatchTabPort, not the engine; the scheduler only forwards the
        // managed-tab handle it tracks in state.
        const managedTab = tick.state.managedWatchTabs?.[platform];
        const previousManagedTabId = managedTab?.tabId;
        const prepared = yield* yieldEffect({
          type: "openWatchTab",
          platform,
          channel: decision.channel,
          session: previous,
          ...(managedTab ? { managedTab } : {}),
        });
        // Only a genuinely NEW extension-managed tab counts as churn evidence.
        // Reusing the tab we already track happens on every ordinary tick, and
        // counting it would trip the breaker during completely normal farming.
        if (
          settings.criticalFailurePromptEnabled
          && prepared.managedByExtension
          && prepared.tabId !== previousManagedTabId
        ) {
          const opened = recordManagedTabOpen(tick.state, platform, Date.now(), {
            source: "watch_tab",
          });
          tick.state = opened.state;
          if (opened.event) emit(opened.event);
        }
        if (input.selectionIsCurrent?.[platform]?.() === false) {
          if (prepared.managedByExtension && prepared.tabId !== previousManagedTabId) {
            const opened = {
              ...previous,
              tabId: prepared.tabId,
              tabManagedByExtension: true,
              channel: decision.channel,
            };
            const tab = yield* stopWatchTab(tick, platform, opened, true);
            tick.state.sessions[platform] = { ...previous, ...tab };
            if (tab.tabId !== undefined) {
              tick.state.managedWatchTabs = {
                ...tick.state.managedWatchTabs,
                [platform]: {
                  platform,
                  tabId: tab.tabId,
                  ownedByExtension: true,
                  channelUrl: decision.channel.url,
                  pendingClose: true,
                },
              };
            }
          }
          emitDiagnostic(
            emit,
            platform,
            "debug",
            "Snapshot selection discarded after target health changed",
          );
          return;
        }
        session.tabId = prepared.tabId;
        session.tabManagedByExtension = prepared.managedByExtension;
        // Mark a deliberate fallback so the next tick stays on the tab for this
        // channel instead of flipping back to a failing tabless heartbeat.
        session.watchMode = "tab";
        session.tablessFallback = Boolean(settings.tablessMode && capabilities.supportsTabless);
        const continuesFallback =
          sameChannel && previous.watchMode === "tab" && previous.tablessFallback === true;
        if (!session.tablessFallback) {
          session.tablessFallbackAt = undefined;
          session.tablessFallbackAttempts = undefined;
        } else if (continuesFallback) {
          session.tablessFallbackAt = previous.tablessFallbackAt ?? new Date().toISOString();
          session.tablessFallbackAttempts = previous.tablessFallbackAttempts ?? 1;
        } else {
          session.tablessFallbackAt = new Date().toISOString();
          session.tablessFallbackAttempts =
            (sameChannel ? (previous.tablessFallbackAttempts ?? 0) : 0) + 1;
        }
        session.tablessHeartbeat = undefined;
        // A new tab id, a different channel, or a switch out of tabless all mean
        // the page starts from scratch: restart the playback grace window (#250).
        const freshTab =
          !sameChannel || previous.watchMode !== "tab" || previous.tabId !== prepared.tabId;
        session.watchTabOpenedAt = freshTab ? new Date().toISOString() : previous.watchTabOpenedAt;
        // The counter describes the tab we just replaced, not this one.
        if (freshTab) session.playbackChecks = 0;
        if (freshTab) {
          const tabOwner = prepared.managedByExtension ? "extension-managed" : "user tab";
          const channelName = decision.channel.displayName ?? decision.channel.username;
          emitDiagnostic(
            emit,
            platform,
            "debug",
            `Watch tab ready (tab ${prepared.tabId}, ${tabOwner}) for ${channelName}`,
          );
        }
        if (prepared.managedByExtension) {
          tick.state.managedWatchTabs = {
            ...tick.state.managedWatchTabs,
            [platform]: prepared.managedTab ?? {
              platform,
              tabId: prepared.tabId,
              channelUrl: decision.channel.url,
              ownedByExtension: true as const,
            },
          };
        } else {
          tick.state.managedWatchTabs = withoutManagedWatchTab(
            tick.state.managedWatchTabs,
            platform,
          );
        }
      }
      if (autoClaimChannelPointsFor(settings, platform) && capabilities.claimChannelPoints) {
        try {
          const claimed = yield* yieldEffect({
            type: "claimChannelPoints",
            platform,
            channel: decision.channel,
          });
          if (claimed) {
            emitDiagnostic(
              emit,
              platform,
              "info",
              `Claimed channel points for ${decision.channel.displayName ?? decision.channel.username}`,
            );
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (authHealthFromError(error)) throw error;
          emitDiagnostic(
            emit,
            platform,
            "warn",
            error instanceof Error ? error.message : "Channel points claim failed",
          );
        }
      }
    }
    session.lastCheckedAt = new Date().toISOString();
    session.errorChecks = 0;
    session.retryAfter = undefined;
    tick.state.sessions[platform] = session;
  } catch (error) {
    const authHealth = authHealthFromError(error);
    if (authHealth) {
      const transition = applyPlatformAuthHealth(tick.state, platform, authHealth);
      tick.state = transition.state;
      if (transition.event) emit(transition.event);
      // The next sign-in check overwrites this health. Where it keeps passing,
      // only the detector still knows that the farming work is refused (#1482);
      // where it fails, the platform is suspended and the count starts over.
      observation = apiErrorObservation(error);
      yield* suspendPlatformForAuthentication(tick, platform, previous);
      return;
    }
    const failed =
      error instanceof UnusableWatchTabError || error instanceof WatchTabPreparationError
        ? yield* dropUnusableWatchTab(
            tick,
            platform,
            previous,
            error,
            settings.criticalFailurePromptEnabled,
          )
        : previous;
    // The tick died somewhere in the farming work. Without this the accrual
    // observation set earlier (failing: false) would be what `finally` applies,
    // so a platform failing every tick after a successful discovery would reset
    // its own evidence forever and could never flag.
    observation = apiErrorObservation(error);
    const message = error instanceof Error ? error.message : "Platform scheduler failed";
    const errorChecks = (previous.errorChecks ?? 0) + 1;
    tick.state.sessions[platform] = {
      ...failed,
      status: "error",
      lastCheckedAt: new Date().toISOString(),
      errorChecks,
      retryAfter: nextRetryAfter(errorChecks),
      message,
      reasonCode: "platform_error",
      tablessHeartbeat: undefined,
    };
    emitDiagnostic(
      emit,
      platform,
      "error",
      `${message}; retry after ${tick.state.sessions[platform].retryAfter}`,
    );
    const failureDetail = error instanceof Error && error.stack ? error.stack : message;
    emitDiagnostic(
      emit,
      platform,
      "debug",
      `Tick failed from status "${previous.status}" (error #${errorChecks}); ${failureDetail}`,
    );
  } finally {
    applyObservation();
  }
}

// Writes the campaign holds this tick leaves (#1448), and says so when it sets
// the watched campaign aside.
function updateCampaignHolds(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  { accountId, observedAt }: Pick<CampaignHoldContext, "accountId" | "observedAt">,
  keep: WatchRetention,
  setAside: UncreditedWatch | undefined,
): void {
  const before = tick.state.campaignHolds?.[platform];
  const input = campaignHoldInput(platform, campaigns, settings, accountId, Date.now());
  const ofPrevious = ({ campaignId }: CampaignHold) => campaignId === previous.campaignId;
  const watchedHold = before?.find((hold) => ofPrevious(hold) && campaignHoldApplies(hold, input));
  const standing = currentCampaignHolds(before, input).find(ofPrevious);
  const watchedCampaign = campaigns.find(({ id }) => id === previous.campaignId);
  // Against the record where there is one: it knows the highest reading, and
  // those of the campaign's other rewards.
  const credited =
    previous.status === "watching"
    && watchedCampaign !== undefined
    && (watchedHold
      ? campaignCredited(watchedCampaign, watchedHold)
      : watchProgress(campaigns, previous).advanced);
  const watch = setAside ?? uncreditedWatch(previous, campaigns, standing, keep, observedAt);
  const holds = nextCampaignHolds(before, input, watch, setAside !== undefined, credited);
  if (!before && holds.length === 0) return;
  const { [platform]: _before, ...others } = tick.state.campaignHolds ?? {};
  tick.state.campaignHolds = holds.length > 0 ? { ...others, [platform]: holds } : others;
  for (const { campaignId, until } of before ?? [])
    if (
      until
      && holds.some((hold) => hold.campaignId === campaignId && hold.retriedEarly && !hold.until)
    )
      emitDiagnostic(
        tick.emit,
        platform,
        "info",
        `Watch time is credited again after several campaigns were set aside; trying ${campaignId} again before ${until}`,
      );
  if (!watch || !setAside) return;
  const ofWatch = ({ campaignId }: CampaignHold) => campaignId === watch.campaignId;
  const until = holds.find(ofWatch)?.until;
  const campaign = campaigns.find(({ id }) => id === watch.campaignId);
  const reward = campaign?.rewards.find(({ id }) => id === watch.rewardId);
  if (!until || !campaign || !reward) return;
  const { uncreditedMs } = withUncredited(standing, watch, campaign);
  tick.emit({
    category: "activity",
    code: "campaign_set_aside",
    level: "warn",
    platform,
    data: {
      ...campaignRewardData(campaign, reward),
      until,
      minutes: Math.round(uncreditedMs / 60_000),
    },
  });
}

// A stopped session can still own a tab. Keep both handles until the browser
// confirms closure or hands the tab back under the user's auto-close policy.
async function* stopWatchTab(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
  forceClose = false,
): AsyncGenerator<SchedulerEffect, Pick<WatchSession, "tabId" | "tabManagedByExtension">, unknown> {
  const managed = tick.state.managedWatchTabs?.[platform];
  const session =
    managed && previous.tabId === undefined
      ? { ...previous, tabId: managed.tabId, tabManagedByExtension: true }
      : previous;
  let outcome: WatchTabStopOutcome;
  try {
    outcome = yield* yieldEffect({
      type: "stopWatchTab",
      platform,
      session,
      ...(forceClose || managed?.pendingClose ? { closeManagedTab: true as const } : {}),
    });
  } catch (error) {
    emitDiagnostic(
      tick.emit,
      platform,
      "warn",
      error instanceof Error ? error.message : "Could not stop watch tab",
    );
    outcome = "still_open";
  }
  if (outcome === "still_open" && session.tabId !== undefined) {
    return { tabId: session.tabId, tabManagedByExtension: session.tabManagedByExtension };
  }
  tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
  return { tabId: undefined, tabManagedByExtension: undefined };
}

// The daily pause always closes managed tabs. Handing one back would unmute
// the stream during the pause. Preserve status and backoff for the next gate.
async function* stopWatchForScheduledPause(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
): AsyncGenerator<SchedulerEffect, WatchSession, unknown> {
  const tab = yield* stopWatchTab(tick, platform, previous, true);
  return {
    ...clearedWatchSession(previous, {
      status: previous.status,
      message: previous.message,
      reasonCode: previous.reasonCode,
    }),
    ...tab,
  };
}

// A watch tab that showed something other than the channel page (#794). Reusing
// it would re-read the same document, so it is stopped under the host's close
// policy and the retry after the backoff opens a fresh one. A tab opened only to
// be rejected is churn: without counting it the breaker never sees the loop. The
// backoff keeps a persistent rejection below the churn limit, so a flagged
// platform holds the breaker instead, or it would reopen the tab forever.
async function* dropUnusableWatchTab(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
  error: UnusableWatchTabError | WatchTabPreparationError,
  countChurn: boolean,
): AsyncGenerator<SchedulerEffect, WatchSession, unknown> {
  if (countChurn && error.openedManagedTab) {
    const opened = recordManagedTabOpen(tick.state, platform, Date.now(), { source: "watch_tab" });
    tick.state = opened.state;
    if (opened.event) tick.emit(opened.event);
    if (!isManagedTabBreakerOpen(tick.state, platform)) {
      tick.state = holdManagedTabBreaker(tick.state, platform);
      if (isManagedTabBreakerOpen(tick.state, platform)) {
        emitDiagnostic(
          tick.emit,
          platform,
          "warn",
          "The watch tab is still rejected after the critical-failure prompt; pausing until it is dismissed",
        );
      }
    }
  }
  // The host already attempted cleanup for a fresh tab. A reused tab still
  // needs the normal stop policy, including handoff of a user's own tab.
  let retained = error.unclosedTab;
  if (!error.openedManagedTab) {
    const tab = yield* stopWatchTab(tick, platform, previous);
    if (tab.tabId !== undefined && !tab.tabManagedByExtension) {
      return { ...previous, ...tab, playback: undefined, playbackChecks: 0 };
    }
    if (tab.tabId !== undefined) {
      retained = tick.state.managedWatchTabs?.[platform];
      if (!retained && previous.channel) {
        retained = {
          platform,
          tabId: tab.tabId,
          channelUrl: previous.channel.url,
          ownedByExtension: true,
        };
      }
    }
  }
  if (retained) {
    tick.state.managedWatchTabs = {
      ...tick.state.managedWatchTabs,
      [platform]: {
        ...retained,
        pendingClose: true,
        channelUrl:
          error instanceof UnusableWatchTabError && error.attemptedUrl
            ? error.attemptedUrl
            : retained.channelUrl,
      },
    };
  } else {
    tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
  }
  return {
    ...previous,
    tabId: retained?.tabId,
    tabManagedByExtension: retained?.ownedByExtension,
    watchTabOpenedAt: undefined,
    playback: undefined,
    playbackChecks: 0,
  };
}

function withoutManagedWatchTab(
  managedWatchTabs: SchedulerState["managedWatchTabs"],
  platform: Platform,
): SchedulerState["managedWatchTabs"] {
  const next = { ...managedWatchTabs };
  delete next[platform];
  return next;
}

function isInBackoff(session: WatchSession): boolean {
  if (session.status !== "error" || !session.retryAfter) return false;
  const retryAt = Date.parse(session.retryAfter);
  return !Number.isNaN(retryAt) && Date.now() < retryAt;
}

export function nextRetryAfter(errorChecks: number): string {
  const minutes = Math.min(MAX_PLATFORM_BACKOFF_MINUTES, 2 ** Math.max(0, errorChecks - 1));
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

export { claimReadyRewards, type ClaimReadyRewardEvent } from "./rewardClaims";

export function preserveClaimedRewards(
  campaigns: DropCampaign[],
  previousCampaigns: readonly ClaimHistory[],
): DropCampaign[] {
  // A claim id lasts only while the platform keeps reporting it, and Twitch can
  // stop reporting a subscription reward's, so the claim key is matched first.
  // State saved before claim keys existed still matches by claim id. A claim
  // with a key is recorded under the key alone: a repeating reward keeps its
  // claim id from one grant to the next, and only the key tells them apart.
  const keysOf = (reward: ClaimHistory["rewards"][number]): string[] =>
    [reward.claimKey, reward.claimId].filter((key): key is string => Boolean(key));
  const previouslyClaimed = new Map<string, ClaimHistory["rewards"][number]>();
  for (const campaign of previousCampaigns) {
    for (const reward of campaign.rewards) {
      if (reward.status !== "claimed") continue;
      const recordedUnder = reward.claimKey ? [reward.claimKey] : keysOf(reward);
      for (const key of recordedUnder) previouslyClaimed.set(key, reward);
    }
  }

  return campaigns.map((campaign) => {
    let changed = false;
    const rewards = campaign.rewards.map<DropReward>((reward) => {
      const previous = keysOf(reward)
        .map((key) => previouslyClaimed.get(key))
        .find(Boolean);
      if (!previous || previous.id !== reward.id) return reward;
      changed = true;
      return {
        ...reward,
        status: "claimed",
        watchedMinutes: Math.max(reward.watchedMinutes, reward.requiredMinutes),
      };
    });
    return changed ? reconcileCampaignAfterClaims(campaign, rewards) : campaign;
  });
}

// Where refreshed campaigns enter the engine: the claims an earlier check
// recorded are kept, then the user's subscription marks are applied, so every
// reader of the stored campaigns agrees on them
// (docs/superpowers/specs/2026-10-03-subscription-marks-design.md).
export function reconcileRefreshedCampaigns(
  campaigns: DropCampaign[],
  previousCampaigns: readonly ClaimHistory[],
  marks: readonly string[],
): DropCampaign[] {
  return preserveClaimedRewards(campaigns, previousCampaigns).map((campaign) =>
    applySubscriptionMarks(campaign, marks),
  );
}

function campaignDiagnosticFingerprint(campaigns: readonly DropCampaign[]): string {
  return campaigns
    .map(
      (campaign) =>
        `${campaign.id}:${campaign.status}:${campaign.rewards
          .map((reward) => `${reward.id}:${reward.status}`)
          .sort()
          .join(",")}`,
    )
    .sort()
    .join("|");
}

// Whether the candidate outranks the current watch because the user placed that
// CAMPAIGN there by hand. Only a pin qualifies: it names one campaign and does
// not move on its own, so honouring it can only ever discard progress the user
// asked to discard.
//
// A favourite game deliberately does NOT qualify. It is a standing preference
// that re-fires every time a campaign of that game appears, so treating it as an
// override would abandon a healthy watch at 55/60 minutes the moment a new
// campaign of a starred game showed up. Favourites still rank — they decide what
// is picked NEXT — they just never interrupt earned progress.
async function evaluateCurrentWatch(
  previous: WatchSession,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "listCandidateChannels" | "checkChannel"> &
    Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  setAside: ReadonlySet<string>,
  hold: CampaignHold | undefined,
  signal?: AbortSignal,
): Promise<
  | {
      decision: WatchDecision & { campaign: DropCampaign; reward: DropReward };
      keep: KeepWatchingResult;
      top: boolean;
    }
  | undefined
> {
  if (
    previous.status !== "watching"
    || !previous.channel
    || !previous.campaignId
    || !previous.rewardId
  ) {
    return undefined;
  }
  const ranked = rankForWatching(campaigns, settings, setAside);
  const campaign = ranked.find(({ id }) => id === previous.campaignId);
  const reward = campaign && activeReward(campaign, settings);
  if (!campaign || reward?.id !== previous.rewardId) return undefined;
  // Only the top of the ranking is retained without a search. The ranking is
  // the queue the user sees: pins in their order, then favourite games, then
  // the chosen strategy, with the campaigns set aside last. When anything above
  // the current reward can be farmed, the full selection below finds it and
  // switches. A reward left partway keeps its watched minutes on the platform
  // and resumes when it is on top again.
  const top = ranked.find((candidate) => activeReward(candidate, settings)) === campaign;
  // Below the top, a stall only matters once it is likely that the campaign is
  // not credited: the selection then tries that channel last.
  if (!top && !campaignDoubted(hold)) return undefined;
  const decision = {
    platform: previous.platform,
    action: "watch" as const,
    campaign,
    reward,
    channel: previous.channel,
    reason: "Current campaign remains highest priority",
    reasonCode: "keeping_current_watch" as const,
  };
  const keep = await shouldKeepWatching(
    previous,
    decision,
    campaigns,
    settings,
    adapter,
    signal,
    hold,
  );
  // The search this skips is also where the channel preferences pick the
  // channel. When a preferred channel outranks the current one and is live for
  // this campaign, run the search, so it is picked and shouldKeepWatching lets
  // the watch move to it.
  if (
    top
    && keep.keep
    && (await preferredChannelLiveForCampaign(previous, campaign, settings, adapter, signal))
  )
    return undefined;
  return { decision, keep, top };
}

async function preferredChannelLiveForCampaign(
  previous: WatchSession,
  campaign: DropCampaign,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "listCandidateChannels" | "checkChannel"> &
    Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): Promise<boolean> {
  const ranking = preferredChannelRanking(previous, settings, adapter, signal);
  if (!(await ranking.canBeOutranked())) return false;
  const platformSettings = settings.platform[previous.platform];
  const watchCampaign = campaignForWatching(campaign, platformSettings);
  for (const candidate of await adapter.listCandidateChannels(watchCampaign, { signal })) {
    signal?.throwIfAborted();
    if (isChannelBlocked(platformSettings.excludedChannels, candidate)) continue;
    if (!(await ranking.outranks(candidate))) continue;
    const check = await adapter.checkChannel(candidate, { campaign: watchCampaign, signal });
    if (check.live && check.categoryMatches && check.campaignMatches !== false) return true;
  }
  return false;
}

type KeepWatchingResult = {
  keep: boolean;
  offlineChecks: number;
  playbackChecks: number;
  noProgressChecks?: number;
  lastWatchedMinutes?: number;
  reason: string;
  reasonCode: WatchReasonCode;
  channel?: ChannelCandidate;
};

function stopWatching(
  reason: string,
  reasonCode: WatchReasonCode,
  counters: Partial<
    Pick<
      KeepWatchingResult,
      "offlineChecks" | "playbackChecks" | "noProgressChecks" | "lastWatchedMinutes"
    >
  > = {},
): KeepWatchingResult {
  return { keep: false, offlineChecks: 0, playbackChecks: 0, ...counters, reason, reasonCode };
}

async function shouldKeepWatching(
  previous: WatchSession,
  nextDecision: WatchDecision,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "checkChannel"> &
    Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
  hold?: CampaignHold,
): Promise<KeepWatchingResult> {
  if (!previous.channel || previous.status !== "watching") {
    return stopWatching("No existing watch session", "no_existing_session");
  }
  const previousCampaign = campaigns.find((campaign) => campaign.id === previous.campaignId);
  const previousReward = previousCampaign?.rewards.find(
    (reward) => reward.id === previous.rewardId,
  );
  if (previousReward?.status === "claimable" || previousReward?.status === "claimed") {
    return stopWatching(
      "Current reward completed; switching farming target",
      "watch_requirement_completed",
    );
  }
  if (nextDecision.action === "idle" || (previous.campaignId && nextDecision.action !== "watch")) {
    return stopWatching(nextDecision.reason, nextDecision.reasonCode);
  }
  // Any watch Lurkloot chose, not only a drop's: a Watchlist channel blocked
  // while it is watched stops too.
  if (isChannelBlocked(settings.platform[previous.platform].excludedChannels, previous.channel)) {
    return stopWatching("Current channel is blocked", "channel_excluded");
  }
  if (previous.rewardId && nextDecision.reward?.id !== previous.rewardId) {
    // Skipped, or its type left out: the user's choice, not a better reward.
    if (previousReward && !farmedRewards(previousCampaign!, settings).includes(previousReward))
      return stopWatching("Current reward is no longer farmed", "target_changed");
    const { reason, reasonCode } = classifyRewardSwitch(nextDecision);
    return stopWatching(reason, reasonCode);
  }
  // Tabless sessions have no playback telemetry; their health is the heartbeat,
  // which the controller tracks and falls back to a tab on. Here we only keep or
  // switch the channel based on liveness/category, so skip playback retries.
  const isTabless = previous.watchMode === "tabless";

  const changedTarget = nextDecision.channel?.url !== previous.channel.url;
  const differentCampaignAvailable =
    changedTarget
    && nextDecision.action === "watch"
    && nextDecision.campaign?.id !== previous.campaignId;
  if (differentCampaignAvailable) {
    return stopWatching("Higher priority eligible campaign available", "higher_priority_reward");
  }

  // When watching an Watchlist fallback, a different selection means a
  // higher-priority watchlist channel is now live (e.g. after reordering the
  // watchlist or one coming online), so switch to it instead of staying put.
  const differentFallbackAvailable =
    changedTarget && nextDecision.action === "fallback" && !previous.campaignId;
  if (differentFallbackAvailable) {
    return stopWatching("Higher priority Watchlist channel available", "higher_priority_watchlist");
  }

  // The same drop on a channel the user prefers: one they know, or one in a
  // preferred language, takes over.
  if (
    changedTarget
    && nextDecision.action === "watch"
    && nextDecision.campaign?.id === previous.campaignId
    && nextDecision.channel
  ) {
    const preferred = await preferredChannelRanking(previous, settings, adapter, signal).outranks(
      nextDecision.channel,
    );
    if (preferred) return preferred;
  }

  const check = await adapter.checkChannel(previous.channel, {
    // Narrowed to the categories the settings still allow, so a streamer who
    // moves into a blocked one stops matching mid-watch (#904).
    campaign: previousCampaign
      ? campaignForWatching(previousCampaign, settings.platform[previous.platform])
      : undefined,
    signal,
  });
  // A tick the user asked for comes seconds after another one, so what it finds
  // unchanged is no reading: it counts nothing, and leaves the counts and the
  // minutes baseline for the next tick of the schedule (#1456).
  const extra = previous.channelSwitch !== undefined;
  const offlineChecks = check.live ? 0 : previous.offlineChecks + (extra ? 0 : 1);
  if (
    (!extra && offlineChecks >= settings.offlineRetryLimit)
    || (!check.live && check.offlineConfirmed)
  ) {
    return stopWatching(check.reason ?? "Channel offline retry limit reached", "channel_offline", {
      offlineChecks,
    });
  }

  if (!check.categoryMatches) {
    return stopWatching(check.reason ?? "Channel category no longer matches", "channel_mismatch", {
      offlineChecks,
    });
  }
  if (check.campaignMatches === false) {
    return stopWatching(
      check.reason ?? "Channel no longer offers the current campaign",
      "campaign_ineligible",
      { offlineChecks },
    );
  }

  if (extra) {
    return {
      keep: true,
      offlineChecks,
      playbackChecks: previous.playbackChecks ?? 0,
      noProgressChecks: previous.noProgressChecks,
      lastWatchedMinutes: previous.lastWatchedMinutes,
      channel: channelFromCheck(previous.channel, check),
      reason: "Keeping current watch tab",
      reasonCode: "keeping_current_watch",
    };
  }

  const playbackChecks = nextPlaybackChecks(previous, isTabless);
  if (playbackChecks >= settings.offlineRetryLimit) {
    return stopWatching("Watch tab playback did not become active", "watch_unhealthy", {
      offlineChecks,
      playbackChecks,
    });
  }

  // Checked after playback health so an unhealthy tab reports watch_unhealthy
  // rather than being misread as a channel that does not pay out.
  //
  // Trusting Twitch's discovery sources means no availability check rejects a
  // channel any more, so without this a healthy stream that never accrues a
  // minute would be watched forever (#400). Ticks are at least a minute apart
  // (pollIntervalMinutes has a floor of 1) and watched minutes have one-minute
  // granularity, so consecutive equal readings are real stalls, not sampling
  // artefacts.
  const progress = watchProgress(campaigns, previous, hold);
  const noProgressChecks = progress.observable
    ? progress.advanced
      ? 0
      : (previous.noProgressChecks ?? 0) + 1
    : // Subscription-only rewards and adapters that cannot read progress must
      // never rotate on this path, so the counter is carried forward untouched.
      (previous.noProgressChecks ?? 0);
  if (progress.observable && noProgressChecks >= settings.offlineRetryLimit) {
    return stopWatching(
      `Channel accrued no drop progress across ${noProgressChecks} checks (still ${progress.watchedMinutes} watched minutes)`,
      "no_progress",
      {
        offlineChecks,
        playbackChecks,
        noProgressChecks,
        lastWatchedMinutes: progress.watchedMinutes,
      },
    );
  }

  return {
    keep: true,
    offlineChecks,
    playbackChecks,
    noProgressChecks,
    lastWatchedMinutes: progress.watchedMinutes ?? previous.lastWatchedMinutes,
    channel: channelFromCheck(previous.channel, check),
    reason: "Keeping current watch tab",
    reasonCode: "keeping_current_watch",
  };
}

// Whether the session's active watch reward accrued since the last check.
// `observable` is false when there is no active watch reward or the platform
// could not read its minutes — the only safe reading is "no evidence", never
// "no progress". Once it is likely that the campaign is not credited, a reading
// that only returns to a height it had before is no advance.
function watchProgress(
  campaigns: readonly DropCampaign[],
  previous: WatchSession,
  hold?: CampaignHold,
): { observable: boolean; advanced: boolean; watchedMinutes?: number } {
  const reward = activeRewardFor(campaigns, previous);
  // Through isWatchReward, so a marked subscription plus watch reward is
  // tracked like any watch reward and a stall still rotates it away.
  const watchedMinutes = reward && isWatchReward(reward) ? reward.watchedMinutes : undefined;
  if (watchedMinutes === undefined) return { observable: false, advanced: false };
  const previousMinutes = previous.lastWatchedMinutes;
  if (previousMinutes === undefined) return { observable: false, advanced: false, watchedMinutes };
  const doubted = campaignDoubted(hold) && hold.rewardId === previous.rewardId;
  return {
    observable: true,
    advanced: watchedMinutes > previousMinutes && (!doubted || minutesRose(watchedMinutes, hold)),
    watchedMinutes,
  };
}

// Playing — muted or not — is what indicates farming is working. The browser
// can block element-level unmuting in a background tab, so the content script
// may keep the video muted; that is still healthy as long as it plays.
export function isPlaybackTelemetryHealthy(
  telemetry: Pick<PlaybackTelemetry, "videoCount" | "playingVideoCount">,
): boolean {
  return telemetry.videoCount > 0 && telemetry.playingVideoCount > 0;
}

export function isPlaybackHealthy(session: WatchSession): boolean {
  const playback = session.playback;
  if (!playback) return false;
  if (isTimestampStale(playback.checkedAt, PLAYBACK_TELEMETRY_MAX_AGE_MS, Date.now())) return false;
  return isPlaybackTelemetryHealthy(playback);
}

// A page that has just been opened or navigated has no player attached yet, so
// its telemetry legitimately reads "0 videos" for a while. Counting those ticks
// as failures makes the scheduler destroy the tab and open an equally cold
// replacement, which is self-sustaining churn (#250). The window is measured
// from tab creation rather than a tick count because health ticks also run
// off-cycle (tab closed, telemetry arriving), so a count is not a duration.
//
// 90s is one full default poll interval (pollIntervalMinutes: 1) plus slack, so
// a freshly opened tab is never condemned by its first scheduled evaluation
// even on a slow/high-latency connection. A tab that genuinely never plays is
// still replaced after offlineRetryLimit further checks.
export const WATCH_TAB_PLAYBACK_GRACE_MS = 90 * 1000;

function isWithinPlaybackGrace(session: WatchSession): boolean {
  if (!session.watchTabOpenedAt) return false;
  const openedAt = Date.parse(session.watchTabOpenedAt);
  if (Number.isNaN(openedAt)) return false;
  const elapsed = Date.now() - openedAt;
  return elapsed >= 0 && elapsed < WATCH_TAB_PLAYBACK_GRACE_MS;
}

// Unhealthy playback only accumulates once the tab has had its grace period.
// A healthy reading (or the grace window) resets the counter to zero, so a tab
// that dips and recovers is never condemned by stale counters.
function nextPlaybackChecks(session: WatchSession, isTabless: boolean): number {
  if (isTabless || isPlaybackHealthy(session) || isWithinPlaybackGrace(session)) return 0;
  return (session.playbackChecks ?? 0) + 1;
}

// Health of the current watch, regardless of mode: a tabless session is healthy
// when its last heartbeat was accepted recently; a tab session relies on
// playback telemetry.
function isSessionHealthy(session: WatchSession): boolean {
  return session.watchMode === "tabless" ? isHeartbeatHealthy(session) : isPlaybackHealthy(session);
}

function isHeartbeatHealthy(session: WatchSession): boolean {
  if (!session.lastHeartbeatOk || !session.lastHeartbeatAt) return false;
  const at = Date.parse(session.lastHeartbeatAt);
  if (Number.isNaN(at)) return false;
  return Date.now() - at < 3 * 60 * 1000;
}

function classifyRewardSwitch(nextDecision: WatchDecision): {
  reason: string;
  reasonCode: FarmingStopReason;
} {
  if (nextDecision.action !== "watch") {
    return {
      reason: "Current campaign is no longer eligible",
      reasonCode: "campaign_ineligible",
    };
  }
  return {
    reason: "Higher priority eligible reward available",
    reasonCode: "higher_priority_reward",
  };
}

function actionForSession(session: WatchSession): WatchDecision["action"] {
  if (session.status !== "watching") return "idle";
  return session.campaignId ? "watch" : "fallback";
}

function normalizedPreviousReasonCode(
  previous: WatchSession,
  decision: WatchDecision,
): WatchReasonCode | undefined {
  if (
    decision.reasonCode === "keeping_current_watch"
    && previous.reasonCode === "eligible_campaign"
  ) {
    return "keeping_current_watch";
  }
  if (decision.reasonCode === "keeping_watchlist" && previous.reasonCode === "watchlist_selected") {
    return "keeping_watchlist";
  }
  return previous.reasonCode;
}

function emitDiagnostic(
  emit: EventEmitter,
  platform: Platform,
  level: LogLevel,
  message: string,
): void {
  emit({ category: "diagnostic", platform, level, message });
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}
