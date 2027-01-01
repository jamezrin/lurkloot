import type {
  CategorySelection,
  ChannelCandidate,
  ChannelCheck,
  DropCampaign,
  DropReward,
  KickAccountProgress,
  PlatformAuthHealth,
  WatchSession,
  WatchlistChannelStatus,
} from "@lurkloot/shared/models";
import type { StreamLanguage } from "@lurkloot/shared/streamLanguages";
import type { EventEmitter } from "@lurkloot/shared/events";
import type { TablessWatchController } from "../../core/tablessWatch";
import type { DiscoverySignalController } from "../../core/discoverySignals";
import { isKickHttpChallenge, isKickRequestUnanswered, KickWafBlockedError } from "./transport";
import {
  authHealthFromError,
  ManagedPageContextBlockedError,
  ManagedPageContextCleanupError,
} from "../../core/fetchError";
import type { WebSocketFactory } from "../../core/webSocket";
import {
  diagnostic,
  ignoreEvent,
  type AdapterOperationOptions,
  type ChannelPointsBalanceRead,
  type ChannelCheckBatch,
  type ChannelCheckBatchOptions,
  type ChannelCheckRequest,
  type ChannelLanguageLookup,
  type ClaimedChallenge,
  type KickPageContextCycleObservation,
  type PageFetcher,
  type PlatformAdapter,
  channelCandidateForLogin,
  watchlistStatusFromCheck,
  withUnreadProgress,
} from "../adapter";
import {
  findKickUnitMismatches,
  kickCandidatesFromCampaign,
  mergeKickProgress,
  parseKickCampaigns,
} from "./parser";
import { KICK_CLIENT_TOKEN, KickWatcher } from "./watch";
import { KickDiscoverySignalController } from "./discoverySignals";
import { KickChatPresenceClient } from "./chatPresence";
import { type KickRealtimeConnection, kickRealtimePost } from "./realtime";
import type { ChatPresenceClient } from "../../core/chatPresence";
import type { ResolvedCompatibility } from "../../compatibility/types";
import { createKickClaimCapability } from "./claim/factory";
import { fetchKickAccountProgress } from "./accountProgress";
import {
  hyphenatedSlug,
  KickChannelAddresses,
  kickChannelAliases,
  kickChannelInfoUrl,
  kickChannelPageUrl,
} from "./channelAddress";
import { kickChannelFromUrl } from "./channelUrl";
import {
  kickChannelPointsFailure,
  kickChannelPointsUrl,
  parseKickChannelPoints,
} from "./channelPoints";
import type { KickClaimCapability } from "./claim/types";
import { safeHttpsUrl } from "./claim/types";
import type { KickClaimState } from "./claim/v2";
import { isSafeFetchError } from "../../core/fetchError";
import { KickRouteCounts, KickRouteState, safeKickRouteHost } from "./routeDiagnostics";
import { errorMessage } from "@lurkloot/shared/errors";
import { isAuthIdentityValue } from "../../core/defaults";
import { LanguageLookupState } from "../languageLookupState";
import { KICK_DIRECTORY_LIMIT, kickLanguageLookup, kickStreamLanguage } from "./streamLanguages";
import { FollowedChannelsCache, followedChannelFailureCause } from "../followedChannels";

export { createKickClaimCapability } from "./claim/factory";
export type { KickClaimCapability, KickClaimOutcome } from "./claim/types";
export { KickClaimState } from "./claim/v2";

// Cross-tick cache for listFollowedChannels. A field on KickAdapter itself would
// not do: every host reconstructs KickAdapter fresh each scheduler tick (see
// TwitchDiscoveryState for the same constraint on the Twitch side), so only
// state injected from outside the adapter survives to the next tick.
// The route announcement state also shares this lifetime so unchanged routes
// are not announced again when the next tick constructs an adapter.
export class KickDiscoveryState {
  readonly followedChannels = new FollowedChannelsCache("kick", "Kick");
  readonly routeDiagnostics = new KickRouteState();
  readonly languageLookup = new LanguageLookupState<ChannelCandidate[]>("kick", "Kick");
  readonly channelAddresses = new KickChannelAddresses();
}

export interface KickAdapterOptions {
  // Resolved metadata is injected by the host and fixed for this adapter's
  // lifetime. Settings changes construct a fresh adapter rather than switching
  // claim behavior after a request failure. Required: resolveCompatibility()
  // is the only thing that may decide which capability an adapter gets — no
  // construction site restates a default.
  compatibility: ResolvedCompatibility["kick"];
  claimState?: KickClaimState;
  discoveryState?: KickDiscoveryState;
  // The host's one Kick realtime connection, shared by discovery signals and
  // chat presence (#755). `kickOrigin` says its sockets carry kick.com's
  // origin (the extension's socket host, #792); only then is chat presence
  // offered, since Kick's realtime server refuses an extension origin (#754).
  realtime?: { connection: KickRealtimeConnection; kickOrigin: boolean };
  // A host may give chat its own connection while discovery keeps Pusher.
  // The observer asks for it only when it creates the chat presence client.
  createChatPresenceConnection?: () => KickRealtimeConnection;
  // Kick realtime negotiation goes through this when given. It must never
  // fall back to a page-context tab: discovery signals negotiate on every
  // Kick farm (#755). Without it, the adapter's own fetcher is used, which is
  // right for a host whose fetcher has no tab fallback (the CLI).
  realtimeFetcher?: PageFetcher;
  // Channel points balances and stream-language lookups are read through this
  // when given. It must never open a page-context tab: the first are read only
  // to be shown (#1455), the second serve only a preference (#1451). Without it,
  // the adapter's own fetcher is used, as for `realtimeFetcher`.
  balanceFetcher?: PageFetcher;
}

interface KickLivestreamsResponse {
  data?: Array<KickLivestream> | { livestreams?: KickLivestream[] };
}

interface KickLivestream {
  slug?: string;
  channel?: { slug?: string; username?: string };
  category?: { id?: string | number; name?: string };
  viewer_count?: number;
  language?: string | null;
  // The livestreams endpoint names the stream title `title`; channel-v2 uses
  // `session_title`. Accept both so candidate titles populate either way.
  title?: string;
  session_title?: string;
}

interface KickChannelResponse {
  id?: string | number;
  livestream?: {
    id?: string | number;
    is_live?: boolean;
    category?: { id?: string | number; name?: string };
    categories?: Array<{ id?: string | number; name?: string }>;
    viewer_count?: number;
    session_title?: string;
    language?: string | null;
  } | null;
  // The channel's owner. profile_pic is null for an account without one.
  user?: { username?: string; profile_pic?: string | null } | null;
}

interface KickClaimResponse {
  success?: boolean;
  message?: string;
  data?: { id?: string | number } | null;
}

interface KickChallengesResponse {
  data?: KickChallenge[];
}

// A single item from GET kick.com/api/v1/user/livestreams — the account's live
// followed channels only, not the full follow list. Shape confirmed against the
// Kick mobile app's own client (references/kcik-tv-app ChannelApiService.
// getFollowingLiveStreamsV1 / LiveStreamItem); anonymous requests get a clean
// 401 rather than Kick's ambiguous `200 {}`, so a schema mismatch here surfaces
// as a parse producing no candidates rather than a silent wrong answer.
interface KickFollowedLiveStream {
  channel?: { slug?: string; username?: string };
}

// Kick's v1 endpoints are inconsistent about wrapping (see KickLivestreamsResponse
// above): accept a bare array or one wrapped in `data`, so an envelope change here
// degrades to "no preference" rather than being silently indistinguishable from
// "this account follows nobody live".
type KickFollowedLiveStreamsResponse =
  | KickFollowedLiveStream[]
  | { data?: KickFollowedLiveStream[] };

interface KickIdentityResponse {
  id?: string | number;
  username?: string;
  slug?: string;
  user?: {
    id?: string | number;
    username?: string;
    slug?: string;
  };
}

// The account's id and username, each only when usable. The slug stands in for
// a missing username.
function kickAccount(response: KickIdentityResponse): { accountId?: string; login?: string } {
  const identity = response.user ?? response;
  const accountId = typeof identity.id === "number" ? String(identity.id) : identity.id;
  const login = [identity.username, identity.slug].find(isAuthIdentityValue);
  return {
    ...(isAuthIdentityValue(accountId) ? { accountId } : {}),
    ...(login ? { login } : {}),
  };
}

// The signed-in account's live follows. It needs the session token.
const KICK_FOLLOWED_LIVE_URL = "https://kick.com/api/v1/user/livestreams";

function kickSignInRejected(checkedAt: string): PlatformAuthHealth {
  return {
    status: "invalid_credentials",
    checkedAt,
    reasonCode: "credentials_rejected",
    message: { key: "authInvalidCredentials" },
  };
}

function hasKickIdentity(response: KickIdentityResponse): boolean {
  const identity = response.user ?? response;
  const id = identity.id;
  return (
    (typeof id === "string" && id.trim().length > 0)
    || (typeof id === "number" && Number.isFinite(id))
    || (typeof identity.username === "string" && identity.username.trim().length > 0)
    || (typeof identity.slug === "string" && identity.slug.trim().length > 0)
  );
}

interface KickChallenge {
  id?: string;
  recurrence?: string;
  // Kick sets this when the box has already been opened. `status` is deliberately
  // not consulted: only "claimed" is documented, so any check against the other
  // values would be a guess.
  claimed_at?: string | null;
  condition?: { progress?: number; threshold?: number; type?: string };
}

// winner.card_url and consolation are taken from a third-party Kick client's
// models and not yet seen in a live response here, so every field is optional.
interface KickChallengeClaimResponse {
  data?: {
    challenge_id?: string;
    winner?: { id?: string; rarity?: string; card_url?: string };
    consolation?: {
      watch_time_minutes?: number;
      next_level_badge?: { image_url?: string } | null;
    } | null;
  } | null;
}

// Kick reports no card name. Its card art is stored as
// .../chat/<emotes|badges>/cards/<Name>_<Rarity>_card_<32 hex>.<ext> (seen across
// the whole collectibles list), so the name is read from that file name when it
// matches exactly. Many cards are stored under a bare UUID instead and get none.
const KICK_CARD_FILE =
  /^(.+)_(?:common|uncommon|rare|epic|legendary|myth|mythic)_card_[0-9a-f]{32}\.[a-z]+$/i;
const KICK_CARD_KIND = /\/chat\/(emotes|badges)\/cards\/[^/]+$/;

export function kickCardIdentity(
  imageUrl: string,
): Pick<ClaimedChallenge, "cardName" | "cardType"> {
  let path: string;
  try {
    path = new URL(imageUrl).pathname;
  } catch {
    return {};
  }
  const kind = KICK_CARD_KIND.exec(path)?.[1];
  const cardType = kind === "emotes" ? "emote" : kind === "badges" ? "badge" : undefined;
  if (!cardType) return {};
  let file = path.slice(path.lastIndexOf("/") + 1);
  try {
    file = decodeURIComponent(file);
  } catch {
    // Keep the raw name.
  }
  const cardName = KICK_CARD_FILE.exec(file)?.[1]?.trim();
  return { cardType, ...(cardName ? { cardName } : {}) };
}

function kickChallengeConsolation(
  value: NonNullable<KickChallengeClaimResponse["data"]>["consolation"],
): ClaimedChallenge["consolation"] {
  if (!value) return undefined;
  const minutes = value.watch_time_minutes;
  const watchTimeMinutes =
    typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : undefined;
  const badgeImageUrl = safeHttpsUrl(value.next_level_badge?.image_url);
  if (watchTimeMinutes === undefined && !badgeImageUrl) return undefined;
  return {
    ...(watchTimeMinutes !== undefined ? { watchTimeMinutes } : {}),
    ...(badgeImageUrl ? { badgeImageUrl } : {}),
  };
}

export class KickPageContextRecoveryTracker {
  private readonly backgroundHosts = new Set<string>();
  private readonly fallbackHosts = new Set<string>();

  recordBackgroundSuccess(host: string): void {
    this.backgroundHosts.add(host);
  }

  recordPageFallback(host: string): void {
    this.fallbackHosts.delete(host);
    this.fallbackHosts.add(host);
  }

  take(): KickPageContextCycleObservation | undefined {
    if (this.backgroundHosts.size === 0 && this.fallbackHosts.size === 0) return undefined;
    const observation = {
      backgroundHosts: [...this.backgroundHosts].sort(),
      fallbackHosts: [...this.fallbackHosts],
    };
    this.backgroundHosts.clear();
    this.fallbackHosts.clear();
    return observation;
  }

  discard(): void {
    this.backgroundHosts.clear();
    this.fallbackHosts.clear();
  }

  restore(observation: KickPageContextCycleObservation): void {
    const newerBackgroundHosts = [...this.backgroundHosts];
    const newerFallbackHosts = [...this.fallbackHosts];
    this.backgroundHosts.clear();
    this.fallbackHosts.clear();
    for (const host of observation.backgroundHosts) this.backgroundHosts.add(host);
    for (const host of observation.fallbackHosts) this.recordPageFallback(host);
    for (const host of newerBackgroundHosts) this.backgroundHosts.add(host);
    for (const host of newerFallbackHosts) this.recordPageFallback(host);
  }
}

// The page fallback exists for failures tied to the service-worker origin: WAF
// blocks, network/CORS rejections, challenge pages, auth rejections and server
// errors. A definitive client error is Kick's answer to the request itself,
// which the page tab would receive too. Falling back would open a tab for
// nothing — e.g. every claim on an unlinked campaign answers 400 INVALID_CLAIM.
// Rate limiting (429) likewise applies to the request in any execution context.
function isOriginIndependentKickFailure(error: unknown): boolean {
  if (!isSafeFetchError(error) || error instanceof KickWafBlockedError) return false;
  const { kind, status } = error.failure;
  if (status === 429) return true;
  return kind === "http_error" && status != null && status >= 400 && status < 500 && status !== 408;
}

// Try the background transport first, then the host's optional page fallback.
// Only route transitions emit per-request events; successful requests are
// counted until the caller flushes the drained logical operation.
export function createKickFetcher(deps: {
  background: (url: string, init?: RequestInit) => Promise<unknown>;
  // `requestUnanswered`: the background request got no answer at all, so the
  // page may be out of reach too.
  pageFetch?: (
    url: string,
    init: RequestInit | undefined,
    context: { requestUnanswered: boolean },
  ) => Promise<unknown>;
  onBackgroundSuccess?: (host: string, emit: EventEmitter) => Promise<void> | void;
  onPageFallback?: (host: string, emit: EventEmitter) => Promise<void> | void;
  routeState?: KickRouteState;
}): PageFetcher {
  const { background, pageFetch, onBackgroundSuccess, onPageFallback } = deps;
  const routeState = deps.routeState ?? new KickRouteState();
  const counts = new KickRouteCounts();
  let activeRequests = 0;
  let pendingFlush: EventEmitter | undefined;
  const notifyLifecycle = async (
    callback: ((host: string, emit: EventEmitter) => Promise<void> | void) | undefined,
    host: string,
    emit: EventEmitter,
  ): Promise<void> => {
    try {
      await callback?.(host, emit);
    } catch {
      emit({
        category: "diagnostic",
        platform: "kick",
        level: "debug",
        code: "kick_fetch_lifecycle_failed",
        message: `Kick page-context lifecycle update failed for ${host}`,
      });
    }
  };
  return {
    flushRouteDiagnostics(emit) {
      if (activeRequests === 0) counts.flush(emit);
      else pendingFlush = emit;
    },
    fetchJson: async <T>(
      url: string,
      init?: RequestInit,
      emit: EventEmitter = ignoreEvent,
    ): Promise<T> => {
      init?.signal?.throwIfAborted();
      const host = safeKickRouteHost(url);
      activeRequests += 1;
      try {
        let result: unknown;
        try {
          result = await background(url, init);
        } catch (error) {
          init?.signal?.throwIfAborted();
          // CLI transports have no page fallback and retain their original error.
          if (!pageFetch || isOriginIndependentKickFailure(error)) throw error;
          init?.signal?.throwIfAborted();
          try {
            result = await pageFetch(url, init, {
              requestUnanswered: isKickRequestUnanswered(error),
            });
          } catch (fallbackError) {
            // Local tab admission and cleanup are separate from the endpoint's verdict.
            if (
              fallbackError instanceof ManagedPageContextBlockedError
              || fallbackError instanceof ManagedPageContextCleanupError
            ) {
              throw error;
            }
            throw fallbackError;
          }
          routeState.report(
            emit,
            host,
            "page",
            error instanceof KickWafBlockedError
              ? "→ WAF-blocked from service worker, using page tab"
              : "→ service worker error, using page tab",
          );
          counts.record(host, "page");
          await notifyLifecycle(onPageFallback, host, emit);
          return result as T;
        }
        routeState.report(
          emit,
          host,
          "background",
          pageFetch
            ? "→ service worker OK (tabless-capable)"
            : "→ background transport OK (tabless-capable)",
        );
        counts.record(host, "background");
        await notifyLifecycle(onBackgroundSuccess, host, emit);
        return result as T;
      } finally {
        activeRequests -= 1;
        if (activeRequests === 0 && pendingFlush) {
          const emitSummary = pendingFlush;
          pendingFlush = undefined;
          counts.flush(emitSummary);
        }
      }
    },
  };
}

// Parses the `categories[]` array from Kick's `/api/search` response. Each entry
// is a game/subcategory `{id, name, slug, banner:{src,srcset}}`; its `id` matches
// the campaign categoryId used by the scheduler. Deduped by id; entries without
// an id or name are skipped.
function parseKickCategories(data: unknown): CategorySelection[] {
  const root = (data ?? {}) as Record<string, unknown>;
  const raw = (Array.isArray(root.categories) ? root.categories : []) as Array<
    Record<string, unknown>
  >;
  const seen = new Set<string>();
  const result: CategorySelection[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const id = String(entry.id ?? "").trim();
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const key = id.toLowerCase();
    if (!id || !name || seen.has(key)) continue;
    seen.add(key);
    const imageUrl =
      kickCategoryImage(entry.banner)
      ?? (typeof entry.image_url === "string" ? entry.image_url : undefined);
    result.push(imageUrl ? { id, name, imageUrl } : { id, name });
  }
  return result;
}

function kickCategoryImage(banner: unknown): string | undefined {
  const src = (banner as { src?: unknown } | undefined)?.src;
  return typeof src === "string" && src ? src : undefined;
}

export class KickAdapter implements PlatformAdapter {
  platform = "kick" as const;
  // Room for the full 30-entry Watchlist and some live follows.
  readonly knownChannelLimit = 40;
  readonly compatibility?: ResolvedCompatibility["kick"];
  private readonly claimCapability: KickClaimCapability;
  private readonly discoveryState: KickDiscoveryState;
  private readonly balanceFetcher: PageFetcher;
  // Never falls back to a page-context tab where the host has one.
  private readonly tablessFetcher: PageFetcher;
  // One unit-drift line per adapter lifetime: a persistent mismatch would
  // otherwise repeat on every progress refresh.
  private reportedUnitMismatch = false;
  readonly createDiscoverySignalController?: () => DiscoverySignalController;
  readonly createChatPresenceClient?: () => ChatPresenceClient;

  flushRouteDiagnostics(emit: EventEmitter): void {
    this.fetcher.flushRouteDiagnostics?.(emit);
    if (this.balanceFetcher !== this.fetcher) this.balanceFetcher.flushRouteDiagnostics?.(emit);
  }

  async checkAuthHealth(signal?: AbortSignal): Promise<PlatformAuthHealth> {
    const checkedAt = new Date().toISOString();
    try {
      // Kick serves this endpoint anonymously as `200 {}` instead of rejecting it, so the
      // identity check below is what separates a real session from a credential-free one.
      // It only works because this path is in KICK_BEARER_PATHS (./transport.ts) and therefore
      // gets session_token replayed as a Bearer; without that header Kick returns the
      // empty object and a signed-in account looks signed out.
      const response = await this.fetcher.fetchJson<KickIdentityResponse>(
        "https://kick.com/api/v1/user",
        signal ? { signal } : undefined,
        this.emit,
      );
      if (hasKickIdentity(response))
        return { status: "healthy", checkedAt, ...kickAccount(response) };
      // An empty/unrecognized body proves nothing by itself: Kick answers it to a request
      // that lost its credentials on the way and to a token it no longer accepts.
      return await this.askWhetherSignedOut(checkedAt, signal);
    } catch (error) {
      if (isKickHttpChallenge(error)) {
        return {
          status: "unavailable",
          checkedAt,
          reasonCode: "request_challenged",
          message: { key: "authPlatformUnavailable" },
        };
      }
      if (isSafeFetchError(error)) {
        if (error.failure.kind === "authentication_rejected") {
          // A 403 that does not say so may be Kick's edge refusing the request.
          const { status, reason } = error.failure;
          if (status === 403 && !/unauthenticated/i.test(reason ?? ""))
            return this.askWhetherSignedOut(checkedAt, signal);
          return kickSignInRejected(checkedAt);
        }
        if (error.failure.kind === "security_policy_blocked") {
          const reference = error.failure.reference;
          return {
            status: "blocked",
            checkedAt,
            reasonCode: "security_policy_blocked",
            message: {
              key: "authSecurityPolicyBlocked",
              ...(reference === undefined ? {} : { values: { reference } }),
            },
          };
        }
        if (error.failure.kind === "network_error") {
          return {
            status: "unavailable",
            checkedAt,
            reasonCode: "network_unavailable",
            message: { key: "authNetworkUnavailable" },
          };
        }
      }
      return {
        status: "unavailable",
        checkedAt,
        reasonCode: "platform_unavailable",
        message: { key: "authPlatformUnavailable" },
      };
    }
  }

  // Settles an identity answer that does not say whether the sign-in works. The
  // followed-live endpoint answers a rejected token with a clean 401, and only
  // that means signed out: a success, a block, a challenge, an outage or any
  // other answer leaves the check without a verdict. Asked without the page-tab
  // fallback, so the token comes from where the credential check found it, and a
  // rejected sign-in never opens a tab.
  private async askWhetherSignedOut(
    checkedAt: string,
    signal: AbortSignal | undefined,
  ): Promise<PlatformAuthHealth> {
    try {
      await this.tablessFetcher.fetchJson<unknown>(
        KICK_FOLLOWED_LIVE_URL,
        signal ? { signal } : undefined,
        this.emit,
      );
    } catch (error) {
      if (
        isSafeFetchError(error)
        && error.failure.kind === "authentication_rejected"
        && error.failure.status === 401
      )
        return kickSignInRejected(checkedAt);
    }
    return {
      status: "unavailable",
      checkedAt,
      reasonCode: "platform_unavailable",
      message: { key: "authPlatformUnavailable" },
    };
  }

  constructor(
    private readonly fetcher: PageFetcher,
    // No default: a required options.compatibility below would follow an
    // optional parameter, which TypeScript rejects, so webSocketFactory has
    // none. emit comes after options so it could keep its default. Watch tabs
    // are not the adapter's concern: the host's WatchTabPort opens them (#598).
    // Factory for the tabless viewer WebSocket. The extension passes undefined
    // (the watcher uses the platform WebSocket from the service worker); a
    // headless runtime injects one that rides its impersonated session so the
    // handshake clears Kick's WAF.
    private readonly webSocketFactory: WebSocketFactory | undefined,
    // No default: options.compatibility is required, so every construction
    // site must resolve it via resolveCompatibility() rather than get one implied.
    options: KickAdapterOptions,
    private readonly emit: EventEmitter = ignoreEvent,
  ) {
    this.compatibility = options.compatibility;
    this.discoveryState = options.discoveryState ?? new KickDiscoveryState();
    this.balanceFetcher = options.balanceFetcher ?? this.fetcher;
    // Realtime and presence calls never fall back to a page-context tab:
    // discovery negotiates on every Kick farm, and presence is tabless.
    const realtimeFetcher = options.realtimeFetcher ?? this.fetcher;
    this.tablessFetcher = realtimeFetcher;
    const postJson = kickRealtimePost((url, init) =>
      realtimeFetcher.fetchJson<unknown>(url, init, this.emit),
    );
    const shared = options.realtime;
    if (this.webSocketFactory) {
      const createWebSocket = this.webSocketFactory;
      this.createDiscoverySignalController = () =>
        new KickDiscoverySignalController({
          createWebSocket,
          postJson,
          ...(shared ? { connection: shared.connection } : {}),
        });
    }
    const createChatConnection =
      options.createChatPresenceConnection
      ?? (shared?.kickOrigin ? () => shared.connection : undefined);
    if (createChatConnection) {
      const getJson = (url: string) =>
        realtimeFetcher.fetchJson<unknown>(url, undefined, this.emit);
      this.createChatPresenceClient = () =>
        new KickChatPresenceClient({
          connection: createChatConnection(),
          postJson,
          getJson,
          slugOf: (login) => this.discoveryState.channelAddresses.slugOf(login),
        });
    }
    this.claimCapability = createKickClaimCapability(
      options.compatibility.claim,
      options.claimState,
    );
  }

  async refreshCampaigns(
    session?: WatchSession,
    { signal, requireComplete }: AdapterOperationOptions = {},
  ): Promise<DropCampaign[]> {
    const [campaignResult, progressResult] = await Promise.allSettled([
      this.fetchCampaignData(signal),
      this.fetchProgressData(signal),
    ]);
    signal?.throwIfAborted();
    if (campaignResult.status === "rejected") throw campaignResult.reason;
    const campaignData = campaignResult.value;
    if (requireComplete && !hasCompleteKickCampaignInventory(campaignData)) {
      throw new Error("Kick discovery campaign inventory was incomplete");
    }
    const campaigns = parseKickCampaigns(campaignData as Parameters<typeof parseKickCampaigns>[0]);
    if (progressResult.status === "fulfilled") {
      if (requireComplete && !hasCompleteKickProgressInventory(progressResult.value)) {
        throw new Error("Kick discovery progress was incomplete");
      }
      return this.mergeProgress(campaigns, progressResult.value);
    }
    signal?.throwIfAborted();
    if (authHealthFromError(progressResult.reason)) throw progressResult.reason;
    if (requireComplete) throw new Error("Kick discovery progress was incomplete");
    this.reportProgressFallback(progressResult.reason);
    return withUnreadProgress(campaigns, session?.campaignId);
  }

  private fetchCampaignData(signal?: AbortSignal): Promise<unknown> {
    return this.fetcher.fetchJson<unknown>(
      "https://web.kick.com/api/v1/drops/campaigns",
      { signal },
      this.emit,
    );
  }

  // Through the fetcher that never opens a page-context tab.
  async readWatchedMinutes(
    session: WatchSession,
    campaign: DropCampaign,
    { signal }: AdapterOperationOptions = {},
  ): Promise<number | undefined> {
    const data = await this.fetchProgressData(signal, this.balanceFetcher);
    const [read] = mergeKickProgress([campaign], data as Parameters<typeof mergeKickProgress>[1]);
    const rewardIn = (source?: DropCampaign) =>
      source?.rewards.find(({ id }) => id === session.rewardId);
    const reward = rewardIn(read);
    // A reward the answer says nothing about comes back as it was stored.
    return reward === rewardIn(campaign) ? undefined : reward?.watchedMinutes;
  }

  private fetchProgressData(
    signal?: AbortSignal,
    fetcher: PageFetcher = this.fetcher,
  ): Promise<unknown> {
    // Kick's WAF rejects authed drops endpoints that omit X-Client-Token with
    // "Request blocked by security policy." — the reference sends it on
    // /drops/progress and /drops/claim (references/kickautodrops/core/kick.py:
    // 131, 67). pageFetchJson adds the Bearer from session_token on top.
    return fetcher.fetchJson<unknown>(
      "https://web.kick.com/api/v1/drops/progress",
      {
        headers: { "X-Client-Token": KICK_CLIENT_TOKEN },
        signal,
      },
      this.emit,
    );
  }

  private reportUnitMismatches(data: unknown): void {
    if (this.reportedUnitMismatch) return;
    const mismatches = findKickUnitMismatches(data as Parameters<typeof findKickUnitMismatches>[0]);
    if (mismatches.length === 0) return;
    this.reportedUnitMismatch = true;
    const sample = mismatches[0];
    diagnostic(
      this.emit,
      "debug",
      `Kick progress units disagree with Kick's own progress fractions on ${mismatches.length} reward(s) `
        + `(e.g. reward ${sample.rewardId} in campaign ${sample.campaignId}: reported ${sample.reported.toFixed(3)}, `
        + `progress_units / required_units gives ${sample.expected.toFixed(3)}); shown minutes may be off`,
      "kick",
    );
  }

  private mergeProgress(campaigns: DropCampaign[], data: unknown): DropCampaign[] {
    this.reportUnitMismatches(data);
    const progress = mergeKickProgress(campaigns, data as Parameters<typeof mergeKickProgress>[1]);
    return (
      this.claimCapability.reconcileProgress?.(progress, affirmativelyLinkedCampaignIds(data))
      ?? progress
    );
  }

  private reportProgressFallback(error: unknown): void {
    const message = errorMessage(error);
    diagnostic(
      this.emit,
      "warn",
      `Could not read Kick drop progress; using last-known progress: ${message}`,
      "kick",
    );
  }

  async searchCategories(query: string): Promise<CategorySelection[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    // Confirmed live (scripts/kick-inspect.mjs --categories): this is the endpoint
    // Kick's own search box uses, and its `categories[]` ids match campaign
    // categoryIds (e.g. Rust = 13). search.kick.com is the newer variant but needs
    // a Typesense key; this one is plain and works from the SW/page fetcher.
    const url = new URL("https://kick.com/api/search");
    url.searchParams.set("searched_word", trimmed);
    const data = await this.fetcher.fetchJson<unknown>(url.toString(), undefined, this.emit);
    return parseKickCategories(data);
  }

  // Live channels the signed-in account follows, so the scheduler can send a
  // campaign's watch time to someone the user actually watches. A single
  // request that Kick itself already filters to live channels, rather than
  // paginating the full follow list and filtering client-side. A signed-out
  // session or a failing lookup answers with an empty list: the preference is a
  // nicety, never a reason to lose a farming tick.
  //
  // Caching lives on discoveryState, not on `this`: every host reconstructs
  // KickAdapter fresh each scheduler tick, so a per-instance cache would never
  // survive to the next tick and this would hit the network every time —
  // exactly the tick latency this cache exists to avoid. A cached value (even a
  // stale one) is served immediately to standalone callers. Refresh ownership
  // is independent from a particular caller's abort signal because overlapping
  // callers share the promise. Strict snapshot discovery still awaits it before
  // observing its own cancellation, so route evidence cannot arrive late.
  async listFollowedChannels({
    signal,
    requireComplete,
  }: AdapterOperationOptions = {}): Promise<string[]> {
    const cache = this.discoveryState.followedChannels;
    const cached = cache.get();
    if (cached) {
      if (cache.isStale()) {
        const refresh = cache.refreshOnce(() => this.fetchFollowedChannels());
        if (requireComplete) {
          await refresh;
          signal?.throwIfAborted();
        }
      }
      return cached;
    }
    await cache.refreshOnce(() => this.fetchFollowedChannels());
    signal?.throwIfAborted();
    return cache.get() ?? [];
  }

  // Never rejects: it is shared via StaleWhileRevalidateCache.refreshOnce, so a
  // rejection would propagate to any unrelated overlapping caller, including
  // one whose own abort signal was never involved. On failure this resolves to
  // an empty list instead — the tick that owns `signal` still notices its own
  // cancellation through the scheduler's other throwIfAborted() checks moments
  // later.
  private async fetchFollowedChannels(signal?: AbortSignal): Promise<string[]> {
    try {
      const response = await this.fetcher.fetchJson<KickFollowedLiveStreamsResponse>(
        KICK_FOLLOWED_LIVE_URL,
        { signal },
        this.emit,
      );
      const streams = Array.isArray(response) ? response : (response?.data ?? []);
      const channels = streams
        .map((stream) => (stream.channel?.slug ?? stream.channel?.username)?.toLowerCase())
        .filter((username): username is string => Boolean(username));
      this.discoveryState.followedChannels.recordSuccess();
      return channels;
    } catch (error) {
      this.discoveryState.followedChannels.reportFailure(
        this.emit,
        // A challenge page is the WAF's answer, whatever status it came with.
        error instanceof KickWafBlockedError && error.challenge
          ? "WAF block"
          : followedChannelFailureCause(error),
      );
      return [];
    }
  }

  async listCandidateChannels(
    campaign: DropCampaign,
    { signal, requireComplete }: AdapterOperationOptions = {},
  ): Promise<ChannelCandidate[]> {
    const aclCandidates = kickCandidatesFromCampaign(campaign);
    if (aclCandidates.length > 0) return aclCandidates;

    return this.readDirectory(campaign, undefined, { signal, requireComplete });
  }

  readonly allowListLanguageLookup = true as const;

  prepareLanguageLookup(languages: readonly StreamLanguage[]): ChannelLanguageLookup {
    const lookups = this.discoveryState.languageLookup.begin(languages);
    return kickLanguageLookup(languages, (key, campaign, language, signal) =>
      lookups.read(
        key,
        () => this.readDirectory(campaign, language, { signal }, this.balanceFetcher),
        this.emit,
        signal,
      ),
    );
  }

  // The category's busiest live channels, in one language when given.
  private async readDirectory(
    campaign: DropCampaign,
    language: string | undefined,
    { signal, requireComplete }: AdapterOperationOptions,
    fetcher: PageFetcher = this.fetcher,
  ): Promise<ChannelCandidate[]> {
    const url = new URL("https://web.kick.com/api/v1/livestreams");
    url.searchParams.set("limit", String(KICK_DIRECTORY_LIMIT));
    url.searchParams.set("sort", "viewer_count_desc");
    if (campaign.categoryId) url.searchParams.set("category_id", campaign.categoryId);
    if (language) url.searchParams.set("language", language);

    const response = await fetcher.fetchJson<KickLivestreamsResponse>(
      url.toString(),
      { signal },
      this.emit,
    );
    const directory = Array.isArray(response?.data) ? response.data : response?.data?.livestreams;
    if (
      requireComplete
      && (!Array.isArray(directory)
        || directory.some((stream) => {
          const username = stream?.channel?.slug ?? stream?.channel?.username ?? stream?.slug;
          return typeof username !== "string" || !username.trim();
        }))
    )
      throw new Error("Kick discovery channel directory was incomplete");
    const streams = directory ?? [];
    return streams
      .map((stream): ChannelCandidate => {
        const username = stream.channel?.slug ?? stream.channel?.username ?? stream.slug ?? "";
        const streamLanguage = kickStreamLanguage(stream.language);
        return {
          platform: "kick",
          username,
          ...kickChannelAliases(username, stream.channel?.username),
          displayName: username,
          url: `https://kick.com/${username}`,
          campaignId: campaign.id,
          categoryId:
            stream.category?.id == null ? campaign.categoryId : String(stream.category.id),
          categoryName: stream.category?.name,
          isAclMatch: false,
          viewerCount: stream.viewer_count,
          title: stream.title ?? stream.session_title,
          ...(streamLanguage ? { language: streamLanguage } : {}),
          live: true,
        };
      })
      .filter((candidate) => Boolean(candidate.username));
  }

  async checkChannel(
    channel: ChannelCandidate,
    options: AdapterOperationOptions & { campaign?: DropCampaign } = {},
  ): Promise<ChannelCheck> {
    return this.checkChannelWithFetcher(channel, options, this.fetcher);
  }

  // Kick has no batch lookup, so this is one channel request each, through
  // checkChannels: a few at a time, best effort, and stopped by a rate limit.
  async fetchWatchlistStatus(
    logins: readonly string[],
    { signal }: AdapterOperationOptions = {},
  ): Promise<Record<string, WatchlistChannelStatus>> {
    const { checks } = await this.checkChannels(
      logins.map((login) => ({
        channel: channelCandidateForLogin("kick", login),
        alwaysCheck: true,
        bestEffort: true,
      })),
      { signal },
    );
    return Object.fromEntries(
      checks.flatMap((check) =>
        // The channel lookup carries no display name, only the login the
        // check started from, so the row keeps the name the user typed.
        check ? [[check.candidate.username.toLowerCase(), this.watchlistStatus(check)]] : [],
      ),
    );
  }

  private watchlistStatus(check: ChannelCheck): WatchlistChannelStatus {
    const { username, url } = check.candidate;
    const elsewhere =
      this.discoveryState.channelAddresses.slugOf(username) !== username.toLowerCase();
    return {
      ...watchlistStatusFromCheck(check),
      displayName: undefined,
      ...(elsewhere ? { url } : {}),
    };
  }

  async fetchChannelPointsBalance(
    login: string,
    { signal }: AdapterOperationOptions = {},
  ): Promise<ChannelPointsBalanceRead> {
    const slug = this.discoveryState.channelAddresses.slugOf(login);
    let response: unknown;
    try {
      response = await this.balanceFetcher.fetchJson<unknown>(
        kickChannelPointsUrl(slug),
        { cache: "no-store", ...(signal ? { signal } : {}) },
        this.emit,
      );
    } catch (error) {
      // A channel without points and a name without a channel are both a 404.
      if (isNotFoundError(error) && slug === login.toLowerCase()) {
        const { found } = await this.findChannelAddress(slug, this.balanceFetcher, signal);
        if (found) return this.fetchChannelPointsBalance(login, { signal });
      }
      const answer = kickChannelPointsFailure(error);
      if (answer) return answer;
      throw error;
    }
    return parseKickChannelPoints(response);
  }

  async checkChannels(
    requests: ChannelCheckRequest[],
    { signal, ruledOut }: ChannelCheckBatchOptions = {},
  ): Promise<ChannelCheckBatch> {
    // The cache belongs to this revision, never the adapter lifetime. Cache raw
    // responses so category expectations and ACL/campaign metadata stay local.
    const evidence = new Map<string, Promise<unknown>>();
    let rateLimit: unknown;
    const evidenceFetcher = (bestEffort: boolean): PageFetcher => ({
      fetchJson: async <T>(url: string, init?: RequestInit, emit?: EventEmitter): Promise<T> => {
        let pending = evidence.get(url);
        if (!pending) {
          if (bestEffort && rateLimit) throw rateLimit;
          pending = this.fetcher.fetchJson(url, init, emit).catch((error: unknown) => {
            if (isSafeFetchError(error) && error.failure.status === 429) rateLimit = error;
            throw error;
          });
          evidence.set(url, pending);
        }
        return (await pending) as T;
      },
    });
    const fetcher = evidenceFetcher(false);
    const optionalFetcher = evidenceFetcher(true);
    const checks: Array<ChannelCheck | undefined> = new Array(requests.length).fill(undefined);
    // Ordinary candidates run in one sequential chain per campaign, stopping
    // at the first match. Preferred candidates and idle checks run as
    // independent jobs under the same worker limit.
    const groups: number[][] = [];
    const campaignGroups = new Map<string, number[]>();
    requests.forEach((request, index) => {
      if (!request.campaign || request.alwaysCheck) {
        groups.push([index]);
        return;
      }
      let group = campaignGroups.get(request.campaign.id);
      if (!group) {
        group = [];
        groups.push(group);
        campaignGroups.set(request.campaign.id, group);
      }
      group.push(index);
    });
    const checkedChannels = new Set<string>();
    let next = 0;
    let failed = false;
    let failure: unknown;
    const worker = async (): Promise<void> => {
      while (!failed && next < groups.length) {
        const group = groups[next++]!;
        try {
          for (const index of group) {
            if (failed) break;
            signal?.throwIfAborted();
            const request = requests[index]!;
            if (request.bestEffort && rateLimit) continue;
            checkedChannels.add(request.channel.username.toLowerCase());
            let check: ChannelCheck;
            try {
              check = await this.checkChannelWithFetcher(
                request.channel,
                { campaign: request.campaign, signal, requireComplete: true },
                request.bestEffort ? optionalFetcher : fetcher,
              );
            } catch (error) {
              signal?.throwIfAborted();
              if (request.bestEffort) continue;
              throw error;
            }
            checks[index] = check;
            if (
              request.campaign
              && check.live
              && check.categoryMatches
              && check.campaignMatches !== false
              && !ruledOut?.(check.candidate)
            )
              break;
          }
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    };
    // Await every active worker before the controller can consume this cycle's
    // fetch observations. A failure stops admission, not drainage.
    await Promise.all(Array.from({ length: Math.min(3, groups.length) }, worker));
    signal?.throwIfAborted();
    if (failed) throw failure;
    return { checks, uniqueChannelChecks: checkedChannels.size };
  }

  private async checkChannelWithFetcher(
    requested: ChannelCandidate,
    { campaign, signal, requireComplete }: AdapterOperationOptions & { campaign?: DropCampaign },
    fetcher: PageFetcher,
  ): Promise<ChannelCheck> {
    const slug = this.discoveryState.channelAddresses.slugOf(requested.username);
    // The page asked and the tab opened are the channel's own, whatever name and
    // URL it came with.
    const address = kickChannelFromUrl(requested.url)?.username;
    const channel = {
      ...requested,
      ...(address === undefined || address === slug ? {} : { url: kickChannelPageUrl(slug) }),
      ...kickChannelAliases(requested.username, slug),
    };
    try {
      // The route KickWatcher reads. The one without /info also reports a stream
      // that is geo-blocked for this viewer as live, so the scheduler would keep a
      // channel the watcher can only see as offline. Uncached for the same reason
      // as there: Kick serves it with max-age=14400.
      const data = await fetcher.fetchJson<KickChannelResponse>(
        kickChannelInfoUrl(slug),
        { signal, cache: "no-store" },
        this.emit,
      );
      if (requireComplete && (!data || !("livestream" in data))) {
        throw new Error("Kick discovery channel response was incomplete");
      }
      const livestream = data.livestream;
      if (
        requireComplete
        && livestream !== null
        && (!livestream
          || typeof livestream !== "object"
          || Array.isArray(livestream)
          || (typeof livestream.is_live !== "boolean" && livestream.id == null))
      ) {
        throw new Error("Kick discovery channel response was incomplete");
      }
      // Kick now returns a `categories` array; keep `category` as a fallback.
      const category = livestream?.categories?.[0] ?? livestream?.category;
      const actualCategoryId = category?.id == null ? undefined : String(category.id);
      const expectedCategoryId = campaign ? campaign.categoryId : channel.categoryId;
      const live = livestream !== null && Boolean(livestream?.is_live ?? true);
      // The stream lists and the channel page can disagree. The lists pick the
      // channel, so what they said stands, or two channels could take the
      // watch from each other in turns. A page that names another language than
      // it did before is different: the streamer changed it, and the lists are
      // asked again.
      const pageLanguage = kickStreamLanguage(livestream?.language) ?? channel.pageLanguage;
      const changed = channel.pageLanguage !== undefined && pageLanguage !== channel.pageLanguage;
      if (changed) this.discoveryState.languageLookup.forget();
      const language = changed ? pageLanguage : (channel.language ?? pageLanguage);
      if (requireComplete && live && expectedCategoryId && actualCategoryId == null) {
        throw new Error("Kick discovery channel category evidence was incomplete");
      }
      return {
        live,
        categoryMatches: !expectedCategoryId || actualCategoryId === expectedCategoryId,
        reason: livestream ? undefined : "Kick channel is offline",
        candidate: {
          ...channel,
          ...kickChannelAliases(channel.username, slug, data.user?.username),
          categoryId: actualCategoryId ?? channel.categoryId,
          categoryName: category?.name ?? channel.categoryName,
          viewerCount: livestream?.viewer_count ?? channel.viewerCount,
          title: livestream?.session_title ?? channel.title,
          ...(language ? { language } : {}),
          ...(pageLanguage ? { pageLanguage } : {}),
          profileImageUrl: safeHttpsUrl(data.user?.profile_pic) ?? channel.profileImageUrl,
          channelId: data.id == null ? channel.channelId : String(data.id),
          broadcastId: livestream?.id == null ? channel.broadcastId : String(livestream.id),
        },
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (authHealthFromError(error)) throw error;
      if (requireComplete && isSafeFetchError(error) && error.failure.status === 429) throw error;
      return this.checkChannelFromPage(channel, campaign, error, signal, fetcher, requireComplete);
    }
  }

  async claimReward(
    campaign: DropCampaign,
    reward: DropReward,
    { signal }: AdapterOperationOptions = {},
  ): Promise<boolean> {
    if (!reward.claimId && reward.status !== "claimable") return false;
    const suppressedUrl = this.claimCapability.suppressedUrl?.(campaign, reward);
    if (suppressedUrl) {
      // Already refused for want of a linked account, and already warned about.
      // Re-stamp the guidance on the reward the caller holds, which may be a
      // freshly refreshed copy, so its claim loop sees the refusal is explained
      // and does not warn again on every tick (#779).
      this.claimCapability.suppress?.(campaign, reward, suppressedUrl);
      return false;
    }
    if (this.claimCapability.isSuppressed?.(campaign, reward)) return false;
    // JSON.stringify drops `undefined`, so when no claim id was carried by
    // /drops/progress this matches the reference's `{ campaign_id, reward_id }`
    // payload exactly (references/kickautodrops/core/kick.py:48-52); `claim_id`
    // is only sent when Kick itself returned one. The live claim cannot be
    // exercised until campaigns launch — the raw response is logged below so we
    // can confirm the shape on day one.
    try {
      const response = await this.fetcher.fetchJson<KickClaimResponse>(
        "https://web.kick.com/api/v1/drops/claim",
        {
          method: "POST",
          // Verified working end-to-end: once the Kick account is linked, this
          // claims the reward. The session Bearer (added by pageFetchJson)
          // authorizes it; the captured "Pedir" request confirmed the payload is
          // just {campaign_id, reward_id} and that an unlinked account fails with
          // a 400 INVALID_CLAIM (not an auth error). X-Client-Token is harmless.
          headers: { "content-type": "application/json", "X-Client-Token": KICK_CLIENT_TOKEN },
          body: JSON.stringify({
            campaign_id: campaign.id,
            reward_id: reward.id,
            claim_id: reward.claimId,
          }),
          signal,
        },
        this.emit,
      );
      const outcome = this.claimCapability.classify(response, campaign);
      if (outcome.kind === "claimed") return true;
      if (outcome.kind === "link_required") {
        this.claimCapability.suppress?.(campaign, reward, outcome.url);
        this.warnAccountNotLinked(campaign, reward, outcome.url);
      } else {
        // Guidance stored before a restart no longer explains this refusal;
        // drop it so the claim loop reports it (#779).
        reward.claimGuidance = undefined;
      }
      return false;
    } catch (error) {
      signal?.throwIfAborted();
      if (authHealthFromError(error)) throw error;
      // Kick accrues watch progress before the account is linked, but rejects
      // the claim until you connect the org account. Turn that into actionable
      // guidance instead of a raw error, and swallow it so the scheduler does
      // not back the whole platform off over an unlinked campaign.
      if (campaign.accountLinked === false) {
        const outcome = this.claimCapability.classify(undefined, campaign);
        if (outcome.kind === "link_required") {
          this.claimCapability.suppress?.(campaign, reward, outcome.url);
          this.warnAccountNotLinked(campaign, reward, outcome.url);
        } else {
          throw error;
        }
        return false;
      }
      throw error;
    }
  }

  async claimChallenges({ signal }: AdapterOperationOptions = {}): Promise<ClaimedChallenge[]> {
    const response = await this.fetcher.fetchJson<KickChallengesResponse>(
      "https://web.kick.com/api/v1/gamification/challenges",
      { signal },
      this.emit,
    );
    const claimed: ClaimedChallenge[] = [];
    for (const challenge of response?.data ?? []) {
      const id = typeof challenge?.id === "string" ? challenge.id.trim() : "";
      if (!id || challenge.claimed_at != null) continue;
      const progress = Number(challenge.condition?.progress ?? 0);
      const threshold = Number(challenge.condition?.threshold ?? 0);
      if (
        !Number.isFinite(progress)
        || !Number.isFinite(threshold)
        || threshold <= 0
        || progress < threshold
      )
        continue;
      // One failing box must not block the others, so each claim is isolated.
      try {
        const result = await this.fetcher.fetchJson<KickChallengeClaimResponse>(
          `https://web.kick.com/api/v1/gamification/challenges/${encodeURIComponent(id)}/claim`,
          { method: "POST", signal },
          this.emit,
        );
        const winner = result?.data?.winner;
        const rarity = winner?.rarity;
        const cardId = typeof winner?.id === "string" && winner.id.trim() ? winner.id.trim() : "";
        const imageUrl = safeHttpsUrl(winner?.card_url);
        const consolation = kickChallengeConsolation(result?.data?.consolation);
        const { cardName, cardType } = imageUrl ? kickCardIdentity(imageUrl) : {};
        claimed.push({
          id,
          rarity: typeof rarity === "string" && rarity.trim() ? rarity.trim() : "unknown",
          recurrence:
            typeof challenge.recurrence === "string" && challenge.recurrence.trim()
              ? challenge.recurrence.trim()
              : "unknown",
          ...(cardId ? { cardId } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          ...(cardName ? { cardName } : {}),
          ...(cardType ? { cardType } : {}),
          ...(consolation ? { consolation } : {}),
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (authHealthFromError(error)) throw error;
        diagnostic(
          this.emit,
          "warn",
          `Kick challenge ${id} claim failed: ${errorMessage(error)}`,
          "kick",
        );
      }
    }
    return claimed;
  }

  fetchAccountProgress({
    signal,
  }: AdapterOperationOptions = {}): Promise<KickAccountProgress | undefined> {
    return fetchKickAccountProgress(this.fetcher, { signal, emit: this.emit });
  }

  private warnAccountNotLinked(
    campaign: DropCampaign,
    reward: DropReward,
    responseUrl?: string,
  ): void {
    const url = responseUrl ?? safeHttpsUrl(campaign.accountLinkUrl);
    const where = url
      ? " using the account-link action"
      : campaign.name
        ? ` for ${campaign.name}`
        : "";
    diagnostic(
      this.emit,
      "warn",
      `Cannot claim "${reward.name}" yet — link your Kick account${where} to claim this campaign's drops.`,
      "kick",
    );
  }

  // Tabless farming via Kick's viewer WebSocket (see KickWatcher). Reuses this
  // adapter's in-page fetcher for the token exchange and channel lookups.
  supportsTabless = true;

  createTablessWatcher(): TablessWatchController {
    return new KickWatcher({
      fetcher: this.fetcher,
      createWebSocket: this.webSocketFactory,
    });
  }

  private async checkChannelFromPage(
    channel: ChannelCandidate,
    campaign: DropCampaign | undefined,
    originalError: unknown,
    signal?: AbortSignal,
    fetcher: PageFetcher = this.fetcher,
    requireComplete = false,
  ): Promise<ChannelCheck> {
    const originalMessage =
      requireComplete && isSafeFetchError(originalError)
        ? `${originalError.failure.kind}${originalError.failure.status == null ? "" : ` status=${originalError.failure.status}`}`
        : requireComplete
          ? "provider evidence unavailable"
          : errorMessage(originalError);
    diagnostic(
      this.emit,
      "debug",
      `Kick API channel check failed for ${channel.username}, falling back to the channel page: ${originalMessage}`,
      "kick",
    );
    try {
      const page = await fetcher.fetchJson<{ html?: string }>(channel.url, { signal }, this.emit);
      const html = page.html ?? "";
      const explicitLive = parseBooleanField(html, ["is_live", "isLive", "live"]);
      if (requireComplete && explicitLive === undefined)
        throw new Error("Kick discovery page evidence was incomplete");
      const live = explicitLive ?? html.includes("livestream");
      const actualCategoryId = parseCategoryId(html);
      const expectedCategoryId = campaign ? campaign.categoryId : channel.categoryId;
      if (requireComplete && live && expectedCategoryId && actualCategoryId == null) {
        throw new Error("Kick discovery page category evidence was incomplete");
      }
      return {
        live,
        categoryMatches:
          !expectedCategoryId
          || actualCategoryId == null
          || actualCategoryId === expectedCategoryId,
        reason: "Kick API check failed; used channel page fallback",
        candidate: {
          ...channel,
          categoryId: actualCategoryId ?? channel.categoryId,
        },
      };
    } catch (pageError) {
      signal?.throwIfAborted();
      // Kick sends the same 404 body for a channel route it does not have, so
      // only the page's own 404 confirms the channel is gone. That is an
      // answer, not missing evidence: one mistyped or deleted Watchlist channel
      // must not fail the whole refresh.
      if (isNotFoundError(originalError) && isNotFoundError(pageError)) {
        const addresses = this.discoveryState.channelAddresses;
        const login = channel.username.toLowerCase();
        // An address that was right and no longer is: the next check starts over
        // from the name.
        const moved = addresses.slugOf(login) !== login;
        if (moved) addresses.forget(login);
        const { found, answered } = moved
          ? { found: false, answered: false }
          : await this.findChannelAddress(login, fetcher, signal);
        if (found)
          return this.checkChannelWithFetcher(
            channel,
            { campaign, signal, requireComplete },
            fetcher,
          );
        diagnostic(
          this.emit,
          "debug",
          `Kick channel ${channel.username} does not exist; treating it as offline`,
          "kick",
        );
        const expectedCategoryId = campaign ? campaign.categoryId : channel.categoryId;
        return {
          live: false,
          categoryMatches: !expectedCategoryId,
          reason: "Kick channel does not exist",
          ...(answered ? { notFound: true as const } : {}),
          candidate: channel,
        };
      }
      if (requireComplete) throw new Error("Kick discovery channel evidence was incomplete");
      return {
        live: false,
        categoryMatches: false,
        reason:
          originalError instanceof Error ? originalError.message : "Kick channel check failed",
        candidate: channel,
      };
    }
  }

  // Looks for the channel of an account whose name has none under it, and
  // remembers where it is. The account name in Kick's answer has to be the one
  // asked for: another account can have the hyphenated name as its own. Only a
  // cancelled read throws. The name itself is known to have no channel, so a
  // failure here leaves it at that instead of failing the refresh over one
  // Watchlist entry, and `answered` says that it is not settled.
  private async findChannelAddress(
    login: string,
    fetcher: PageFetcher,
    signal?: AbortSignal,
  ): Promise<{ found: boolean; answered: boolean }> {
    const slug = hyphenatedSlug(login);
    if (!slug) return { found: false, answered: true };
    try {
      const data = await fetcher.fetchJson<KickChannelResponse | undefined>(
        kickChannelInfoUrl(slug),
        { signal, cache: "no-store" },
        this.emit,
      );
      if (data?.user?.username?.toLowerCase() !== login) return { found: false, answered: true };
    } catch (error) {
      signal?.throwIfAborted();
      return { found: false, answered: isNotFoundError(error) };
    }
    if (this.discoveryState.channelAddresses.remember(login, slug))
      diagnostic(this.emit, "debug", `Kick channel ${login} is at kick.com/${slug}`, "kick");
    return { found: true, answered: true };
  }
}

function isNotFoundError(error: unknown): boolean {
  return isSafeFetchError(error) && error.failure.status === 404;
}

function kickInventoryRecords(input: unknown, keys: string[]): unknown[] | undefined {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== "object") return undefined;
  const root = input as Record<string, unknown>;
  if (Array.isArray(root.data)) return root.data;
  const data =
    root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : {};
  const buckets = keys.flatMap((key) => [root[key], data[key]]).filter(Array.isArray);
  return buckets.length > 0 ? buckets.flat() : undefined;
}

function hasCompleteKickCampaignInventory(input: unknown): boolean {
  const records = kickInventoryRecords(input, ["campaigns", "active", "current", "upcoming"]);
  return (
    records !== undefined
    && records.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const campaign = entry as Record<string, unknown>;
      if (campaign.id == null) return false;
      const rewards = campaign.rewards ?? campaign.drops;
      return (
        rewards === undefined
        || (Array.isArray(rewards)
          && rewards.every(
            (reward) =>
              Boolean(reward)
              && typeof reward === "object"
              && !Array.isArray(reward)
              && (reward as Record<string, unknown>).id != null,
          ))
      );
    })
  );
}

function hasCompleteKickProgressInventory(input: unknown): boolean {
  const records = kickInventoryRecords(input, [
    "progress",
    "campaigns",
    "active",
    "current",
    "completed",
  ]);
  return (
    records !== undefined
    && records.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const progress = entry as Record<string, unknown>;
      const rewards = progress.rewards;
      const identifiesProgress =
        progress.id != null
        || progress.campaign_id != null
        || progress.drop_campaign_id != null
        || progress.reward_id != null
        || progress.drop_id != null;
      return (
        identifiesProgress
        && (rewards === undefined
          || (Array.isArray(rewards)
            && rewards.every(
              (reward) =>
                Boolean(reward)
                && typeof reward === "object"
                && !Array.isArray(reward)
                && ((reward as Record<string, unknown>).id != null
                  || (reward as Record<string, unknown>).reward_id != null
                  || (reward as Record<string, unknown>).drop_id != null),
            )))
      );
    })
  );
}

function affirmativelyLinkedCampaignIds(input: unknown): Set<string> {
  const root =
    input != null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const buckets = [
    Array.isArray(input) ? input : undefined,
    root.data,
    root.progress,
    root.campaigns,
    root.active,
    root.current,
    root.completed,
  ];
  if (root.data != null && typeof root.data === "object" && !Array.isArray(root.data)) {
    const data = root.data as Record<string, unknown>;
    buckets.push(data.progress, data.campaigns, data.active, data.current, data.completed);
  }
  const ids = new Set<string>();
  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const entry of bucket) {
      if (entry == null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const progress = entry as Record<string, unknown>;
      if (progress.user_app_connected !== true) continue;
      const id = progress.campaign_id ?? progress.drop_campaign_id ?? progress.id;
      if (id != null) ids.add(String(id));
    }
  }
  return ids;
}

function parseBooleanField(html: string, names: string[]): boolean | undefined {
  for (const name of names) {
    const match = html.match(new RegExp(`["']${name}["']\\s*:\\s*(true|false)`, "i"));
    if (match?.[1]) return match[1].toLowerCase() === "true";
  }
  return undefined;
}

function parseCategoryId(html: string): string | undefined {
  const categoryObject = html.match(
    /["']category["']\s*:\s*\{[^{}]*["']id["']\s*:\s*["']?([^"',}]+)["']?/i,
  );
  if (categoryObject?.[1]) return categoryObject[1];
  const categoryId = html.match(/["']category_id["']\s*:\s*["']?([^"',}]+)["']?/i);
  return categoryId?.[1];
}
