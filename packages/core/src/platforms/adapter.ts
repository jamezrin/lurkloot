import type { ChannelPointsPushController } from "../core/channelPointsPush";
import type { ChatPresenceClient } from "../core/chatPresence";
import type {
  CampaignCategory,
  CategorySelection,
  ChannelCandidate,
  ChannelIdentity,
  ChannelCheck,
  DropCampaign,
  DropReward,
  Platform,
  PlatformAccountProgress,
  PlatformAuthHealth,
  WatchSession,
  WatchStreakEntry,
  WatchStreakStream,
  WatchlistChannelStatus,
} from "@lurkloot/shared/models";
import type { ChannelLanguage, StreamLanguage } from "@lurkloot/shared/streamLanguages";
import type { EventEmitter } from "@lurkloot/shared/events";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import type { ResolvedCompatibility } from "../compatibility/types";
import type { LogLevel } from "@lurkloot/shared/logging";
import type { TablessWatchController } from "../core/tablessWatch";
import type { DiscoverySignalController } from "../core/discoverySignals";

export const ignoreEvent: EventEmitter = () => {};

const channelOrigins: Record<Platform, string> = {
  kick: "https://kick.com",
  twitch: "https://www.twitch.tv",
};

// What a channel check says about the stream, for a Watchlist badge.
export function watchlistStatusFromCheck(check: ChannelCheck): WatchlistChannelStatus {
  const { candidate } = check;
  const imageUrl = safeHttpsUrl(candidate.profileImageUrl);
  if (!check.live)
    return {
      live: false,
      ...(check.notFound ? { notFound: true as const } : {}),
      ...(candidate.aliases ? { aliases: candidate.aliases } : {}),
      ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    };
  return {
    live: true,
    ...(candidate.aliases ? { aliases: candidate.aliases } : {}),
    ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
    ...(candidate.categoryName ? { categoryName: candidate.categoryName } : {}),
    ...(candidate.viewerCount != null ? { viewerCount: candidate.viewerCount } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}

export function channelCandidateForLogin(platform: Platform, username: string): ChannelCandidate {
  return {
    platform,
    username,
    displayName: username,
    url: `${channelOrigins[platform]}/${encodeURIComponent(username)}`,
  };
}

export function diagnostic(
  emit: EventEmitter,
  level: LogLevel,
  message: string,
  platform: Platform,
): void {
  emit({ category: "diagnostic", level, message, platform });
}

export interface AdapterOperationOptions {
  signal?: AbortSignal;
  // Snapshot discovery must reject missing evidence instead of publishing a
  // partial inventory. Standalone operations may retain their best-effort path.
  requireComplete?: boolean;
  // A timer started this refresh and nobody waits for it, so the adapter may
  // reuse for a while what only a claim changes. Without it, everything is read.
  routine?: boolean;
}

export interface ChannelPointsClaimOptions extends AdapterOperationOptions {
  claimId?: string;
  // The channel the bonus must belong to. Without a claimId, nothing is claimed
  // when the lookup answers for another one.
  channelId?: string;
  // Handed the balance when the claim check's own answer carries one, so the
  // Watchlist does not ask for it again.
  onBalance?: (seen: ChannelPointsBalanceSeen) => void;
  // Uses the credentials at hand: no token is renewed and no page is opened, so
  // a refusal rejects. The transport's own recovery from a transient error or an
  // unknown stored query still applies.
  bestEffort?: true;
}

// A channel points balance the platform sent without being asked for it: in a
// claim check's answer, or in a live event. The channel is named by login, by
// platform id or by both.
export interface ChannelPointsBalanceSeen {
  points: number;
  // Lowercase.
  login?: string;
  channelId?: string;
  // The account the platform says it belongs to.
  accountId: string;
}

// What the platform answered about the account's points on one channel.
// "refused" means it turned the request away as such, not the channel: a
// security block, a rejected sign-in or a rate limit.
export type ChannelPointsBalanceRead =
  | { outcome: "balance"; points: number; channelId?: string; accountId?: string }
  | { outcome: "none"; channelId?: string; accountId?: string }
  | { outcome: "refused"; reason: string };

export interface ChannelCheckRequest {
  channel: ChannelCandidate;
  campaign?: DropCampaign;
  // Preferred channels need individual observations so selection can rank
  // them. They do not satisfy the batch's early stop for other candidates.
  alwaysCheck?: true;
  // Supplemental evidence may be omitted on failure or rate limiting.
  bestEffort?: true;
}

export interface ChannelCheckBatchOptions extends AdapterOperationOptions {
  // Whether the user's settings rule a checked channel out. A check can learn a
  // name of the channel that the request did not have, so a live match that is
  // ruled out does not end the ordinary checks of its campaign.
  ruledOut?: (channel: ChannelCandidate) => boolean;
}

export interface ChannelCheckBatch {
  // Request order. Best-effort checks may be omitted, as may ordinary campaign
  // checks after an earlier ordinary candidate passed for that campaign and was
  // not ruled out.
  checks: Array<ChannelCheck | undefined>;
  uniqueChannelChecks: number;
}

// What one discovery refresh read for several campaigns at once.
export interface PreparedCampaignChannels {
  // Live channels by the adapter's own key for a listing, without the campaign
  // they are listed for. The adapter adds the listings it reads later.
  readonly listings: Map<string, Promise<ChannelCandidate[]>>;
  readonly batchRequests: number;
}

export interface CandidateListingOptions extends AdapterOperationOptions {
  // From prepareCampaignChannels in the same refresh.
  prepared?: PreparedCampaignChannels;
}

export interface CandidateSelectionOptions extends AdapterOperationOptions {
  // Stream checks from the same discovery refresh, collected without a
  // campaign. Apply the current campaign's validation before selecting.
  precheckedStreams?: ReadonlyMap<string, ChannelCheck>;
  // The channel being watched, by lowercase login, and whether its minutes still
  // rise. It is checked even when the platform will not answer for many channels
  // at once.
  watched?: { username: string; earning: boolean };
  // Channels that do not end the search for one, by lowercase login: the one the
  // user asked to leave, and those on hold for the campaign. They are the last
  // resort, but are still reported.
  setAside?: ReadonlySet<string>;
}

export interface CandidateChannelSelection {
  channel?: ChannelCandidate;
  checked: number;
  observations?: ChannelCheck[];
  // How many candidates the platform would not answer for. Their observation is
  // the last one it gave, or missing.
  unread?: number;
  metrics?: {
    cacheHits: number;
    cacheMisses: number;
    batchRequests: number;
    singleFallbacks: number;
  };
}

export interface KnownChannelChecks {
  // Streams.checked counts the prefix of attempted probes in request order.
  // A failed probe is included in that count and omitted from observations.
  streams: CandidateChannelSelection;
  // The platform turned a probe away for too many requests: no more optional
  // checks this refresh.
  readonly rateLimited?: boolean;
  checkCampaign(
    campaign: DropCampaign,
    streams: ChannelCheck[],
  ): Promise<CandidateChannelSelection>;
}

// "Preferred stream languages" for one discovery refresh. The adapter holds the
// answers for a while and pauses after a failure (LanguageLookupState).
export interface ChannelLanguageLookup {
  // What `listed` leaves open: the languages the platform told, by lowercase
  // login, and live channels of the campaign's category in a preferred language
  // that `listed` misses, best language first. `skip` holds the logins that do
  // not count as found, such as blocked channels. `limit` is how many of the
  // languages still matter: the channel being watched is in the next one.
  // Undefined when nothing was looked up. Never rejects, except when aborted.
  find(
    campaign: DropCampaign,
    listed: readonly ChannelCandidate[],
    options: { signal?: AbortSignal; skip: ReadonlySet<string>; limit: number },
  ): Promise<FoundChannelLanguages | undefined>;
}

export interface FoundChannelLanguages {
  languages: ReadonlyMap<string, ChannelLanguage>;
  channels: ChannelCandidate[];
  // False for an answer held from an earlier refresh: what the platform said
  // since stands over it.
  fresh: boolean;
}

export interface KickPageContextCycleObservation {
  backgroundHosts: string[];
  fallbackHosts: string[];
}

// A gamification challenge that was just claimed. Account-level, so unlike
// channel points it is not tied to a channel or a watch session.
export interface ClaimedChallenge {
  id: string;
  rarity: string;
  recurrence: string;
  // What was won, when the platform says: the card's id and art (https only).
  cardId?: string;
  imageUrl?: string;
  // Best effort, from the art's file name: the platform reports no card name.
  cardName?: string;
  cardType?: "emote" | "badge";
  // What a claim also grants besides the card (Kick: watch time toward the next
  // level and that level's badge).
  consolation?: { watchTimeMinutes?: number; badgeImageUrl?: string };
}

export interface WatchStreakLiveChannel {
  channelId: string;
  // Lowercase.
  login: string;
  displayName?: string;
  stream: WatchStreakStream;
}

export interface TablessWatcherOptions {
  // Asked right before each event that only earns passive points. False means
  // the platform's credited channels are taken: skip the event and ask again on
  // the next poll. Drop progress never waits on it.
  mayCreditPoints?: (channelId: string) => boolean;
}

// The platform's watch streaks for the signed-in account (#1272). It reports
// what the platform says and sends what it is told to; the streak lane decides
// which streaks to keep, when to send and what counts as confirmed. None of its
// requests ever opens a tab.
export interface WatchStreakSource {
  readonly limits: {
    // How many channels the platform credits watch events on at once.
    creditedChannels: number;
    // Events after which a streak is usually counted.
    confirmAfterEvents: number;
  };
  // One minute watched. Rejects when the platform does not accept it. An
  // accepted event proves nothing about the streak.
  sendEvent(
    channel: Pick<WatchStreakEntry, "channelId" | "login" | "stream">,
    accountId: string,
    options?: AdapterOperationOptions,
  ): Promise<void>;
  // Which of these channels (lowercase logins) are live. Offline and unanswered
  // ones are left out.
  findStreams(
    logins: readonly string[],
    options?: AdapterOperationOptions,
  ): Promise<WatchStreakLiveChannel[]>;
  // Which of these channels (by id) the account follows, for the Streaks tab
  // only. Channels it could not tell about are left out. Rejects on a failed
  // request; the lane then keeps what it knew.
  findFollows?(
    channelIds: readonly string[],
    options?: AdapterOperationOptions,
  ): Promise<ReadonlyMap<string, boolean>>;
  // Every streak the account has, and the account they belong to. Rejects when
  // the platform gave no list.
  read(
    options?: AdapterOperationOptions,
  ): Promise<{ accountId: string; entries: WatchStreakEntry[] }>;
}

// A reward the platform's inventory says the account completed. It may come with
// a code or not: where the platform does not say, only a check tells.
export interface CompletedReward {
  campaignId: string;
  rewardId: string;
  rewardName: string;
  gameName?: string;
  // Added by the engine from the stored campaign; a source leaves it out.
  categories?: CampaignCategory[];
  // Where the platform says to redeem it. A reward with one likely has a code.
  redeemUrl?: string;
  // The platform says it comes with a code.
  hasCode?: true;
  // When the inventory says the code expires. What a check finds goes first.
  expiresAt?: string;
}

// What a check of one reward found. It never carries the code.
export type RewardCodeCheck =
  | { kind: "code"; expiresAt?: string; redeemUrl?: string }
  // The platform has no code for it, or not yet.
  | { kind: "none" }
  // The platform refused or did not answer, which says nothing about the reward.
  | { kind: "unavailable" };

// The codes the account's rewards came with (#1454). A code is a bearer value,
// so only `reveal` returns one, and no answer, error or diagnostic of the others
// may hold it. A platform that refuses this sign-in is "unavailable", never an
// error. No request opens a tab or refreshes an integrity token.
export interface RewardCodeSource {
  // The rewards of the account and whose they are, or undefined when the
  // platform did not show them.
  list(
    options?: AdapterOperationOptions,
  ): Promise<{ accountId?: string; rewards: CompletedReward[] } | undefined>;
  check(reward: CompletedReward, options?: AdapterOperationOptions): Promise<RewardCodeCheck>;
  // The code, or undefined when the platform gave none.
  reveal(
    reward: Pick<CompletedReward, "campaignId" | "rewardId">,
    options?: AdapterOperationOptions,
  ): Promise<string | undefined>;
}

// The campaigns with the farmed one marked as not read (progressUnread).
export function withUnreadProgress(
  campaigns: DropCampaign[],
  farmedCampaignId: string | undefined,
): DropCampaign[] {
  return campaigns.map((campaign) =>
    campaign.id === farmedCampaignId ? { ...campaign, progressUnread: true } : campaign,
  );
}

export interface PlatformAdapter {
  platform: Platform;
  // Call after a logical operation drains. Independent from consume-once
  // page-context recovery observations; does not declare a cycle successful.
  flushRouteDiagnostics?(emit: EventEmitter): void;
  readonly compatibility?: ResolvedCompatibility[Platform];
  checkAuthHealth(signal?: AbortSignal): Promise<PlatformAuthHealth>;
  refreshCampaigns(
    session?: WatchSession,
    options?: AdapterOperationOptions,
  ): Promise<DropCampaign[]>;
  // Independent directory reads allowed at once in a discovery pass. Defaults to one.
  readonly candidateLookupConcurrency?: 1 | 2 | 3;
  // Reads together what these campaigns' lookups need, so campaigns that share
  // a listing or a channel do not ask for it one by one. Only an optimisation:
  // what it could not read is left for those lookups. It rejects only for an
  // abort. `prepared` is what the same refresh read for the campaigns before
  // these: the answer includes it, and does not read it again.
  prepareCampaignChannels?(
    campaigns: readonly DropCampaign[],
    options?: CandidateListingOptions,
  ): Promise<PreparedCampaignChannels>;
  listCandidateChannels(
    campaign: DropCampaign,
    options?: CandidateListingOptions,
  ): Promise<ChannelCandidate[]>;
  // Snapshot entries are already scoped and validated per campaign.
  campaignScopedCandidates?: true;
  selectCandidateChannel?(
    candidates: ChannelCandidate[],
    campaign?: DropCampaign,
    options?: CandidateSelectionOptions,
  ): Promise<CandidateChannelSelection>;
  // Limit on supplemental probes, with Watchlist entries admitted first.
  readonly knownChannelLimit?: number;
  // Collect reusable stream evidence and campaign eligibility for supplemental
  // candidates. Any rate limit or failed probe is scoped to this refresh.
  prepareKnownChannelChecks?(
    candidates: ChannelCandidate[],
    options?: AdapterOperationOptions,
  ): Promise<KnownChannelChecks>;
  // Starts a refresh's language lookup. Called only with languages to look for.
  // `current` is the channel being watched, whose language is wanted too.
  prepareLanguageLookup?(
    languages: readonly StreamLanguage[],
    current?: ChannelCandidate,
  ): ChannelLanguageLookup;
  // Whether that lookup also helps a campaign with a channel allow list. Not
  // where checking those channels already tells their language.
  readonly allowListLanguageLookup?: true;
  // Logins of live channels the signed-in account follows, used for general
  // campaign discovery and for ranking candidates that qualify.
  listFollowedChannels?(options?: AdapterOperationOptions): Promise<string[]>;
  checkChannel(
    channel: ChannelCandidate,
    options?: AdapterOperationOptions & { campaign?: DropCampaign },
  ): Promise<ChannelCheck>;
  // One revision only: implementations may share equivalent provider evidence,
  // but must preserve campaign-specific decisions and drain all work on failure.
  checkChannels?(
    requests: ChannelCheckRequest[],
    options?: ChannelCheckBatchOptions,
  ): Promise<ChannelCheckBatch>;
  // False when the reward was not claimed. A refusal the adapter has already
  // explained to the user leaves `reward.claimGuidance` set, and the claim loop
  // then stays quiet instead of warning on every tick (#779); any other refusal
  // must leave it unset so the loop reports it.
  claimReward(
    campaign: DropCampaign,
    reward: DropReward,
    options?: AdapterOperationOptions,
  ): Promise<boolean>;
  // Whether a "claimable" reward can actually be claimed right now. Twitch only
  // exposes the real drop-instance id once it releases the claim, so auto-claim
  // must defer until then instead of POSTing a value Twitch will reject. Twitch
  // also defers while the campaign's game account is unlinked: it answers that
  // claim with a success status but grants nothing.
  isClaimReady?(reward: DropReward, campaign: DropCampaign): boolean;
  claimChannelPoints?(
    channel: ChannelCandidate,
    options?: ChannelPointsClaimOptions,
  ): Promise<boolean>;
  // Joins a raid the watched channel started, by the platform's own raid id
  // (#1457). Rejects when the platform refuses it.
  joinRaid?(raidId: string, options?: AdapterOperationOptions): Promise<void>;
  // Claims any completed, unclaimed gamification challenges for the logged-in
  // account and reports what was won. Account-level, so it takes no channel and
  // runs regardless of whether a watch session is active.
  claimChallenges?(options?: AdapterOperationOptions): Promise<ClaimedChallenge[]>;
  // Looks up channels by platform id (login, display name, avatar), for naming
  // channels the engine only knows by id, such as an account-wide points gain.
  // Ids it cannot resolve are left out.
  resolveChannels?(
    ids: readonly string[],
    options?: AdapterOperationOptions,
  ): Promise<Record<string, ChannelIdentity>>;
  // Reads the signed-in account's own progress on this platform (Kick: viewer
  // level and watch streak), for display only. Undefined when the platform
  // answered without anything readable. Each platform returns its own member of
  // PlatformAccountProgress; the scheduler stores it without looking inside.
  fetchAccountProgress?(
    options?: AdapterOperationOptions,
  ): Promise<PlatformAccountProgress | undefined>;
  // Reads whether each of these channels (lowercase logins) is live, for the
  // Watchlist's badges only. A channel the platform did not answer for is left
  // out, never reported offline. Rejects only when nothing could be read.
  fetchWatchlistStatus?(
    logins: readonly string[],
    options?: AdapterOperationOptions,
  ): Promise<Record<string, WatchlistChannelStatus>>;
  // Reads whether each of these channels (lowercase logins) has channel points
  // turned on, for the Watchlist's rows only. A channel the platform did not
  // answer for is left out. Rejects only when nothing could be read.
  fetchChannelPointsEnabled?(
    logins: readonly string[],
    options?: AdapterOperationOptions,
  ): Promise<Record<string, boolean>>;
  // Reads the signed-in account's channel points on one channel (lowercase
  // login), for the Watchlist's rows only. One plain request that never opens a
  // tab or asks for a new token. A channel that does not exist has no points.
  // Rejects when the read failed without the platform refusing it.
  fetchChannelPointsBalance?(
    login: string,
    options?: AdapterOperationOptions,
  ): Promise<ChannelPointsBalanceRead>;
  // Present when the platform keeps watch streaks Lurkloot can read.
  readonly watchStreaks?: WatchStreakSource;
  // Present when the platform keeps codes for rewards in the account's inventory.
  readonly rewardCodes?: RewardCodeSource;
  // Live search of the platform's categories/games, powering the "Farm only these
  // categories" picker in Settings. Returns id + name (+ box art) matches.
  searchCategories?(query: string): Promise<CategorySelection[]>;
  // Equips one lane of a campaign's track (campaign.laneChoices), so watching
  // earns that lane. Rejects with the platform's reason when it refuses.
  selectRewardLane?(
    campaign: DropCampaign,
    track: string,
    lane: string,
    options?: AdapterOperationOptions,
  ): Promise<void>;
  // Tabless (low-resource) farming. When supported, the controller drives a
  // TablessWatchController instead of opening a watch tab; the tab path stays as
  // the automatic fallback when heartbeats stop earning.
  supportsTabless?: boolean;
  createTablessWatcher?(options?: TablessWatcherOptions): TablessWatchController;
  createDiscoverySignalController?(): DiscoverySignalController;
  // Stable across rebuilds for the same credentials. A change invalidates
  // the old socket and its callbacks. Hosts with their own invalidation omit it.
  readonly channelPointsPushRevision?: symbol;
  createChannelPointsPushController?(): ChannelPointsPushController;
  // Joins the watched channel's chat while presence is wanted (chatPresence.ts).
  createChatPresenceClient?(): ChatPresenceClient;
  // The minutes the platform counts toward the reward `session` earns in
  // `campaign`, in one small request that never opens a tab or asks for a new
  // token. Undefined when the answer does not name that reward.
  readWatchedMinutes?(
    session: WatchSession,
    campaign: DropCampaign,
    options?: AdapterOperationOptions,
  ): Promise<number | undefined>;
  // Whether a bounded post-claim refresh is worthwhile on this platform. Twitch
  // only reveals the next reward in a campaign chain on a subsequent inventory
  // read, so re-polling recovers watch time the fixed alarm would otherwise
  // waste. Kick's tabless watcher holds a persistent viewer socket and paces
  // its own sends, so it has no equivalent dead minute to recover.
  supportsPostClaimHandoff?: boolean;
}

export interface PageFetcher {
  flushRouteDiagnostics?(emit: EventEmitter): void;
  fetchJson<T>(url: string, init?: RequestInit, emit?: EventEmitter): Promise<T>;
}
