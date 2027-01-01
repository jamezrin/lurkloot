import type {
  CategorySelection,
  ChannelCandidate,
  ChannelIdentity,
  ChannelCheck,
  DropCampaign,
  DropReward,
  PlatformAuthHealth,
  WatchSession,
  WatchStreakEntry,
  WatchlistChannelStatus,
} from "@lurkloot/shared/models";
import type { StreamLanguage } from "@lurkloot/shared/streamLanguages";
import type { EventEmitter } from "@lurkloot/shared/events";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import type { LogLevel } from "@lurkloot/shared/logging";
import { authHealthFromError, isSafeFetchError, SafeFetchError } from "../../core/fetchError";
import {
  twitchIntegrityHeaders,
  type TwitchIntegrity,
  type TwitchIntegrityRequest,
} from "../../core/twitchIntegrity";
import { isAuthIdentityValue } from "../../core/defaults";
import {
  PendingWatcherDiagnostics,
  type HeartbeatResult,
  type TablessWatchController,
  type WatchContext,
} from "../../core/tablessWatch";
import { LanguageLookupState } from "../languageLookupState";
import {
  STREAM_LANGUAGES_OPERATION,
  twitchLanguageLookup,
  twitchStreamLanguage,
  type TwitchStreamLanguagesData,
} from "./streamLanguages";
import {
  GroupedReads,
  parseTwitchStreamUsers,
  STREAM_USERS_BATCH,
  STREAM_USERS_OPERATION,
  streamUsersQuery,
  type TwitchStreamUser,
} from "./groupedReads";
import { FollowedChannelsCache, followedChannelFailureCause } from "../followedChannels";
import type { WebSocketFactory } from "../../core/webSocket";
import type { ChatPresenceClient } from "../../core/chatPresence";
import { TwitchChatPresenceClient } from "./chatPresence";
import {
  diagnostic,
  ignoreEvent,
  type AdapterOperationOptions,
  type CandidateChannelSelection,
  type CandidateListingOptions,
  type CandidateSelectionOptions,
  type ChannelPointsBalanceRead,
  type ChannelPointsClaimOptions,
  type ChannelLanguageLookup,
  type KnownChannelChecks,
  type PageFetcher,
  type PlatformAdapter,
  type PreparedCampaignChannels,
  channelCandidateForLogin,
  type TablessWatcherOptions,
  type WatchStreakLiveChannel,
  type RewardCodeSource,
  type WatchStreakSource,
  watchlistStatusFromCheck,
  withUnreadProgress,
} from "../adapter";
import {
  type ChannelPointsPushController,
  type PlaybackNotice,
  RaidJoinUnsupportedError,
} from "../../core/channelPointsPush";
import { TwitchChannelPointsPushController } from "./channelPointsPush";
import {
  campaignHasClaimableReward,
  mergeTwitchCampaignProgress,
  parseTwitchCampaigns,
  twitchCandidatesFromCampaign,
  twitchBoxArtUrl,
  twitchStreamCategoryMatches,
  twitchSubscriptionRewardEvidence,
  withCampaignStatus,
} from "./parser";
import type { ResolvedCompatibility, TwitchIdentity } from "../../compatibility/types";
import { createTwitchHeartbeat } from "./heartbeat/factory";
import { buildSpadeInput, SEND_SPADE_EVENTS_MUTATION } from "./heartbeat/gql-v1";
import { HLS_POLL_BUDGET_MS, HLS_POLL_INTERVAL_MS, safeHlsFailure } from "./heartbeat/hls";
import type {
  TwitchHeartbeatContext,
  TwitchHeartbeatExchange,
  TwitchHeartbeatFetchText,
  TwitchHeartbeatPost,
  TwitchHeartbeatStrategy,
} from "./heartbeat/types";
import { TwitchClaimHistory } from "./inventory/claimHistory";
import { createTwitchInventory } from "./inventory/factory";
import {
  type FarmableRewardCampaign,
  farmableRewardCampaigns,
  hasGroupLeftToEarn,
  isTwitchRewardGroupClaimAccepted,
  KNOWN_REWARD_GROUP_STATUSES,
  LISTING_FRESH_MS,
  listedCampaignIds,
  PROGRESS_FRESH_MS,
  parseTwitchRewardCampaign,
  rewardCampaignCategories,
  rewardCampaignChannels,
  rewardCampaignTracks,
  rewardGroupProgress,
  TRAY_FRESH_MS,
  TWITCH_CHANNEL_CAMPAIGN_PROGRESS_QUERY,
  TWITCH_DROPS_CAMPAIGN_QUERY,
  TWITCH_REWARD_CAMPAIGNS_QUERY,
  TWITCH_SET_TRACK_SELECTION_MUTATION,
  TWITCH_TRACK_SELECTIONS_QUERY,
  TwitchRewardCampaignCache,
  type TwitchChannelCampaignProgress,
  type TwitchDropsCampaign,
  type TwitchRewardCampaignListing,
  type TwitchRewardGroupSelf,
  watchGroupIds,
} from "./rewardCampaigns";
import {
  createTwitchRewardCodes,
  TWITCH_EARNED_REWARDS_QUERY,
  TWITCH_REWARD_CODE_QUERY,
  type TwitchEarnedRewardsData,
  type TwitchRewardValueData,
} from "./rewardCodes";
import {
  parseTwitchWatchStreakFollows,
  parseTwitchWatchStreaks,
  type TwitchWatchStreakFollowsData,
  type TwitchWatchStreaksData,
  WATCH_STREAK_FOLLOWS_BATCH,
  WATCH_STREAK_FOLLOWS_MAX,
  WATCH_STREAK_FOLLOWS_OPERATION,
  WATCH_STREAK_FOLLOWS_QUERY,
  WATCH_STREAKS_OPERATION,
  WATCH_STREAKS_QUERY,
} from "./watchStreaks";
import {
  CHANNEL_POINTS_BALANCE_OPERATION,
  CHANNEL_POINTS_BALANCE_QUERY,
  parseTwitchChannelPointsBalance,
  twitchPointsBalance,
} from "./channelPointsBalance";
import {
  CHANNEL_POINTS_SETTINGS_BATCH,
  CHANNEL_POINTS_SETTINGS_OPERATION,
  CHANNEL_POINTS_SETTINGS_QUERY,
  parseTwitchChannelPointsSettings,
  type TwitchChannelPointsSettingsData,
} from "./channelPointsSettings";
import type { TwitchInventoryAnswer, TwitchInventoryCapability } from "./inventory/types";
import { redactDiagnosticText } from "@lurkloot/shared/diagnostics";
import { errorMessage } from "@lurkloot/shared/errors";

export { createTwitchInventory } from "./inventory/factory";
export type { TwitchInventoryCapability } from "./inventory/types";

// Inline query: the viewer's own user id, needed for the minute-watched event.
const CURRENT_USER_QUERY = "query CurrentUser { currentUser { id login } }";
export const CURRENT_USER_LOGIN_QUERY = "query CurrentUserLogin { currentUser { id login } }";
// Not yet checked against Twitch's live schema; a drift shows up as a GQL error
// and the channel is shown by its id (CLAUDE.md, "Manually Reproducing Platform
// GQL Requests").
const CHANNEL_IDENTITIES_QUERY =
  "query ChannelIdentities($ids: [ID!]) { users(ids: $ids) { id login displayName profileImageURL(width: 70) } }";
const CHANNEL_IDENTITIES_MAX = 100;

// Twitch's web Client-ID — the default identity. It is the one Twitch gates
// behind Client-Integrity (Kasada); non-web client ids (Android/TV) are not.
export const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
// Deliberately wider than the default 1-minute poll cadence (plus the time
// discovery consumes before selection even starts) so two selections roughly
// 60s apart reuse the same entry instead of always missing at the boundary.
// A cadence configured longer than this still misses every time — same as
// before — but the default (and every shorter cadence) now actually hits.
const POSITIVE_CHANNEL_CAMPAIGN_CACHE_TTL_MS = 2 * 60_000;
const NEGATIVE_CHANNEL_CAMPAIGN_CACHE_TTL_MS = 30_000;
const PROGRESS_CONFIRMED_AVAILABILITY_TTL_MS = 5 * 60_000;
// FIFO bound, not LRU: a cache hit returns immediately without touching this
// map, so a hot channel's insertion order never refreshes and it can still be
// evicted before a colder one. Accepted trade-off: FIFO is one Map without a
// second recency structure, and re-fetching an evicted-but-still-hot channel
// costs one extra request, not a correctness problem.
const CHANNEL_CAMPAIGN_CACHE_MAX_ENTRIES = 128;
// How long a stream-down push vouches for an offline check (#759). A tick
// follows the push within a minute; anything older is from another session.
const STREAM_DOWN_HINT_TTL_MS = 10 * 60_000;
// How long a claim Twitch refused for an unlinked game account holds that
// campaign's claims back (#964). Linking happens on another site, so the claim
// is retried after this window rather than on every tick.
const UNLINKED_CLAIM_RETRY_MS = 15 * 60_000;
// Cap both the live-follow lookup and the combined Watchlist/follow probe pool.
const FOLLOWED_CHANNELS_LIMIT = 100;
const DISCOVERY_DETAIL_PRUNE_LIMIT = 32;
// Directory reads per refresh to find a live channel whose drops tray reports a
// reward campaign's progress (#904).
const REWARD_PROGRESS_PROBE_LIMIT = 4;
// How many of a game's Drops-enabled streams are read when looking for the
// channels a reward campaign runs on (#1073).
const PARTICIPATION_DIRECTORY_LIMIT = 30;
// Drops trays read per channel selection for a reward campaign that runs only
// on participating channels; the rest wait for the next selection (#1073).
const PARTICIPATION_TRAY_CHECK_LIMIT = 4;
// Channel search for a campaign that earns in several categories (#904).
const MULTI_CATEGORY_CANDIDATE_TARGET = 12;
const MULTI_CATEGORY_DIRECTORY_LIMIT = 4;
const GQL_BATCH_OPERATION_LIMIT = 20;
const GQL_BATCH_CONCURRENCY = 2;
// A channel selection that takes this long gets its own diagnostic.
const SLOW_SELECTION_MS = 2_000;
// How long a discovery result stays usable when Twitch stops answering. Long
// enough to ride out an outage of many ticks, short enough that a campaign
// Twitch quietly stopped serving does not linger for a whole session.
const DISCOVERY_RETENTION_TTL_MS = 30 * 60_000;
// How long a *successful* detail read may be reused instead of refetched. Far
// shorter than the retention TTL above, which is an outage fallback: this is the
// window in which a campaign the user is not watching cannot have changed in any
// way this adapter would notice. Minutes watched and claim state for started
// campaigns arrive from the Inventory payload every tick and are merged over
// these details (mergeTwitchCampaignProgress), so what the cache holds back is
// only the immutable half — name, images, reward tiers, allowed channels.
const CAMPAIGN_DETAILS_FRESH_TTL_MS = 3 * 60_000;
// Added on top of the base freshness, spread deterministically per campaign id.
// Without it a cold start stamps every campaign with the same deadline and the
// whole set re-expires on one tick, reproducing the full-batch refetch this is
// meant to remove — just once every few minutes instead of every tick.
const CAMPAIGN_DETAILS_FRESH_SPREAD_MS = 2 * 60_000;

export interface TwitchAdapterOptions {
  // GQL Client-ID. Defaults to the web client. A headless runtime passes a
  // non-web id (e.g. the Android app) so Twitch never enforces integrity.
  clientId?: string;
  // User-Agent to send with GQL requests, matching the client id. Only set in
  // non-browser runtimes — browsers forbid overriding User-Agent on fetch.
  userAgent?: string;
  // Resolved metadata selects the registered heartbeat and inventory versions.
  // Required: resolveCompatibility() is the only thing that may decide which
  // capability an adapter gets — no construction site restates a default.
  compatibility: ResolvedCompatibility["twitch"];
  heartbeatStrategy?: TwitchHeartbeatStrategy;
  heartbeatIdentity?: TwitchIdentity;
  heartbeatFetchText?: TwitchHeartbeatFetchText;
  heartbeatPost?: TwitchHeartbeatPost;
  heartbeatExchange?: TwitchHeartbeatExchange;
  // How often the HLS watcher requests new segments while this process stays
  // alive. 0 disables the in-process loop; the watch alarm still calls sustain.
  // Tests pass 0. Production leaves it unset and gets the 10-second default.
  heartbeatPollIntervalMs?: number;
  discoveryState?: TwitchDiscoveryState;
  // Opt-in exact validation of a campaign against DropsHighlightService_
  // AvailableDrops before a channel may be watched. Off by default: Twitch's
  // own GameDirectory DROPS_ENABLED filter and the campaign ACL are the
  // authoritative discovery sources, and AvailableDrops routinely omits a
  // campaign that is in fact farmable on the channel — which rejected every
  // candidate and left drops unfarmed (#400). When off, live/category
  // validation alone decides, matching TwitchDropsMiner's default.
  strictCampaignAvailability?: boolean;
  // Whether stream checks also ask for the channel's language. Set while
  // preferred stream languages are: nobody else depends on that field.
  readStreamLanguages?: boolean;
  // Supplies the integrity bundle each request should carry. The transport
  // attaches it itself rather than letting the fetcher pick one up from a global,
  // so the token a rejection reports is provably the token that was sent: the
  // fetcher selects its own only after awaiting cookie reads, during which a
  // concurrent capture can swap it. Absent in runtimes that never carry integrity
  // at all (non-web client ids).
  currentIntegrity?: () => TwitchIntegrity | undefined;
  // Factory for the Hermes channel-points WebSocket. The extension injects
  // its socket host's; the CLI injects a Node socket.
  // Without it there is no push controller: claims poll, watch streaks read as
  // unavailable and no stream-down push arrives.
  webSocketFactory?: WebSocketFactory;
  // The CLI pins the push connection to one credential revision and opts into
  // longer recovery probes while that connection is unavailable.
  channelPointsPush?: {
    revision: symbol;
    getAuthToken: () => Promise<string | undefined>;
    extendedReconnectBackoff?: boolean;
  };
  // Factory for the IRC chat presence socket alone, for hosts that use
  // separate factories for IRC and Hermes. Defaults to webSocketFactory.
  chatWebSocketFactory?: WebSocketFactory;
  // Reads the Twitch OAuth token: the auth-token cookie in the extension, the
  // stored credential on the CLI. Injected so core stays browser-free
  // and never logs the value.
  getAuthToken?: () => Promise<string | undefined>;
  // CLI-only seed games for partial discovery when Twitch hides the campaign
  // dashboard. The extension's normal dashboard path leaves this undefined.
  liveDiscoveryGames?: readonly { id: string; name: string }[];
}

export const TWITCH_DASHBOARD_QUERY = {
  operationName: "ViewerDropsDashboard",
  sha256Hash: "c16bb890cc8ce7647a96ee69cd313d423a378a3dedadf630a1017cde18975feb",
  variables: { fetchRewardCampaigns: false },
  inlineQuery: `query ViewerDropsDashboard($fetchRewardCampaigns: Boolean!) {
    currentUser {
      id
      login
      inventory {
        dropCampaigns @include(if: $fetchRewardCampaigns) { id status self { isAccountConnected } }
      }
      dropCampaigns { id status self { isAccountConnected } }
    }
  }`,
} as const;

const TWITCH_QUERIES = {
  dashboard: TWITCH_DASHBOARD_QUERY,
  campaignDetailsHash: "039277bf98f3130929262cc7c6efd9c141ca3749cb6dca442fc8ead9a53f77c1",
  gameDirectoryHash: "86bcceb4e8b1a51256ff8eed8bd8aae4acacf80d737efe904f84f3aeadf8cafd",
  streamInfoHash: "198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d",
  currentDropHash: "4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b",
  availableDropsHash: "782dad0f032942260171d2d80a654f88bdd0c5a9dddc392e9bc92218a0f42d20",
  channelPointsHash: "374314de591e69925fce3ddc2bcf085796f56ebb8cad67a0daa3165c03adc345",
  claimCommunityPointsHash: "46aaeebe02c99afdf4fc97c7c0cba964124bf6b0af229395f1f6d1feed05b3d0",
  joinRaidHash: "c6a332a86d1087fbbb1a8623aa01bd1313d2386e7c63be60fdb2d1901f01a4ae",
  claimHash: "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930",
};

// Persisted query hashes for stream info rotate and eventually return
// PersistedQueryNotFound. The viewer-count check sends this inline query instead
// so it keeps working without depending on a server-side registered hash.
const streamInfoQuery = (language: string) => `query StreamInfo($channel: String!) {
  user(login: $channel) {
    id
    displayName
    profileImageURL(width: 70)
${language}    stream { id type viewersCount game { id name } }
  }
}`;
const STREAM_INFO_QUERY = streamInfoQuery("");
const STREAM_INFO_LANGUAGE_QUERY = streamInfoQuery("    broadcastSettings { language }\n");

// Inline query for the signed-in account's live followed channels. Sent inline
// because the web client resolves the follow directory from its sidebar cache,
// so there is no persisted hash of ours to piggyback on; field/arg names were
// validated against the live schema, so a "Cannot query field" here means the
// schema drifted rather than a typo.
const FOLLOWED_LIVE_QUERY = `query FollowedLiveChannels($limit: Int!) {
  currentUser {
    id
    followedLiveUsers(first: $limit) {
      edges { node { id login } }
    }
  }
}`;

// Inline query for the category picker's live search. Sent inline (no persisted
// hash) so it keeps working without a server-registered hash. Field/arg names
// match the directory's category search; verify in twitch.tv DevTools if it drifts.
const SEARCH_CATEGORIES_QUERY = `query SearchCategories($query: String!) {
  searchCategories(query: $query, first: 15) {
    edges { node { id displayName boxArtURL } }
  }
}`;

const TWITCH_CAMPAIGN_FIELDS = `{
  id
  name
  imageURL
  startAt
  endAt
  status
  accountLinkURL
  detailsURL
  self { isAccountConnected }
  game { id name displayName slug boxArtURL }
  allow { isEnabled channels { id name } }
  timeBasedDrops {
    id
    name
    startAt
    endAt
    requiredMinutesWatched
    requiredSubs
    preconditionDrops { id }
    benefitEdges { benefit { id name imageAssetURL distributionType } }
    self { currentMinutesWatched isClaimed dropInstanceID }
  }
}`;

const TWITCH_AVAILABLE_CAMPAIGN_FIELDS = `{
  id
  name
  imageURL
  startAt
  endAt
  status
  accountLinkURL
  detailsURL
  game { id name displayName slug boxArtURL }
  allow { isEnabled channels { id name } }
  timeBasedDrops {
    id
    name
    startAt
    endAt
    requiredMinutesWatched
    requiredSubs
    preconditionDrops { id }
    benefitEdges { benefit { id name imageAssetURL distributionType } }
  }
}`;

const TWITCH_INLINE_QUERIES: Partial<Record<string, string>> = {
  ViewerDropsDashboard: TWITCH_DASHBOARD_QUERY.inlineQuery,
  DropCampaignDetails: `query DropCampaignDetails($channelLogin: String!, $dropID: ID!) {
    currentUser { id login }
    user(login: $channelLogin) {
      dropCampaign(id: $dropID) ${TWITCH_CAMPAIGN_FIELDS}
    }
  }`,
  DirectoryPage_Game: `query DirectoryPage_Game($slug: String!, $options: StreamSearchOptions, $sortTypeIsRecency: Boolean, $limit: Int) {
    game(name: $slug) {
      streams(options: $options, first: $limit, sortTypeIsRecency: $sortTypeIsRecency) {
        edges {
          node {
            id
            title
            viewersCount
            broadcaster { id login displayName profileImageURL }
          }
        }
      }
    }
  }`,
  DropCurrentSessionContext: `query DropCurrentSessionContext($channelID: ID!, $channelLogin: String!) {
    currentUser {
      dropCurrentSession(channelID: $channelID, channelLogin: $channelLogin) {
        dropID
        currentMinutesWatched
      }
    }
  }`,
  // Live-channel discovery parses whole campaigns from this response, so the
  // inline fallback must carry them too. No per-user `self`: inventory
  // reconciliation supplies claim state, and the query also runs anonymously.
  DropsHighlightService_AvailableDrops: `query DropsHighlightService_AvailableDrops($channelID: ID!) {
    channel(id: $channelID) {
      id
      viewerDropCampaigns ${TWITCH_AVAILABLE_CAMPAIGN_FIELDS}
    }
  }`,
  ChannelPointsContext: `query ChannelPointsContext($channelLogin: String!) {
    community {
      channel(login: $channelLogin) {
        id
        self { communityPoints { availableClaim { id } } }
      }
    }
  }`,
  ClaimCommunityPoints: `mutation ClaimCommunityPoints($input: ClaimCommunityPointsInput!) {
    claimCommunityPoints(input: $input) { status }
  }`,
};

// Where Twitch offers "Connect" for a campaign without its own link URL.
const TWITCH_DROPS_CAMPAIGNS_URL = "https://www.twitch.tv/drops/campaigns";

interface TwitchClaimDropRewardsPayload {
  status?: string | null;
  dropType?: { id?: string | null } | null;
}

// Twitch answers a claim for a campaign whose game account is not linked with
// status ELIGIBLE_FOR_ALL, but grants nothing: the dropType comes back with an
// empty id. A granted claim, and a replay of one, carries the drop's id. The
// status alone cannot tell them apart (#964). isUserAccountConnected is not
// used: Twitch may report false for drops that need no game link, which still
// grant. A payload without a dropType is taken at its status.
export function twitchClaimGrantedNothing(
  payload: TwitchClaimDropRewardsPayload | null | undefined,
): boolean {
  const dropType = payload?.dropType;
  return dropType !== undefined && dropType !== null && !dropType.id;
}

interface TwitchGqlResponse<T> {
  data?: T;
  errors?: Array<{ message?: string; path?: unknown }>;
  // Twitch reports auth/integrity failures as a top-level `{ error, message }`
  // pair rather than the standard `errors[]` envelope (see TwitchDropsMiner
  // twitch.py:1352). Surface it instead of treating the response as usable.
  error?: string;
  message?: string;
}

// The single definition of "Twitch rejected this for Client-Integrity, and a
// fresh token could fix it" — shared by the adapter's safe reads, both claim
// mutations, and the tabless watcher, so the rule cannot drift between them.
// Authentication rejection is excluded first: an invalid session fails the same
// request, but no integrity token can repair it. Anonymous requests are excluded
// because they carry no token and must never open a page context.
function isIntegrityRejection(error: unknown, credentials?: RequestCredentials): boolean {
  if (credentials === "omit") return false;
  if (authHealthFromError(error)) return false;
  return error instanceof Error && /integrity/i.test(error.message);
}

type TwitchGqlFailureKind = "network" | "credentials" | "platform";

// Runs `work` over groups of `size` items, `workers` groups at a time. The
// first failure stops new groups and is thrown once the started ones are done.
async function inGroups<T>(
  items: readonly T[],
  size: number,
  workers: number,
  work: (group: readonly T[]) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const runs = await Promise.allSettled(
    Array.from({ length: Math.min(workers, Math.ceil(items.length / size)) }, async () => {
      while (!failed && next < items.length) {
        const group = items.slice(next, (next += size));
        try {
          await work(group);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  for (const run of runs) if (run.status === "rejected") throw run.reason;
}

class TwitchGqlFailure extends Error {
  // The integrity token this request actually carried, when it carried one.
  // A forced refresh compares against it so it can tell "the token I sent is
  // still the current one, mint a replacement" from "someone already replaced
  // it, just retry".
  sentIntegrityToken?: string;
  // What Twitch did answer beside its errors, for a caller that can use a part.
  answer?: TwitchGqlResponse<unknown>;

  constructor(
    readonly kind: TwitchGqlFailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TwitchGqlFailure";
  }
}

// Whether Twitch turned the request itself away: for the sign-in, for integrity
// or for too many requests. Asking again soon would only be refused again.
function refusesRequest(error: unknown): boolean {
  if (authHealthFromError(error) || isIntegrityRejection(error)) return true;
  if (error instanceof TwitchGqlFailure && error.kind === "credentials") return true;
  const status =
    error instanceof TwitchGqlFailure
      ? error.status
      : isSafeFetchError(error)
        ? error.failure.status
        : undefined;
  return status === 401 || status === 403 || status === 429;
}

// Whether a request came back without an answer: too many requests, a server
// error or no connection. Not a sign-in or integrity rejection, and not an error
// Twitch answered with: those are answers.
function leftUnanswered(error: unknown): boolean {
  if (!(error instanceof TwitchGqlFailure) || isIntegrityRejection(error)) return false;
  const { kind, status } = error;
  return status === undefined ? kind === "network" : status === 429 || status >= 500;
}

// Whether Twitch answered but turned the query itself down, or answered with
// something else than a result. Another query can still work.
function refusesQuery(error: unknown): boolean {
  if (!(error instanceof TwitchGqlFailure) || isIntegrityRejection(error)) return false;
  return error.status === 400 || (error.kind === "platform" && (error.status ?? 200) < 400);
}

// The token a failed request carried, when the failure knows. Undefined means
// unknown, which makes a forced refresh mint unconditionally.
function sentIntegrityToken(error: unknown): string | undefined {
  return error instanceof TwitchGqlFailure ? error.sentIntegrityToken : undefined;
}

async function refreshIntegrityForRetry(
  ensureIntegrity: (request?: TwitchIntegrityRequest) => Promise<boolean>,
  rejectedToken: string | undefined,
  signal?: AbortSignal,
): Promise<{ refreshed: boolean; integrity: TwitchIntegrity | undefined }> {
  let integrity: TwitchIntegrity | undefined;
  const refreshed = await ensureIntegrity({
    forceRefresh: true,
    reason: "rejection_recovery",
    rejectedToken,
    onIntegrityCaptured: (value) => {
      integrity = value;
    },
    signal,
  });
  return { refreshed, integrity };
}

// Runs a safe authenticated read and, when Twitch rejects it for integrity,
// forces one token refresh and replays it once with the token that refresh
// captured. Mutations never come through here: a replay after a partial send
// would repeat them, so claims recover explicitly.
async function readWithIntegrityRetry<T>(
  send: (integrity?: TwitchIntegrity) => Promise<T>,
  options: {
    ensureIntegrity: (request?: TwitchIntegrityRequest) => Promise<boolean>;
    credentials?: RequestCredentials;
    signal?: AbortSignal;
    onRetry(): void;
  },
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!isIntegrityRejection(error, options.credentials)) throw error;
    options.onRetry();
    // Taken from the failure, which carries the token the request actually
    // sent. Re-reading it here would race a concurrent capture and could
    // report a token this request never used.
    const retry = await refreshIntegrityForRetry(
      options.ensureIntegrity,
      sentIntegrityToken(error),
      options.signal,
    );
    if (!retry.refreshed) throw error;
    return send(retry.integrity);
  }
}

function isCredentialRejection(message: string | undefined): boolean {
  return (
    message != null
    && /unauthenticated|unauthorized|(?:the )?oauth token (?:(?:is|was) )?invalid|invalid oauth token|token (?:has )?expired/i.test(
      message,
    )
  );
}

interface TwitchDashboardData {
  currentUser?: {
    id?: string;
    login?: string;
    inventory?: {
      dropCampaigns?: Array<{
        id?: string;
        status?: string;
        self?: { isAccountConnected?: boolean };
      }>;
    };
    dropCampaigns?: Array<{
      id?: string;
      status?: string;
      self?: { isAccountConnected?: boolean };
    }>;
  };
}

interface TwitchCampaignDetailsData {
  currentUser?: { id?: string; login?: string };
  user?: { dropCampaign?: unknown };
  dropCampaign?: unknown;
}

interface TwitchSearchCategoriesData {
  searchCategories?: {
    edges?: Array<{ node?: { id?: string; displayName?: string; boxArtURL?: string } }>;
  };
}

interface TwitchDirectoryData {
  game?: {
    streams?: {
      edges?: Array<{
        node?: {
          id?: string;
          title?: string;
          viewersCount?: number;
          broadcaster?: {
            id?: string;
            login?: string;
            displayName?: string;
            profileImageURL?: string;
          };
        };
      }>;
    };
  };
}

interface TwitchStreamInfoData {
  user?: TwitchStreamUser | null;
}

type StreamUser = NonNullable<TwitchStreamInfoData["user"]>;

const STREAM_OBSERVATION_LIMIT = 8192;

class StreamObservations {
  private readonly entries = new Map<string, { user: StreamUser; at: number; ttl: number }>();
  private readonly missing = new Map<string, number>();
  generation = 0;

  invalidate(channelId: string): void {
    this.generation++;
    for (const [login, entry] of this.entries)
      if (entry.user.id === channelId) this.entries.delete(login);
  }

  get(candidate: ChannelCandidate): StreamUser | undefined {
    if (!candidate.isAclMatch || candidate.broadcastId || candidate.live !== undefined) return;
    const login = candidate.username.toLowerCase();
    const missingAt = this.missing.get(login);
    if (missingAt !== undefined && !candidate.channelId && Date.now() - missingAt < 150_000)
      return { stream: null };
    const entry = this.entries.get(login);
    if (!entry || (candidate.channelId && entry.user.id !== candidate.channelId)) return;
    const age = Date.now() - entry.at;
    if (age >= 0 && age < entry.ttl) return entry.user;
  }

  remember(candidate: ChannelCandidate, user: StreamUser, generation: number, at: number): void {
    if (
      !candidate.isAclMatch
      || !user.id
      || generation !== this.generation
      || (user.stream !== null && !user.stream?.id)
    )
      return;
    const login = candidate.username.toLowerCase();
    const previous = this.entries.get(login);
    if (previous && previous.at > at) return;
    // Phase the first offline reads across three minute-spaced scans. Reapplying
    // the short lifetimes on every refresh would synchronize the groups again.
    const continuingOffline = previous?.user.id === user.id && previous.user.stream === null;
    const ttl = user.stream
      ? 30_000
      : continuingOffline
        ? 150_000
        : 30_000 + freshnessSpread(user.id, 3) * 60_000;
    this.entries.delete(login);
    if (this.entries.size >= STREAM_OBSERVATION_LIMIT)
      this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(login, { user, at, ttl });
    this.missing.delete(login);
  }

  // A login that does not exist, kept only for the refresh that read it, however
  // long that takes: the next one forgets it, so a login that comes back is
  // noticed. Kept apart, so what was last read about the channel stays.
  rememberMissing(candidate: ChannelCandidate, at: number): void {
    if (candidate.isAclMatch) this.missing.set(candidate.username.toLowerCase(), at);
  }

  forgetMissing(): void {
    this.missing.clear();
  }
}

interface TwitchChannelPointsData {
  currentUser?: { id?: string } | null;
  community?: {
    channel?: {
      id?: string;
      self?: {
        communityPoints?: {
          balance?: unknown;
          availableClaim?: { id?: string };
        };
      };
    };
  };
}

interface TwitchCurrentDropData {
  currentUser?: {
    dropCurrentSession?: {
      dropID?: string;
      currentMinutesWatched?: number;
    } | null;
  };
}

interface TwitchAvailableDropsData {
  channel?: {
    id?: string;
    viewerDropCampaigns?: Array<Parameters<typeof parseTwitchCampaigns>[0][number] | null> | null;
  } | null;
}

interface CachedAvailableCampaigns {
  broadcastId: string;
  campaignIds: Set<string>;
  fetchedAt: number;
}

interface ProgressConfirmedAvailability {
  channelId: string;
  campaignId: string;
  expiresAt: number;
}

type TwitchAvailabilityCandidate = {
  channelId: string;
  channelLogin: string;
  broadcastId: string;
};

type StreamAnswer = NonNullable<TwitchStreamInfoData["user"]>;

interface TwitchKnownChannelProbe {
  rateLimited: boolean;
  attemptedAvailability: Set<string>;
  // Whether the answers rank channels, which the language takes part in.
  ranksChannels?: true;
}

// Whether Twitch left a channel's entry unanswered. A null user with no error is
// an answer: the login does not exist.
function failedStreamEntry(entry: TwitchGqlResponse<TwitchStreamInfoData> | null): boolean {
  return entry?.data?.user === undefined || Boolean(entry.errors?.length || entry.error);
}

// Stream batches in a row Twitch may leave unanswered before a refresh stops
// sending them.
const STREAM_INFO_UNANSWERED_LIMIT = 2;
// Channels left unanswered in a batch that one refresh asks about alone: for all
// campaigns together, and for one campaign or the Watchlist.
const ALONE_PER_REFRESH = 10;
const ALONE_PER_LIST = 4;
// As long as StreamObservations holds a live channel: within one refresh.
const ALONE_REUSE_MS = 30_000;
// How long the last answer about a channel stands in for one Twitch refused.
// Streams run for hours, so few end within it, and picking one that did costs a
// few checks, as when a channel goes offline just after it was picked.
const LAST_ANSWER_MAX_AGE_MS = 10 * 60_000;
// How long the watcher may go on with a broadcast last seen live while Twitch
// leaves its own stream check unanswered. Most broadcasts outlast it, and a
// channel that stopped earning is left by the no-progress limit long before.
const KNOWN_BROADCAST_MAX_AGE_MS = 2 * 60 * 60_000;

// The last answer about each channel's stream, a directory's included. Only read
// while Twitch refuses to answer: StreamObservations is what saves requests.
class LastStreams {
  private readonly known = new Map<string, { user: StreamAnswer; at: number; namedAt: number }>();

  saw(username: string, user: StreamAnswer | null): void {
    const login = username.toLowerCase();
    const at = Date.now();
    const last = this.known.get(login);
    let entry = { user: user ?? { stream: null }, at, namedAt: at };
    // A channel page says that a stream is live but not which one. It stays the
    // one last named, and that is not known any better than before.
    if (last && user?.stream && !user.stream.id)
      entry = {
        user: { ...last.user, ...user, stream: { ...last.user.stream, ...user.stream } },
        at,
        namedAt: last.namedAt,
      };
    this.known.delete(login);
    if (this.known.size >= 8192) this.known.delete(this.known.keys().next().value!);
    this.known.set(login, entry);
  }

  // Names the broadcast only while the answer that named it is recent enough.
  get(username: string, maxAgeMs: number): StreamAnswer | undefined {
    const known = this.known.get(username.toLowerCase());
    if (!known || Date.now() - known.at >= maxAgeMs) return;
    const { user, namedAt } = known;
    if (!user.stream || Date.now() - namedAt < KNOWN_BROADCAST_MAX_AGE_MS) return user;
    return { ...user, stream: { ...user.stream, id: undefined } };
  }

  forget(channelId: string): void {
    for (const [login, { user }] of this.known) if (user.id === channelId) this.known.delete(login);
  }
}

// How Twitch has answered one refresh's stream checks, optional probes aside.
class StreamBatchHealth {
  // Twitch turned the batches away: send no more of them this refresh.
  refused = false;
  // The same for a check of one channel, and for the channel pages.
  singlesRefused = false;
  pagesRefused = false;
  private unansweredInARow = 0;
  private alone = 0;

  answered(): void {
    this.unansweredInARow = 0;
  }

  // Returns whether this is what stopped the batches.
  unanswered(status: number | undefined): boolean {
    this.unansweredInARow += 1;
    if (this.refused) return false;
    this.refused = status === 429 || this.unansweredInARow >= STREAM_INFO_UNANSWERED_LIMIT;
    return this.refused;
  }

  // The Watchlist comes last, so it has its own share: ALONE_PER_LIST.
  takeAlone(watchlist: boolean): boolean {
    if (this.pagesRefused) return false;
    if (!watchlist) this.alone += 1;
    return this.alone <= ALONE_PER_REFRESH || watchlist;
  }
}

interface TwitchFollowedLiveData {
  currentUser?: {
    id?: string;
    followedLiveUsers?: {
      edges?: Array<{ node?: { id?: string; login?: string } }>;
    } | null;
  } | null;
}

interface CachedCampaignDetails {
  campaign: unknown;
  // The dashboard's status for this campaign when the details were read. The
  // dashboard is refetched every tick and is authoritative for status, so a
  // campaign that has flipped (UPCOMING -> ACTIVE, #400) is refetched at once
  // rather than waiting out its reuse window with a stale status. Undefined
  // when no dashboard answered — see freshCampaignDetails.
  dashboardStatus?: string;
  // When this entry stops being reusable in place of a request. Lapsing only
  // costs the campaign a refetch — it must never drop the entry, or #274's
  // outage retention (expiresAt, far later) would be silently reduced to it.
  freshUntil: number;
  expiresAt: number;
}

interface CachedDashboardCampaigns {
  campaignIds: string[];
  expiresAt: number;
}

// Twitch's own slug shape, for when a configured game's slug cannot be looked
// up: "Tom Clancy's Rainbow Six Siege" -> "tom-clancys-rainbow-six-siege".
export function twitchSlugFromName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function reconcileInventoryCampaignStatuses(
  campaigns: DropCampaign[],
  activeDashboardIds: ReadonlySet<string>,
  dashboardResponded: boolean,
): DropCampaign[] {
  return campaigns.map((campaign) =>
    dashboardResponded
    && !activeDashboardIds.has(campaign.id)
    && !campaignHasClaimableReward(campaign)
      ? withCampaignStatus(campaign, "expired")
      : campaign,
  );
}

export type ChannelAvailabilityLookup =
  | { status: "hit"; campaignIds: ReadonlySet<string> }
  | { status: "broadcast_changed" }
  | { status: "expired" }
  | { status: "miss" };

// An opaque snapshot of "which identity was current when this availability
// request started." Captured before the request begins and replayed at write
// time, so a request that outlives an identity switch can be told apart from
// one that started under the identity still current when it finishes. userId
// alone cannot do this: switching A -> B -> A leaves userId matching again
// even though every cache entry from the A -> B window must stay discarded,
// which is what generation is for.
export interface TwitchAvailabilityRequestIdentity {
  userId: string | undefined;
  generation: number;
}

// Keep each id in a stable slot across discovery passes.
function freshnessSpread(id: string, slots: number): number {
  // FNV-1a. A plain rolling sum reduced modulo a decimal constant collapses
  // here: campaign ids share long prefixes and differ only in their last
  // characters, which such a hash barely moves, so nearly every campaign lands
  // in the same slot and the spread does nothing.
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % slots;
}

export class TwitchDiscoveryState {
  streams = new StreamObservations();
  readonly directoryReads = new GroupedReads();
  readonly streamReads = new GroupedReads();
  // Checks the account of every answer itself, so an account switch needs no
  // reset here.
  readonly claimHistory = new TwitchClaimHistory();
  private readonly campaignDetailsByDropId = new Map<string, CachedCampaignDetails>();
  private readonly accountLinkingDiagnosticFingerprints = new Map<string, string>();
  private readonly subscriptionEvidenceFingerprints = new Map<string, string>();
  readonly lastStreams = new LastStreams();
  private readonly availableCampaignsByChannel = new Map<string, CachedAvailableCampaigns>();
  private readonly progressConfirmedAvailabilityByPair = new Map<
    string,
    ProgressConfirmedAvailability
  >();
  private authenticatedUserId?: string;
  // Starts at 0 so a request captured before any identity is known (userId
  // undefined) still matches the initial state — see availabilityRequestIdentity.
  private availabilityGeneration = 0;
  private retainedDashboard?: CachedDashboardCampaigns;
  // The extension reconstructs TwitchAdapter fresh every tick, so this lives
  // here (state injected from outside the adapter) rather than on the adapter
  // itself. Exposed as a bare field rather than behind pass-through methods,
  // unlike the other caches on this class: it is already a small, fully
  // self-contained value object. Not readonly only so setAuthenticatedUser can
  // swap it wholesale — see there for why replacing beats clearing in place.
  followedChannels = new FollowedChannelsCache("twitch", "Twitch");
  readonly languageLookup = new LanguageLookupState<TwitchStreamLanguagesData>("twitch", "Twitch");
  // Reward campaigns (#904): replaced whole on an account switch, like the
  // follow list, so a read in flight for the old account cannot write into it.
  rewardCampaigns = new TwitchRewardCampaignCache();
  // When the Hermes playback topic last said each channel's stream ended
  // (#759). Lives here because the push outlives the per-tick adapter.
  private readonly streamDownAt = new Map<string, number>();
  // When Twitch last answered a claim for each campaign as "account not
  // connected" (#964). Lives here for the same reason as streamDownAt.
  private readonly unlinkedClaimRefusedAt = new Map<string, number>();

  recordUnlinkedClaimRefusal(campaignId: string, now = Date.now()): void {
    this.unlinkedClaimRefusedAt.set(campaignId, now);
  }

  // Whether a recent claim for this campaign was refused because its game
  // account is not linked. Expires so a newly linked account claims again.
  unlinkedClaimRefusedRecently(campaignId: string, now = Date.now()): boolean {
    const at = this.unlinkedClaimRefusedAt.get(campaignId);
    if (at === undefined) return false;
    if (now - at < UNLINKED_CLAIM_RETRY_MS) return true;
    this.unlinkedClaimRefusedAt.delete(campaignId);
    return false;
  }

  // Keeps what Twitch answered about a channel's stream, null for a login that
  // does not exist. `generation` is that of `streams` before the request: a
  // stream that started or ended meanwhile makes the answer an old one.
  rememberStream(username: string, user: StreamAnswer | null, generation: number): void {
    if (generation === this.streams.generation) this.lastStreams.saw(username, user);
  }

  recordPlaybackNotice(notice: PlaybackNotice, now = Date.now()): void {
    this.streams.invalidate(notice.channelId);
    this.lastStreams.forget(notice.channelId);
    if (notice.type === "stream-down") this.streamDownAt.set(notice.channelId, now);
    else this.streamDownAt.delete(notice.channelId);
  }

  // Whether a recent stream-down push, not cancelled by a stream-up, says
  // this channel's stream ended.
  streamDownReported(channelId: string, now = Date.now()): boolean {
    const at = this.streamDownAt.get(channelId);
    if (at === undefined) return false;
    if (now - at <= STREAM_DOWN_HINT_TTL_MS) return true;
    this.streamDownAt.delete(channelId);
    return false;
  }

  // Returns whether this call cleared caches for an identity switch, so the
  // caller can log it. A boolean rather than an invalidated-entry count: a
  // count of 0 would be ambiguous between "nothing to invalidate" and "no
  // switch happened at all", where a boolean only ever means the latter.
  setAuthenticatedUser(userId: string): boolean {
    const previousUserId = this.authenticatedUserId;
    const identityChanged = Boolean(previousUserId && previousUserId !== userId);
    if (identityChanged) {
      this.retainedDashboard = undefined;
      this.campaignDetailsByDropId.clear();
      // Follows are per-account, so the previous user's list must not survive
      // the switch. Replaced rather than cleared in place because a refresh may
      // already be in flight for the old account: clearing would let that
      // pending fetch write the old user's logins back into the live cache
      // moments later. The orphaned instance still settles, but into an object
      // nothing reads any more.
      this.followedChannels = new FollowedChannelsCache("twitch", "Twitch");
      this.rewardCampaigns = new TwitchRewardCampaignCache();
    }
    // Bumped on any identity value change, including the initial transition
    // from no known identity to a known user — unlike identityChanged above,
    // which only reports a true switch (for the diagnostic below). An
    // in-flight availability request captured the prior generation and must
    // never write into the cache once this moves past it, so a stale request
    // that would otherwise never have "changed" the identity (going from
    // unknown to known) still gets invalidated.
    if (previousUserId !== userId) {
      // Goes on counting the pushes: LastStreams outlives the switch, and must not
      // take an answer that one overtook (see rememberStream).
      const { generation } = this.streams;
      this.streams = new StreamObservations();
      this.streams.generation = generation;
      this.availabilityGeneration += 1;
      this.availableCampaignsByChannel.clear();
      this.progressConfirmedAvailabilityByPair.clear();
      this.accountLinkingDiagnosticFingerprints.clear();
      this.subscriptionEvidenceFingerprints.clear();
      this.unlinkedClaimRefusedAt.clear();
    }
    this.authenticatedUserId = userId;
    return identityChanged;
  }

  currentUserId(): string | undefined {
    return this.authenticatedUserId;
  }

  // Snapshot to capture before starting an asynchronous availability request
  // and replay at write time via rememberChannelAvailability, so a request
  // that outlives an identity switch cannot repopulate the shared cache.
  availabilityRequestIdentity(): TwitchAvailabilityRequestIdentity {
    return { userId: this.authenticatedUserId, generation: this.availabilityGeneration };
  }

  rememberDashboardCampaignIds(
    campaignIds: string[],
    inventoryCampaignIds: readonly string[],
  ): void {
    this.retainedDashboard = {
      campaignIds,
      expiresAt: Date.now() + DISCOVERY_RETENTION_TTL_MS,
    };
    // Inventory-only campaigns can also produce linking diagnostics. Keep their
    // fingerprints while they remain present, even if the dashboard omits them.
    const activeIds = new Set([...campaignIds, ...inventoryCampaignIds]);
    for (const fingerprints of [
      this.accountLinkingDiagnosticFingerprints,
      this.subscriptionEvidenceFingerprints,
    ]) {
      for (const campaignId of fingerprints.keys()) {
        if (!activeIds.has(campaignId)) fingerprints.delete(campaignId);
      }
    }
  }

  // Subscription reward evidence is logged when a campaign's first changes, so
  // a credited subscription shows up in diagnostics without repeating every tick.
  shouldReportSubscriptionEvidence(
    campaignId: string,
    fingerprint: string,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    )
      return false;
    if (this.subscriptionEvidenceFingerprints.get(campaignId) === fingerprint) return false;
    this.subscriptionEvidenceFingerprints.set(campaignId, fingerprint);
    return true;
  }

  shouldReportAccountLinking(
    campaignId: string,
    fingerprint: string,
    relevant: boolean,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    )
      return false;
    const previous = this.accountLinkingDiagnosticFingerprints.get(campaignId);
    if (relevant) {
      this.accountLinkingDiagnosticFingerprints.set(campaignId, fingerprint);
      return previous !== fingerprint;
    }
    // Report a resolved disagreement once, then allow a future recurrence to
    // have its own first occurrence. Keep state only for relevant campaigns.
    this.accountLinkingDiagnosticFingerprints.delete(campaignId);
    return previous !== undefined && previous !== fingerprint;
  }

  retainedDashboardCampaignIds(): string[] {
    if (!this.retainedDashboard) return [];
    if (this.retainedDashboard.expiresAt <= Date.now()) {
      this.retainedDashboard = undefined;
      return [];
    }
    return this.retainedDashboard.campaignIds;
  }

  rememberCampaignDetails(
    dropID: string,
    campaign: unknown,
    dashboardStatus: string | undefined,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    ) {
      return false;
    }
    const now = Date.now();
    // A tick with no dashboard answer knows nothing about status; it must not
    // erase what the last answering tick recorded, or the flip check below
    // would go blind for a whole reuse window afterwards.
    const status = dashboardStatus ?? this.campaignDetailsByDropId.get(dropID)?.dashboardStatus;
    let inspected = 0;
    for (const [cachedDropID, cached] of this.campaignDetailsByDropId) {
      if (inspected >= DISCOVERY_DETAIL_PRUNE_LIMIT) break;
      inspected += 1;
      if (cached.expiresAt <= now) this.campaignDetailsByDropId.delete(cachedDropID);
    }
    this.campaignDetailsByDropId.set(dropID, {
      campaign,
      dashboardStatus: status,
      freshUntil:
        now
        + CAMPAIGN_DETAILS_FRESH_TTL_MS
        + freshnessSpread(dropID, CAMPAIGN_DETAILS_FRESH_SPREAD_MS),
      expiresAt: now + DISCOVERY_RETENTION_TTL_MS,
    });
    return true;
  }

  forgetCampaignDetails(
    dropID: string,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    ) {
      return false;
    }
    return this.campaignDetailsByDropId.delete(dropID);
  }

  // Drops the entry's reuse window without dropping the entry: the next
  // discovery refetches this campaign, while the payload stays available as
  // outage retention until its normal expiry. Used when something outside
  // discovery changed what a detail read would return — a claim, today.
  expireCampaignDetailsFreshness(dropID: string): void {
    const cached = this.campaignDetailsByDropId.get(dropID);
    if (cached) cached.freshUntil = 0;
  }

  // The reuse path: details good enough to serve *instead of* a request, as
  // opposed to retainedCampaignDetails below, which serves them only once a
  // request has already failed. Deliberately does not delete on a lapsed
  // freshness — only true expiry evicts.
  // dashboardStatus is this tick's authoritative status for the campaign, or
  // undefined when no dashboard answered — in which case there is nothing to
  // compare against and reuse rides on the deadlines alone.
  freshCampaignDetails(dropID: string, dashboardStatus?: string): unknown {
    const cached = this.campaignDetailsByDropId.get(dropID);
    if (!cached) return undefined;
    const now = Date.now();
    if (cached.expiresAt <= now) {
      this.campaignDetailsByDropId.delete(dropID);
      return undefined;
    }
    if (cached.freshUntil <= now) return undefined;
    if (
      dashboardStatus !== undefined
      && cached.dashboardStatus !== undefined
      && cached.dashboardStatus !== dashboardStatus
    ) {
      return undefined;
    }
    return cached.campaign;
  }

  retainedCampaignDetails(dropID: string): unknown {
    const cached = this.campaignDetailsByDropId.get(dropID);
    if (!cached) return undefined;
    if (cached.expiresAt <= Date.now()) {
      this.campaignDetailsByDropId.delete(dropID);
      return undefined;
    }
    return cached.campaign;
  }

  // Lives here rather than on TwitchAdapter so it survives the per-tick
  // adapter reconstruction (see the class comment on followedChannels above)
  // — without that, the cache is structurally incapable of ever hitting.
  cachedChannelAvailability(
    channelId: string,
    broadcastId: string,
    campaignId: string,
  ): ChannelAvailabilityLookup {
    const cached = this.availableCampaignsByChannel.get(channelId);
    if (!cached) return { status: "miss" };
    if (cached.broadcastId !== broadcastId) {
      this.availableCampaignsByChannel.delete(channelId);
      return { status: "broadcast_changed" };
    }
    const now = Date.now();
    const isPositive = cached.campaignIds.has(campaignId);
    const ttl = isPositive
      ? POSITIVE_CHANNEL_CAMPAIGN_CACHE_TTL_MS
      : NEGATIVE_CHANNEL_CAMPAIGN_CACHE_TTL_MS;
    if (cached.fetchedAt + ttl <= now) {
      if (cached.fetchedAt + POSITIVE_CHANNEL_CAMPAIGN_CACHE_TTL_MS <= now) {
        this.availableCampaignsByChannel.delete(channelId);
      }
      return { status: "expired" };
    }
    return { status: "hit", campaignIds: cached.campaignIds };
  }

  // Returns whether the write actually happened, so the guard's verdict is
  // observable instead of silently dropping the entry. A request whose
  // captured identity no longer matches the current one (the authenticated
  // user changed, or the same user re-authenticated after an intervening
  // switch — see the generation comment on setAuthenticatedUser) must not
  // repopulate shared cache state, even though it still finishes and answers
  // its own caller.
  rememberChannelAvailability(
    channelId: string,
    broadcastId: string,
    campaignIds: ReadonlySet<string>,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    ) {
      return false;
    }
    if (
      !this.availableCampaignsByChannel.has(channelId)
      && this.availableCampaignsByChannel.size >= CHANNEL_CAMPAIGN_CACHE_MAX_ENTRIES
    ) {
      const oldest = this.availableCampaignsByChannel.keys().next().value;
      if (oldest !== undefined) this.availableCampaignsByChannel.delete(oldest);
    }
    this.availableCampaignsByChannel.set(channelId, {
      broadcastId,
      campaignIds: new Set(campaignIds),
      fetchedAt: Date.now(),
    });
    return true;
  }

  hasProgressConfirmedAvailability(channelId: string, campaignId: string): boolean {
    const key = `${channelId}:${campaignId}`;
    const confirmed = this.progressConfirmedAvailabilityByPair.get(key);
    if (!confirmed) return false;
    if (confirmed.expiresAt <= Date.now()) {
      this.progressConfirmedAvailabilityByPair.delete(key);
      return false;
    }
    return true;
  }

  rememberProgressConfirmedAvailability(
    channelId: string,
    campaignId: string,
    requestIdentity: TwitchAvailabilityRequestIdentity,
  ): boolean {
    if (
      requestIdentity.userId !== this.authenticatedUserId
      || requestIdentity.generation !== this.availabilityGeneration
    ) {
      return false;
    }
    const key = `${channelId}:${campaignId}`;
    if (
      !this.progressConfirmedAvailabilityByPair.has(key)
      && this.progressConfirmedAvailabilityByPair.size >= CHANNEL_CAMPAIGN_CACHE_MAX_ENTRIES
    ) {
      const oldest = this.progressConfirmedAvailabilityByPair.keys().next().value;
      if (oldest !== undefined) this.progressConfirmedAvailabilityByPair.delete(oldest);
    }
    this.progressConfirmedAvailabilityByPair.set(key, {
      channelId,
      campaignId,
      expiresAt: Date.now() + PROGRESS_CONFIRMED_AVAILABILITY_TTL_MS,
    });
    const cachedAvailability = this.availableCampaignsByChannel.get(channelId);
    if (cachedAvailability && !cachedAvailability.campaignIds.has(campaignId)) {
      cachedAvailability.campaignIds.add(campaignId);
      cachedAvailability.fetchedAt = Date.now();
    }
    return true;
  }
}

export type TwitchGqlTransport = <T>(
  operationName: string,
  sha256Hash: string,
  variables: Record<string, unknown>,
  query?: string,
  credentials?: RequestCredentials,
  emit?: EventEmitter,
  signal?: AbortSignal,
  // Optional one-attempt bundle pin used by integrity recovery. When absent,
  // the transport reads the current global capture as before.
  integrityOverride?: TwitchIntegrity,
) => Promise<TwitchGqlResponse<T>>;

// Reporter-neutral transport: it captures only the request transport and
// immutable client identity. Callers select the event destination per request,
// so a persistent watcher never retains an operation-scoped adapter/emitter.
export function createTwitchGqlTransport(
  fetcher: PageFetcher,
  options: TwitchAdapterOptions,
): TwitchGqlTransport {
  const clientId = options.clientId ?? TWITCH_CLIENT_ID;
  const userAgent = options.userAgent;
  return async <T>(
    operationName: string,
    sha256Hash: string,
    variables: Record<string, unknown>,
    query?: string,
    credentials?: RequestCredentials,
    emit: EventEmitter = ignoreEvent,
    signal?: AbortSignal,
    integrityOverride?: TwitchIntegrity,
  ): Promise<TwitchGqlResponse<T>> => {
    // Read once per attempt and reused for both the headers and the failure
    // stamp, so the two can never disagree.
    let sentIntegrity: TwitchIntegrity | undefined;
    const stamp = (failure: TwitchGqlFailure): TwitchGqlFailure => {
      failure.sentIntegrityToken = sentIntegrity?.integrity;
      return failure;
    };
    const buildRequest = (queryText?: string) =>
      ({
        method: "POST",
        headers: {
          "Accept": "*/*",
          "Accept-Language": "en-US",
          "Content-Type": "text/plain; charset=UTF-8",
          "Client-ID": clientId,
          // Bound at mint time. Set here rather than left to the fetcher so the
          // token stamped on a failure is the one this request sent.
          ...twitchIntegrityHeaders(sentIntegrity, userAgent),
        },
        ...(credentials ? { credentials } : {}),
        ...(signal ? { signal } : {}),
        body: JSON.stringify(
          queryText
            ? { operationName, variables, query: queryText }
            : {
                operationName,
                variables,
                extensions: {
                  persistedQuery: {
                    version: 1,
                    sha256Hash,
                  },
                },
              },
        ),
      }) satisfies RequestInit;
    const fetchOnce = async (queryText?: string): Promise<TwitchGqlResponse<T> | null> => {
      // Anonymous queries deliberately carry no identity at all.
      sentIntegrity =
        credentials === "omit" ? undefined : (integrityOverride ?? options.currentIntegrity?.());
      const request = buildRequest(queryText);
      let raw: unknown;
      try {
        raw = await fetcher.fetchJson<unknown>("https://gql.twitch.tv/gql", request, emit);
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        const message = error instanceof Error ? error.message : `${operationName} request failed`;
        const status = isSafeFetchError(error) ? error.failure.status : undefined;
        throw stamp(new TwitchGqlFailure("network", message, status));
      }
      const pageError = twitchPageFetchError(raw);
      if (pageError?.kind === "credentials") {
        throw new SafeFetchError({
          kind: "authentication_rejected",
          status: 401,
          reason: "Authenticated session rejected",
        });
      }
      if (pageError)
        throw stamp(
          new TwitchGqlFailure(
            pageError.kind,
            `${operationName}: ${pageError.message}`,
            pageError.status,
          ),
        );
      return normalizeTwitchGqlResponse<T>(raw);
    };
    let activeQuery = query;
    let response = await fetchOnce(activeQuery);
    if (!isTwitchGqlResponse<T>(response)) {
      throw stamp(
        new TwitchGqlFailure(
          "platform",
          `${operationName} ${query ? "inline query" : "persisted query"} returned an empty Twitch GQL response`,
        ),
      );
    }
    const fallbackQuery = !query ? TWITCH_INLINE_QUERIES[operationName] : undefined;
    if (fallbackQuery && hasPersistedQueryNotFound(response)) {
      diagnostic(
        emit,
        "debug",
        `GQL ${operationName} persisted query not found; retrying with the inline query`,
        "twitch",
      );
      activeQuery = fallbackQuery;
      response = await fetchOnce(activeQuery);
      if (!isTwitchGqlResponse<T>(response)) {
        throw stamp(
          new TwitchGqlFailure(
            "platform",
            `${operationName} inline query fallback returned an empty Twitch GQL response`,
          ),
        );
      }
    }
    if (response.errors?.some((error) => isTransientGqlError(error.message))) {
      diagnostic(
        emit,
        "debug",
        `GQL ${operationName} returned a transient error; retrying once`,
        "twitch",
      );
      response = await fetchOnce(activeQuery);
      if (!isTwitchGqlResponse<T>(response)) {
        throw stamp(
          new TwitchGqlFailure(
            "platform",
            `${operationName} ${activeQuery ? "inline query" : "persisted query"} returned an empty Twitch GQL response`,
          ),
        );
      }
    }
    if (response.error || (response.message && response.data === undefined)) {
      const message =
        [response.error, response.message].filter(Boolean).join(": ") || `${operationName} failed`;
      if (isCredentialRejection(message)) {
        throw new SafeFetchError({
          kind: "authentication_rejected",
          status: 401,
          reason: "Authenticated session rejected",
        });
      }
      throw stamp(new TwitchGqlFailure("platform", message));
    }
    if (response.errors?.length) {
      const message =
        response.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join("; ") || `${operationName} failed`;
      if (isCredentialRejection(message)) {
        throw new SafeFetchError({
          kind: "authentication_rejected",
          status: 401,
          reason: "Authenticated session rejected",
        });
      }
      const failure = stamp(new TwitchGqlFailure("platform", message));
      failure.answer = response;
      throw failure;
    }
    return response;
  };
}

// A live channel as a watch event names it. Undefined while the channel is
// offline, or when the answer left its ids out.
function liveChannelFromCheck({
  live,
  candidate,
}: ChannelCheck): WatchStreakLiveChannel | undefined {
  const { channelId, broadcastId, username, displayName, categoryId, categoryName } = candidate;
  if (!live || !channelId || !broadcastId) return undefined;
  return {
    channelId,
    login: username.toLowerCase(),
    ...(displayName ? { displayName } : {}),
    stream: {
      broadcastId,
      ...(categoryId ? { gameId: categoryId } : {}),
      ...(categoryName ? { gameName: categoryName } : {}),
    },
  };
}

export class TwitchAdapter implements PlatformAdapter {
  platform = "twitch" as const;
  readonly candidateLookupConcurrency = 3 as const;
  readonly knownChannelLimit = FOLLOWED_CHANNELS_LIMIT;
  readonly compatibility?: ResolvedCompatibility["twitch"];
  readonly channelPointsPushRevision?: symbol;
  readonly createChannelPointsPushController?: () => ChannelPointsPushController;
  readonly createChatPresenceClient?: () => ChatPresenceClient;

  async checkAuthHealth(signal?: AbortSignal): Promise<PlatformAuthHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const response = await this.gqlWithIntegrityRetry<{
        currentUser?: { id?: string; login?: string } | null;
      }>("CurrentUser", "", {}, CURRENT_USER_QUERY, undefined, this.emit, signal);
      if (response.data?.currentUser) {
        const { id: accountId, login } = response.data.currentUser;
        return {
          status: "healthy",
          checkedAt,
          message: { key: "authHealthy" },
          ...(typeof accountId === "string" && /^\d{1,20}$/.test(accountId) ? { accountId } : {}),
          ...(isAuthIdentityValue(login) ? { login } : {}),
        };
      }
      return {
        status: "invalid_credentials",
        checkedAt,
        reasonCode: "credentials_rejected",
        message: { key: "authInvalidCredentials" },
      };
    } catch (error) {
      if (authHealthFromError(error)?.status === "invalid_credentials") {
        return {
          status: "invalid_credentials",
          checkedAt,
          reasonCode: "credentials_rejected",
          message: { key: "authInvalidCredentials" },
        };
      }
      const network = error instanceof TwitchGqlFailure && error.kind === "network";
      return {
        status: "unavailable",
        checkedAt,
        reasonCode: network ? "network_unavailable" : "platform_unavailable",
        message: { key: network ? "authNetworkUnavailable" : "authPlatformUnavailable" },
      };
    }
  }

  private readonly gqlTransport: TwitchGqlTransport;
  private readonly inventoryCapability: TwitchInventoryCapability;
  private readonly discoveryState: TwitchDiscoveryState;
  private streamBatches = new StreamBatchHealth();
  private readonly gameSlugs = new Map<string, string>();

  constructor(
    // Twitch GQL is unreachable from the twitch.tv page context (CORS / anti-
    // tampering blocks it). The injected fetcher reaches gql.twitch.tv with the
    // OAuth token: the extension backs it with its host-permissioned background
    // fetch (like the web client); a headless runtime with its own transport.
    private readonly fetcher: PageFetcher,
    // Twitch only enforces Client-Integrity (Kasada) for the WEB client id, so
    // this is only meaningful under that id (the extension, which captures the
    // page-minted token). A runtime using a non-web client id never needs it —
    // pass `async () => false` for "no integrity available". No default: a
    // required options.compatibility below would follow an optional parameter,
    // which TypeScript rejects (a required parameter cannot follow an optional
    // one), so this lost its default too. Watch tabs are not the adapter's
    // concern: the host's WatchTabPort opens them (#598).
    private readonly ensureIntegrity: (request?: TwitchIntegrityRequest) => Promise<boolean>,
    // Identity the GQL requests present. Defaults to the WEB client (what the
    // extension uses). A headless runtime can pass a non-web client id + matching
    // user agent (e.g. the Android app) so Twitch never gates it behind integrity
    // — the persisted-query hashes are client-agnostic, so claims work unchanged.
    // No default: options.compatibility is required, so every construction site
    // must resolve it via resolveCompatibility() rather than get one implied.
    private readonly options: TwitchAdapterOptions,
    private readonly emit: EventEmitter = ignoreEvent,
  ) {
    this.compatibility = options.compatibility;
    this.discoveryState = options.discoveryState ?? new TwitchDiscoveryState();
    this.gqlTransport = createTwitchGqlTransport(fetcher, options);
    this.inventoryCapability = createTwitchInventory(options.compatibility.inventory);
    const createWebSocket = options.webSocketFactory;
    const createChatWebSocket = options.chatWebSocketFactory ?? createWebSocket;
    const getAuthToken = options.getAuthToken;
    const pushAuthToken = options.channelPointsPush?.getAuthToken ?? getAuthToken;
    if (createWebSocket && pushAuthToken) {
      this.channelPointsPushRevision = options.channelPointsPush?.revision;
      const discoveryState = this.discoveryState;
      this.createChannelPointsPushController = () =>
        new TwitchChannelPointsPushController({
          createWebSocket,
          getAuthToken: pushAuthToken,
          extendedReconnectBackoff: options.channelPointsPush?.extendedReconnectBackoff,
          resolveUserId: () => this.resolveViewerUserId(),
          clientId: this.options.clientId,
          observePlayback: (notice) => discoveryState.recordPlaybackNotice(notice),
        });
    }
    if (createChatWebSocket && getAuthToken) {
      this.createChatPresenceClient = () =>
        new TwitchChatPresenceClient({
          createWebSocket: createChatWebSocket,
          getAuthToken,
          resolveLogin: () => this.resolveViewerLogin(),
        });
    }
  }

  private async discoverCampaignSnapshot(
    options: AdapterOperationOptions = {},
    farmedCampaignId?: string,
    // The channel being watched for it, whose drops tray answers for a farmed
    // reward campaign's progress.
    watchedChannelId?: string,
  ): Promise<DropCampaign[]> {
    this.discoveryState.streams.forgetMissing();
    const campaigns = await this.discoverDropCampaigns(options, farmedCampaignId);
    let rewardCampaigns: DropCampaign[];
    try {
      rewardCampaigns = await this.discoverRewardCampaigns(
        options.signal,
        farmedCampaignId,
        watchedChannelId,
      );
    } catch (error) {
      // The drop path has already proven the session, so a failure here is one
      // route's, never the account's: it must not fail the refresh or reach
      // auth health. The last reward campaigns stand in.
      options.signal?.throwIfAborted();
      diagnostic(
        this.emit,
        "warn",
        `Twitch reward campaign discovery failed; keeping the last reward campaigns: ${errorMessage(error)}`,
        "twitch",
      );
      rewardCampaigns = this.retainedRewardCampaigns(farmedCampaignId);
    }
    if (rewardCampaigns.length === 0) return campaigns;
    // The reward path describes these campaigns fully; a drop source that also
    // lists one must not add a second copy.
    const rewardIds = new Set(rewardCampaigns.map((campaign) => campaign.id));
    return [...campaigns.filter((campaign) => !rewardIds.has(campaign.id)), ...rewardCampaigns];
  }

  // Twitch reward campaigns (#904), farmed in the same queue as drops. Every
  // read here is cached on its success and backed off on its failure, so a
  // read that keeps failing costs one request per freshness window, not one
  // per tick.
  private async discoverRewardCampaigns(
    signal: AbortSignal | undefined,
    farmedCampaignId: string | undefined,
    watchedChannelId: string | undefined,
  ): Promise<DropCampaign[]> {
    const cache = this.discoveryState.rewardCampaigns;
    const userId = this.discoveryState.currentUserId();
    if (!userId) return [];
    let listed = cache.freshListing();
    if (!listed) {
      // A listing that failed recently keeps the last campaigns until it is
      // due again.
      if (cache.attemptedRecently("listing", LISTING_FRESH_MS))
        return this.retainedRewardCampaigns(farmedCampaignId);
      cache.recordAttempt("listing");
      listed = await this.listRewardCampaigns(cache, signal);
      if (!listed) return this.retainedRewardCampaigns(farmedCampaignId);
    }
    if (listed.length === 0) {
      cache.retain([]);
      return [];
    }

    // What the listing says of each campaign: whether it is sitewide, and the
    // game it belongs to.
    const listings = new Map<string, FarmableRewardCampaign>();
    for (const entry of listed) {
      listings.set(entry.id, entry);
      if (!entry.game) continue;
      // The listing names the game's directory slug, which saves resolving it.
      if (entry.game.slug && !cache.slug(entry.game.id))
        cache.rememberSlug(entry.game.id, entry.game.slug);
    }
    const structures: TwitchDropsCampaign[] = [];
    for (const { id } of listed) {
      signal?.throwIfAborted();
      const structure = await this.rewardCampaignStructure(cache, id, signal);
      if (structure) structures.push(structure);
    }
    const equippedLanes = await this.equippedRewardLanes(
      cache,
      [...new Set(structures.flatMap(rewardCampaignTracks))],
      signal,
    );
    const { progress, listed: read } = await this.rewardCampaignProgress(
      cache,
      structures,
      listings,
      equippedLanes,
      farmedCampaignId,
      watchedChannelId,
      signal,
    );
    for (const self of progress.values()) {
      if (
        self.status
        && !KNOWN_REWARD_GROUP_STATUSES.has(self.status)
        && cache.firstSeenStatus(self.status)
      ) {
        diagnostic(
          this.emit,
          "warn",
          `Twitch reported reward group status ${self.status}, which LurkLoot does not know; groups in it are not farmed`,
          "twitch",
        );
      }
    }
    const campaigns = structures
      .map((campaign) =>
        parseTwitchRewardCampaign({
          campaign,
          progress,
          equippedLanes,
          game: campaign.id ? listings.get(campaign.id)?.game : undefined,
          sitewide: campaign.id ? listings.get(campaign.id)?.sitewide : undefined,
          userId,
        }),
      )
      .filter((campaign): campaign is DropCampaign => Boolean(campaign));
    cache.retain(campaigns);
    // Its progress is the last one known unless a tray listed it just now.
    return farmedCampaignId && read.has(farmedCampaignId)
      ? campaigns
      : withUnreadProgress(campaigns, farmedCampaignId);
  }

  // The reward campaigns of the last refresh that could list them.
  private retainedRewardCampaigns(farmedCampaignId: string | undefined): DropCampaign[] {
    return withUnreadProgress(
      this.discoveryState.rewardCampaigns.retainedCampaigns(),
      farmedCampaignId,
    );
  }

  // The farmable reward campaigns, or undefined when the listing failed.
  private async listRewardCampaigns(
    cache: TwitchRewardCampaignCache,
    signal?: AbortSignal,
  ): Promise<FarmableRewardCampaign[] | undefined> {
    try {
      const response = await this.gqlWithIntegrityRetry<{
        rewardCampaignsAvailableToUser?: TwitchRewardCampaignListing[] | null;
      }>(
        "RewardCampaignsAvailable",
        "",
        {},
        TWITCH_REWARD_CAMPAIGNS_QUERY,
        undefined,
        this.emit,
        signal,
      );
      const campaigns = farmableRewardCampaigns(
        response.data?.rewardCampaignsAvailableToUser ?? [],
      );
      cache.rememberListing(campaigns);
      return campaigns;
    } catch (error) {
      signal?.throwIfAborted();
      diagnostic(
        this.emit,
        "warn",
        `Twitch reward campaign listing failed; keeping the last reward campaigns: ${errorMessage(error)}`,
        "twitch",
      );
      return undefined;
    }
  }

  private async rewardCampaignStructure(
    cache: TwitchRewardCampaignCache,
    id: string,
    signal?: AbortSignal,
  ): Promise<TwitchDropsCampaign | undefined> {
    const fresh = cache.freshStructure(id);
    if (fresh) return fresh;
    const attempt = `structure:${id}`;
    if (cache.attemptedRecently(attempt, LISTING_FRESH_MS)) return cache.lastStructure(id);
    cache.recordAttempt(attempt);
    try {
      const response = await this.gqlWithIntegrityRetry<{
        dropsCampaign?: TwitchDropsCampaign | null;
      }>(
        "RewardCampaignDetails",
        "",
        { id },
        TWITCH_DROPS_CAMPAIGN_QUERY,
        undefined,
        this.emit,
        signal,
      );
      const campaign = response.data?.dropsCampaign;
      if (campaign?.id) {
        cache.rememberStructure(id, campaign);
        return campaign;
      }
      return cache.lastStructure(id);
    } catch (error) {
      signal?.throwIfAborted();
      const last = cache.lastStructure(id);
      diagnostic(
        this.emit,
        "warn",
        `Twitch reward campaign details for ${id} failed; ${last ? "reusing the last known details" : "leaving the campaign out of this refresh"}: ${errorMessage(error)}`,
        "twitch",
      );
      return last;
    }
  }

  // The lane equipped on each track. A failed read equips none, which leaves
  // every lane unfarmed until the read is due again rather than farming one
  // the user did not pick.
  private async equippedRewardLanes(
    cache: TwitchRewardCampaignCache,
    tracks: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    if (tracks.length === 0) return new Map();
    const fresh = cache.freshLanes(tracks);
    if (fresh) return fresh;
    const generation = cache.laneReadGeneration();
    try {
      const response = await this.gqlWithIntegrityRetry<{
        trackSelections?: Array<{ track?: string; lane?: string | null }> | null;
      }>(
        "RewardTrackSelections",
        "",
        { tracks },
        TWITCH_TRACK_SELECTIONS_QUERY,
        undefined,
        this.emit,
        signal,
      );
      const equipped = new Map<string, string>();
      for (const selection of response.data?.trackSelections ?? []) {
        if (selection?.track && selection.lane) equipped.set(selection.track, selection.lane);
      }
      cache.rememberLanes(tracks, equipped, generation);
      return equipped;
    } catch (error) {
      signal?.throwIfAborted();
      // The last lanes read stand in while the read is retried shortly; with
      // none, no lane is farmed until it answers.
      const last = cache.lastLanes(tracks);
      diagnostic(
        this.emit,
        "warn",
        `Twitch reward track selections failed; ${last ? "keeping the last known lanes" : "no lane is farmed"} until they are read again: ${errorMessage(error)}`,
        "twitch",
      );
      const equipped = last ?? new Map<string, string>();
      cache.rememberLanes(tracks, equipped, generation, true);
      return equipped;
    }
  }

  // The drops tray of one channel: every campaign running there, with progress.
  private async channelCampaignProgress(
    cache: TwitchRewardCampaignCache,
    channelId: string,
    signal?: AbortSignal,
  ): Promise<{ progress: Map<string, TwitchRewardGroupSelf>; listed: Set<string> }> {
    const response = await this.gqlWithIntegrityRetry<{
      channelDropCampaignsProgress?: TwitchChannelCampaignProgress[] | null;
    }>(
      "RewardCampaignProgress",
      "",
      { channelID: channelId },
      TWITCH_CHANNEL_CAMPAIGN_PROGRESS_QUERY,
      undefined,
      this.emit,
      signal,
    );
    const campaigns = response.data?.channelDropCampaignsProgress ?? [];
    const progress = rewardGroupProgress(campaigns);
    const listed = listedCampaignIds(campaigns);
    cache.rememberProgress(progress);
    cache.rememberTray(channelId, listed, progress);
    return { progress, listed };
  }

  // Progress for every reward group. Twitch reports it only in a channel's
  // drops tray, so it is read from the watched channel for the farmed campaign
  // and from live channels in each other campaign's categories. A sitewide
  // campaign is listed by any channel's tray, so one per category is read. One
  // that is not runs only on participating channels (#1073): channels already
  // known to list it are read first, then the game's Drops-enabled directory,
  // skipping channels whose recent tray did not list it. A campaign is probed
  // at most once per freshness window, whether or not its probe found it, and
  // each campaign due gets a fair share of the probe limit, so a campaign no
  // tray lists costs nothing between windows and cannot starve another. One
  // that names its channels (#1530) needs a probe only to unlock lane choice.
  // Otherwise its tray is read when a
  // named channel is selected, which happens only while that channel is live. A
  // group nobody answered for keeps its last known progress, or none, which
  // leaves it unfarmed (parseTwitchRewardCampaign).
  private async rewardCampaignProgress(
    cache: TwitchRewardCampaignCache,
    campaigns: readonly TwitchDropsCampaign[],
    listings: ReadonlyMap<string, FarmableRewardCampaign>,
    equippedLanes: ReadonlyMap<string, string>,
    farmedCampaignId: string | undefined,
    watchedChannelId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ progress: Map<string, TwitchRewardGroupSelf>; listed: ReadonlySet<string> }> {
    const groupIdsOf = (campaign: TwitchDropsCampaign): string[] =>
      (campaign.rewardGroups ?? []).map((group) => group.id).filter((id): id is string => !!id);
    const progress = new Map<string, TwitchRewardGroupSelf>();
    const listed = new Set<string>();
    const read = async (channelId: string): Promise<void> => {
      try {
        const result = await this.channelCampaignProgress(cache, channelId, signal);
        for (const [id, self] of result.progress) progress.set(id, self);
        for (const id of result.listed) listed.add(id);
      } catch (error) {
        signal?.throwIfAborted();
        diagnostic(
          this.emit,
          "warn",
          `Twitch reward campaign progress for channel ${channelId} failed: ${errorMessage(error)}`,
          "twitch",
        );
      }
    };
    const farmed = campaigns.find((campaign) => campaign.id === farmedCampaignId);
    if (farmed && watchedChannelId) await read(watchedChannelId);

    let probes = 0;
    const probed: string[] = [];
    const due = campaigns.filter(
      (campaign): campaign is TwitchDropsCampaign & { id: string } =>
        Boolean(campaign.id)
        && !listed.has(campaign.id as string)
        && (rewardCampaignChannels(campaign).length === 0
          || rewardCampaignTracks(campaign).some((track) => !equippedLanes.has(track)))
        && !cache.attemptedRecently(`probe:${campaign.id}`, PROGRESS_FRESH_MS),
    );
    const share = Math.max(1, Math.ceil(REWARD_PROGRESS_PROBE_LIMIT / Math.max(due.length, 1)));
    for (const campaign of due) {
      const id = campaign.id;
      const listing = listings.get(id);
      let used = 0;
      const canProbe = () =>
        probes < REWARD_PROGRESS_PROBE_LIMIT && used < share && !listed.has(id);
      const probe = async (channelId: string): Promise<void> => {
        // Recorded only once a probe actually runs for it: a campaign the probe
        // limit skipped this refresh goes first on the next one.
        if (used === 0) cache.recordAttempt(`probe:${id}`);
        used += 1;
        probes += 1;
        await read(channelId);
        probed.push(`${channelId}${listed.has(id) ? ` (lists ${id})` : ""}`);
      };
      const named = rewardCampaignChannels(campaign);
      if (named.length > 0) {
        // With no lane equipped, selection cannot run until the picker has progress.
        // Count offline lookups against the same budget and rotate through the list.
        if (!canProbe()) continue;
        const login = cache.nextLaneChannel(id, named);
        const check = await this.checkChannel(channelCandidateForLogin("twitch", login), {
          signal,
        });
        if (check.live && check.candidate.channelId) await probe(check.candidate.channelId);
        else {
          cache.recordAttempt(`probe:${id}`);
          probes += 1;
        }
        continue;
      }
      const categories = rewardCampaignCategories(campaign, listing?.game);
      if (listing?.sitewide === false) {
        const tried = new Set<string>();
        for (const channelId of cache.participants(id)) {
          if (!canProbe()) break;
          tried.add(channelId);
          await probe(channelId);
        }
        for (const category of categories) {
          if (!canProbe()) break;
          const channels = await this.liveChannelsInCategory(
            cache,
            category,
            PARTICIPATION_DIRECTORY_LIMIT,
            signal,
          );
          for (const channelId of channels) {
            if (!canProbe()) break;
            if (tried.has(channelId) || cache.participates(channelId, id) === false) continue;
            tried.add(channelId);
            await probe(channelId);
          }
        }
        continue;
      }
      for (const category of categories) {
        if (!canProbe()) break;
        const [channelId] = await this.liveChannelsInCategory(cache, category, 1, signal);
        if (channelId) await probe(channelId);
      }
    }
    for (const campaign of campaigns) {
      for (const [id, self] of cache.knownProgress(groupIdsOf(campaign)))
        if (!progress.has(id)) progress.set(id, self);
      if (rewardCampaignChannels(campaign).length === 0) continue;
      for (const [id, self] of cache.lastProgress(watchGroupIds(campaign)))
        if (!progress.has(id)) progress.set(id, self);
    }
    diagnostic(
      this.emit,
      "debug",
      `Twitch reward campaign progress: ${campaigns.filter((campaign) => campaign.id && listed.has(campaign.id)).length}/${campaigns.length} campaigns listed by a drops tray this refresh (${probes} probe channels${probed.length > 0 ? `: ${probed.join(", ")}` : ""}${farmed && watchedChannelId ? ", watched channel read" : ""})`,
      "twitch",
    );
    return { progress, listed };
  }

  // The directory slug of a category, remembered on the discovery state.
  private async categorySlug(
    cache: TwitchRewardCampaignCache,
    category: { id: string; name: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const known = cache.slug(category.id);
    if (known) return known;
    const game = { id: category.id, name: category.name };
    const resolved = (await this.resolveGameSlugs([game], signal)).get(game);
    if (resolved) cache.rememberSlug(category.id, resolved);
    return resolved ?? twitchSlugFromName(category.name);
  }

  // The broadcaster ids of the category's top Drops-enabled live streams.
  private async liveChannelsInCategory(
    cache: TwitchRewardCampaignCache,
    category: { id: string; name: string },
    limit: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    try {
      const directory = await this.fetchGameDirectory(
        await this.categorySlug(cache, category, signal),
        limit,
        signal,
      );
      return (directory.data?.game?.streams?.edges ?? [])
        .map((edge) => edge.node?.broadcaster?.id)
        .filter((id): id is string => Boolean(id));
    } catch (error) {
      signal?.throwIfAborted();
      diagnostic(
        this.emit,
        "warn",
        `Twitch live-channel directory for ${category.name} failed: ${errorMessage(error)}`,
        "twitch",
      );
      return [];
    }
  }

  private async discoverDropCampaigns(
    { signal, routine }: AdapterOperationOptions = {},
    // The campaign being farmed right now, if any. Its details always come from
    // a fresh request: it is the one campaign whose `self` block moves between
    // ticks, and the one whose reward progress a stale read would visibly delay.
    farmedCampaignId?: string,
  ): Promise<DropCampaign[]> {
    let [inventory, dashboardResult] = await Promise.all([
      this.fetchCurrentInventory(routine, farmedCampaignId, signal),
      this.fetchDashboard(TWITCH_QUERIES.dashboard.variables, signal),
    ]);
    let inventoryCampaigns = this.inventoryCapability.parse(inventory);
    let dashboardCampaigns = twitchDashboardCampaigns(dashboardResult.response);

    if (inventoryCampaigns.length === 0 && dashboardCampaigns.length === 0) {
      try {
        const [fallbackInventory, fallbackDashboardResult] = await Promise.all([
          this.fetchInventory({
            variables: { fetchRewardCampaigns: true },
            signal,
          }),
          this.fetchDashboard({ fetchRewardCampaigns: true }, signal),
        ]);
        inventory = fallbackInventory;
        inventoryCampaigns = this.inventoryCapability.parse(inventory);
        if (fallbackDashboardResult.ok || !dashboardResult.ok) {
          dashboardResult = fallbackDashboardResult;
          dashboardCampaigns = twitchDashboardCampaigns(dashboardResult.response);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        const message = errorMessage(error);
        diagnostic(
          this.emit,
          "warn",
          `Twitch reward-campaign inventory request failed; preserving the initial dashboard result: ${message}`,
          "twitch",
        );
      }
    }
    const dashboard = dashboardResult.response;

    if (!twitchHasCurrentUser(inventory) && !dashboard.data?.currentUser) {
      throw new SafeFetchError({
        kind: "authentication_rejected",
        reason:
          "Twitch did not return a logged-in current user; open twitch.tv and confirm you are signed in",
      });
    }

    const authenticatedUserId = twitchCurrentUserId(inventory) ?? dashboard.data?.currentUser?.id;
    if (authenticatedUserId && this.discoveryState.setAuthenticatedUser(authenticatedUserId)) {
      diagnostic(
        this.emit,
        "debug",
        "Twitch authenticated identity changed; discovery caches cleared",
        "twitch",
      );
    }
    const userLogin = authenticatedUserId ?? dashboard.data?.currentUser?.login ?? "";
    // Captured after installing this response's identity and replayed when the
    // asynchronous detail requests settle. A request from an older identity
    // may still finish after a later tick clears the cache; it must answer its
    // own caller without repopulating shared state for the new identity.
    const detailsRequestIdentity = this.discoveryState.availabilityRequestIdentity();
    const rawInventory = inventory as Parameters<typeof mergeTwitchCampaignProgress>[1];
    const inventoryUser = rawInventory.data?.currentUser;
    const rawInventoryCampaigns =
      inventoryUser?.inventory?.dropCampaignsInProgress
      ?? inventoryUser?.inventory?.dropCampaigns
      ?? inventoryUser?.dropCampaigns
      ?? [];
    const reportAccountLinking = (
      campaigns: readonly DropCampaign[],
      rawDetails: Parameters<typeof parseTwitchCampaigns>[0] = [],
      sourceForDetail?: (campaignId: string) => "cache" | "fresh" | "retained",
    ): void => {
      for (const campaign of campaigns) {
        const detail = rawDetails.find((item) => item.id === campaign.id);
        const progress = rawInventoryCampaigns.find((item) => item.id === campaign.id);
        const dashboardEntry = dashboardCampaigns.find((item) => item.id === campaign.id);
        const inventoryConnected = progress?.self?.isAccountConnected;
        const detailConnected = detail?.self?.isAccountConnected;
        const dashboardConnected = dashboardEntry?.self?.isAccountConnected;
        const connectionStates = [inventoryConnected, detailConnected, dashboardConnected].filter(
          (value): value is boolean => typeof value === "boolean",
        );
        const disagrees = connectionStates.includes(true) && connectionStates.includes(false);
        // Surface the relevant API boundary without logging response bodies,
        // viewer identity, credentials, or drop-instance IDs. A progressing watch
        // campaign marked unlinked is useful evidence even if all sources agree.
        const relevant =
          disagrees
          || (campaign.accountLinked === false
            && campaign.rewards.some((reward) => reward.watchedMinutes > 0));
        const linkingState = {
          inventory: {
            present: Boolean(progress),
            isAccountConnected: inventoryConnected ?? null,
            hasAccountLinkUrl: Boolean(progress?.accountLinkURL?.trim()),
          },
          dashboard: {
            present: Boolean(dashboardEntry),
            isAccountConnected: dashboardConnected ?? null,
          },
          details: {
            isAccountConnected: detailConnected ?? null,
            hasAccountLinkUrl: Boolean(detail?.accountLinkURL?.trim()),
          },
          accountLinked: campaign.accountLinked,
        };
        // Progress and fresh/cache transitions are context, not linking changes.
        // Shared discovery state preserves deduplication across adapter rebuilds.
        if (
          !this.discoveryState.shouldReportAccountLinking(
            campaign.id,
            JSON.stringify(linkingState),
            relevant,
            detailsRequestIdentity,
          )
        )
          continue;
        diagnostic(
          this.emit,
          "debug",
          `Twitch account linking reconciliation: ${JSON.stringify({
            campaignId: campaign.id,
            name: campaign.name,
            detailsSource: detail ? (sourceForDetail?.(campaign.id) ?? "retained") : "inventory",
            ...linkingState,
            watchedMinutes: Math.max(0, ...campaign.rewards.map((reward) => reward.watchedMinutes)),
          })}`,
          "twitch",
        );
      }
    };
    const reportSubscriptionEvidence = (
      campaigns: readonly DropCampaign[],
      rawDetails: Parameters<typeof parseTwitchCampaigns>[0] = [],
    ): void => {
      for (const campaign of campaigns) {
        const rewards = twitchSubscriptionRewardEvidence(
          campaign,
          rawInventory,
          rawDetails.find((item) => item.id === campaign.id),
        );
        if (rewards.length === 0) continue;
        if (
          !this.discoveryState.shouldReportSubscriptionEvidence(
            campaign.id,
            JSON.stringify(rewards),
            detailsRequestIdentity,
          )
        )
          continue;
        diagnostic(
          this.emit,
          "debug",
          `Twitch subscription reward evidence: ${JSON.stringify({
            campaignId: campaign.id,
            name: campaign.name,
            rewards,
          })}`,
          "twitch",
        );
      }
    };
    const freshCampaignIds = dashboardCampaigns
      .filter(
        (campaign) =>
          campaign.id && (campaign.status === "ACTIVE" || campaign.status === "UPCOMING"),
      )
      .map((campaign) => campaign.id as string);
    // Only from a dashboard that actually answered: a retained id list carries
    // no status, and treating "unknown" as a status would refetch everything.
    const dashboardStatusById = new Map<string, string>();
    if (dashboardResult.ok) {
      for (const campaign of dashboardCampaigns) {
        if (campaign.id && campaign.status) dashboardStatusById.set(campaign.id, campaign.status);
      }
    }

    // A failed dashboard parses to the same empty list as a dashboard with no
    // active drops, and the Inventory payload only carries campaigns the user
    // already started — so falling back to it hides every campaign they have
    // not. Reuse the last dashboard we did get instead. `dashboardResponded`
    // stays false so the expiry stamping below never fires off a stale list.
    if (dashboardResult.ok && authenticatedUserId) {
      this.discoveryState.rememberDashboardCampaignIds(
        freshCampaignIds,
        inventoryCampaigns.map((campaign) => campaign.id),
      );
    }
    const discoverableCampaignIds = dashboardResult.ok
      ? freshCampaignIds
      : authenticatedUserId
        ? this.discoveryState.retainedDashboardCampaignIds()
        : [];
    const dashboardResponded = dashboardResult.ok && dashboardCampaigns.length > 0;

    if (discoverableCampaignIds.length === 0) {
      const campaigns = reconcileInventoryCampaignStatuses(
        inventoryCampaigns,
        new Set(discoverableCampaignIds),
        dashboardResponded,
      );
      // A bare AvailableDrops campaign carries no claim state. A campaign the
      // user already finished is absent from the in-progress inventory, so only
      // the inventory's earned rewards stop it from being farmed again.
      const discovered = mergeTwitchCampaignProgress(
        await this.discoverLiveChannelCampaigns(campaigns, signal),
        inventory as Parameters<typeof mergeTwitchCampaignProgress>[1],
      );
      reportAccountLinking([...campaigns, ...discovered]);
      reportSubscriptionEvidence([...campaigns, ...discovered]);
      return [...campaigns, ...discovered];
    }

    // Campaigns whose details we already hold and that nothing can have changed
    // since (see CAMPAIGN_DETAILS_FRESH_TTL_MS) cost no request this tick. The
    // farmed campaign is never served from cache, and an unauthenticated pass
    // has no identity to key reuse on, so it always refetches.
    const cachedDetailsByDropId = new Map<string, unknown>();
    const dropIdsToFetch: string[] = [];
    for (const dropID of discoverableCampaignIds) {
      const cached =
        authenticatedUserId && dropID !== farmedCampaignId
          ? this.discoveryState.freshCampaignDetails(dropID, dashboardStatusById.get(dropID))
          : undefined;
      if (cached === undefined) dropIdsToFetch.push(dropID);
      else cachedDetailsByDropId.set(dropID, cached);
    }

    const detailsStartedAt = Date.now();
    const detailFetch =
      dropIdsToFetch.length > 0
        ? await this.fetchCampaignDetails(dropIdsToFetch, userLogin, signal)
        : { results: [], batchRequests: 0, singleFallbacks: 0 };
    // Kept on an all-cache-hit tick too: a missing line would read as a dead
    // code path exactly in the steady state this cache exists to produce.
    const detailSummary = [
      `${discoverableCampaignIds.length} campaigns: ${dropIdsToFetch.length} fetched in ${detailFetch.batchRequests} batch requests`,
      `${detailFetch.singleFallbacks} single fallbacks`,
      `${cachedDetailsByDropId.size} served from cache`,
    ].join(", ");
    diagnostic(
      this.emit,
      "debug",
      `Twitch campaign details finished in ${Date.now() - detailsStartedAt}ms (${detailSummary})`,
      "twitch",
    );
    signal?.throwIfAborted();
    for (const result of detailFetch.results) {
      if (result.status === "rejected" && authHealthFromError(result.reason)) throw result.reason;
    }
    // Keyed by drop id rather than read positionally: only a subset of the
    // dashboard's campaigns is fetched, so results[i] no longer lines up with
    // discoverableCampaignIds[i], and getting that wrong would file one
    // campaign's payload under another's id with nothing to catch it.
    const fetchedByDropId = new Map<
      string,
      PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>
    >();
    detailFetch.results.forEach((result, index) => {
      const dropID = dropIdsToFetch[index];
      if (dropID !== undefined) fetchedByDropId.set(dropID, result);
    });
    // A campaign the user has not started is only ever described by its detail
    // request, so dropping a rejection loses the campaign entirely. Serve the
    // last details we saw for it instead, and never lose the failure silently.
    // Iterated in dashboard order so reuse cannot reorder the snapshot.
    const detailedCampaigns: unknown[] = [];
    discoverableCampaignIds.forEach((dropID) => {
      const cached = cachedDetailsByDropId.get(dropID);
      if (cached !== undefined) {
        detailedCampaigns.push(cached);
        return;
      }
      const result = fetchedByDropId.get(dropID);
      if (!result) return;
      if (result.status === "fulfilled") {
        const data = result.value.data;
        const campaign = data?.dropCampaign ?? data?.user?.dropCampaign;
        if (!campaign) {
          const campaignWasAuthoritativelyMissing = Boolean(
            data
              && (Object.prototype.hasOwnProperty.call(data, "dropCampaign")
                || (data.user && Object.prototype.hasOwnProperty.call(data.user, "dropCampaign"))),
          );
          if (authenticatedUserId && campaignWasAuthoritativelyMissing) {
            this.discoveryState.forgetCampaignDetails(dropID, detailsRequestIdentity);
          }
          return;
        }
        if (authenticatedUserId) {
          this.discoveryState.rememberCampaignDetails(
            dropID,
            campaign,
            dashboardStatusById.get(dropID),
            detailsRequestIdentity,
          );
        }
        detailedCampaigns.push(campaign);
        return;
      }
      const retained = authenticatedUserId
        ? this.discoveryState.retainedCampaignDetails(dropID)
        : undefined;
      const message = errorMessage(result.reason);
      diagnostic(
        this.emit,
        "warn",
        `Twitch campaign details for ${dropID} failed; ${retained ? "reusing the last known details" : "leaving the campaign out of this refresh"}: ${message}`,
        "twitch",
      );
      if (retained) detailedCampaigns.push(retained);
    });
    if (detailedCampaigns.length === 0) {
      reportAccountLinking(inventoryCampaigns);
      reportSubscriptionEvidence(inventoryCampaigns);
      return inventoryCampaigns;
    }
    const parsedDetails = parseTwitchCampaigns(
      detailedCampaigns as Parameters<typeof parseTwitchCampaigns>[0],
    );
    const mergedDetails = mergeTwitchCampaignProgress(
      parsedDetails,
      inventory as Parameters<typeof mergeTwitchCampaignProgress>[1],
    );
    const rawDetails = detailedCampaigns as Parameters<typeof parseTwitchCampaigns>[0];
    const detailedIds = new Set(mergedDetails.map((campaign) => campaign.id));
    // The Inventory payload omits campaign/reward end dates, so an ended
    // campaign that still has in-progress drops parses as "active". The
    // dashboard is the authoritative signal for what is still running: if it
    // responded and no longer lists this campaign as ACTIVE/UPCOMING, treat the
    // inventory-only campaign as expired (unless it still has a claimable reward
    // we should keep surfacing so the user can claim it).
    const activeDashboardIds = new Set(discoverableCampaignIds);
    const inventoryOnly = reconcileInventoryCampaignStatuses(
      inventoryCampaigns.filter((campaign) => !detailedIds.has(campaign.id)),
      activeDashboardIds,
      dashboardResponded,
    );
    const campaigns = [...mergedDetails, ...inventoryOnly];
    reportAccountLinking(campaigns, rawDetails, (campaignId) =>
      cachedDetailsByDropId.has(campaignId)
        ? "cache"
        : fetchedByDropId.get(campaignId)?.status === "fulfilled"
          ? "fresh"
          : "retained",
    );
    reportSubscriptionEvidence(campaigns, rawDetails);
    return campaigns;
  }

  private async discoverLiveChannelCampaigns(
    inventoryCampaigns: readonly DropCampaign[],
    signal?: AbortSignal,
  ): Promise<DropCampaign[]> {
    if (!this.options.liveDiscoveryGames) return [];
    // The persisted directory query takes a game's URL slug ("escape-from-tarkov"),
    // not the display name settings hold ("Escape from Tarkov"). Inventory
    // campaigns carry their slug; configured games resolve theirs by id.
    const games = new Map<string, { id?: string; name: string; slug?: string }>();
    for (const game of this.options.liveDiscoveryGames) {
      const name = game.name.trim();
      if (name) games.set(game.id || name.toLowerCase(), { id: game.id || undefined, name });
    }
    for (const campaign of inventoryCampaigns) {
      const name = campaign.gameName ?? campaign.slug;
      if (name)
        games.set(campaign.categoryId ?? name.toLowerCase(), {
          id: campaign.categoryId,
          name,
          slug: campaign.slug,
        });
    }
    if (games.size === 0) {
      diagnostic(
        this.emit,
        "warn",
        "Twitch campaign dashboard is empty; configure Twitch categories to scan live channels for campaigns",
        "twitch",
      );
      return [];
    }

    const knownIds = new Set(inventoryCampaigns.map((campaign) => campaign.id));
    const discovered = new Map<string, Parameters<typeof parseTwitchCampaigns>[0][number]>();
    let successfulDirectories = 0;
    let lastDirectoryError: unknown;
    let successfulLookups = 0;
    let lastLookupError: unknown;
    const scanned = [...games.values()].slice(0, 4);
    const slugs = await this.resolveGameSlugs(scanned, signal);
    for (const game of scanned) {
      signal?.throwIfAborted();
      const gameName = game.name;
      let directory: TwitchGqlResponse<TwitchDirectoryData>;
      try {
        directory = await this.fetchGameDirectory(
          slugs.get(game) ?? twitchSlugFromName(gameName),
          8,
          signal,
        );
        successfulDirectories += 1;
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        lastDirectoryError = error;
        const message = errorMessage(error);
        diagnostic(
          this.emit,
          "warn",
          `Twitch live-channel directory for ${gameName} failed: ${message}`,
          "twitch",
        );
        continue;
      }
      const broadcasters = (directory.data?.game?.streams?.edges ?? [])
        .map((edge) => edge.node?.broadcaster)
        .filter((broadcaster): broadcaster is NonNullable<typeof broadcaster> =>
          Boolean(broadcaster?.id && broadcaster.login),
        )
        .slice(0, 8);
      for (const broadcaster of broadcasters) {
        signal?.throwIfAborted();
        let response: TwitchGqlResponse<TwitchAvailableDropsData>;
        try {
          response = await this.gqlWithIntegrityRetry<TwitchAvailableDropsData>(
            "DropsHighlightService_AvailableDrops",
            TWITCH_QUERIES.availableDropsHash,
            { channelID: broadcaster.id },
            undefined,
            undefined,
            this.emit,
            signal,
          );
          successfulLookups += 1;
        } catch (error) {
          signal?.throwIfAborted();
          if (authHealthFromError(error)) throw error;
          lastLookupError = error;
          const message = errorMessage(error);
          diagnostic(
            this.emit,
            "warn",
            `Twitch live-channel campaigns for ${broadcaster.login} failed: ${message}`,
            "twitch",
          );
          continue;
        }
        for (const campaign of response.data?.channel?.viewerDropCampaigns ?? []) {
          if (
            !campaign?.id
            || !campaign.game
            || !campaign.timeBasedDrops?.length
            || knownIds.has(campaign.id)
          )
            continue;
          const existing = discovered.get(campaign.id);
          const channels = new Map<string, { name: string }>();
          for (const channel of existing?.allow?.channels ?? []) {
            if (channel.name) channels.set(channel.name.toLowerCase(), { name: channel.name });
          }
          channels.set(broadcaster.login!.toLowerCase(), { name: broadcaster.login! });
          discovered.set(campaign.id, {
            ...campaign,
            status: "ACTIVE",
            allow: { channels: [...channels.values()] },
          });
        }
      }
    }
    // A total lookup outage is a failed refresh, not an authoritative empty
    // campaign list. Let the controller retain its last committed snapshot.
    // That holds for the campaign lookups too: directories that listed
    // channels whose every lookup failed found nothing either.
    if (successfulDirectories === 0 && lastDirectoryError) throw lastDirectoryError;
    if (successfulLookups === 0 && lastLookupError) throw lastLookupError;
    diagnostic(
      this.emit,
      "info",
      `Twitch live-channel discovery found ${discovered.size} campaigns across ${Math.min(games.size, 4)} configured games`,
      "twitch",
    );
    return parseTwitchCampaigns([...discovered.values()]);
  }

  // Looks up configured games' slugs by id in one anonymous request (public
  // data, so no integrity token), caching them for this adapter. A failed
  // lookup falls back to deriving the slug from the name.
  private fetchGameDirectory(
    slug: string | undefined,
    limit: number,
    signal?: AbortSignal,
  ): Promise<TwitchGqlResponse<TwitchDirectoryData>> {
    return this.gqlWithIntegrityRetry<TwitchDirectoryData>(
      "DirectoryPage_Game",
      TWITCH_QUERIES.gameDirectoryHash,
      gameDirectoryVariables(slug, limit),
      undefined,
      undefined,
      this.emit,
      signal,
    );
  }

  // The directories of several games, up to 20 a request. A game without a
  // usable answer is left out, to be asked about in its own request, which also
  // renews a rejected integrity token. Rejects only for an abort.
  private async fetchGameDirectories(
    slugs: readonly string[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<Map<string, TwitchDirectoryData>> {
    const operationName = "DirectoryPage_Game";
    const reads = this.discoveryState.directoryReads;
    const directories = new Map<string, TwitchDirectoryData>();
    const read = async (group: readonly string[], query?: string): Promise<void> => {
      signal?.throwIfAborted();
      if (reads.paused) return;
      try {
        const raw = await this.fetcher.fetchJson<unknown>(
          "https://gql.twitch.tv/gql",
          {
            method: "POST",
            headers: {
              "Accept": "*/*",
              "Accept-Language": "en-US",
              "Content-Type": "text/plain; charset=UTF-8",
              "Client-ID": this.options.clientId ?? TWITCH_CLIENT_ID,
              ...twitchIntegrityHeaders(this.options.currentIntegrity?.(), this.options.userAgent),
            },
            ...(signal ? { signal } : {}),
            body: JSON.stringify(
              group.map((slug) => ({
                operationName,
                variables: gameDirectoryVariables(slug, limit),
                ...(query
                  ? { query }
                  : {
                      extensions: {
                        persistedQuery: {
                          version: 1,
                          sha256Hash: TWITCH_QUERIES.gameDirectoryHash,
                        },
                      },
                    }),
              })),
            ),
          },
          this.emit,
        );
        const failure = twitchPageFetchError(raw);
        if (failure) throw new TwitchGqlFailure(failure.kind, failure.message, failure.status);
        if (!Array.isArray(raw) || raw.length !== group.length)
          throw new TwitchGqlFailure("platform", "the answer has not one entry for each game");
        const answers = raw as Array<TwitchGqlResponse<TwitchDirectoryData> | null>;
        if (!query && answers.some((answer) => answer && hasPersistedQueryNotFound(answer)))
          return read(group, TWITCH_INLINE_QUERIES[operationName]);
        const answered = new Map<string, TwitchDirectoryData>();
        for (const [index, answer] of answers.entries()) {
          const game = answer?.data?.game;
          if (answer?.error || answer?.errors?.length || !answer?.data) continue;
          if (game === null || Array.isArray(game?.streams?.edges))
            answered.set(group[index], answer.data);
        }
        if (answered.size === 0)
          throw new TwitchGqlFailure(
            "network",
            answers[0]?.errors?.[0]?.message ?? answers[0]?.message ?? "no game has an answer",
          );
        reads.answered(group, answered);
        for (const [slug, directory] of answered) directories.set(slug, directory);
      } catch (error) {
        signal?.throwIfAborted();
        this.groupedReadFailed(reads, "game directories", error);
      }
    };
    await inGroups(slugs, GQL_BATCH_OPERATION_LIMIT, GQL_BATCH_CONCURRENCY, read);
    return directories;
  }

  // What failed is asked for as before, so this only decides whether the next
  // grouped request is worth sending.
  private groupedReadFailed(reads: GroupedReads, what: string, error: unknown): void {
    const failure = error instanceof TwitchGqlFailure ? error : undefined;
    const status = isSafeFetchError(error) ? error.failure.status : failure?.status;
    // A request lost on the way (status 0, or none), a server error or an old
    // integrity token says little about the request. Anything else refuses it.
    const lost =
      isIntegrityRejection(error)
      || (status ? status >= 500 : !failure || failure.kind === "network");
    if (reads.failed(lost ? "lost" : "refused"))
      diagnostic(
        this.emit,
        lost ? "debug" : "warn",
        `Twitch did not answer for several ${what} at once; asking as each campaign needs them for now: ${errorMessage(error)}`,
        "twitch",
      );
  }

  private async resolveGameSlugs(
    games: readonly { id?: string; name: string; slug?: string }[],
    signal?: AbortSignal,
  ): Promise<Map<{ id?: string; name: string; slug?: string }, string>> {
    const slugs = new Map<{ id?: string; name: string; slug?: string }, string>();
    const unresolved = new Set<string>();
    for (const game of games) {
      const known = game.slug ?? (game.id ? this.gameSlugs.get(game.id) : undefined);
      if (known) slugs.set(game, known);
      else if (game.id && /^\d+$/.test(game.id)) unresolved.add(game.id);
    }
    if (unresolved.size > 0) {
      const ids = [...unresolved];
      const query = `query GameSlugs(${ids.map((_, index) => `$g${index}: ID!`).join(", ")}) {\n${ids.map((_, index) => `  g${index}: game(id: $g${index}) { id slug }`).join("\n")}\n}`;
      try {
        const response = await this.gql<Record<string, { id?: string; slug?: string } | null>>(
          "GameSlugs",
          "",
          Object.fromEntries(ids.map((id, index) => [`g${index}`, id])),
          query,
          "omit",
          this.emit,
          signal,
        );
        for (const game of Object.values(response.data ?? {})) {
          if (game?.id && game.slug) this.gameSlugs.set(game.id, game.slug);
        }
      } catch (error) {
        signal?.throwIfAborted();
        const message = errorMessage(error);
        diagnostic(
          this.emit,
          "warn",
          `Twitch game slug lookup failed; deriving slugs from names: ${message}`,
          "twitch",
        );
      }
      for (const game of games) {
        const resolved = game.id ? this.gameSlugs.get(game.id) : undefined;
        if (resolved && !slugs.has(game)) slugs.set(game, resolved);
      }
    }
    return slugs;
  }

  async refreshCampaigns(
    session?: WatchSession,
    options: AdapterOperationOptions = {},
  ): Promise<DropCampaign[]> {
    // A refresh starts here, and a refusal never outlives the one that met it.
    this.streamBatches = new StreamBatchHealth();
    const campaigns = await this.discoverCampaignSnapshot(
      options,
      session?.campaignId,
      session?.status === "watching" ? session.channel?.channelId : undefined,
    );
    if (!session?.channel || session.status !== "watching") return campaigns;
    return this.mergeCurrentSessionProgress(
      campaigns,
      session.channel,
      session.campaignId,
      options.signal,
    );
  }

  private async fetchCampaignDetails(
    dropIds: readonly string[],
    channelLogin: string,
    signal?: AbortSignal,
  ): Promise<{
    results: PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>[];
    batchRequests: number;
    singleFallbacks: number;
  }> {
    const chunks = Array.from(
      { length: Math.ceil(dropIds.length / GQL_BATCH_OPERATION_LIMIT) },
      (_, index) =>
        dropIds.slice(index * GQL_BATCH_OPERATION_LIMIT, (index + 1) * GQL_BATCH_OPERATION_LIMIT),
    );
    const results = new Array<{
      results: PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>[];
      singleFallbacks: number;
    }>(chunks.length);
    let nextChunk = 0;
    const workers = Array.from(
      { length: Math.min(GQL_BATCH_CONCURRENCY, chunks.length) },
      async () => {
        for (;;) {
          const chunkIndex = nextChunk;
          nextChunk += 1;
          const chunk = chunks[chunkIndex];
          if (!chunk) return;
          signal?.throwIfAborted();
          results[chunkIndex] = await this.fetchCampaignDetailsChunk(chunk, channelLogin, signal);
        }
      },
    );
    await Promise.all(workers);
    return {
      results: results.flatMap((result) => result.results),
      batchRequests: chunks.length,
      singleFallbacks: results.reduce((total, result) => total + result.singleFallbacks, 0),
    };
  }

  private async fetchCampaignDetailsChunk(
    dropIds: readonly string[],
    channelLogin: string,
    signal?: AbortSignal,
  ): Promise<{
    results: PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>[];
    singleFallbacks: number;
  }> {
    const fallback = async () => {
      const results: PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>[] = [];
      for (const dropID of dropIds) {
        try {
          const value = await this.gqlWithIntegrityRetry<TwitchCampaignDetailsData>(
            "DropCampaignDetails",
            TWITCH_QUERIES.campaignDetailsHash,
            { channelLogin, dropID },
            undefined,
            undefined,
            this.emit,
            signal,
          );
          results.push({ status: "fulfilled", value });
        } catch (reason) {
          results.push({ status: "rejected", reason });
        }
      }
      return { results, singleFallbacks: dropIds.length };
    };
    const integrity = this.options.currentIntegrity?.();
    let raw: unknown;
    try {
      raw = await this.fetcher.fetchJson<unknown>(
        "https://gql.twitch.tv/gql",
        {
          method: "POST",
          headers: {
            "Accept": "*/*",
            "Accept-Language": "en-US",
            "Content-Type": "text/plain; charset=UTF-8",
            "Client-ID": this.options.clientId ?? TWITCH_CLIENT_ID,
            ...twitchIntegrityHeaders(integrity, this.options.userAgent),
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify(
            dropIds.map((dropID) => ({
              operationName: "DropCampaignDetails",
              variables: { channelLogin, dropID },
              extensions: {
                persistedQuery: {
                  version: 1,
                  sha256Hash: TWITCH_QUERIES.campaignDetailsHash,
                },
              },
            })),
          ),
        },
        this.emit,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (authHealthFromError(error)) throw error;
      return fallback();
    }
    if (twitchPageFetchError(raw)) return fallback();
    const responses = Array.isArray(raw) ? raw : dropIds.length === 1 ? [raw] : [];
    if (responses.length !== dropIds.length) return fallback();

    let singleFallbacks = 0;
    const results: PromiseSettledResult<TwitchGqlResponse<TwitchCampaignDetailsData>>[] = [];
    for (let index = 0; index < responses.length; index += 1) {
      const value = responses[index];
      const response = normalizeTwitchGqlResponse<TwitchCampaignDetailsData>(value);
      if (
        response
        && Object.prototype.hasOwnProperty.call(response, "data")
        && !response.error
        && !(response.message && response.data === undefined)
        && !response.errors?.length
      ) {
        results.push({ status: "fulfilled", value: response });
        continue;
      }
      singleFallbacks += 1;
      try {
        const fallbackResponse = await this.gqlWithIntegrityRetry<TwitchCampaignDetailsData>(
          "DropCampaignDetails",
          TWITCH_QUERIES.campaignDetailsHash,
          { channelLogin, dropID: dropIds[index] },
          undefined,
          undefined,
          this.emit,
          signal,
        );
        results.push({ status: "fulfilled", value: fallbackResponse });
      } catch (reason) {
        results.push({ status: "rejected", reason });
      }
    }
    return { results, singleFallbacks };
  }

  // Reads the game directories and the allow-listed channels that several
  // campaigns need, each once and many to a request. The streams go to the
  // per-stream cache, where selectCandidateChannel finds them. What is not
  // answered here is asked for as its campaign comes up.
  async prepareCampaignChannels(
    campaigns: readonly DropCampaign[],
    { signal, prepared }: CandidateListingOptions = {},
  ): Promise<PreparedCampaignChannels> {
    const { directoryReads, streamReads } = this.discoveryState;
    const slugs = new Set<string>();
    const channels = new Map<string, ChannelCandidate>();
    for (const campaign of campaigns) {
      const allowed = twitchCandidatesFromCampaign(campaign);
      const slug = allowed.length === 0 ? gameDirectorySlug(campaign) : undefined;
      if (slug && !prepared?.listings.has(slug) && directoryReads.takes(slug)) slugs.add(slug);
      for (const candidate of allowed) {
        // More than the cache holds would push out what was just read.
        if (channels.size >= STREAM_OBSERVATION_LIMIT) break;
        const login = candidate.username.toLowerCase();
        if (streamReads.takes(login) && !this.discoveryState.streams.get(candidate))
          channels.set(login, candidate);
      }
    }
    const directories =
      slugs.size > 1
        ? await this.fetchGameDirectories([...slugs], CAMPAIGN_DIRECTORY_LIMIT, signal)
        : new Map<string, TwitchDirectoryData>();
    const batchRequests = await this.readStreamsAhead([...channels.values()], signal);
    return {
      listings: new Map([
        ...(prepared?.listings ?? []),
        ...[...directories].map(
          ([slug, directory]) =>
            [slug, Promise.resolve(twitchDirectoryChannels(directory))] as const,
        ),
      ]),
      batchRequests,
    };
  }

  async listCandidateChannels(
    campaign: DropCampaign,
    { signal, prepared }: CandidateListingOptions = {},
  ): Promise<ChannelCandidate[]> {
    const aclCandidates = twitchCandidatesFromCampaign(campaign);
    if (aclCandidates.length > 0) return aclCandidates;
    if (campaign.categories) return this.listMultiCategoryCandidates(campaign, signal);
    if (!campaign.slug && !campaign.categoryId) return [];

    const slug = campaign.slug ?? campaign.gameName;
    let listing = slug === undefined ? undefined : prepared?.listings.get(slug);
    if (!listing) {
      listing = this.fetchGameDirectory(slug, CAMPAIGN_DIRECTORY_LIMIT, signal).then(({ data }) =>
        twitchDirectoryChannels(data),
      );
      if (slug !== undefined) prepared?.listings.set(slug, listing);
    }
    return (await listing).map((channel) => ({
      ...channel,
      campaignId: campaign.id,
      categoryId: campaign.categoryId,
      categoryName: campaign.gameName,
    }));
  }

  // Anonymous, like the stream checks: public data a rejected session must not
  // hide, and no reason to mint an integrity token.
  prepareLanguageLookup(
    languages: readonly StreamLanguage[],
    current?: ChannelCandidate,
  ): ChannelLanguageLookup {
    const lookups = this.discoveryState.languageLookup.begin(languages);
    // Already known to have ended, so its replacement is looked for right away.
    const ended = this.streamEndReported(current?.channelId);
    return twitchLanguageLookup(languages, current, ended, (key, variables, query, signal) =>
      lookups.read(
        key,
        async () => {
          const { data } = await this.gql<TwitchStreamLanguagesData>(
            STREAM_LANGUAGES_OPERATION,
            "",
            variables,
            query,
            "omit",
            this.emit,
            signal,
          );
          if (!data) throw new Error("Twitch returned no stream languages");
          return data;
        },
        this.emit,
        signal,
      ),
    );
  }

  // A campaign that earns in several categories (a reward campaign) reads their
  // directories in order until it has enough channels, within a request cap:
  // the first categories it lists can be all but empty of Drops-enabled streams
  // while a later one has thousands. Each candidate keeps the category it came
  // from, which is what its category match is checked against.
  private async listMultiCategoryCandidates(
    campaign: DropCampaign,
    signal?: AbortSignal,
  ): Promise<ChannelCandidate[]> {
    const candidates: ChannelCandidate[] = [];
    let reads = 0;
    for (const category of campaign.categories ?? []) {
      if (candidates.length >= MULTI_CATEGORY_CANDIDATE_TARGET) break;
      if (reads >= MULTI_CATEGORY_DIRECTORY_LIMIT) break;
      reads += 1;
      let response: TwitchGqlResponse<TwitchDirectoryData>;
      try {
        response = await this.fetchGameDirectory(
          await this.categorySlug(this.discoveryState.rewardCampaigns, category, signal),
          MULTI_CATEGORY_CANDIDATE_TARGET,
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (
          authHealthFromError(error)
          || (error instanceof TwitchGqlFailure && error.status === 429)
        )
          throw error;
        diagnostic(
          this.emit,
          "warn",
          `Twitch live-channel directory for ${category.name} failed: ${errorMessage(error)}`,
          "twitch",
        );
        continue;
      }
      for (const channel of twitchDirectoryChannels(response.data)) {
        candidates.push({
          ...channel,
          campaignId: campaign.id,
          categoryId: category.id,
          categoryName: category.name,
        });
      }
    }
    return candidates;
  }

  // Live channels the signed-in account follows, so the scheduler can send a
  // campaign's watch time to someone the user actually watches. A signed-out or
  // failing lookup answers with an empty list: the preference is a nicety, never
  // a reason to lose a farming tick.
  //
  // Caching lives on discoveryState, not on `this`: the extension reconstructs
  // TwitchAdapter fresh every scheduler tick, so a per-instance cache would
  // never survive to the next tick and this would hit the network every time —
  // exactly the tick latency this cache exists to avoid. A cached value (even a
  // stale one) is served immediately to standalone callers. Snapshot discovery
  // waits for stale refreshes so lookup warnings reach its event collector.
  async listFollowedChannels({
    signal,
    requireComplete,
  }: AdapterOperationOptions = {}): Promise<string[]> {
    const cache = this.discoveryState.followedChannels;
    const cached = cache.get();
    if (cached) {
      if (cache.isStale()) {
        const refresh = cache.refreshOnce(() => this.fetchFollowedChannels(cache));
        if (requireComplete) {
          await refresh;
          signal?.throwIfAborted();
        }
      }
      return cached;
    }
    await cache.refreshOnce(() => this.fetchFollowedChannels(cache, signal));
    return cache.get() ?? [];
  }

  // Never rejects: it is shared via StaleWhileRevalidateCache.refreshOnce, so a
  // rejection would propagate to any unrelated overlapping caller, including
  // one whose own abort signal was never involved. On failure this resolves to
  // an empty list instead — the tick that owns `signal` still notices its own
  // cancellation through the scheduler's other throwIfAborted() checks moments
  // later.
  private async fetchFollowedChannels(
    cache: FollowedChannelsCache,
    signal?: AbortSignal,
  ): Promise<string[]> {
    try {
      // A single plain attempt, not gqlWithIntegrityRetry: an integrity
      // rejection there forces a token refresh (and potentially a page context)
      // with a ~30s tail, which is a steep price for a tie-break nicety. Also
      // never passed the calling tick's signal when refreshing a stale cache in
      // the background (see listFollowedChannels): that fetch must outlive the
      // tick that triggered it, not be cancelled when the tick ends.
      const response = await this.gql<TwitchFollowedLiveData>(
        "FollowedLiveChannels",
        "",
        { limit: FOLLOWED_CHANNELS_LIMIT },
        FOLLOWED_LIVE_QUERY,
        undefined,
        this.emit,
        signal,
      );
      // A GQL errors body (the shape schema drift arrives in) is raised by the
      // transport, so it lands in the catch below rather than passing for a
      // signed-out account with no live follows.
      const logins = (response.data?.currentUser?.followedLiveUsers?.edges ?? [])
        .map((edge) => edge.node?.login?.toLowerCase())
        .filter((login): login is string => Boolean(login));
      cache.recordSuccess();
      return logins;
    } catch (error) {
      if (!signal?.aborted && cache === this.discoveryState.followedChannels) {
        cache.reportFailure(
          this.emit,
          error instanceof TwitchGqlFailure && error.kind === "network" && (error.status ?? 0) < 500
            ? "network"
            : followedChannelFailureCause(error),
        );
      }
      return [];
    }
  }

  // Anonymous StreamInfo batches, the same probe discovery uses for known
  // channels: a failed entry or a rate limit leaves channels unanswered rather
  // than falling back to one request per channel.
  async fetchWatchlistStatus(
    logins: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<Record<string, WatchlistChannelStatus>> {
    const probe: TwitchKnownChannelProbe = { rateLimited: false, attemptedAvailability: new Set() };
    const streams = await this.batchStreamInfoChecks(
      logins.map((login) => channelCandidateForLogin("twitch", login)),
      undefined,
      signal,
      probe,
    );
    return Object.fromEntries(
      streams.checks.map((check) => {
        const live = liveChannelFromCheck(check);
        return [
          check.candidate.username.toLowerCase(),
          {
            ...watchlistStatusFromCheck(check),
            ...(live ? { channelId: live.channelId, stream: live.stream } : {}),
          },
        ];
      }),
    );
  }

  // Plain attempts in batches of 100: a batch that fails leaves its channels
  // unknown, and only a read where every batch failed rejects.
  async fetchChannelPointsEnabled(
    logins: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<Record<string, boolean>> {
    const batches: string[][] = [];
    for (let start = 0; start < logins.length; start += CHANNEL_POINTS_SETTINGS_BATCH)
      batches.push(logins.slice(start, start + CHANNEL_POINTS_SETTINGS_BATCH));
    const answers = await Promise.allSettled(
      batches.map((batch) =>
        this.gql<TwitchChannelPointsSettingsData>(
          CHANNEL_POINTS_SETTINGS_OPERATION,
          "",
          { logins: batch },
          CHANNEL_POINTS_SETTINGS_QUERY,
          // Anonymous: public data, which a rejected session must not hide.
          "omit",
          this.emit,
          signal,
        ),
      ),
    );
    const read = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
    const failed = answers.find((answer) => answer.status === "rejected");
    if (read.length === 0 && failed) throw failed.reason;
    return Object.fromEntries(
      read.flatMap((answer) => [...parseTwitchChannelPointsSettings(answer.data?.users)]),
    );
  }

  // Plain attempts, not gqlWithIntegrityRetry: a rejection there could open a
  // twitch.tv tab. The transport's own diagnostics are dropped, because an
  // error from a request that answers with a code could quote the answer.
  readonly rewardCodes: RewardCodeSource = createTwitchRewardCodes({
    earned: (after, { signal } = {}) =>
      this.gql<TwitchEarnedRewardsData>(
        "EarnedRewardCodes",
        "",
        after ? { after } : {},
        TWITCH_EARNED_REWARDS_QUERY,
        undefined,
        ignoreEvent,
        signal,
      ),
    value: ({ campaignId, rewardId }, { signal } = {}) =>
      this.gql<TwitchRewardValueData>(
        TWITCH_REWARD_CODE_QUERY.operationName,
        TWITCH_REWARD_CODE_QUERY.sha256Hash,
        { rewardCampaignID: campaignId, rewardID: rewardId },
        undefined,
        undefined,
        ignoreEvent,
        signal,
      ),
  });

  // A plain attempt, not gqlWithIntegrityRetry: nobody is waiting for a balance,
  // and a new integrity token could take a twitch.tv tab.
  async fetchChannelPointsBalance(
    login: string,
    { signal }: AdapterOperationOptions = {},
  ): Promise<ChannelPointsBalanceRead> {
    let response: TwitchGqlResponse<unknown>;
    try {
      response = await this.gql<unknown>(
        CHANNEL_POINTS_BALANCE_OPERATION,
        "",
        { login },
        CHANNEL_POINTS_BALANCE_QUERY,
        undefined,
        this.emit,
        signal,
      );
    } catch (error) {
      if (!refusesRequest(error)) throw error;
      return { outcome: "refused", reason: errorMessage(error) };
    }
    return parseTwitchChannelPointsBalance(response.data);
  }

  readonly watchStreaks: WatchStreakSource = {
    // Measured live: docs/spikes/twitch-watch-crediting.md, "Watch streaks".
    limits: { creditedChannels: 2, confirmAfterEvents: 4 },
    read: (options) => this.readWatchStreaks(options),
    findStreams: (logins, options) => this.findStreakStreams(logins, options),
    findFollows: (channelIds, options) => this.findStreakFollows(channelIds, options),
    sendEvent: (channel, accountId, options) =>
      this.sendStreakWatchEvent(channel, accountId, options),
  };

  // Plain attempts, like the list: a rejection only leaves follows unknown.
  private async findStreakFollows(
    channelIds: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<Map<string, boolean>> {
    const ids = channelIds.slice(0, WATCH_STREAK_FOLLOWS_MAX);
    const batches: string[][] = [];
    for (let start = 0; start < ids.length; start += WATCH_STREAK_FOLLOWS_BATCH)
      batches.push(ids.slice(start, start + WATCH_STREAK_FOLLOWS_BATCH));
    const answers = await Promise.all(
      batches.map((batch) =>
        this.gql<TwitchWatchStreakFollowsData>(
          WATCH_STREAK_FOLLOWS_OPERATION,
          "",
          { ids: batch },
          WATCH_STREAK_FOLLOWS_QUERY,
          undefined,
          this.emit,
          signal,
        ),
      ),
    );
    return new Map(
      answers.flatMap((answer) => [...parseTwitchWatchStreakFollows(answer.data?.users)]),
    );
  }

  private async findStreakStreams(
    logins: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<WatchStreakLiveChannel[]> {
    if (logins.length === 0) return [];
    const probe: TwitchKnownChannelProbe = { rateLimited: false, attemptedAvailability: new Set() };
    const { checks } = await this.batchStreamInfoChecks(
      logins.map((login) => channelCandidateForLogin("twitch", login)),
      undefined,
      signal,
      probe,
    );
    return checks.flatMap((check) => liveChannelFromCheck(check) ?? []);
  }

  // Twitch answers 204 even to an event it discards, so this only says the
  // request went through.
  private async sendStreakWatchEvent(
    { channelId, login, stream }: Pick<WatchStreakEntry, "channelId" | "login" | "stream">,
    accountId: string,
    { signal }: AdapterOperationOptions = {},
  ): Promise<void> {
    if (!stream) throw new Error("The channel is not live");
    const input = await buildSpadeInput({
      broadcastId: stream.broadcastId,
      channelId,
      channelLogin: login,
      userId: accountId,
      gameId: stream.gameId,
      gameName: stream.gameName,
      player: "site",
    });
    const result = await this.gql<{ sendSpadeEvents?: { statusCode?: number } }>(
      "SendEvents",
      "",
      { input },
      SEND_SPADE_EVENTS_MUTATION,
      undefined,
      this.emit,
      signal,
    );
    const status = result.data?.sendSpadeEvents?.statusCode;
    if (status !== 204)
      throw new Error(`Twitch answered the watch event with status ${status ?? "unknown"}`);
  }

  // Plain attempts, not gqlWithIntegrityRetry: this runs in the background
  // every few minutes, and a rejection there could open a twitch.tv tab.
  private async readWatchStreaks({
    signal,
  }: AdapterOperationOptions = {}): ReturnType<WatchStreakSource["read"]> {
    const readFilter = async (filter: "ALL" | "NEEDS_PROGRESS") => {
      const response = await this.gql<TwitchWatchStreaksData>(
        WATCH_STREAKS_OPERATION,
        "",
        { filter },
        WATCH_STREAKS_QUERY,
        undefined,
        this.emit,
        signal,
      );
      const accountId = response.data?.currentUser?.id;
      const rows = response.data?.batchGetWatchStreaks;
      // Signed out, Twitch answers null rather than an error.
      if (!accountId || !Array.isArray(rows)) throw new Error("Twitch returned no watch streaks");
      return { accountId, rows };
    };
    const [all, due] = await Promise.all([readFilter("ALL"), readFilter("NEEDS_PROGRESS")]);
    if (all.accountId !== due.accountId)
      throw new Error("The Twitch account changed during the watch streak read");
    return { accountId: all.accountId, entries: parseTwitchWatchStreaks(all.rows, due.rows) };
  }

  async prepareKnownChannelChecks(
    candidates: ChannelCandidate[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<KnownChannelChecks> {
    const probe: TwitchKnownChannelProbe = {
      rateLimited: false,
      attemptedAvailability: new Set(),
      ranksChannels: true,
    };
    const streams = await this.batchStreamInfoChecks(candidates, undefined, signal, probe);
    return {
      streams: {
        checked: streams.checked,
        observations: streams.checks,
        metrics: {
          cacheHits: 0,
          cacheMisses: 0,
          batchRequests: streams.batchRequests,
          singleFallbacks: 0,
        },
      },
      get rateLimited() {
        return probe.rateLimited;
      },
      checkCampaign: async (campaign, checks) => {
        signal?.throwIfAborted();
        const matching = checks.filter(
          (check) =>
            check.live && twitchStreamCategoryMatches(check.candidate.categoryId, campaign),
        );
        // Sitewide campaigns earn by category and never appear in AvailableDrops.
        // A reward campaign that is not goes on to its drops-tray check, through
        // batchCampaignAvailability (#1073).
        if (campaign.sitewide) return { checked: matching.length, observations: matching };

        const identified = matching.flatMap((check) => {
          const { channelId, broadcastId, username } = check.candidate;
          return channelId && broadcastId
            ? [{ check, channelId, broadcastId, channelLogin: username }]
            : [];
        });
        const availability = await this.batchCampaignAvailability(
          identified,
          campaign.id,
          signal,
          probe,
        );
        // An outside channel has no Drops-enabled directory evidence. Only a
        // positive availability match can admit it into an ordinary campaign.
        const observations = identified.flatMap(({ check, channelId }) =>
          availability.matches.get(channelId) === true ? [{ ...check, campaignMatches: true }] : [],
        );
        return {
          checked: observations.length,
          observations,
          metrics: availability,
        };
      },
    };
  }

  async selectCandidateChannel(
    candidates: ChannelCandidate[],
    campaign?: DropCampaign,
    { signal, precheckedStreams, watched, setAside }: CandidateSelectionOptions = {},
  ): Promise<CandidateChannelSelection> {
    if (candidates.length === 0) return { checked: 0 };
    const startedAt = Date.now();
    const selectionLabel = campaign ? `for "${campaign.name}" (campaign ${campaign.id})` : "idle";
    const selectionDescription = campaign
      ? `channel selection ${selectionLabel}`
      : `${selectionLabel} channel selection`;
    const checks = new Array<ChannelCheck | undefined>(candidates.length);
    const streamCandidates: Array<{ candidate: ChannelCandidate; index: number }> = [];
    let trustedDirectoryCandidates = 0;
    let streamHits = 0;
    signal?.throwIfAborted();
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const prechecked = precheckedStreams?.get(candidate.username.toLowerCase());
      if (prechecked) {
        checks[index] = {
          ...prechecked,
          categoryMatches: twitchStreamCategoryMatches(prechecked.candidate.categoryId, campaign),
          candidate: { ...candidate, ...prechecked.candidate },
        };
        continue;
      }
      // A listing that says live is trusted, unless a stream-down push says the
      // stream since ended (#759): then the stream is checked.
      if (
        candidate.live === true
        && candidate.isAclMatch === false
        && candidate.broadcastId
        && !this.streamEndReported(candidate.channelId)
      ) {
        trustedDirectoryCandidates += 1;
        this.discoveryState.lastStreams.saw(candidate.username, {
          id: candidate.channelId,
          stream: {
            id: candidate.broadcastId,
            game: { id: candidate.categoryId, name: candidate.categoryName },
          },
        });
        checks[index] = {
          live: true,
          categoryMatches: twitchStreamCategoryMatches(candidate.categoryId, campaign),
          candidate,
        };
      } else {
        const user = campaign && this.discoveryState.streams.get(candidate);
        if (user) {
          checks[index] = this.streamCheck(candidate, user, campaign);
          streamHits++;
        } else streamCandidates.push({ candidate, index });
      }
    }
    const streamCheckResult = await this.batchStreamInfoChecks(
      streamCandidates.map(({ candidate }) => candidate),
      campaign,
      signal,
    );
    const streamIndexes = new Map(
      streamCandidates.map(({ candidate, index }) => [candidate.username.toLowerCase(), index]),
    );
    const recordStream = (check: ChannelCheck) => {
      const login = check.candidate.username.toLowerCase();
      const index = streamIndexes.get(login);
      if (index !== undefined) checks[index] = check;
      return login;
    };
    const answered = new Set(streamCheckResult.checks.map(recordStream));
    const { unread, asked, ...alone } = await this.checkUnanswered(
      streamCandidates
        .map(({ candidate }) => candidate)
        .filter(({ username }) => !answered.has(username.toLowerCase())),
      campaign,
      { signal, watched, setAside },
    );
    alone.checks.forEach(recordStream);
    const settled = new Set(alone.checks);
    const singleFallbacks = streamCheckResult.singleFallbacks + asked;
    // Without strict validation the matches map stays empty, so every candidate
    // reads `undefined` below and passes on live/category evidence alone.
    const availabilityResult =
      campaign && this.strictAvailabilityFor(campaign)
        ? await this.batchCampaignAvailability(
            checks.flatMap((check) =>
              check?.live
              && check.categoryMatches
              && check.candidate.channelId
              && check.candidate.broadcastId
                ? [
                    {
                      channelId: check.candidate.channelId,
                      channelLogin: check.candidate.username,
                      broadcastId: check.candidate.broadcastId,
                    },
                  ]
                : [],
            ),
            campaign.id,
            signal,
          )
        : {
            matches: new Map<string, boolean | undefined>(),
            batchRequests: 0,
            singleFallbacks: 0,
            cacheHits: 0,
            cacheMisses: 0,
            cacheExpirations: 0,
            broadcastInvalidations: 0,
            progressOverrides: 0,
          };

    let checked = 0;
    let winnerFallbacks = 0;
    let strictRejections = 0;
    // An ordinary selection writes nothing: it runs for every campaign on every
    // refresh, and the refresh reports the totals and the campaigns left without
    // a channel.
    const reportSelectionFinished = () => {
      const duration = Date.now() - startedAt;
      if (duration < SLOW_SELECTION_MS && winnerFallbacks + strictRejections === 0) return;
      const mode = this.options.strictCampaignAvailability
        ? "strict campaign availability"
        : "trusted discovery sources";
      const streamInfoBatches = streamCheckResult.batchRequests;
      const summary = [
        `${streamCandidates.length} candidates batch-checked`,
        `${streamHits} stream cache hits`,
        `${checked} candidates evaluated`,
        `${streamInfoBatches} StreamInfo batch requests`,
        `${singleFallbacks} StreamInfo single fallbacks`,
        `${unread} channels Twitch did not answer for`,
        `${availabilityResult.batchRequests} AvailableDrops batch requests`,
        `${availabilityResult.singleFallbacks} AvailableDrops single fallbacks`,
        `${availabilityResult.cacheHits} availability cache hits`,
        `${availabilityResult.cacheMisses} availability cache misses`,
        `${availabilityResult.cacheExpirations} availability cache expirations`,
        `${availabilityResult.broadcastInvalidations} availability broadcast invalidations`,
        `${availabilityResult.progressOverrides} progress-confirmed availability overrides`,
        `${trustedDirectoryCandidates} directory candidates trusted`,
        `${winnerFallbacks} winner fallbacks`,
        `${strictRejections} candidates rejected by strict availability`,
      ]
        .filter((count) => !count.startsWith("0 "))
        .join(", ");
      diagnostic(
        this.emit,
        "debug",
        `Twitch ${selectionDescription} finished in ${duration}ms (${mode}, ${summary})`,
        "twitch",
      );
    };
    const observations = (): ChannelCheck[] =>
      checks.flatMap((check) => {
        if (!check) return [];
        return [
          {
            ...check,
            campaignMatches:
              campaign
              && check.candidate.channelId
              && availabilityResult.matches.has(check.candidate.channelId)
                ? availabilityResult.matches.get(check.candidate.channelId)
                : check.campaignMatches,
          },
        ];
      });
    for (let index = 0; index < checks.length; index += 1) {
      const check = checks[index];
      if (!check) continue;
      checked += 1;
      if (!check.live || !check.categoryMatches) continue;
      let campaignMatches: boolean | undefined;
      let selectedCandidate = check.candidate;
      if (campaign && !check.candidate.channelId && !settled.has(check)) {
        winnerFallbacks += 1;
        const confirmed = await this.checkChannel(check.candidate, { campaign, signal });
        checks[index] = confirmed;
        if (!confirmed.live || !confirmed.categoryMatches || confirmed.campaignMatches === false)
          continue;
        selectedCandidate = confirmed.candidate;
        campaignMatches = confirmed.campaignMatches;
      } else if (campaign && check.candidate.channelId) {
        campaignMatches = availabilityResult.matches.get(check.candidate.channelId);
      }
      if (campaignMatches === false) {
        strictRejections += 1;
        continue;
      }
      reportSelectionFinished();
      return {
        checked: candidates.length,
        observations: observations(),
        ...(unread > 0 ? { unread } : {}),
        metrics: {
          cacheHits: availabilityResult.cacheHits + streamHits,
          cacheMisses: availabilityResult.cacheMisses,
          batchRequests: streamCheckResult.batchRequests + availabilityResult.batchRequests,
          singleFallbacks: singleFallbacks + availabilityResult.singleFallbacks + winnerFallbacks,
        },
        channel: {
          ...selectedCandidate,
          live: true,
        },
      };
    }
    reportSelectionFinished();
    return {
      checked: candidates.length,
      observations: observations(),
      ...(unread > 0 ? { unread } : {}),
      metrics: {
        cacheHits: availabilityResult.cacheHits + streamHits,
        cacheMisses: availabilityResult.cacheMisses,
        batchRequests: streamCheckResult.batchRequests + availabilityResult.batchRequests,
        singleFallbacks: singleFallbacks + availabilityResult.singleFallbacks + winnerFallbacks,
      },
    };
  }

  private async batchCampaignAvailability(
    candidates: readonly TwitchAvailabilityCandidate[],
    campaignId: string,
    signal?: AbortSignal,
    probe?: TwitchKnownChannelProbe,
  ): Promise<{
    matches: Map<string, boolean | undefined>;
    batchRequests: number;
    singleFallbacks: number;
    cacheHits: number;
    cacheMisses: number;
    cacheExpirations: number;
    broadcastInvalidations: number;
    progressOverrides: number;
  }> {
    if (this.needsParticipation(campaignId)) {
      const { matches, reads } = await this.rewardCampaignParticipation(
        candidates.map((candidate) => candidate.channelId),
        campaignId,
        false,
        signal,
      );
      return {
        matches,
        batchRequests: reads,
        singleFallbacks: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheExpirations: 0,
        broadcastInvalidations: 0,
        progressOverrides: 0,
      };
    }
    const matches = new Map<string, boolean | undefined>();
    const uncached: TwitchAvailabilityCandidate[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;
    let cacheExpirations = 0;
    let broadcastInvalidations = 0;
    let progressOverrides = 0;
    for (const candidate of candidates) {
      if (matches.has(candidate.channelId)) continue;
      if (this.discoveryState.hasProgressConfirmedAvailability(candidate.channelId, campaignId)) {
        progressOverrides += 1;
        matches.set(candidate.channelId, true);
        continue;
      }
      const lookup = this.discoveryState.cachedChannelAvailability(
        candidate.channelId,
        candidate.broadcastId,
        campaignId,
      );
      if (lookup.status === "hit") {
        cacheHits += 1;
        matches.set(candidate.channelId, lookup.campaignIds.has(campaignId));
        continue;
      }
      if (probe) {
        if (probe.rateLimited || probe.attemptedAvailability.has(candidate.channelId)) continue;
        probe.attemptedAvailability.add(candidate.channelId);
      }
      if (lookup.status === "expired") cacheExpirations += 1;
      else if (lookup.status === "broadcast_changed") broadcastInvalidations += 1;
      else cacheMisses += 1;
      uncached.push(candidate);
    }
    if (!probe && uncached.length === 1) {
      const candidate = uncached[0];
      // checkCampaignAvailability does not get to classify this lookup itself:
      // the loop above already read this entry, so a second read here would
      // either repeat an expired negative lookup while retained or see a plain
      // miss after the whole snapshot expires — the classification above is
      // the only correct one available.
      const metrics = { checks: 0, cacheHits: 0 };
      matches.set(
        candidate.channelId,
        await this.checkCampaignAvailability(
          candidate.channelId,
          candidate.broadcastId,
          campaignId,
          candidate.channelLogin,
          signal,
          metrics,
        ),
      );
      return {
        matches,
        batchRequests: 0,
        singleFallbacks: metrics.checks,
        cacheHits: cacheHits + metrics.cacheHits,
        cacheMisses,
        cacheExpirations,
        broadcastInvalidations,
        progressOverrides,
      };
    }
    const chunks = Array.from(
      { length: Math.ceil(uncached.length / GQL_BATCH_OPERATION_LIMIT) },
      (_, index) =>
        uncached.slice(index * GQL_BATCH_OPERATION_LIMIT, (index + 1) * GQL_BATCH_OPERATION_LIMIT),
    );
    const results = new Array<{
      matches: Map<string, boolean | undefined>;
      singleFallbacks: number;
    }>(chunks.length);
    let nextChunk = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(probe ? 1 : GQL_BATCH_CONCURRENCY, chunks.length) },
        async () => {
          while (!probe?.rateLimited) {
            const chunkIndex = nextChunk;
            nextChunk += 1;
            const chunk = chunks[chunkIndex];
            if (!chunk) return;
            signal?.throwIfAborted();
            results[chunkIndex] = await this.batchCampaignAvailabilityChunk(
              chunk,
              campaignId,
              signal,
              probe,
            );
          }
        },
      ),
    );
    const completed = results.filter((result) => result);
    for (const result of completed) {
      for (const [channelId, match] of result.matches) matches.set(channelId, match);
    }
    return {
      matches,
      batchRequests: completed.length,
      singleFallbacks: completed.reduce((total, result) => total + result.singleFallbacks, 0),
      cacheHits,
      cacheMisses,
      cacheExpirations,
      broadcastInvalidations,
      progressOverrides,
    };
  }

  private async batchCampaignAvailabilityChunk(
    candidates: readonly TwitchAvailabilityCandidate[],
    campaignId: string,
    signal?: AbortSignal,
    probe?: TwitchKnownChannelProbe,
  ): Promise<{
    matches: Map<string, boolean | undefined>;
    singleFallbacks: number;
  }> {
    const matches = new Map<string, boolean | undefined>();
    const fallback = async (candidate: TwitchAvailabilityCandidate): Promise<void> => {
      matches.set(
        candidate.channelId,
        await this.checkCampaignAvailability(
          candidate.channelId,
          candidate.broadcastId,
          campaignId,
          candidate.channelLogin,
          signal,
        ),
      );
    };
    // Captured once for the whole chunk, before the request starts — every
    // entry in this batch answers as of the same moment (see
    // TwitchAvailabilityRequestIdentity).
    const requestIdentity = this.discoveryState.availabilityRequestIdentity();
    const integrity = this.options.currentIntegrity?.();
    let raw: unknown;
    try {
      raw = await this.fetcher.fetchJson<unknown>(
        "https://gql.twitch.tv/gql",
        {
          method: "POST",
          headers: {
            "Accept": "*/*",
            "Accept-Language": "en-US",
            "Content-Type": "text/plain; charset=UTF-8",
            "Client-ID": this.options.clientId ?? TWITCH_CLIENT_ID,
            ...twitchIntegrityHeaders(integrity, this.options.userAgent),
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify(
            candidates.map((candidate) => ({
              operationName: "DropsHighlightService_AvailableDrops",
              variables: { channelID: candidate.channelId },
              extensions: {
                persistedQuery: {
                  version: 1,
                  sha256Hash: TWITCH_QUERIES.availableDropsHash,
                },
              },
            })),
          ),
        },
        this.emit,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (probe) {
        if (isSafeFetchError(error) && error.failure.status === 429) probe.rateLimited = true;
        return { matches, singleFallbacks: 0 };
      }
      if (authHealthFromError(error)) throw error;
      const message = errorMessage(error);
      for (const [index, candidate] of candidates.entries()) {
        diagnostic(
          this.emit,
          "debug",
          availableDropsEvidence(
            null,
            candidate,
            campaignId,
            `batch request index ${index} of ${candidates.length}`,
            `batch request failed: ${message}`,
          ),
          "twitch",
        );
        await fallback(candidate);
      }
      return { matches, singleFallbacks: candidates.length };
    }
    const transportFailure = twitchPageFetchError(raw);
    if (transportFailure) {
      if (probe) {
        if (transportFailure.status === 429) probe.rateLimited = true;
        return { matches, singleFallbacks: 0 };
      }
      for (const [index, candidate] of candidates.entries()) {
        diagnostic(
          this.emit,
          "debug",
          availableDropsEvidence(
            null,
            candidate,
            campaignId,
            `batch request index ${index} of ${candidates.length}`,
            "batch request rejected by the page fetch transport",
          ),
          "twitch",
        );
        await fallback(candidate);
      }
      return { matches, singleFallbacks: candidates.length };
    }
    const responses = Array.isArray(raw) ? raw : candidates.length === 1 ? [raw] : [];
    const listed: string[] = [];
    const unread: TwitchAvailabilityCandidate[] = [];
    for (const [index, candidate] of candidates.entries()) {
      const response = normalizeTwitchGqlResponse<TwitchAvailableDropsData>(responses[index]);
      const campaignIds = parseAvailableDropCampaigns(response, candidate.channelId);
      if (campaignIds?.has(campaignId)) listed.push(candidate.channelLogin);
      else
        diagnostic(
          this.emit,
          "debug",
          availableDropsEvidence(
            response,
            candidate,
            campaignId,
            `batch response index ${index} of ${candidates.length}`,
          ),
          "twitch",
        );
      if (!campaignIds) {
        if (!probe) unread.push(candidate);
        continue;
      }
      this.discoveryState.rememberChannelAvailability(
        candidate.channelId,
        candidate.broadcastId,
        campaignIds,
        requestIdentity,
      );
      matches.set(candidate.channelId, campaignIds.has(campaignId));
    }
    // One line for every channel that lists the campaign: in strict mode a line
    // each was most of the log. A login that reads like a secret would get it redacted.
    if (listed.length > 0)
      diagnostic(
        this.emit,
        "debug",
        `Twitch AvailableDrops evidence (${listed.length} of ${candidates.length} channels list campaign ${campaignId}): ${listed.map((login) => redactDiagnosticText(login)).join(", ")}`,
        "twitch",
      );
    // Last, because one of these can end the whole selection.
    for (const candidate of unread) await fallback(candidate);
    return { matches, singleFallbacks: unread.length };
  }

  // Reads the streams of these allow-listed channels, many to a request, into
  // the per-stream cache. Rejects only for an abort: a channel it leaves out is
  // checked with its campaign. Returns the requests it sent.
  private async readStreamsAhead(
    candidates: readonly ChannelCandidate[],
    signal?: AbortSignal,
  ): Promise<number> {
    const reads = this.discoveryState.streamReads;
    const cache = this.discoveryState.streams;
    const readLanguage = this.options.readStreamLanguages === true;
    let requests = 0;
    let unproven = false;
    const read = async (group: readonly ChannelCandidate[]): Promise<void> => {
      signal?.throwIfAborted();
      if (reads.paused) return;
      const generation = cache.generation;
      const at = Date.now();
      const logins = group.map(({ username }) => username.toLowerCase());
      requests += 1;
      try {
        let failure: TwitchGqlFailure | undefined;
        const { data, errors } = await this.gql<{ users?: unknown }>(
          STREAM_USERS_OPERATION,
          "",
          { logins },
          streamUsersQuery(readLanguage),
          // Anonymous, like the StreamInfo checks.
          "omit",
          this.emit,
          signal,
        ).catch((error: unknown) => {
          if (!(error instanceof TwitchGqlFailure) || !error.answer) throw error;
          failure = error;
          return error.answer as TwitchGqlResponse<{ users?: unknown }>;
        });
        const answers = parseTwitchStreamUsers(data?.users, logins, readLanguage, errors);
        if (!answers)
          throw failure ?? new TwitchGqlFailure("platform", "the answer has no usable channels");
        if (answers.size === 0)
          throw new TwitchGqlFailure("network", failure?.message ?? "no channel has an answer");
        if (!reads.confirmed) {
          // With every channel offline, right and wrong look the same.
          unproven = ![...answers.values()].some((user) => user?.stream);
          if (unproven) return;
          requests += 1;
          await this.confirmStreams(group, answers, signal);
        }
        reads.answered(logins, answers);
        for (const [index, login] of logins.entries()) {
          const user = answers.get(login);
          if (user !== undefined && generation === cache.generation)
            this.discoveryState.lastStreams.saw(login, user);
          if (user) cache.remember(group[index], user, generation, at);
          else if (user === null) cache.rememberMissing(group[index], at);
        }
      } catch (error) {
        signal?.throwIfAborted();
        this.groupedReadFailed(reads, "channels", error);
      }
    };
    // One at a time, and not used, until one proved right.
    let next = 0;
    while (!reads.confirmed && !reads.paused && next < candidates.length)
      await read(candidates.slice(next, (next += STREAM_USERS_BATCH)));
    if (unproven && !reads.confirmed) reads.rest();
    await inGroups(candidates.slice(next), STREAM_USERS_BATCH, GQL_BATCH_CONCURRENCY, read);
    return requests;
  }

  // Compares some of these answers, live channels first, with one StreamInfo
  // batch. Throws when that says something else, so a grouped answer that is
  // well-formed but wrong is not used.
  private async confirmStreams(
    group: readonly ChannelCandidate[],
    answers: ReadonlyMap<string, StreamUser | null>,
    signal?: AbortSignal,
  ): Promise<void> {
    const grouped = group.flatMap((candidate) => {
      const user = answers.get(candidate.username.toLowerCase());
      return user ? [this.streamCheck(candidate, user)] : [];
    });
    const sample = [
      ...grouped.filter(({ live }) => live).slice(0, GQL_BATCH_OPERATION_LIMIT / 2),
      ...grouped.filter(({ live }) => !live),
    ].slice(0, GQL_BATCH_OPERATION_LIMIT);
    const byLogin = new Map(sample.map((check) => [check.candidate.username, check]));
    const { checks } = await this.batchStreamInfoChunk(
      group.filter(({ username }) => byLogin.has(username)),
      undefined,
      signal,
      { rateLimited: false, attemptedAvailability: new Set() },
    );
    if (checks.length === 0)
      throw new TwitchGqlFailure("network", "StreamInfo gave no answer to compare with");
    const differs = checks.filter((check) => {
      const other = byLogin.get(check.candidate.username);
      return (
        check.live !== other?.live
        || check.candidate.channelId !== other.candidate.channelId
        || check.candidate.broadcastId !== other.candidate.broadcastId
        || check.candidate.categoryId !== other.candidate.categoryId
      );
    });
    if (differs.length > 0)
      throw new TwitchGqlFailure(
        "platform",
        `StreamInfo says otherwise for ${differs.length} of ${checks.length} channels`,
      );
    this.discoveryState.streamReads.confirm();
  }

  private async batchStreamInfoChecks(
    candidates: readonly ChannelCandidate[],
    campaign: DropCampaign | undefined,
    signal?: AbortSignal,
    probe?: TwitchKnownChannelProbe,
  ): Promise<{
    checks: ChannelCheck[];
    singleFallbacks: number;
    checked: number;
    batchRequests: number;
  }> {
    const chunks = Array.from(
      { length: Math.ceil(candidates.length / GQL_BATCH_OPERATION_LIMIT) },
      (_, index) =>
        candidates.slice(
          index * GQL_BATCH_OPERATION_LIMIT,
          (index + 1) * GQL_BATCH_OPERATION_LIMIT,
        ),
    );
    const results = new Array<{ checks: ChannelCheck[]; singleFallbacks: number }>(chunks.length);
    let nextChunk = 0;
    let checked = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(probe ? 1 : GQL_BATCH_CONCURRENCY, chunks.length) },
        async () => {
          while (!probe?.rateLimited) {
            // Twitch is turning them away. What is not asked is left out.
            if (this.streamBatches.refused) return;
            const chunkIndex = nextChunk;
            nextChunk += 1;
            const chunk = chunks[chunkIndex];
            if (!chunk) return;
            signal?.throwIfAborted();
            checked += chunk.length;
            results[chunkIndex] = await this.batchStreamInfoChunk(chunk, campaign, signal, probe);
          }
        },
      ),
    );
    const completed = results.filter((result) => result);
    return {
      checks: completed.flatMap((result) => result.checks),
      singleFallbacks: completed.reduce((total, result) => total + result.singleFallbacks, 0),
      checked,
      batchRequests: completed.length,
    };
  }

  private async batchStreamInfoChunk(
    candidates: readonly ChannelCandidate[],
    campaign: DropCampaign | undefined,
    signal?: AbortSignal,
    probe?: TwitchKnownChannelProbe,
    retried = false,
  ): Promise<{ checks: ChannelCheck[]; singleFallbacks: number }> {
    const cache = this.discoveryState.streams;
    const generation = cache.generation;
    const at = Date.now();
    // Only where the answer ranks a campaign's channels. A repeated batch and the
    // single checks never ask for it, so a problem with that one field costs the
    // preference and not the channel.
    const query =
      this.options.readStreamLanguages && !retried && (campaign || probe?.ranksChannels)
        ? STREAM_INFO_LANGUAGE_QUERY
        : STREAM_INFO_QUERY;
    let raw: unknown;
    let failure: { status?: number; message: string } | undefined;
    try {
      raw = await this.fetcher.fetchJson<unknown>(
        "https://gql.twitch.tv/gql",
        {
          method: "POST",
          credentials: "omit",
          headers: {
            "Accept": "*/*",
            "Accept-Language": "en-US",
            "Content-Type": "text/plain; charset=UTF-8",
            "Client-ID": this.options.clientId ?? TWITCH_CLIENT_ID,
            ...(this.options.userAgent ? { "User-Agent": this.options.userAgent } : {}),
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify(
            candidates.map((candidate) => ({
              operationName: "StreamInfo",
              variables: { channel: candidate.username },
              query,
            })),
          ),
        },
        this.emit,
      );
      failure =
        twitchPageFetchError(raw)
        ?? (Array.isArray(raw) || candidates.length === 1
          ? undefined
          : { message: "the answer was not a batch" });
    } catch (error) {
      signal?.throwIfAborted();
      failure = {
        status: isSafeFetchError(error) ? error.failure.status : undefined,
        message: errorMessage(error),
      };
    }
    if (failure && probe) {
      if (failure.status === 429) probe.rateLimited = true;
      return { checks: [], singleFallbacks: 0 };
    }
    const responses = Array.isArray(raw) ? raw : candidates.length === 1 ? [raw] : [];
    const entries = candidates.map((_, index) =>
      normalizeTwitchGqlResponse<TwitchStreamInfoData>(responses[index]),
    );
    // One channel left unanswered may be the channel's fault. All of them is not.
    const answered = !entries.every(failedStreamEntry);
    // An optional read just leaves them out.
    if (!probe && !answered && candidates.length > 1)
      failure ??= { message: "it answered for none of the channels" };
    // The request failed, not its channels: asking for each of them again would
    // answer a refusal with twenty times the requests. A rate limit is not even
    // retried once, nor is anything after one, and for a single channel its check
    // alone is the retry.
    if (
      !retried
      && candidates.length > 1
      && failure
      && failure.status !== 429
      && !this.streamBatches.refused
    )
      return this.batchStreamInfoChunk(candidates, campaign, signal, probe, true);
    if (failure) {
      if (this.streamBatches.unanswered(failure.status))
        diagnostic(
          this.emit,
          "warn",
          `Twitch is not answering stream checks; no more batches this refresh, and most channels keep their last known state: ${failure.message}`,
          "twitch",
        );
      return { checks: [], singleFallbacks: 0 };
    }
    if (!probe && answered) this.streamBatches.answered();
    const checks: ChannelCheck[] = [];
    let singleFallbacks = 0;
    for (const [index, candidate] of candidates.entries()) {
      const response = entries[index];
      // checkUnanswered reads the channels whose entry failed.
      if (failedStreamEntry(response)) continue;
      const user = response?.data?.user;
      if (probe && user?.stream === undefined) continue;
      this.discoveryState.rememberStream(candidate.username, user ?? null, generation);
      if (!user) {
        singleFallbacks += 1;
        checks.push(await this.checkChannel(candidate, { campaign, signal }));
        continue;
      }
      if (!probe && campaign && !signal?.aborted) cache.remember(candidate, user, generation, at);
      checks.push(this.streamCheck(candidate, user, campaign));
    }
    return { checks, singleFallbacks };
  }

  // Channels Twitch left unanswered, in a batch it refused or in one it answered
  // in part. The watched one is asked about alone, and so are a few others a
  // refresh, until one will do for the campaign. Its other channels keep their
  // last answer while that is recent. The Watchlist reports only channels that
  // were answered for.
  private async checkUnanswered(
    candidates: readonly ChannelCandidate[],
    campaign: DropCampaign | undefined,
    { signal, watched, setAside }: CandidateSelectionOptions,
  ): Promise<{ checks: ChannelCheck[]; asked: number; unread: number }> {
    const { lastStreams } = this.discoveryState;
    // Whether each channel offers the campaign is checked too, once they are all
    // read. Being live then settles nothing, and asking again about the ones that
    // are would keep the search from reaching a channel that does offer it.
    const strict = campaign !== undefined && this.strictAvailabilityFor(campaign);
    const isWatched = ({ username }: ChannelCandidate) =>
      username.toLowerCase() === watched?.username;
    const recent = ({ username }: ChannelCandidate) =>
      lastStreams.get(username, LAST_ANSWER_MAX_AGE_MS);
    const isSetAside = ({ username }: ChannelCandidate) =>
      setAside?.has(username.toLowerCase()) === true;
    // Any live channel will do for a campaign, and one last seen live is the
    // likeliest. The Watchlist keeps the user's order.
    const place = (candidate: ChannelCandidate) => {
      if (isWatched(candidate)) return 0;
      if (isSetAside(candidate)) return 4;
      const stream = campaign && recent(candidate)?.stream;
      return stream ? (stream.id ? 1 : 2) : 3;
    };
    const checks: ChannelCheck[] = [];
    let asked = 0;
    let others = 0;
    let unread = 0;
    let found = false;
    for (const candidate of [...candidates].sort((a, b) => place(a) - place(b))) {
      const watching = isWatched(candidate);
      const earning = watching && watched?.earning === true;
      // Minutes that go on rising say the stream is live, however old the answer.
      const last = () =>
        earning ? lastStreams.get(candidate.username, Number.POSITIVE_INFINITY) : recent(candidate);
      const settles = (check: ChannelCheck) => {
        // A page does not say what a channel offers, but minutes that rose on it do.
        const offers = () =>
          check.campaignMatches
          ?? this.discoveryState.hasProgressConfirmedAvailability(
            check.candidate.channelId ?? "",
            campaign?.id ?? "",
          );
        const willDo = !isSetAside(candidate) && (!watching || earning) && (!strict || offers());
        found ||= check.live && check.categoryMatches && willDo;
        checks.push(check);
      };
      // Another campaign of this refresh asked about it.
      const fresh = lastStreams.get(candidate.username, ALONE_REUSE_MS);
      if (fresh) {
        settles(this.streamCheck(candidate, fresh, campaign));
        continue;
      }
      const mayBeLive = strict ? !last() : last()?.stream !== null;
      const worthAsking = !found && mayBeLive && others < ALONE_PER_LIST;
      if (watching || (worthAsking && this.streamBatches.takeAlone(!campaign))) {
        signal?.throwIfAborted();
        asked += 1;
        if (!watching) others += 1;
        const check = this.streamBatches.singlesRefused
          ? await this.checkChannelFromPage(
              candidate,
              campaign,
              "stream checks are refused",
              signal,
            )
          : await this.checkChannel(candidate, { campaign, signal });
        if (!check.unanswered) {
          settles(check);
          continue;
        }
        this.streamBatches.pagesRefused = true;
        // Nothing says that the watched channel is live, so it counts as offline
        // once more, and the watch leaves after a few of these.
        if (watching && !(earning && last()?.stream)) {
          checks.push(check);
          continue;
        }
      }
      unread += 1;
      const known = campaign && last();
      if (known) checks.push(this.streamCheck(candidate, known, campaign));
    }
    for (const check of checks)
      if (check.live && !check.candidate.broadcastId) check.broadcastUnknown = true;
    return { checks, asked, unread };
  }

  private streamCheck(
    candidate: ChannelCandidate,
    user: StreamUser,
    campaign?: DropCampaign,
  ): ChannelCheck {
    const stream = user.stream;
    const categoryId = stream?.game?.id;
    const language = twitchStreamLanguage(user.broadcastSettings?.language);
    return {
      live: Boolean(stream),
      ...(!stream && this.streamEndReported(user.id ?? candidate.channelId)
        ? { offlineConfirmed: true }
        : {}),
      categoryMatches: twitchStreamCategoryMatches(categoryId, campaign),
      candidate: {
        ...candidate,
        displayName: user.displayName ?? candidate.displayName,
        profileImageUrl: safeHttpsUrl(user.profileImageURL) ?? candidate.profileImageUrl,
        categoryId: categoryId ?? candidate.categoryId,
        categoryName: stream?.game?.name ?? candidate.categoryName,
        viewerCount: stream?.viewersCount ?? candidate.viewerCount,
        ...(language ? { language } : {}),
        channelId: user.id ?? candidate.channelId,
        broadcastId: stream?.id ?? candidate.broadcastId,
        live: Boolean(stream),
      },
    };
  }

  // Whether the Hermes playback topic said this channel's stream ended (#759).
  // An offline check it agrees with ends the watch at once (offlineConfirmed).
  private streamEndReported(channelId: string | undefined): boolean {
    return channelId !== undefined && this.discoveryState.streamDownReported(channelId);
  }

  async checkChannel(
    channel: ChannelCandidate,
    { campaign, signal }: AdapterOperationOptions & { campaign?: DropCampaign } = {},
  ): Promise<ChannelCheck> {
    const cache = this.discoveryState.streams;
    const at = Date.now();
    try {
      const { generation } = this.discoveryState.streams;
      const response = await this.gql<TwitchStreamInfoData>(
        "StreamInfo",
        TWITCH_QUERIES.streamInfoHash,
        { channel: channel.username },
        STREAM_INFO_QUERY,
        // Anonymous: this is public data, and logged-in GQL calls without an
        // integrity token are rejected (which would mask the channel as live).
        "omit",
        this.emit,
        signal,
      );
      // No such login: an answer to keep, or every campaign would ask again.
      if (campaign && response.data?.user === null) cache.rememberMissing(channel, at);
      const stream = response.data?.user?.stream;
      const channelId = response.data?.user?.id;
      const actualCategoryId = stream?.game?.id;
      const categoryMatches = twitchStreamCategoryMatches(
        actualCategoryId,
        campaign,
        channel.categoryId,
      );
      const broadcastId = stream?.id;
      const user = response.data?.user;
      if (user !== undefined)
        this.discoveryState.rememberStream(channel.username, user, generation);
      // Gated on strict validation for the same reason as selectCandidateChannel:
      // this path also re-verifies the channel already being watched, so an
      // un-gated negative would stop farming mid-session (#400).
      const campaignMatches =
        stream
        && categoryMatches
        && campaign
        && channelId
        && broadcastId
        && this.strictAvailabilityFor(campaign)
          ? await this.checkCampaignAvailability(
              channelId,
              broadcastId,
              campaign.id,
              channel.username,
              signal,
            )
          : undefined;
      return {
        live: Boolean(stream),
        ...(!stream && this.streamEndReported(channelId ?? channel.channelId)
          ? { offlineConfirmed: true }
          : {}),
        categoryMatches,
        campaignMatches,
        reason: !stream
          ? "Twitch channel is offline"
          : campaignMatches === false
            ? "Twitch campaign is not available on this channel"
            : undefined,
        candidate: {
          ...channel,
          displayName: response.data?.user?.displayName ?? channel.displayName,
          profileImageUrl:
            safeHttpsUrl(response.data?.user?.profileImageURL) ?? channel.profileImageUrl,
          categoryId: actualCategoryId ?? channel.categoryId,
          categoryName: stream?.game?.name ?? channel.categoryName,
          viewerCount: stream?.viewersCount ?? channel.viewerCount,
          channelId: channelId ?? channel.channelId,
          broadcastId: broadcastId ?? channel.broadcastId,
        },
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (leftUnanswered(error)) this.streamBatches.singlesRefused = true;
      return this.checkChannelFromPage(channel, campaign, error, signal);
    }
  }

  async selectRewardLane(
    campaign: DropCampaign,
    track: string,
    lane: string,
    { signal }: AdapterOperationOptions = {},
  ): Promise<void> {
    const known = campaign.laneChoices?.some(
      (choice) => choice.track === track && choice.lanes.some((option) => option.lane === lane),
    );
    if (!known) throw new Error(`${campaign.name} has no lane ${lane} on track ${track}`);
    const response = await this.gqlWithIntegrityRetry<{
      setTrackSelection?: { error?: string | null } | null;
    }>(
      "SetRewardTrackSelection",
      "",
      { input: { track, lane } },
      TWITCH_SET_TRACK_SELECTION_MUTATION,
      undefined,
      this.emit,
      signal,
    );
    this.discoveryState.rewardCampaigns.forgetLanes();
    const error = response.data?.setTrackSelection?.error;
    if (error) throw new Error(`Twitch refused the lane: ${error}`);
    if (!response.data?.setTrackSelection) throw new Error("Twitch did not answer the lane change");
  }

  // A sitewide campaign is never among the campaigns a channel advertises, so
  // the per-channel lookup could only ever reject it. A reward campaign that
  // runs only on participating channels is always checked, whatever the
  // setting: a channel that does not run it earns nothing (#1073).
  private strictAvailabilityFor(campaign: DropCampaign): boolean {
    if (this.needsParticipation(campaign.id)) return true;
    return Boolean(this.options.strictCampaignAvailability) && !campaign.sitewide;
  }

  private needsParticipation(campaignId: string): boolean {
    return this.discoveryState.rewardCampaigns.needsParticipation(campaignId);
  }

  // A reward group is claimed through the drops tray, whose statuses decide
  // success (#904), whether or not the campaign is sitewide.
  private isRewardCampaign(campaign: DropCampaign): boolean {
    return (
      Boolean(campaign.sitewide)
      || this.discoveryState.rewardCampaigns.isRewardCampaign(campaign.id)
    );
  }

  // Whether each channel runs a reward campaign that needs participating
  // channels (#1073). AvailableDrops never lists reward campaigns, so the
  // channel's drops tray is the check: a recent read answers at once, and at
  // most PARTICIPATION_TRAY_CHECK_LIMIT channels are read per call. A channel
  // left unread counts as not running it, so a selection never settles on an
  // unconfirmed channel; the next selection reads the next ones, as the ones
  // read are remembered. A failed read answers `onFailure`.
  //
  // A campaign that names its channels (#1530) comes here before its progress is
  // known, so its tray must also report something left to earn. One of its few
  // channels not listing it is asked again soon, not in an hour: the stream may
  // have only just started.
  private async rewardCampaignParticipation(
    channelIds: readonly string[],
    campaignId: string,
    onFailure: false | undefined,
    signal?: AbortSignal,
  ): Promise<{ matches: Map<string, boolean | undefined>; reads: number }> {
    const cache = this.discoveryState.rewardCampaigns;
    const structure = cache.lastStructure(campaignId);
    const named = structure && rewardCampaignChannels(structure).length > 0 ? structure : undefined;
    const earns = (channelId: string, listed: boolean): boolean =>
      listed && (!named || hasGroupLeftToEarn(named, cache.trayProgress(channelId)));
    const matches = new Map<string, boolean | undefined>();
    let reads = 0;
    for (const channelId of channelIds) {
      if (matches.has(channelId)) continue;
      const known = cache.participates(
        channelId,
        campaignId,
        Date.now(),
        named ? TRAY_FRESH_MS : undefined,
      );
      if (known !== undefined) {
        matches.set(channelId, earns(channelId, known));
        continue;
      }
      if (reads >= PARTICIPATION_TRAY_CHECK_LIMIT) {
        matches.set(channelId, false);
        continue;
      }
      reads += 1;
      try {
        const { listed } = await this.channelCampaignProgress(cache, channelId, signal);
        matches.set(channelId, earns(channelId, listed.has(campaignId)));
      } catch (error) {
        signal?.throwIfAborted();
        diagnostic(
          this.emit,
          "warn",
          `Twitch drops tray for channel ${channelId} failed; cannot confirm it runs reward campaign ${campaignId}: ${errorMessage(error)}`,
          "twitch",
        );
        matches.set(channelId, onFailure);
      }
    }
    return { matches, reads };
  }

  private async checkCampaignAvailability(
    channelId: string,
    broadcastId: string,
    campaignId: string,
    channelLogin: string,
    signal?: AbortSignal,
    metrics?: { checks: number; cacheHits: number },
  ): Promise<boolean | undefined> {
    if (this.needsParticipation(campaignId)) {
      // A failed read leaves the watch alone (#400) rather than ending it.
      const { matches } = await this.rewardCampaignParticipation(
        [channelId],
        campaignId,
        undefined,
        signal,
      );
      return matches.get(channelId);
    }
    if (this.discoveryState.hasProgressConfirmedAvailability(channelId, campaignId)) return true;
    const lookup = this.discoveryState.cachedChannelAvailability(
      channelId,
      broadcastId,
      campaignId,
    );
    if (lookup.status === "hit") {
      if (metrics) metrics.cacheHits += 1;
      return lookup.campaignIds.has(campaignId);
    }

    // Captured before the request starts: a concurrent identity switch that
    // finishes first must make the write below a no-op, not a stale cache
    // entry (see TwitchAvailabilityRequestIdentity).
    const requestIdentity = this.discoveryState.availabilityRequestIdentity();
    try {
      if (metrics) metrics.checks += 1;
      const response = await this.gqlWithIntegrityRetry<TwitchAvailableDropsData>(
        "DropsHighlightService_AvailableDrops",
        TWITCH_QUERIES.availableDropsHash,
        { channelID: channelId },
        undefined,
        undefined,
        this.emit,
        signal,
      );
      diagnostic(
        this.emit,
        "debug",
        availableDropsEvidence(
          response,
          { channelId, channelLogin, broadcastId },
          campaignId,
          "single response",
        ),
        "twitch",
      );
      const campaignIds = parseAvailableDropCampaigns(response, channelId);
      if (!campaignIds) {
        diagnostic(
          this.emit,
          "debug",
          `Twitch did not return available campaign data for ${channelLogin}; using live/category validation`,
          "twitch",
        );
        return undefined;
      }

      this.discoveryState.rememberChannelAvailability(
        channelId,
        broadcastId,
        campaignIds,
        requestIdentity,
      );
      return campaignIds.has(campaignId);
    } catch (error) {
      signal?.throwIfAborted();
      if (authHealthFromError(error)) throw error;
      const message = errorMessage(error);
      diagnostic(
        this.emit,
        "debug",
        availableDropsEvidence(
          null,
          { channelId, channelLogin, broadcastId },
          campaignId,
          "single response",
          `single request failed: ${message}`,
        ),
        "twitch",
      );
      diagnostic(
        this.emit,
        "debug",
        `Could not confirm available Twitch campaigns for ${channelLogin}; using live/category validation: ${message}`,
        "twitch",
      );
      return undefined;
    }
  }

  async resolveChannels(
    ids: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<Record<string, ChannelIdentity>> {
    const wanted = [...new Set(ids.filter((id) => /^\d{1,20}$/.test(id)))].slice(
      0,
      CHANNEL_IDENTITIES_MAX,
    );
    if (wanted.length === 0) return {};
    // Anonymous, like category search: public data, sent inline.
    const response = await this.gql<{
      users?: Array<{
        id?: string;
        login?: string;
        displayName?: string;
        profileImageURL?: string;
      } | null>;
    }>(
      "ChannelIdentities",
      "",
      { ids: wanted },
      CHANNEL_IDENTITIES_QUERY,
      "omit",
      this.emit,
      signal,
    );
    const resolved: Record<string, ChannelIdentity> = {};
    for (const user of response.data?.users ?? []) {
      if (!user?.id || !user.login || !wanted.includes(user.id)) continue;
      const imageUrl = safeHttpsUrl(user.profileImageURL);
      resolved[user.id] = {
        login: user.login,
        ...(user.displayName ? { displayName: user.displayName } : {}),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }
    return resolved;
  }

  async searchCategories(query: string): Promise<CategorySelection[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    // Anonymous: public data, and logged-in GQL without an integrity token is
    // rejected. Passing the inline query skips the persisted-hash attempt.
    const response = await this.gql<TwitchSearchCategoriesData>(
      "SearchCategories",
      "",
      { query: trimmed },
      SEARCH_CATEGORIES_QUERY,
      "omit",
    );
    return (response.data?.searchCategories?.edges ?? [])
      .map(
        (edge): CategorySelection => ({
          id: edge.node?.id ?? "",
          name: edge.node?.displayName ?? "",
          imageUrl: twitchBoxArtUrl(edge.node?.boxArtURL),
        }),
      )
      .filter((category) => category.id && category.name);
  }

  // The inventory of a refresh. A routine one asks only for the campaigns in
  // progress while the claim history of the last full read still stands.
  private async fetchCurrentInventory(
    routine: boolean | undefined,
    farmedCampaignId: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { claimHistory, rewardCampaigns } = this.discoveryState;
    const { progressQuery } = this.inventoryCapability;
    // A reward campaign is never in the inventory, so there is nothing to miss.
    const farmedDrop =
      farmedCampaignId && !rewardCampaigns.isRewardCampaign(farmedCampaignId)
        ? farmedCampaignId
        : undefined;
    let short: TwitchInventoryAnswer | undefined;
    if (progressQuery && routine && claimHistory.allowsShortRead(farmedDrop)) {
      let refusal: string | undefined;
      try {
        const answer = await this.gqlWithIntegrityRetry<unknown>(
          "Inventory",
          "",
          {},
          progressQuery,
          undefined,
          this.emit,
          signal,
        );
        if (this.inventoryCapability.matches(answer)) short = answer;
        else refusal = "the answer is not an inventory";
      } catch (error) {
        signal?.throwIfAborted();
        // Lost, signed out or turned away: a full read would fare the same, so the
        // refresh fails as it does for one, without a second request.
        if (!refusesQuery(error)) {
          this.reportShortInventoryPause(claimHistory.noteFailure(), errorMessage(error));
          throw error;
        }
        refusal = errorMessage(error);
      }
      const joined = short && claimHistory.join(short);
      if (joined) return joined;
      if (refusal) this.reportShortInventoryPause(claimHistory.noteFailure(), refusal);
    }
    const inventory = await this.fetchInventory({ signal });
    if (!progressQuery || !this.inventoryCapability.matches(inventory)) claimHistory.forget();
    else if (claimHistory.remember(inventory, short))
      this.reportShortInventoryPause(
        claimHistory.noteFailure(),
        "its answer contradicts the full one",
      );
    return inventory;
  }

  private reportShortInventoryPause(pauseMs: number | undefined, reason: string): void {
    if (pauseMs === undefined) return;
    diagnostic(
      this.emit,
      "debug",
      `Twitch short inventory read failed twice in a row; reading the whole inventory for ${pauseMs / 60_000} minutes, and longer if it fails again: ${reason}`,
      "twitch",
    );
  }

  private async fetchInventory({
    variables = { ...this.inventoryCapability.variables },
    signal,
  }: {
    variables?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {}): Promise<unknown> {
    try {
      return await this.gqlWithIntegrityRetry<unknown>(
        "Inventory",
        this.inventoryCapability.hash,
        variables,
        undefined,
        undefined,
        this.emit,
        signal,
      );
    } catch (error) {
      if (!(error instanceof Error) || !/PersistedQueryNotFound/i.test(error.message)) throw error;
      diagnostic(
        this.emit,
        "debug",
        `GQL Inventory persisted query not found for ${this.inventoryCapability.id}; retrying with its inline query`,
        "twitch",
      );
      return this.gqlWithIntegrityRetry<unknown>(
        "Inventory",
        this.inventoryCapability.hash,
        variables,
        this.inventoryCapability.inlineQuery,
        undefined,
        this.emit,
        signal,
      );
    }
  }

  // Non-auth failures are tolerated, but reported: discovery has to tell
  // "Twitch says there are no campaigns" from "Twitch did not answer".
  private async fetchDashboard(
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ response: TwitchGqlResponse<TwitchDashboardData>; ok: boolean }> {
    try {
      const response = await this.gqlWithIntegrityRetry<TwitchDashboardData>(
        TWITCH_QUERIES.dashboard.operationName,
        TWITCH_QUERIES.dashboard.sha256Hash,
        variables,
        undefined,
        undefined,
        this.emit,
        signal,
      );
      return { response, ok: true };
    } catch (error) {
      signal?.throwIfAborted();
      if (authHealthFromError(error)) throw error;
      const message = errorMessage(error);
      diagnostic(
        this.emit,
        "warn",
        `Twitch drops dashboard request failed; reusing the last campaign list it returned: ${message}`,
        "twitch",
      );
      return { response: {}, ok: false };
    }
  }

  // A "claimable" reward can only be claimed once Twitch has released its real
  // drop-instance id (see parseTwitchReward). Until then, defer. An unlinked
  // campaign defers too: Twitch answers its claim with a success status but
  // grants nothing, so the drop would be claimed and reported again on every
  // fresh inventory. Linking the account makes it claim-ready. A campaign whose
  // link state is unknown (found only through AvailableDrops) is tried once;
  // if Twitch answers that the account is not connected, it waits too (#964).
  isClaimReady(reward: DropReward, campaign: DropCampaign): boolean {
    return (
      Boolean(reward.claimId)
      && campaign.accountLinked !== false
      && !(campaign.id && this.discoveryState.unlinkedClaimRefusedRecently(campaign.id))
    );
  }

  async claimReward(
    campaign: DropCampaign,
    reward: DropReward,
    { signal }: AdapterOperationOptions = {},
  ): Promise<boolean> {
    if (!reward.claimId) return false;

    diagnostic(
      this.emit,
      "debug",
      `Claiming ${reward.name} from ${campaign.name} (instance ${reward.claimId})`,
      "twitch",
    );
    // Claiming requires a valid Client-Integrity token, which we replay from the
    // live twitch.tv page (see src/core/twitchIntegrity.ts). Proactively ensure one
    // exists first so a tabless / no-tab session can still claim. This is a no-op
    // fast path when a token is already captured.
    await this.ensureIntegrity({ signal });

    // A successful claim changes what a detail read returns for this campaign
    // (`self { isClaimed dropInstanceID }`), so its reuse window ends here even
    // though nothing about discovery has run yet. Freshness only: the payload
    // stays available as outage retention until its normal expiry.
    const invalidateOnClaim = (claimed: boolean): boolean => {
      if (claimed && campaign.id) this.discoveryState.expireCampaignDetailsFreshness(campaign.id);
      return claimed;
    };

    try {
      return invalidateOnClaim(await this.runClaim(campaign, reward, signal));
    } catch (error) {
      const message = errorMessage(error);
      // Only integrity rejections are worth a refresh + retry; everything else
      // (e.g. an unexpected status or a stale id) propagates unchanged.
      if (!isIntegrityRejection(error)) throw error;
      diagnostic(
        this.emit,
        "warn",
        `Claim for ${reward.name} was rejected for integrity; refreshing the token and retrying once`,
        "twitch",
      );
      // Twitch rejected the token it was sent, so the local expiry says nothing:
      // only a forced refresh replaces it. Retry exactly once; a second failure
      // propagates.
      const rejectedToken = sentIntegrityToken(error);
      const retry = await refreshIntegrityForRetry(this.ensureIntegrity, rejectedToken, signal);
      if (retry.refreshed)
        return invalidateOnClaim(await this.runClaim(campaign, reward, signal, retry.integrity));
      throw new Error(
        `Twitch rejected the claim for ${reward.name} (${message}). Keep a logged-in twitch.tv tab open so the extension can capture a valid integrity token, then retry.`,
      );
    }
  }

  // Twitch granted nothing for a success-status claim because the campaign's
  // game account is not linked (#964). The claim loop stays quiet because the
  // reward carries guidance; isClaimReady holds the campaign back for a while
  // so the claim is not sent again on every tick.
  private reportUnlinkedClaimRefusal(campaign: DropCampaign, reward: DropReward): void {
    if (campaign.id) this.discoveryState.recordUnlinkedClaimRefusal(campaign.id);
    const url = safeHttpsUrl(campaign.accountLinkUrl) ?? TWITCH_DROPS_CAMPAIGNS_URL;
    reward.claimGuidance = { kind: "link_required", url };
    diagnostic(
      this.emit,
      "warn",
      `Cannot claim "${reward.name}" yet — Twitch granted nothing because ${campaign.name}'s game account is not linked. Link it at ${url} and LurkLoot will claim it.`,
      "twitch",
    );
  }

  private async runClaim(
    campaign: DropCampaign,
    reward: DropReward,
    signal?: AbortSignal,
    integrityOverride?: TwitchIntegrity,
  ): Promise<boolean> {
    // Before the answer: a claim whose answer is lost may still have been taken.
    this.discoveryState.claimHistory.expectClaim();
    const result = await this.gql<{ claimDropRewards?: TwitchClaimDropRewardsPayload | null }>(
      "DropsPage_ClaimDropRewards",
      TWITCH_QUERIES.claimHash,
      { input: { dropInstanceID: reward.claimId } },
      undefined,
      undefined,
      this.emit,
      signal,
      integrityOverride,
    );
    const payload = result.data?.claimDropRewards;
    const status = payload?.status;
    if (status === "ELIGIBLE_FOR_ALL" || status === "DROP_INSTANCE_ALREADY_CLAIMED") {
      if (this.isRewardCampaign(campaign) || !twitchClaimGrantedNothing(payload)) return true;
      this.reportUnlinkedClaimRefusal(campaign, reward);
      return false;
    }
    // A reward-campaign group is claimed through the drops tray, which also
    // counts a limited grant or an answer without a status as success (#904).
    if (
      this.isRewardCampaign(campaign)
      && result.data?.claimDropRewards
      && isTwitchRewardGroupClaimAccepted(status)
    )
      return true;
    // Surface the rejection instead of a silent false so the cause is visible in
    // the event log (e.g. an unexpected status, integrity, or a stale id).
    throw new Error(`Twitch refused claim for ${reward.name}: status=${status ?? "unknown"}`);
  }

  async claimChannelPoints(
    channel: ChannelCandidate,
    {
      signal,
      claimId: providedClaimId,
      channelId: providedChannelId,
      onBalance,
      bestEffort,
    }: ChannelPointsClaimOptions = {},
  ): Promise<boolean> {
    let claimId = providedClaimId;
    let channelId = providedChannelId;
    if (!claimId || !channelId) {
      const lookup = [
        "ChannelPointsContext",
        TWITCH_QUERIES.channelPointsHash,
        { channelLogin: channel.username },
        undefined,
        undefined,
        this.emit,
        signal,
      ] as const;
      const context = bestEffort
        ? await this.gql<TwitchChannelPointsData>(...lookup)
        : await this.gqlWithIntegrityRetry<TwitchChannelPointsData>(...lookup);
      channelId = context.data?.community?.channel?.id;
      if (onBalance) this.handOverBalance(channel, context.data, onBalance);
      claimId = context.data?.community?.channel?.self?.communityPoints?.availableClaim?.id;
      if (!channelId || !claimId) return false;
      if (providedChannelId && channelId !== providedChannelId) return false;
    }

    // With whatever token is held: getting one could open a page.
    if (bestEffort) return await this.runChannelPointsClaim(claimId, channelId, signal);

    // Like a drop claim, this mutation is gated on Client-Integrity. Ensure one
    // exists first (a no-op fast path when a token is already captured), then
    // recover explicitly rather than through a generic transport retry — the
    // same claim id must never be replayed more than once.
    await this.ensureIntegrity({ signal });
    try {
      return await this.runChannelPointsClaim(claimId, channelId, signal);
    } catch (error) {
      if (!isIntegrityRejection(error)) throw error;
      diagnostic(
        this.emit,
        "warn",
        `Channel-points claim for ${channel.username} was rejected for integrity; refreshing the token and retrying once`,
        "twitch",
      );
      const rejectedToken = sentIntegrityToken(error);
      const retry = await refreshIntegrityForRetry(this.ensureIntegrity, rejectedToken, signal);
      if (!retry.refreshed) throw error;
      return await this.runChannelPointsClaim(claimId, channelId, signal, retry.integrity);
    }
  }

  // The claim check's answer carries the balance too. Showing it must never cost
  // the claim, so whatever its owner throws ends here.
  private handOverBalance(
    channel: ChannelCandidate,
    context: TwitchChannelPointsData | undefined,
    onBalance: NonNullable<ChannelPointsClaimOptions["onBalance"]>,
  ): void {
    const answered = context?.community?.channel;
    const points = twitchPointsBalance(answered?.self?.communityPoints?.balance);
    const accountId = context?.currentUser?.id;
    if (points === undefined || !accountId) return;
    try {
      onBalance({
        points,
        accountId,
        login: channel.username.trim().toLowerCase(),
        ...(answered?.id ? { channelId: answered.id } : {}),
      });
    } catch (error) {
      diagnostic(
        this.emit,
        "debug",
        `Channel points balance could not be noted: ${errorMessage(error)}`,
        "twitch",
      );
    }
  }

  private async runChannelPointsClaim(
    claimId: string,
    channelId: string,
    signal?: AbortSignal,
    integrityOverride?: TwitchIntegrity,
  ): Promise<boolean> {
    const result = await this.gql<{ claimCommunityPoints?: { status?: string } }>(
      "ClaimCommunityPoints",
      TWITCH_QUERIES.claimCommunityPointsHash,
      { input: { claimID: claimId, channelID: channelId } },
      undefined,
      undefined,
      this.emit,
      signal,
      integrityOverride,
    );
    return result.data?.claimCommunityPoints?.status !== "CLAIM_NOT_AVAILABLE";
  }

  // One attempt with the integrity token already held (#1457); only the shared
  // transport may replay it, after a transient GQL error. It never
  // calls ensureIntegrity: minting can open a twitch.tv page, and tokens refused
  // for raids would put minting on hold for drop claims too. Only the web client
  // needs a token.
  async joinRaid(raidId: string, { signal }: AdapterOperationOptions = {}): Promise<void> {
    if (
      (this.options.clientId ?? TWITCH_CLIENT_ID) === TWITCH_CLIENT_ID
      && !this.options.currentIntegrity?.()
    )
      throw new Error("no Twitch integrity token is held");
    let answer: { error?: { code?: string } | null } | null | undefined;
    try {
      const result = await this.gql<{ joinRaid?: typeof answer }>(
        "JoinRaid",
        TWITCH_QUERIES.joinRaidHash,
        { input: { raidID: raidId } },
        undefined,
        undefined,
        this.emit,
        signal,
      );
      answer = result.data?.joinRaid;
    } catch (error) {
      if (/PersistedQueryNotFound/i.test(errorMessage(error)))
        throw new RaidJoinUnsupportedError("Twitch no longer knows the JoinRaid request");
      throw error;
    }
    if (!answer || answer.error)
      throw new Error(`Twitch refused the raid: ${answer?.error?.code ?? "no reason given"}`);
  }

  // Tabless farming: send Twitch's minute-watched telemetry instead of opening a
  // video tab. The watcher reuses this adapter's authenticated GQL transport, so
  // it keeps working even though the controller recreates adapters each tick.
  supportsTabless = true;

  // Twitch reveals the next reward in a campaign chain only on a later
  // inventory read, so a bounded post-claim refresh recovers watch time that
  // would otherwise be lost waiting for the fixed one-minute watch alarm.
  supportsPostClaimHandoff = true;

  createTablessWatcher({ mayCreditPoints }: TablessWatcherOptions = {}): TablessWatchController {
    return new TwitchWatcher(
      this.gqlTransport,
      this.options,
      this.discoveryState,
      this.ensureIntegrity,
      mayCreditPoints,
    );
  }

  // Same CurrentUser + one integrity retry as TwitchWatcher.resolveUserId.
  // Failures stay unresolved so the push controller can reconnect rather than
  // abort start(); do not log the auth token.
  private async resolveViewerUserId(): Promise<string | undefined> {
    try {
      const response = await this.gqlWithIntegrityRetry<{ currentUser?: { id?: string } }>(
        "CurrentUser",
        "",
        {},
        CURRENT_USER_QUERY,
      );
      return response.data?.currentUser?.id;
    } catch (error) {
      const message = errorMessage(error);
      diagnostic(
        this.emit,
        "warn",
        `Could not resolve the Twitch viewer id for channel-points push: ${message}`,
        "twitch",
      );
      return undefined;
    }
  }

  // A failure propagates: the chat presence client reports it through its own
  // diagnostics, which outlive the reconcile that created this adapter.
  private async resolveViewerLogin(): Promise<string | undefined> {
    const response = await this.gqlWithIntegrityRetry<{ currentUser?: { login?: string } }>(
      "CurrentUserLogin",
      "",
      {},
      CURRENT_USER_LOGIN_QUERY,
    );
    return response.data?.currentUser?.login;
  }

  // One attempt: a rejected integrity token is left to the next tick.
  async readWatchedMinutes(
    session: WatchSession,
    _campaign: DropCampaign,
    { signal }: AdapterOperationOptions = {},
  ): Promise<number | undefined> {
    const channelId = session.channel?.channelId;
    if (!channelId) return undefined;
    const current = await this.gql<TwitchCurrentDropData>(
      "DropCurrentSessionContext",
      TWITCH_QUERIES.currentDropHash,
      { channelID: channelId, channelLogin: "" },
      undefined,
      undefined,
      this.emit,
      signal,
    );
    const drop = current.data?.currentUser?.dropCurrentSession;
    if (drop?.dropID !== session.rewardId) return undefined;
    return drop?.currentMinutesWatched ?? undefined;
  }

  private async mergeCurrentSessionProgress(
    campaigns: DropCampaign[],
    channel: ChannelCandidate,
    farmedCampaignId: string | undefined,
    signal?: AbortSignal,
  ): Promise<DropCampaign[]> {
    // Without an answer about the running session the minutes are the
    // inventory's, which can be behind while the campaign earns every minute. A
    // reward campaign's come from the drops tray, not from this read.
    const unread = () =>
      farmedCampaignId && this.discoveryState.rewardCampaigns.isRewardCampaign(farmedCampaignId)
        ? campaigns
        : withUnreadProgress(campaigns, farmedCampaignId);
    try {
      const streamInfo = await this.gqlWithIntegrityRetry<TwitchStreamInfoData>(
        "VideoPlayerStreamInfoOverlayChannel",
        TWITCH_QUERIES.streamInfoHash,
        { channel: channel.username },
        undefined,
        undefined,
        this.emit,
        signal,
      );
      const channelId = streamInfo.data?.user?.id;
      if (!channelId) return unread();

      // Captured immediately before this request so progress from a session
      // that outlives an account switch cannot become availability evidence.
      const requestIdentity = this.discoveryState.availabilityRequestIdentity();
      const current = await this.gqlWithIntegrityRetry<TwitchCurrentDropData>(
        "DropCurrentSessionContext",
        TWITCH_QUERIES.currentDropHash,
        { channelID: channelId, channelLogin: "" },
        undefined,
        undefined,
        this.emit,
        signal,
      );
      const drop = current.data?.currentUser?.dropCurrentSession;
      // No current drop is an answer too: it is what a channel that credits
      // nothing has to say.
      if (drop === null || drop?.dropID === "") return campaigns;
      if (!drop?.dropID || drop.currentMinutesWatched == null) return unread();
      const currentMinutesWatched = drop.currentMinutesWatched;
      const matchingCampaigns = campaigns.filter((campaign) =>
        campaign.rewards.some((reward) => reward.id === drop.dropID),
      );
      const matchingCampaign = matchingCampaigns.length === 1 ? matchingCampaigns[0] : undefined;
      const previousReward = matchingCampaign?.rewards.find((reward) => reward.id === drop.dropID);
      if (
        matchingCampaign
        && previousReward
        && currentMinutesWatched > previousReward.watchedMinutes
      ) {
        const wasProgressConfirmed = this.discoveryState.hasProgressConfirmedAvailability(
          channelId,
          matchingCampaign.id,
        );
        const broadcastId = streamInfo.data?.user?.stream?.id;
        const availability = broadcastId
          ? this.discoveryState.cachedChannelAvailability(
              channelId,
              broadcastId,
              matchingCampaign.id,
            )
          : { status: "miss" as const };
        const overridesNegativeAvailability =
          availability.status === "hit" && !availability.campaignIds.has(matchingCampaign.id);
        const wrote = this.discoveryState.rememberProgressConfirmedAvailability(
          channelId,
          matchingCampaign.id,
          requestIdentity,
        );
        if (wrote && !wasProgressConfirmed && overridesNegativeAvailability) {
          diagnostic(
            this.emit,
            "debug",
            `Twitch current-session progress confirmed campaign ${matchingCampaign.id} for ${channel.username} despite a negative availability snapshot`,
            "twitch",
          );
        }
      }

      return campaigns.map((campaign) => ({
        ...campaign,
        rewards: campaign.rewards.map((reward) =>
          reward.id === drop.dropID
            ? {
                ...reward,
                watchedMinutes: Math.max(reward.watchedMinutes, currentMinutesWatched),
                // Only a watch reward is claimable on minutes alone. Anything else,
                // such as a reward that needs a subscription and watch time, waits
                // for Twitch's released drop instance (see parseTwitchReward).
                status:
                  currentMinutesWatched >= reward.requiredMinutes && reward.isWatchBased !== false
                    ? "claimable"
                    : currentMinutesWatched > 0
                      ? // A reward Twitch already released stays claimable.
                        reward.status === "claimable"
                        ? "claimable"
                        : "in_progress"
                      : reward.status,
                isCurrentReward: true,
              }
            : { ...reward, isCurrentReward: false },
        ),
      }));
    } catch (error) {
      signal?.throwIfAborted();
      const message = errorMessage(error);
      diagnostic(
        this.emit,
        "warn",
        `Could not merge current session progress for ${channel.username}: ${message}`,
        "twitch",
      );
      return unread();
    }
  }

  private async gql<T>(
    operationName: string,
    sha256Hash: string,
    variables: Record<string, unknown>,
    query?: string,
    credentials?: RequestCredentials,
    emit: EventEmitter = this.emit,
    signal?: AbortSignal,
    integrityOverride?: TwitchIntegrity,
  ): Promise<TwitchGqlResponse<T>> {
    return integrityOverride
      ? this.gqlTransport(
          operationName,
          sha256Hash,
          variables,
          query,
          credentials,
          emit,
          signal,
          integrityOverride,
        )
      : this.gqlTransport(operationName, sha256Hash, variables, query, credentials, emit, signal);
  }

  // Twitch can reject an authenticated request for Client-Integrity while the
  // session itself is fine and the captured token has not locally expired, so
  // the only recovery is a genuinely fresh token. Bounded to one forced refresh
  // and one identical replay; the caller's own fallback handles the rest.
  //
  // This deliberately lives above the transport rather than inside it: the same
  // transport carries mutations (which must never be replayed implicitly) and
  // anonymous requests (which must never open a page context).
  private async gqlWithIntegrityRetry<T>(
    operationName: string,
    sha256Hash: string,
    variables: Record<string, unknown>,
    query?: string,
    credentials?: RequestCredentials,
    emit: EventEmitter = this.emit,
    signal?: AbortSignal,
  ): Promise<TwitchGqlResponse<T>> {
    return readWithIntegrityRetry(
      (integrity) =>
        this.gql<T>(
          operationName,
          sha256Hash,
          variables,
          query,
          credentials,
          emit,
          signal,
          integrity,
        ),
      {
        ensureIntegrity: this.ensureIntegrity,
        credentials,
        signal,
        onRetry: () =>
          diagnostic(
            emit,
            "debug",
            `GQL ${operationName} was rejected for integrity; refreshing the token and retrying once`,
            "twitch",
          ),
      },
    );
  }

  private async checkChannelFromPage(
    channel: ChannelCandidate,
    campaign: DropCampaign | undefined,
    originalError: unknown,
    signal?: AbortSignal,
  ): Promise<ChannelCheck> {
    const { generation } = this.discoveryState.streams;
    const originalMessage = errorMessage(originalError);
    diagnostic(
      this.emit,
      "debug",
      `Channel GQL check failed for ${channel.username}, falling back to the channel page: ${originalMessage}`,
      "twitch",
    );
    try {
      const page = await this.fetcher.fetchJson<{ html?: string }>(
        channel.url,
        { signal },
        this.emit,
      );
      const html = page.html ?? "";
      const live = parseLiveState(html);
      if (!live) {
        diagnostic(
          this.emit,
          "debug",
          `Channel page for ${channel.username} showed no live signal; treating as offline`,
          "twitch",
        );
      }
      const actualCategoryId = parseGameId(html);
      // The page names neither the channel's id nor its broadcast.
      const last = this.discoveryState.lastStreams.get(channel.username, Number.POSITIVE_INFINITY);
      const channelId = last?.id ?? channel.channelId;
      const newGame = actualCategoryId && actualCategoryId !== last?.stream?.game?.id;
      this.discoveryState.rememberStream(
        channel.username,
        {
          id: channelId,
          stream: live ? (newGame ? { game: { id: actualCategoryId } } : {}) : null,
        },
        generation,
      );
      return {
        live,
        categoryMatches:
          actualCategoryId == null
          || twitchStreamCategoryMatches(actualCategoryId, campaign, channel.categoryId),
        reason: "Twitch GQL check failed; used channel page fallback",
        candidate: {
          ...channel,
          channelId,
          broadcastId: last ? last.stream?.id : channel.broadcastId,
          categoryId: actualCategoryId ?? channel.categoryId,
        },
      };
    } catch {
      signal?.throwIfAborted();
      return {
        live: false,
        categoryMatches: false,
        unanswered: true,
        reason:
          originalError instanceof Error ? originalError.message : "Twitch channel check failed",
        candidate: channel,
      };
    }
  }
}

// Earns tabless progress for one channel through the selected heartbeat
// strategy. The minute health tick resolves the live broadcast and viewer and
// hands them to the strategy. A strategy that also works between ticks (HLS)
// gets a 10-second poll with the context the last tick resolved, so the poll
// adds no channel lookups. Such a watch also starts with one early poll, which
// looks the broadcast up itself because the first tick is a minute away.
// Stateless across channels except for the cached viewer id, so the controller
// can keep a single instance alive.
class TwitchWatcher implements TablessWatchController {
  readonly platform = "twitch" as const;
  // Present only when the strategy polls between health ticks. The heartbeat
  // coordinator reads its presence to pick the watch job's period.
  readonly sustain?: () => Promise<void>;
  readonly prime?: () => Promise<void>;
  private channel?: ChannelCandidate;
  private viewerUserId?: string;
  // What the last health tick resolved for the current channel and broadcast.
  // The poll between ticks reuses it; cleared when the channel goes offline,
  // changes or stops.
  private sustainContext?: TwitchHeartbeatContext;
  // Set while that context comes from the early poll of a new watch and no
  // health tick has replaced it yet.
  private primedContext?: TwitchHeartbeatContext;
  // The early poll's lookup. A health tick, a switch or a stop aborts it.
  private priming?: AbortController;
  private pollTimer?: ReturnType<typeof setInterval>;
  // One strategy call at a time: they share the playlist and segment cache.
  // A health tick waits for a poll in progress; a poll skips while either runs.
  private healthFlight?: Promise<HeartbeatResult>;
  private sustainFlight?: Promise<void>;
  private generation = 0;
  private readonly pollIntervalMs: number;
  private readonly diagnostics = new PendingWatcherDiagnostics();

  private readonly heartbeatStrategy: TwitchHeartbeatStrategy;

  constructor(
    private readonly gql: TwitchGqlTransport,
    private readonly options: TwitchAdapterOptions,
    private readonly discoveryState: TwitchDiscoveryState,
    // CurrentUser and the HLS playback token retry integrity once. The anonymous
    // stream lookup stays on the raw transport and must not open a page context.
    private readonly ensureIntegrity: (
      request?: TwitchIntegrityRequest,
    ) => Promise<boolean> = async () => false,
    private readonly mayCreditPoints?: TablessWatcherOptions["mayCreditPoints"],
  ) {
    this.heartbeatStrategy =
      options.heartbeatStrategy
      ?? createTwitchHeartbeat(options.compatibility.heartbeat, {
        gql: this.heartbeatGql(),
        emit: this.diagnostics.emit,
        log: (level, message) => this.log(level, message),
        identity: options.heartbeatIdentity ?? "web",
        fetchText: options.heartbeatFetchText,
        post: options.heartbeatPost,
        exchange: options.heartbeatExchange,
      });
    this.pollIntervalMs = options.heartbeatPollIntervalMs ?? HLS_POLL_INTERVAL_MS;
    if (this.heartbeatStrategy.sustain) {
      this.sustain = () => this.runSustain();
      this.prime = () => this.runPrime();
    }
  }

  // PlaybackAccessToken is an authenticated read, recovered like the watcher's
  // CurrentUser lookup. The strategy's own backoff bounds how often a failing
  // token request, and so a forced refresh, can run.
  private heartbeatGql(): TwitchGqlTransport {
    return async <T>(
      operationName: string,
      sha256Hash: string,
      variables: Record<string, unknown>,
      query?: string,
      credentials?: RequestCredentials,
      emit?: EventEmitter,
      signal?: AbortSignal,
      integrityOverride?: TwitchIntegrity,
    ): Promise<TwitchGqlResponse<T>> => {
      const send = (override?: TwitchIntegrity) =>
        this.gql<T>(
          operationName,
          sha256Hash,
          variables,
          query,
          credentials,
          emit ?? this.diagnostics.emit,
          signal,
          override ?? integrityOverride,
        );
      // Watch mutations such as SendEvents must not be replayed after a
      // partial send, so only the token read recovers. An early poll leaves the
      // recovery to the health tick, so it never forces a refresh of its own.
      if (operationName !== "PlaybackAccessToken" || this.primedContext) return send();
      return readWithIntegrityRetry(send, {
        ensureIntegrity: this.ensureIntegrity,
        credentials,
        signal,
        onRetry: () =>
          this.log(
            "debug",
            `Twitch ${operationName} was rejected for integrity; refreshing the token and retrying once`,
          ),
      });
    };
  }

  get channelUrl(): string | undefined {
    return this.channel?.url;
  }

  drainEvents() {
    return this.diagnostics.drain();
  }

  private log(level: LogLevel, message: string): void {
    this.diagnostics.push({ category: "diagnostic", platform: "twitch", level, message });
  }

  async start(channel: ChannelCandidate, context: WatchContext): Promise<void> {
    const switched = this.channel !== undefined && this.channel.url !== channel.url;
    this.channel = channel;
    if (context.userId) this.viewerUserId = context.userId;
    if (switched) this.abandonInFlight();
    this.armSegmentPoll();
  }

  async stop(): Promise<void> {
    this.abandonInFlight();
    this.clearSegmentPoll();
    this.channel = undefined;
  }

  // The work in flight belongs to a channel that is no longer watched. The
  // strategy reset aborts its requests; the flights are not awaited.
  private abandonInFlight(): void {
    this.generation += 1;
    this.healthFlight = undefined;
    this.sustainFlight = undefined;
    this.cancelPriming();
    this.dropPolledState();
  }

  private cancelPriming(): void {
    this.priming?.abort();
    this.priming = undefined;
  }

  private dropPolledState(): void {
    this.sustainContext = undefined;
    this.primedContext = undefined;
    this.heartbeatStrategy.reset?.();
  }

  async tick(context: WatchContext): Promise<HeartbeatResult> {
    if (this.healthFlight) return this.healthFlight;
    // This tick looks the same things up, so it does not wait for that.
    this.cancelPriming();
    const generation = this.generation;
    const flight = (async () => {
      // A poll already running finishes first; this tick then does its own.
      await this.sustainFlight;
      if (generation !== this.generation)
        return { ok: false, live: true, message: "Twitch watch stopped" };
      return this.runTick(context);
    })();
    this.healthFlight = flight;
    try {
      return await flight;
    } finally {
      if (this.healthFlight === flight) this.healthFlight = undefined;
    }
  }

  // One strategy poll outside the minute health commit. The in-process timer
  // calls this every 10 seconds while the runtime stays alive, and the watch
  // job calls it when that timer was frozen with a suspended service worker.
  private async runSustain(): Promise<void> {
    const strategy = this.heartbeatStrategy;
    const context = this.sustainContext;
    if (!strategy.sustain || !context || this.healthFlight || this.sustainFlight) return;
    if (this.channel?.url !== context.channel.url) return;
    const flight = (async () => {
      let failed = false;
      try {
        const result = await strategy.sustain?.(context);
        failed = result?.ok === false;
        if (result && !result.ok && result.message && !result.message.endsWith("watch stopped")) {
          this.log("debug", result.message);
        }
      } catch (error) {
        failed = true;
        this.log("debug", safeHlsFailure(error));
      }
      // Before the first health tick a failure is not kept: a pending token
      // retry or a stale playlist would fail that tick, which is one step
      // towards the tab fallback. It starts from nothing instead.
      if (failed && this.primedContext === context) this.dropPolledState();
    })();
    this.sustainFlight = flight;
    try {
      await flight;
    } finally {
      if (this.sustainFlight === flight) this.sustainFlight = undefined;
    }
  }

  // The early poll of a new watch. The minute event stays with the health
  // ticks: it says a minute was watched, and asking for its credit takes one of
  // the platform's two channels (#1272).
  private async runPrime(): Promise<void> {
    const channel = this.channel;
    if (!channel || this.sustainContext || this.healthFlight || this.priming) return;
    const lookup = new AbortController();
    this.priming = lookup;
    const timer = setTimeout(() => lookup.abort(), HLS_POLL_BUDGET_MS);
    try {
      const resolved = await this.resolveHeartbeat(
        channel,
        () => !lookup.signal.aborted,
        lookup.signal,
      );
      if (lookup.signal.aborted || !("context" in resolved)) return;
      this.primedContext = { ...resolved.context, mayCreditPoints: () => false };
      this.sustainContext = this.primedContext;
    } catch (error) {
      if (!lookup.signal.aborted)
        this.log(
          "debug",
          `Early poll of ${channel.username} left to the heartbeat: ${safeHlsFailure(error)}`,
        );
      return;
    } finally {
      clearTimeout(timer);
      if (this.priming === lookup) this.priming = undefined;
    }
    await this.runSustain();
  }

  private armSegmentPoll(): void {
    if (this.pollTimer || this.pollIntervalMs <= 0 || !this.sustain) return;
    const sustain = this.sustain;
    const timer = setInterval(() => {
      void sustain();
    }, this.pollIntervalMs);
    if (
      typeof timer === "object"
      && timer !== null
      && "unref" in timer
      && typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    this.pollTimer = timer;
  }

  private clearSegmentPoll(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async runTick(context: WatchContext): Promise<HeartbeatResult> {
    const generation = this.generation;
    const channel = this.channel;
    if (!channel) return { ok: false, message: "Twitch tabless watcher has no channel" };
    if (context.userId) this.viewerUserId = context.userId;
    const current = () => this.generation === generation && this.channel?.url === channel.url;
    const resolved = await this.resolveHeartbeat(channel, current);
    if (!("context" in resolved)) {
      if (resolved.live === false) {
        this.sustainContext = undefined;
        this.primedContext = undefined;
      }
      return resolved;
    }
    if (this.sustain) this.sustainContext = resolved.context;
    this.primedContext = undefined;
    return await this.heartbeatStrategy.tick(resolved.context);
  }

  // The live broadcast and the viewer, as the strategy needs them, or the
  // heartbeat result when there is nothing to watch. A signal marks the early
  // poll of a new watch, which leaves integrity recovery to the health tick.
  private async resolveHeartbeat(
    channel: ChannelCandidate,
    current: () => boolean,
    earlySignal?: AbortSignal,
  ): Promise<{ context: TwitchHeartbeatContext } | HeartbeatResult> {
    // Public stream info (anonymous, like checkChannel) for a fresh broadcast id
    // and liveness; logged-in GQL without an integrity token would be rejected.
    const info = await this.readStream(
      "StreamInfo",
      TWITCH_QUERIES.streamInfoHash,
      { channel: channel.username },
      STREAM_INFO_QUERY,
      "omit",
      this.diagnostics.emit,
      earlySignal,
    );
    if (!current()) return { ok: false, live: true, message: "Twitch watch stopped" };
    const stream = info.data?.user?.stream;
    const channelId = info.data?.user?.id ?? channel.channelId;
    const broadcastId = stream?.id ?? channel.broadcastId;
    if (!stream || !channelId || !broadcastId) {
      this.log(
        "debug",
        `Heartbeat skipped for ${channel.username}: channel offline or missing a broadcast id`,
      );
      return {
        ok: false,
        live: false,
        message: "Twitch channel is offline or missing a broadcast id",
      };
    }

    const userId = await this.resolveUserId(earlySignal);
    if (!current()) return { ok: false, live: true, message: "Twitch watch stopped" };
    if (!userId)
      return { ok: false, live: true, message: "Twitch did not return a logged-in user id" };
    this.log(
      "debug",
      `Heartbeat for ${channel.username} (broadcast ${broadcastId}, channel ${channelId})`,
    );

    const { mayCreditPoints } = this;
    return {
      context: {
        channel,
        broadcastId,
        channelId,
        userId,
        gameId: stream.game?.id,
        gameName: stream.game?.name,
        ...(mayCreditPoints ? { mayCreditPoints: () => mayCreditPoints(channelId) } : {}),
      },
    };
  }

  private async resolveUserId(earlySignal?: AbortSignal): Promise<string | undefined> {
    if (this.viewerUserId) return this.viewerUserId;
    const send = (integrityOverride?: TwitchIntegrity) =>
      this.gql<{ currentUser?: { id?: string } }>(
        "CurrentUser",
        "",
        {},
        CURRENT_USER_QUERY,
        undefined,
        this.diagnostics.emit,
        earlySignal,
        integrityOverride,
      );
    try {
      // Bounded to one forced refresh and one identical replay, like the
      // adapter's safe authenticated reads.
      const response = earlySignal
        ? await send()
        : await readWithIntegrityRetry(send, {
            ensureIntegrity: this.ensureIntegrity,
            onRetry: () =>
              this.log(
                "debug",
                "Twitch viewer id lookup was rejected for integrity; refreshing the token and retrying once",
              ),
          });
      this.viewerUserId = response.data?.currentUser?.id;
    } catch (error) {
      // The first health tick asks again and reports what it finds.
      if (earlySignal) return undefined;
      // Leave unresolved; tick() reports the missing-user case to the scheduler.
      const message = errorMessage(error);
      this.log("warn", `Could not resolve the Twitch viewer id for tabless watching: ${message}`);
    }
    return this.viewerUserId;
  }

  // Asks for the channel's stream. When Twitch leaves that unanswered, the answer
  // is the broadcast last read, so a refused lookup does not stop a watch that
  // needs nothing else from it.
  private async readStream(
    ...request: Parameters<TwitchGqlTransport>
  ): Promise<TwitchGqlResponse<TwitchStreamInfoData>> {
    const { generation } = this.discoveryState.streams;
    const username = String(request[2].channel);
    try {
      const response = await this.gql<TwitchStreamInfoData>(...request);
      const user = response.data?.user;
      if (user !== undefined) this.discoveryState.rememberStream(username, user, generation);
      return response;
    } catch (error) {
      const known = this.discoveryState.lastStreams.get(username, Number.POSITIVE_INFINITY);
      if (!leftUnanswered(error) || !known?.id || !known.stream?.id) throw error;
      this.log(
        "debug",
        `Twitch did not answer the stream check for ${username}; going on with the broadcast last read: ${errorMessage(error)}`,
      );
      return { data: { user: known } };
    }
  }
}

// How many streams of its game's directory a campaign chooses from.
const CAMPAIGN_DIRECTORY_LIMIT = 25;

function gameDirectoryVariables(slug: string | undefined, limit: number): Record<string, unknown> {
  return {
    slug,
    imageWidth: 50,
    includeCostreaming: false,
    options: {
      sort: "VIEWER_COUNT",
      broadcasterLanguages: [],
      includeRestricted: ["SUB_ONLY_LIVE"],
      recommendationsContext: { platform: "web" },
      requestID: crypto.randomUUID(),
      freeformTags: null,
      systemFilters: ["DROPS_ENABLED"],
      tags: [],
    },
    sortTypeIsRecency: false,
    limit,
  };
}

// The directory that lists the channels of a campaign without an allow list.
// Undefined for one that earns in several categories, which reads theirs.
function gameDirectorySlug(campaign: DropCampaign): string | undefined {
  if (campaign.categories || (!campaign.slug && !campaign.categoryId)) return undefined;
  return campaign.slug ?? campaign.gameName;
}

// The live channels of a directory, without the campaign they are listed for.
function twitchDirectoryChannels(directory: TwitchDirectoryData | undefined): ChannelCandidate[] {
  return (directory?.game?.streams?.edges ?? []).flatMap((edge): ChannelCandidate[] => {
    const broadcaster = edge.node?.broadcaster;
    if (!broadcaster?.login) return [];
    return [
      {
        platform: "twitch",
        username: broadcaster.login.toLowerCase(),
        displayName: broadcaster.displayName ?? broadcaster.login,
        profileImageUrl: broadcaster.profileImageURL,
        url: `https://www.twitch.tv/${broadcaster.login}`,
        isAclMatch: false,
        viewerCount: edge.node?.viewersCount,
        title: edge.node?.title,
        live: true,
        channelId: broadcaster.id,
        broadcastId: edge.node?.id,
      },
    ];
  });
}

function twitchDashboardCampaigns(dashboard: TwitchGqlResponse<TwitchDashboardData>) {
  return (
    dashboard.data?.currentUser?.dropCampaigns
    ?? dashboard.data?.currentUser?.inventory?.dropCampaigns
    ?? []
  );
}

function twitchCurrentUserId(value: unknown): string | undefined {
  return (value as { data?: { currentUser?: { id?: string } } }).data?.currentUser?.id;
}

function twitchHasCurrentUser(value: unknown): boolean {
  return Boolean((value as { data?: { currentUser?: unknown } }).data?.currentUser);
}

function isTwitchGqlResponse<T>(value: TwitchGqlResponse<T> | null): value is TwitchGqlResponse<T> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

// Twitch's GQL endpoint answers with a JSON array (one entry per batched
// operation) even though we POST a single operation. Unwrap the lone entry so
// the caller sees the same `{ data, errors }` shape it would for an unbatched
// response; both PersistedQueryNotFound and integrity rejections arrive this way.
// The in-page fetcher resolves `{ __twitchGqlError }` instead of rejecting,
// because executeScript discards rejection messages. Pull the diagnostic out.
function twitchPageFetchError(
  value: unknown,
): { message: string; kind: TwitchGqlFailureKind; status?: number } | undefined {
  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    const envelope = value as {
      __twitchGqlError?: unknown;
      __twitchGqlFailureKind?: unknown;
      __twitchGqlStatus?: unknown;
    };
    if (typeof envelope.__twitchGqlError === "string") {
      const kind = envelope.__twitchGqlFailureKind;
      return {
        message: envelope.__twitchGqlError,
        status:
          typeof envelope.__twitchGqlStatus === "number" ? envelope.__twitchGqlStatus : undefined,
        kind: kind === "credentials" || kind === "platform" ? kind : "network",
      };
    }
  }
  return undefined;
}

function normalizeTwitchGqlResponse<T>(value: unknown): TwitchGqlResponse<T> | null {
  if (Array.isArray(value)) {
    return value.length === 1 ? (value[0] as TwitchGqlResponse<T> | null) : null;
  }
  return value as TwitchGqlResponse<T> | null;
}

// The one place that decides whether an AvailableDrops response is trustworthy
// enough to cache, shared by both the batch and single-channel paths so the
// rule cannot drift between them. Twitch's response says nothing about which
// channel it answers for beyond `channel.id`, so a response is only usable
// when that id is present and matches the channel this specific request asked
// about — otherwise a mismatched or reordered batch entry could silently
// cache one channel's availability under another channel's id. Returns
// undefined (never an empty set) for anything ambiguous, so the caller falls
// back to live/category validation instead of caching a false negative.
function parseAvailableDropCampaigns(
  response: TwitchGqlResponse<TwitchAvailableDropsData> | null,
  expectedChannelId: string,
): Set<string> | undefined {
  if (!response) return undefined;
  if (
    response.error
    || (response.message && response.data === undefined)
    || response.errors?.length
  ) {
    return undefined;
  }
  const channel = response.data?.channel;
  if (!channel?.id || channel.id !== expectedChannelId) return undefined;
  if (!Array.isArray(channel.viewerDropCampaigns)) return undefined;
  return new Set(
    channel.viewerDropCampaigns
      .map((campaign) => campaign?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
}

// Credential-free evidence for comparing a batched AvailableDrops response with
// its single-channel equivalent (#400 acceptance criterion 10). Everything here
// is a public identifier or a GQL error string — never headers, cookies, the
// integrity token, or session/device ids. Emitted only on the strict path,
// which is the only caller of these queries, and at debug level so it stays
// behind the diagnostic-logging setting.
function availableDropsEvidence(
  response: TwitchGqlResponse<TwitchAvailableDropsData> | null,
  requested: { channelId: string; channelLogin: string; broadcastId: string },
  campaignId: string,
  source: string,
  // Set when the request never produced a response at all (transport throw or a
  // page-fetch rejection). Without it those candidates would leave no comparable
  // record, which is the gap that makes a batch failure indistinguishable from a
  // campaign Twitch genuinely does not list.
  failure?: string,
): string {
  const channel = response?.data?.channel;
  const returnedIds = Array.isArray(channel?.viewerDropCampaigns)
    ? channel.viewerDropCampaigns
        .map((campaign) => campaign?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;
  const errors = [
    failure,
    response?.error,
    response?.message,
    ...(response?.errors ?? []).map((error) => error.message),
  ].filter((message): message is string => Boolean(message));
  return [
    `Twitch AvailableDrops evidence (${source})`,
    `requested channel ${requested.channelLogin} id=${requested.channelId} broadcast=${requested.broadcastId}`,
    `matching campaign ${campaignId}`,
    `returned channel.id=${channel?.id ?? "none"}`,
    `returned viewerDropCampaigns=${returnedIds ? (returnedIds.length > 0 ? returnedIds.join(",") : "empty") : "absent"}`,
    `errors=${errors.length > 0 ? errors.join("; ") : "none"}`,
  ].join("; ");
}

function isTransientGqlError(message: string | undefined): boolean {
  return (
    message === "service error"
    || message === "service timeout"
    || message === "service unavailable"
    || message === "context deadline exceeded"
  );
}

function hasPersistedQueryNotFound<T>(response: TwitchGqlResponse<T>): boolean {
  return response.errors?.some((error) => error.message === "PersistedQueryNotFound") ?? false;
}

function parseLiveState(html: string): boolean {
  if (/["']isLiveBroadcast["']\s*:\s*true/i.test(html)) return true;
  if (/["']stream["']\s*:\s*null/i.test(html)) return false;
  if (/isLiveBroadcast/i.test(html) || /DropsEnabled/i.test(html)) return true;
  // No detectable live signal in the page. Treat as offline rather than
  // assuming live: if Twitch's page markup drifts so no marker matches, a
  // default of `true` would silently stall the scheduler on an offline channel
  // (offlineChecks never increments). Reporting offline instead self-heals —
  // the scheduler re-selects and re-checks via GQL, which usually recovers.
  return false;
}

function parseGameId(html: string): string | undefined {
  const gameObject = html.match(/["']game["']\s*:\s*\{[^{}]*["']id["']\s*:\s*["']([^"']+)["']/i);
  if (gameObject?.[1]) return gameObject[1];
  const gameId = html.match(/["']gameID["']\s*:\s*["']([^"']+)["']/i);
  return gameId?.[1];
}
