import {
  channelCandidateForLogin as fallbackChannel,
  type ClaimedChallenge,
  type PlatformAdapter,
} from "../platforms/adapter";
import {
  PLATFORMS,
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
import { pinIndex, rankCampaigns } from "@lurkloot/shared/ranking";
import {
  campaignFilterMiss,
  campaignRewardFilter,
  farmsPinnedOnly,
} from "@lurkloot/shared/rewardFilter";
import {
  evaluateCampaignFarming,
  farmingRewardFilter,
  rewardsInFarmingScope,
  type CampaignFarmingEvaluation,
  type CampaignFarmingRejectionCode,
} from "@lurkloot/shared/campaignFarming";
import {
  campaignFarmable,
  campaignPassesFarmingEligibility,
  hasCampaignEnded,
} from "@lurkloot/shared/campaignFilters";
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
import type {
  EngineEvent,
  EventEmitter,
  FarmingStopReason,
  PageContextCloseReason,
} from "@lurkloot/shared/events";
import { perform } from "./effectExecutor";
import { challengeRewardData, claimChannel, type ClaimReadyRewardEvent } from "./rewardClaims";
import type { LogLevel } from "@lurkloot/shared/logging";
import { authHealthFromError, isSafeFetchError, SafeFetchError } from "./fetchError";
import { UnusableWatchTabError } from "./watchTabError";
import { applyPlatformAuthHealth } from "./authHealth";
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
import { errorMessage } from "@lurkloot/shared/errors";
import { watchStreakChannelsFor } from "@lurkloot/shared/settings";
import {
  accrueWatchStreak,
  NO_WATCH_STREAKS,
  openWatchStreakAttempt,
  pruneWatchStreaks,
  watchStreakPlan,
  watchStreakRowStatuses,
  watchStreakAttemptKey,
  watchStreakPolicy,
  watchStreakStateFor,
  type IdleWatchlistStreakPlan,
} from "./watchStreaks";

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
// channels: an explicit Watchlist entry first, then a followed channel.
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

// Whether "Prefer followed and Watchlist channels" ranks `candidate` above the
// channel the current drop is farmed on. Selection applies that ranking when it
// picks a channel; this applies it to a watch already running, so a known
// channel that goes live for the same campaign takes over from a channel the
// user does not know. Drop progress belongs to the account, not the channel, so
// the move costs no watched minutes. It is only ever strictly better, so two
// channels of the same rank never trade places back and forth.
function knownChannelRanking(
  previous: WatchSession,
  settings: EngineSettings,
  adapter: Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): {
  // Whether any known channel could outrank the current one at all.
  canBeOutranked: () => Promise<boolean>;
  // The stop that hands the watch to `candidate`, or undefined to stay.
  outranks: (candidate: ChannelCandidate) => Promise<KeepWatchingResult | undefined>;
} {
  const watchlist = preferredWatchlist(previous.platform, settings);
  const currentLogin = previous.channel?.username.toLowerCase();
  // A known channel the no-progress rotation just moved away from does not get
  // the watch back while its hold lasts.
  const stalled = new Set(
    heldNoProgressChannels(previous, previous, Date.now()).map(({ login }) => login),
  );
  let followed: Promise<ReadonlySet<string>> | undefined;
  const followedLogins = () => {
    followed ??= preferredFollowedChannels(settings, adapter, signal);
    return followed;
  };
  const rankable = () =>
    settings.preferKnownChannels && currentLogin !== undefined && !watchlist.has(currentLogin);
  return {
    async canBeOutranked() {
      if (!rankable()) return false;
      if (watchlist.size > 0) return true;
      const logins = await followedLogins();
      return logins.size > 0 && !logins.has(currentLogin!);
    },
    async outranks(candidate) {
      if (!rankable()) return undefined;
      const login = candidate.username.toLowerCase();
      if (login === currentLogin || stalled.has(login)) return undefined;
      if (watchlist.has(login)) {
        return stopWatching(
          `Watchlist channel ${candidate.username} is live for the current campaign`,
          "higher_priority_watchlist",
        );
      }
      const logins = await followedLogins();
      if (!logins.has(login) || logins.has(currentLogin!)) return undefined;
      return stopWatching(
        `Followed channel ${candidate.username} is live for the current campaign`,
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
  // keeps it, since rotating to nothing is worse than a slow channel.
  skipChannelsFor?:
    | ReadonlySet<string>
    | ((campaign: DropCampaign, reward: DropReward) => ReadonlySet<string> | undefined),
  includeIdleWatchlist = true,
  // Maintained watch-streak rows (#897). Every Idle choice reads the same plan.
  streaks: IdleWatchlistStreakPlan = NO_WATCH_STREAKS,
  // The caller already tried the watchlist sources ordered ahead of Drops.
  watchlistAheadChecked = false,
): Promise<WatchDecision> {
  const sorted = rankCampaigns(
    campaigns.filter((campaign) => isEligible(campaign, settings)),
    settings,
  );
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

  const watchlistSources = includeIdleWatchlist
    ? watchlistSourcesAroundDrops(platform, settings)
    : { before: [], after: [] };
  const countWatchlistCheck = () => {
    candidatesChecked += 1;
  };
  const ahead = await chooseWatchlistSourcesDecision(
    watchlistAheadChecked ? [] : watchlistSources.before,
    platform,
    settings,
    adapter,
    streaks,
    signal,
    countWatchlistCheck,
  );
  if (ahead) return finish(ahead);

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
          .filter((candidate) => !excludedChannels.includes(candidate.username.toLowerCase()))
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
    const skipChannels =
      typeof skipChannelsFor === "function" ? skipChannelsFor(campaign, reward) : skipChannelsFor;
    const skipped = skipChannels?.size
      ? deduplicated.filter((candidate) => skipChannels.has(candidate.username.toLowerCase()))
      : [];
    const preferred =
      skipped.length > 0
        ? deduplicated.filter((candidate) => !skipChannels?.has(candidate.username.toLowerCase()))
        : deduplicated;
    // Only worth asking the platform who the user follows when more than one
    // candidate could win the campaign.
    const followed =
      deduplicated.length > 1
        ? await resolveFollowedChannels()
        : (followedChannels ?? new Set<string>());
    const rank = (list: ChannelCandidate[]) =>
      list.sort((left, right) => {
        // ACL stays the strongest key: for an ACL-restricted campaign a followed
        // channel outside the allow list cannot earn the drop at all.
        const acl = Number(Boolean(right.isAclMatch)) - Number(Boolean(left.isAclMatch));
        if (acl !== 0) return acl;
        const preference =
          channelPreferenceScore(left, idleWatchlist, followed)
          - channelPreferenceScore(right, idleWatchlist, followed);
        if (preference !== 0) return preference;
        return (right.viewerCount ?? 0) - (left.viewerCount ?? 0);
      });

    const countCheck = () => {
      candidatesChecked += 1;
    };
    // Stalled channels are only validated once everything else has failed, so
    // the common case still costs exactly one selection pass.
    const channel =
      (await firstValidCandidate(rank(preferred), watchCampaign, adapter, signal, countCheck))
      ?? (skipped.length > 0
        ? await firstValidCandidate(rank(skipped), watchCampaign, adapter, signal, countCheck)
        : undefined);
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

  // Only subscription campaigns are left: the plain watchlist below Drops stays
  // suppressed, but an opted-in watch streak still gets its turn.
  const fallback = await chooseWatchlistSourcesDecision(
    subscriptionOnly
      ? watchlistSources.after.filter((source) => source === "watch_streaks")
      : watchlistSources.after,
    platform,
    settings,
    adapter,
    streaks,
    signal,
    countWatchlistCheck,
  );

  if (fallback) return finish(fallback);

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

async function chooseIdleWatchlistDecision(
  platform: Platform,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
  streaks: IdleWatchlistStreakPlan,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<WatchDecision | undefined> {
  const channels = idleWatchlistUsernames(platform, settings);
  if (streaks.prioritized.length === 0) {
    const fallback = await firstValidCandidate(
      channels.map((username) => fallbackChannel(platform, username)),
      undefined,
      adapter,
      signal,
      onCheck,
    );
    if (!fallback) return undefined;
    return idleWatchlistDecision(platform, fallback, false);
  }
  // Rows in the user's order. A maintained row whose attempt for this broadcast
  // has ended is an ordinary row again: only the Watch streaks source lifts it
  // above the others, and that source skips it once the attempt ends, so the
  // toggle cannot keep a channel on top all day. Skipping it here as well left
  // nothing to watch when it was the only live row. One whose attempt is still
  // running is watched here too when the Watch streaks source sits below this one.
  const prioritized = new Set(streaks.prioritized);
  for (const username of channels) {
    const channel = await liveIdleWatchlistRow(platform, username, adapter, signal, onCheck);
    if (!channel) continue;
    const verdict = prioritized.has(username) ? streaks.verdict(channel) : "unavailable";
    return idleWatchlistDecision(platform, channel, verdict === "pending");
  }
  return undefined;
}

// The Watch streaks source (#897): the first live maintained row, in the user's
// order, whose attempt for this broadcast is still running.
async function chooseWatchStreakDecision(
  platform: Platform,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "checkChannel">,
  streaks: IdleWatchlistStreakPlan,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<WatchDecision | undefined> {
  const prioritized = new Set(streaks.prioritized);
  for (const username of idleWatchlistUsernames(platform, settings)) {
    if (!prioritized.has(username)) continue;
    const channel = await liveIdleWatchlistRow(platform, username, adapter, signal, onCheck);
    if (channel && streaks.verdict(channel) === "pending")
      return idleWatchlistDecision(platform, channel, true);
  }
  return undefined;
}

function idleWatchlistUsernames(platform: Platform, settings: EngineSettings): string[] {
  return settings.platform[platform].watchlistChannels
    .map((username) => username.trim().toLowerCase())
    .filter(Boolean);
}

async function liveIdleWatchlistRow(
  platform: Platform,
  username: string,
  adapter: Pick<PlatformAdapter, "checkChannel">,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<ChannelCandidate | undefined> {
  signal?.throwIfAborted();
  onCheck?.();
  const candidate = fallbackChannel(platform, username);
  const check = await adapter.checkChannel(candidate, { signal });
  if (!check.live || !check.categoryMatches || check.campaignMatches === false) return undefined;
  return channelFromCheck(candidate, check);
}

function idleWatchlistDecision(
  platform: Platform,
  channel: ChannelCandidate,
  streak: boolean,
): WatchDecision {
  return {
    platform,
    action: "fallback",
    channel,
    reason: streak
      ? "Watchlist channel selected to maintain its watch streak"
      : "Watchlist channel selected by watch-source priority",
    reasonCode: "watchlist_selected",
  };
}

// The sources that pick from the Watchlist rows, split around Drops in the
// user's watch-source order. Selection paths that resolve Drops themselves try
// the first group ahead of it and the second after it.
type WatchlistSource = "watch_streaks" | "watchlist";

function watchlistSourcesAroundDrops(
  platform: Platform,
  settings: EngineSettings,
): { before: WatchlistSource[]; after: WatchlistSource[] } {
  const order = normalizeWatchSourcePriority(
    platform,
    settings.platform[platform].watchSourcePriority,
  );
  const drops = order.indexOf("drops");
  const watchlist = (sources: WatchSourceId[]) =>
    sources.filter(
      (source): source is WatchlistSource => source === "watch_streaks" || source === "watchlist",
    );
  return { before: watchlist(order.slice(0, drops)), after: watchlist(order.slice(drops + 1)) };
}

function chooseWatchlistSourceDecision(
  source: WatchlistSource,
  platform: Platform,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
  streaks: IdleWatchlistStreakPlan,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<WatchDecision | undefined> {
  return source === "watch_streaks"
    ? chooseWatchStreakDecision(platform, settings, adapter, streaks, signal, onCheck)
    : chooseIdleWatchlistDecision(platform, settings, adapter, streaks, signal, onCheck);
}

async function chooseWatchlistSourcesDecision(
  sources: readonly WatchlistSource[],
  platform: Platform,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
  streaks: IdleWatchlistStreakPlan,
  signal?: AbortSignal,
  onCheck?: () => void,
): Promise<WatchDecision | undefined> {
  for (const source of sources) {
    const decision = await chooseWatchlistSourceDecision(
      source,
      platform,
      settings,
      adapter,
      streaks,
      signal,
      onCheck,
    );
    if (decision) return decision;
  }
  return undefined;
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
      // A subscription the user marked counts as done here too.
      const remainingRewards = campaign.rewards.filter(
        (reward) => !isRewardObtained(reward) && reward.status !== "claimable",
      );
      return remainingRewards.length > 0 && remainingRewards.every(isSubscriptionReward);
    })
  );
}

async function firstValidCandidate(
  candidates: ChannelCandidate[],
  campaign: DropCampaign | undefined,
  adapter: Pick<PlatformAdapter, "selectCandidateChannel" | "checkChannel">,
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
      return channelFromCheck(candidate, check);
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
    displayName: check.candidate.displayName ?? candidate.displayName,
    categoryId: check.candidate.categoryId ?? candidate.categoryId,
    categoryName: check.candidate.categoryName ?? candidate.categoryName,
    viewerCount: check.candidate.viewerCount ?? candidate.viewerCount,
    title: check.candidate.title ?? candidate.title,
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

// How long a channel the no-progress rotation left stays unable to take the
// watch back. Not the whole reward: a stall is offlineRetryLimit flat progress
// readings (three by default), and platforms report progress late often enough that a channel which earns
// gets marked too. Each further stall on the same channel for the same reward
// doubles the hold, up to NO_PROGRESS_HOLD_MAX_MS: a campaign can earn on
// fewer channels than its allow list says (one restricted only in its
// description, "Tune into <channel>'s stream"), and retrying such a channel
// every half hour cost minutes each time. A channel that earns once clears its
// record.
const NO_PROGRESS_HOLD_MS = 30 * 60_000;
const NO_PROGRESS_HOLD_MAX_MS = 4 * 60 * 60_000;

type NoProgressEntry = NonNullable<WatchSession["noProgressChannels"]>["channels"][number];

// Every no-progress entry on `previous` for the reward `scope` farms, expired
// or not. A malformed record has none.
function noProgressEntries(
  previous: WatchSession,
  scope: Pick<WatchSession, "campaignId" | "rewardId">,
): NoProgressEntry[] {
  const recorded = previous.noProgressChannels;
  if (
    !recorded
    || recorded.campaignId !== scope.campaignId
    || recorded.rewardId !== scope.rewardId
    || !Array.isArray(recorded.channels)
  )
    return [];
  return recorded.channels;
}

// The entries whose hold has not expired.
function heldNoProgressChannels(
  previous: WatchSession,
  scope: Pick<WatchSession, "campaignId" | "rewardId">,
  now: number,
): NoProgressEntry[] {
  return noProgressEntries(previous, scope).filter(({ until }) => Date.parse(until) > now);
}

// The no-progress record for the session `next` (read by knownChannelRanking,
// selectWatchTarget and discovery). A channel the rotation moves away from this tick gets
// a hold twice as long as its last one. One it stays on, because nothing else
// qualified, gets none: the watch never left it. The channel watched since the
// last reading loses its entry once that reward earned a minute on it, even
// when the watch moves away on the same tick.
function nextNoProgressChannels(
  previous: WatchSession,
  retention: Pick<WatchRetention, "reasonCode">,
  next: WatchSession,
  campaigns: readonly DropCampaign[],
  now = Date.now(),
): WatchSession["noProgressChannels"] {
  const { campaignId, rewardId } = next;
  // Nothing farmed this tick, for example while every channel is offline: the
  // record keeps its own scope, and the next watch keeps it only when that is
  // the same reward.
  if (next.status !== "watching" || !campaignId || !rewardId) return previous.noProgressChannels;
  const entries = new Map(
    noProgressEntries(previous, next).map((entry) => [entry.login, entry] as const),
  );
  const sameReward = previous.campaignId === campaignId && previous.rewardId === rewardId;
  const leaving = previous.channel?.username.toLowerCase();
  const moved = previous.channel?.url !== next.channel?.url;
  if (retention.reasonCode === "no_progress" && leaving && sameReward && moved) {
    const prior = entries.get(leaving);
    const stalls = (typeof prior?.stalls === "number" ? prior.stalls : 0) + 1;
    const hold = Math.min(NO_PROGRESS_HOLD_MS * 2 ** (stalls - 1), NO_PROGRESS_HOLD_MAX_MS);
    entries.set(leaving, {
      login: leaving,
      until: new Date(now + hold).toISOString(),
      stalls,
    });
  }
  // lastWatchedMinutes is only carried while the channel stays the same, so
  // progress since that reading was earned on `leaving`.
  if (leaving && sameReward && watchProgress(campaigns, previous).advanced) entries.delete(leaving);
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
  backoff?: CampaignSearchBackoff;
  backoffSkippedMs?: number;
}

export const TWITCH_NEGATIVE_SEARCH_BACKOFF_MS = 5 * 60 * 1000;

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
  signal?: AbortSignal,
  includeIdleWatchlist = true,
  streaks: IdleWatchlistStreakPlan = NO_WATCH_STREAKS,
): Promise<SnapshotSelectionResult> {
  if (previous.supplementalWatch || (!includeIdleWatchlist && !previous.campaignId))
    previous = {
      ...previous,
      status: "idle",
      channel: undefined,
      campaignId: undefined,
      rewardId: undefined,
    };
  // A retained drop is an optimization within its source. A watchlist source
  // ordered ahead of Drops must be checked before taking that optimization.
  const watchlistAhead = includeIdleWatchlist
    ? watchlistSourcesAroundDrops(platform, settings).before
    : [];
  let candidatesChecked = 0;
  const preferredIdle = await chooseWatchlistSourcesDecision(
    watchlistAhead,
    platform,
    settings,
    adapter,
    streaks,
    signal,
    () => {
      candidatesChecked += 1;
    },
  );
  const currentWatch = preferredIdle
    ? undefined
    : await evaluatePreferredCurrentWatch(previous, campaigns, settings, adapter, signal);
  let decision: WatchDecision;
  let retention: WatchRetention;
  let campaignsChecked = 0;
  if (preferredIdle) {
    decision = preferredIdle;
    retention = await shouldKeepWatching(previous, decision, campaigns, settings, adapter, signal);
  } else if (currentWatch?.keep.keep) {
    decision = currentWatch.decision;
    retention = currentWatch.keep;
    candidatesChecked += 1;
  } else {
    // The channel that just stalled goes last for every campaign. For the
    // reward it stalled on, so does every channel whose no-progress hold has
    // not expired, so the hold applies to selection and not only to takeover.
    const justStalled =
      currentWatch?.keep.reasonCode === "no_progress" && previous.channel
        ? previous.channel.username.toLowerCase()
        : undefined;
    // Scoped by the record itself, which outlives an idle stretch.
    const record = previous.noProgressChannels;
    const held = record
      ? heldNoProgressChannels(previous, record, Date.now()).map(({ login }) => login)
      : [];
    const stalled = (campaign: DropCampaign, reward: DropReward) => {
      const logins = new Set(justStalled ? [justStalled] : []);
      if (campaign.id === record?.campaignId && reward.id === record.rewardId)
        for (const login of held) logins.add(login);
      return logins;
    };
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
      streaks,
      true,
    );
    retention =
      currentWatch?.keep
      ?? (await shouldKeepWatching(previous, decision, campaigns, settings, adapter, signal));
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
    fastPath: currentWatch?.keep.keep === true,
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
  resolveOrdinary: (source: "drops" | WatchlistSource) => Promise<SnapshotSelectionResult>,
  // Supplemental sources are only consulted when the host offers them; each one
  // is resolved through a selectSupplementalTarget effect.
  supplementalState: SchedulerState | undefined,
  emit: EventEmitter,
  signal?: AbortSignal,
  dropsUndecided = false,
  streaks: IdleWatchlistStreakPlan = NO_WATCH_STREAKS,
): AsyncGenerator<
  SchedulerEffect,
  { selection: SnapshotSelectionResult; supplemental?: SupplementalWatchTarget },
  unknown
> {
  let ordinary: SnapshotSelectionResult | undefined;
  let ordinaryFailed = false;
  let ordinaryError: unknown;
  // With Drops undecided, a source below it may only keep what it is already
  // watching: starting it would be undone as soon as discovery completes.
  const currentSource: string | undefined =
    previous.status !== "watching"
      ? undefined
      : (previous.supplementalWatch?.id
        ?? (previous.campaignId
          ? "drops"
          : previous.channel
              && streaks.prioritized.includes(previous.channel.username.toLowerCase())
              && streaks.verdict(previous.channel) === "pending"
            ? "watch_streaks"
            : "watchlist"));
  let pastDrops = false;
  for (const source of normalizeWatchSourcePriority(
    platform,
    settings.platform[platform].watchSourcePriority,
  )) {
    signal?.throwIfAborted();
    if (pastDrops && dropsUndecided && source !== currentSource) continue;
    if (source === "drops") pastDrops = true;
    if (source === "drops" || source === "watchlist" || source === "watch_streaks") {
      try {
        const resolved = await resolveOrdinary(source);
        // A watchlist source resolves to a fallback only for a row it chose.
        const resolvedSource =
          resolved.decision.action === "watch"
            ? "drops"
            : resolved.decision.action === "fallback"
              ? source === "watch_streaks"
                ? "watch_streaks"
                : "watchlist"
              : undefined;
        if (resolvedSource === source) return { selection: resolved };
        // An empty Watch streaks source does not explain the idle state; the
        // other ordinary sources do.
        if (source !== "watch_streaks" || !ordinary) ordinary = resolved;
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
        || (settings.platform[platform].excludedChannels ?? []).some(
          (username) => username.toLowerCase() === target.channel.username.toLowerCase(),
        )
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
  if (ordinaryFailed) throw ordinaryError;
  // A complete order always evaluates an ordinary source, whose idle decision
  // explains why no source won.
  return { selection: ordinary! };
}

export interface SnapshotSelectionInput {
  snapshot: DiscoverySnapshot;
  previous: WatchSession;
  previousCampaigns: DropCampaign[];
  settings: EngineSettings;
  signal?: AbortSignal;
  previousBackoff?: CampaignSearchBackoff;
  bypassBackoff?: boolean;
  // The same watch-streak plan the tick would build from this state (#897).
  watchStreaks?: IdleWatchlistStreakPlan;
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
    return (
      observation !== undefined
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
  watchStreaks = NO_WATCH_STREAKS,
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
  const result = await selectWatchTarget(
    snapshot.platform,
    previous,
    selectionCampaigns,
    settings,
    selectionAdapterFromDiscoverySnapshot(snapshot, previous),
    signal,
    true,
    watchStreaks,
  );
  if (mayReuseBackoff) {
    return { ...result, backoff: previousBackoff, backoffSkippedMs: retryAt - Date.now() };
  }
  const unavailable = authoritativeUnavailableCampaign(snapshot, campaigns, previous, settings);
  if (!unavailable || result.decision.campaign?.id !== previous.campaignId) return result;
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
  if (
    settings.platform[previous.platform].excludedChannels?.includes(
      previous.channel.username.toLowerCase(),
    )
  )
    return decline("its channel is excluded");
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
  // The host can observe a watch-streak payout (#897). Without it maintained
  // Watchlist rows are skipped as unavailable.
  observeWatchStreaks?: boolean;
}

export interface SchedulerTickDiscovery {
  campaigns: DropCampaign[];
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
  reward_type_filtered: "no reward of the types being farmed",
  reward_types_obtained: "rewards of the types being farmed already earned",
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
  try {
    yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
  } catch (error) {
    emitDiagnostic(
      tick.emit,
      platform,
      "warn",
      error instanceof Error ? error.message : "Could not stop watch tab",
    );
  }
  tick.state.sessions[platform] = clearedWatchSession(previous, {
    status: "paused",
    retryAfter: undefined,
    message: "Authentication unavailable",
    reasonCode: "authentication_unhealthy",
  });
  tick.state.campaigns[platform] = [];
  tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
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
  // Whether this tick observed the watch for streak accrual. A tick that took
  // any other exit drops the observation stamp, so the time it skipped (a
  // pause, a backoff, signed out) never counts as watching on the next one.
  let streakObserved = false;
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
      yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
      tick.state.sessions[platform] = clearedWatchSession(previous, {
        status: "paused",
        errorChecks: 0,
        retryAfter: undefined,
        message: "Farming tab closed",
        reasonCode: "manual_tab_close",
      });
      tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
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
      yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
      tick.state.sessions[platform] = clearedWatchSession(previous, {
        status: "paused",
        errorChecks: 0,
        retryAfter: undefined,
        message: "Manual watch detected",
        reasonCode: "manual_watch",
      });
      tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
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
      yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
      tick.state.campaigns[platform] = [];
      tick.state.sessions[platform] = clearedWatchSession(previous, {
        status: "paused",
        errorChecks: 0,
        retryAfter: undefined,
        message: "Automation disabled",
        reasonCode: automationOff ? "automation_disabled" : "platform_disabled",
      });
      tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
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
      state.campaigns[platform],
      settings.platform[platform].subscribedRewardMarks ?? [],
    );
    const discoveryFailed = !committedDiscovery.complete;
    if (!discoveryFailed) {
      tick.state.campaigns[platform] = campaigns;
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
      if (
        campaignDiagnosticFingerprint(campaigns)
        !== campaignDiagnosticFingerprint(state.campaigns[platform])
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
    // proves nothing. Auth failures belong to auth health, not this detector. An
    // accrual precondition break later in the tick still overrides this.
    if (
      committedDiscovery.failure !== undefined
      && !authHealthFromError(committedDiscovery.failure)
    ) {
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

    // Watch streaks (#897): what the last tick watched accrues first, so the
    // selection below already sees an attempt whose budget just ran out.
    const observeWatchStreaks = capabilities.observeWatchStreaks === true;
    const maintainedStreaks = watchStreakChannelsFor(settings, platform);
    if (maintainedStreaks.length > 0 || tick.state.watchStreaks?.[platform]) {
      const health = tick.state.authHealth[platform];
      const before = watchStreakStateFor(tick.state, platform);
      const streaks = accrueWatchStreak(before, {
        session: previous,
        accountId: health.status === "healthy" ? health.accountId : undefined,
        maintained: new Set(observeWatchStreaks ? maintainedStreaks : []),
        healthy: isSessionHealthy(previous),
        settling:
          isWithinPlaybackGrace(previous)
          || (previous.watchMode === "tabless" && !previous.lastHeartbeatAt),
        paused: false,
        now: Date.now(),
        policy: watchStreakPolicy(settings, platform),
      });
      for (const attempt of streaks.attempts) {
        const key = watchStreakAttemptKey(attempt);
        const earlier = before.attempts.find((entry) => watchStreakAttemptKey(entry) === key);
        if (
          attempt.outcome === "pending"
          && attempt.retryAt
          && attempt.retryAt !== earlier?.retryAt
        ) {
          emitDiagnostic(
            emit,
            platform,
            "info",
            `Watch streak on ${attempt.username} stopped playing; trying again after ${attempt.retryAt}`,
          );
          continue;
        }
        if (attempt.outcome !== "not_confirmed" && attempt.outcome !== "playback_failed") continue;
        if (earlier && earlier.outcome !== "pending") continue;
        emit({
          category: "activity",
          code: "watch_streak_ended",
          level: "info",
          platform,
          data: { channel: attempt.username, outcome: attempt.outcome },
        });
      }
      tick.state.watchStreaks = {
        ...tick.state.watchStreaks,
        [platform]: pruneWatchStreaks(streaks, Date.now()),
      };
      streakObserved = true;
    }
    const streakPlan = watchStreakPlan(platform, settings, tick.state, observeWatchStreaks);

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
              signal,
              false,
              streakPlan,
            ))
          );
        }

        // Keep the established subscription-only fallback suppression when
        // Drops precedes Idle. An explicit Watchlist-first order remains eligible.
        // An opted-in watch streak is never suppressed.
        const idleSuppressed =
          source === "watchlist"
          && sourceOrder.indexOf("drops") < sourceOrder.indexOf("watchlist")
          && onlySubscriptionCampaigns(campaigns, settings);
        let candidatesChecked = 0;
        const idle = idleSuppressed
          ? undefined
          : await chooseWatchlistSourceDecision(
              source,
              platform,
              settings,
              selectionView,
              streakPlan,
              signal,
              () => {
                candidatesChecked += 1;
              },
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
      discoveryDiscarded,
      streakPlan,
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
    if (streakPlan.maintained.length > 0) {
      const live = new Map<string, ChannelCandidate>();
      for (const username of streakPlan.maintained) {
        const candidate = fallbackChannel(platform, username);
        const check = await selectionView.checkChannel(candidate, { signal });
        if (check.live && check.categoryMatches)
          live.set(username, channelFromCheck(candidate, check));
      }
      const health = tick.state.authHealth[platform];
      const accountId = health.status === "healthy" ? health.accountId : undefined;
      const watching = decision.action === "idle" ? undefined : decision.channel;
      const streaks = openWatchStreakAttempt(watchStreakStateFor(tick.state, platform), {
        channel: watching,
        accountId,
        maintained: new Set(observeWatchStreaks ? streakPlan.maintained : []),
        now: Date.now(),
      });
      tick.state.watchStreaks = {
        ...tick.state.watchStreaks,
        [platform]: {
          ...streaks,
          observerAvailable: observeWatchStreaks,
          rows: watchStreakRowStatuses(
            streakPlan,
            streaks,
            accountId,
            observeWatchStreaks,
            live,
            watching,
          ),
        },
      };
    } else if (tick.state.watchStreaks?.[platform]?.rows) {
      tick.state.watchStreaks = {
        ...tick.state.watchStreaks,
        [platform]: { ...watchStreakStateFor(tick.state, platform), rows: undefined },
      };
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
    if (decision.action === "idle") {
      yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
      tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
    }
    const session = sessionForDecision(decision, previous, shouldKeep);
    session.noProgressChannels = nextNoProgressChannels(previous, shouldKeep, session, campaigns);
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
        yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
        tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
        tick.state.sessions[platform] = {
          ...session,
          status: "idle",
          lastCheckedAt: new Date().toISOString(),
          message: "Paused after repeated tab reopening",
          reasonCode: "critical_failure",
          tabId: undefined,
          tabManagedByExtension: undefined,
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
      session.offlineChecks = shouldKeep.keep ? shouldKeep.offlineChecks : 0;
      session.playbackChecks = useTabless ? 0 : shouldKeep.playbackChecks;
      // Both reset when the watch moves, so a fresh channel never inherits the
      // previous one's stall count or its minutes baseline.
      session.noProgressChecks =
        shouldKeep.keep && sameChannel ? (shouldKeep.noProgressChecks ?? 0) : 0;
      session.lastWatchedMinutes =
        shouldKeep.keep && sameChannel ? shouldKeep.lastWatchedMinutes : undefined;

      if (useTabless) {
        // Tabless: no video tab. Close any tab we previously opened for this
        // platform; the controller starts/keeps the heartbeat watcher.
        yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
        tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
        session.watchMode = "tabless";
        session.tablessFallback = false;
        session.tablessFallbackAt = undefined;
        // A retry keeps the count, so a watch that keeps failing reaches the
        // final fallback; a healthy heartbeat on this channel clears it.
        const recovered = previous.watchMode === "tabless" && previous.lastHeartbeatOk === true;
        session.tablessFallbackAttempts =
          sameChannel && !recovered ? previous.tablessFallbackAttempts : undefined;
        session.tabId = undefined;
        session.watchTabOpenedAt = undefined;
        session.tabManagedByExtension = undefined;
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
        if (input.selectionIsCurrent?.[platform]?.() === false) {
          if (prepared.managedByExtension && prepared.tabId !== previousManagedTabId) {
            yield* yieldEffect({
              type: "stopWatchTab",
              platform,
              session: {
                ...previous,
                status: "watching",
                channel: decision.channel,
                tabId: prepared.tabId,
                tabManagedByExtension: true,
              },
            });
          }
          emitDiagnostic(
            emit,
            platform,
            "debug",
            "Snapshot selection discarded after target health changed",
          );
          return;
        }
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
      yield* suspendPlatformForAuthentication(tick, platform, previous);
      return;
    }
    const failed =
      error instanceof UnusableWatchTabError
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
    if (!streakObserved && tick.state.watchStreaks?.[platform]?.observing) {
      tick.state.watchStreaks = {
        ...tick.state.watchStreaks,
        [platform]: { ...watchStreakStateFor(tick.state, platform), observing: undefined },
      };
    }
    applyObservation();
  }
}

// Stops the watch for the daily pause (#1162) and returns the session without
// it, leaving its status and backoff alone for the gate that ends the tick. A
// tab the extension opened is closed whatever the auto-close setting says:
// handing it back would unmute a stream inside the window the user set aside,
// and a resume would open a second tab beside it. A close that fails keeps the
// tab owned, so the next paused tick retries it and a resume closes it before
// opening a replacement. No tab is opened here, so a persistent failure only
// retries the close.
async function* stopWatchForScheduledPause(
  tick: SchedulerTickDraft,
  platform: Platform,
  previous: WatchSession,
): AsyncGenerator<SchedulerEffect, WatchSession, unknown> {
  const outcome = yield* yieldEffect({
    type: "stopWatchTab",
    platform,
    session: previous,
    closeManagedTab: true,
  });
  const stopped = clearedWatchSession(previous, {
    status: previous.status,
    message: previous.message,
    reasonCode: previous.reasonCode,
  });
  if (outcome === "still_open" && previous.tabId !== undefined) {
    emitDiagnostic(
      tick.emit,
      platform,
      "warn",
      `Could not close watch tab ${previous.tabId} for the daily watch pause; retrying on the next tick`,
    );
    return {
      ...stopped,
      tabId: previous.tabId,
      tabManagedByExtension: previous.tabManagedByExtension,
    };
  }
  tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
  return stopped;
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
  error: UnusableWatchTabError,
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
  try {
    yield* yieldEffect({ type: "stopWatchTab", platform, session: previous });
  } catch (stopError) {
    emitDiagnostic(
      tick.emit,
      platform,
      "warn",
      stopError instanceof Error ? stopError.message : "Could not stop watch tab",
    );
  }
  tick.state.managedWatchTabs = withoutManagedWatchTab(tick.state.managedWatchTabs, platform);
  return {
    ...previous,
    tabId: undefined,
    tabManagedByExtension: undefined,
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

function nextRetryAfter(errorChecks: number): string {
  const minutes = Math.min(MAX_PLATFORM_BACKOFF_MINUTES, 2 ** Math.max(0, errorChecks - 1));
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

export { claimReadyRewards, type ClaimReadyRewardEvent } from "./rewardClaims";

export function preserveClaimedRewards(
  campaigns: DropCampaign[],
  previousCampaigns: readonly DropCampaign[],
): DropCampaign[] {
  // A claim id lasts only while the platform keeps reporting it, and Twitch can
  // stop reporting a subscription reward's, so the claim key is matched first.
  // State saved before claim keys existed still matches by claim id. A claim
  // with a key is recorded under the key alone: a repeating reward keeps its
  // claim id from one grant to the next, and only the key tells them apart.
  const keysOf = (reward: DropReward): string[] =>
    [reward.claimKey, reward.claimId].filter((key): key is string => Boolean(key));
  const previouslyClaimed = new Map<string, DropReward>();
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
  previousCampaigns: readonly DropCampaign[],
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
async function evaluatePreferredCurrentWatch(
  previous: WatchSession,
  campaigns: readonly DropCampaign[],
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "listCandidateChannels" | "checkChannel"> &
    Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): Promise<
  | {
      decision: WatchDecision;
      keep: KeepWatchingResult;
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
  const preferredCampaign = rankCampaigns(
    campaigns.filter((campaign) => isEligible(campaign, settings)),
    settings,
  ).find((campaign) => activeReward(campaign, settings));
  // Only the top of the ranking is retained without a search. The ranking is
  // the queue the user sees: pins in their order, then favourite games, then
  // the chosen strategy. When anything above the current reward can be farmed,
  // the full selection below finds it and switches. A reward left partway
  // keeps its watched minutes on the platform and resumes when it is on top
  // again.
  const preferredReward = preferredCampaign ? activeReward(preferredCampaign, settings) : undefined;
  if (preferredCampaign?.id !== previous.campaignId || preferredReward?.id !== previous.rewardId)
    return undefined;
  const decision: WatchDecision = {
    platform: previous.platform,
    action: "watch",
    campaign: preferredCampaign,
    reward: preferredReward,
    channel: previous.channel,
    reason: "Current campaign remains highest priority",
    reasonCode: "keeping_current_watch",
  };
  const keep = await shouldKeepWatching(previous, decision, campaigns, settings, adapter, signal);
  // The search this skips is also where "Prefer followed and Watchlist
  // channels" picks the channel. When a known channel outranks the current one
  // and is live for this campaign, run the search, so it is picked and
  // shouldKeepWatching lets the watch move to it.
  if (
    keep.keep
    && (await knownChannelLiveForCampaign(previous, preferredCampaign, settings, adapter, signal))
  )
    return undefined;
  return { decision, keep };
}

async function knownChannelLiveForCampaign(
  previous: WatchSession,
  campaign: DropCampaign,
  settings: EngineSettings,
  adapter: Pick<PlatformAdapter, "listCandidateChannels" | "checkChannel"> &
    Partial<Pick<PlatformAdapter, "listFollowedChannels">>,
  signal?: AbortSignal,
): Promise<boolean> {
  const ranking = knownChannelRanking(previous, settings, adapter, signal);
  if (!(await ranking.canBeOutranked())) return false;
  const platformSettings = settings.platform[previous.platform];
  const watchCampaign = campaignForWatching(campaign, platformSettings);
  const excluded = platformSettings.excludedChannels ?? [];
  for (const candidate of await adapter.listCandidateChannels(watchCampaign, { signal })) {
    signal?.throwIfAborted();
    if (excluded.includes(candidate.username.toLowerCase())) continue;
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
  if (
    previous.campaignId
    && settings.platform[previous.platform].excludedChannels?.includes(
      previous.channel.username.toLowerCase(),
    )
  ) {
    return stopWatching("Current channel is excluded from drops", "channel_excluded");
  }
  if (previous.rewardId && nextDecision.reward?.id !== previous.rewardId) {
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

  // The same drop on a channel the user knows: with "Prefer followed and
  // Watchlist channels" on, the known channel takes over.
  if (
    changedTarget
    && nextDecision.action === "watch"
    && nextDecision.campaign?.id === previous.campaignId
    && nextDecision.channel
  ) {
    const preferred = await knownChannelRanking(previous, settings, adapter, signal).outranks(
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
  const offlineChecks = check.live ? 0 : previous.offlineChecks + 1;
  if (offlineChecks >= settings.offlineRetryLimit || (!check.live && check.offlineConfirmed)) {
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
  const progress = watchProgress(campaigns, previous);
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
// "no progress".
function watchProgress(
  campaigns: readonly DropCampaign[],
  previous: WatchSession,
): { observable: boolean; advanced: boolean; watchedMinutes?: number } {
  const reward = activeRewardFor(campaigns, previous);
  // Through isWatchReward, so a marked subscription plus watch reward is
  // tracked like any watch reward and a stall still rotates it away.
  const watchedMinutes = reward && isWatchReward(reward) ? reward.watchedMinutes : undefined;
  if (watchedMinutes === undefined) return { observable: false, advanced: false };
  const previousMinutes = previous.lastWatchedMinutes;
  if (previousMinutes === undefined) return { observable: false, advanced: false, watchedMinutes };
  return { observable: true, advanced: watchedMinutes > previousMinutes, watchedMinutes };
}

// Playing — muted or not — is what indicates farming is working. The browser
// can block element-level unmuting in a background tab, so the content script
// may keep the video muted; that is still healthy as long as it plays.
export function isPlaybackTelemetryHealthy(
  telemetry: Pick<PlaybackTelemetry, "videoCount" | "playingVideoCount">,
): boolean {
  return telemetry.videoCount > 0 && telemetry.playingVideoCount > 0;
}

function isPlaybackHealthy(session: WatchSession): boolean {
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
