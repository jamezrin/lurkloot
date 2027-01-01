import type {
  ChannelCandidate,
  ChannelCheck,
  DropCampaign,
  EngineSettings,
  Platform,
  WatchSession,
} from "@lurkloot/shared/models";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import { evaluateCampaignFarming } from "@lurkloot/shared/campaignFarming";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { isRewardAvailableToEarn } from "@lurkloot/shared/rewards";
import { campaignForWatching } from "@lurkloot/shared/categories";
import { streamLanguageRank } from "@lurkloot/shared/streamLanguages";
import {
  channelCandidateForLogin,
  type CandidateChannelSelection,
  type ChannelCheckRequest,
  type FoundChannelLanguages,
  type KnownChannelChecks,
  type PlatformAdapter,
  type PreparedCampaignChannels,
} from "../platforms/adapter";
import { errorMessage } from "@lurkloot/shared/errors";
import type { SnapshotSelectionResult } from "./scheduler";
import {
  channelEarned,
  heldLoginGroups,
  languagesForReward,
  noProgressEntries,
} from "./noProgressHold";

// Categories "Preferred stream languages" may ask the platform about in one
// refresh: the campaign being farmed, then the highest ranked ones. Selection
// takes the highest ranked campaign with a live channel, so the rest only
// matter once they move up, and a later refresh covers them then. The limit is
// there to bound requests, so a Twitch campaign of several games counts as one:
// one request covers it, however many games it has.
const LANGUAGE_LOOKUP_CATEGORIES = 3;

export type ChannelEligibility = true | false | "unknown";

export interface DiscoveryCandidateObservation {
  candidate: ChannelCandidate;
  live: boolean;
  categoryMatches: boolean;
  // ChannelCheck.offlineConfirmed, kept so retention reads it from the snapshot.
  offlineConfirmed?: true;
  eligible: ChannelEligibility;
  broadcastUnknown?: true;
  observedAt: number;
}

export interface DiscoveryCampaignObservation {
  campaign: DropCampaign;
  candidates: DiscoveryCandidateObservation[];
  // The platform would not answer for some of its channels, so the candidates
  // cannot show that none of them is live.
  unread?: true;
  // The refresh had its choice before it came to this campaign, so nothing is
  // known about its channels. It must not pass for a campaign without a live one:
  // a selection that asks for it says so (SnapshotSelectionResult.needs).
  skipped?: true;
}

export interface DiscoveryRefreshMetrics {
  campaigns: number;
  skippedBeforeChannelWork?: number;
  uniqueChannelChecks?: number;
  candidates: number;
  cacheHits: number;
  cacheMisses: number;
  batchRequests: number;
  singleFallbacks: number;
  // Channels that may count for the drop the user asked to move (#1456), but
  // whose best-effort check failed. Absent when there are none.
  uncheckedAlternatives?: number;
  // Farmable campaigns left out because the choice was made before them.
  skipped?: number;
  // The farmable campaigns that were looked up, none of whose channels can be
  // watched.
  withoutChannel?: Array<{ campaign: DropCampaign; live: number; checked: number }>;
}

export interface DiscoverySnapshot {
  accountId?: string;
  platform: Platform;
  revision: number;
  observedAt: number;
  campaigns: DiscoveryCampaignObservation[];
  idleCandidates: DiscoveryCandidateObservation[];
  followedChannels: string[];
  // The id of the request to leave the current channel this refresh was made
  // for (WatchSession.channelSwitch), so it looked past that channel for another
  // one. For any other request the snapshot cannot say that there is none.
  switchId?: string;
  // Whether every campaign's channels were looked up: none is `skipped`.
  complete: boolean;
  metrics: DiscoveryRefreshMetrics;
}

// A refresh without a choice yet looks up this many times more campaigns at once
// each time, so one that has to read them all takes few rounds.
const NEXT_LOOK_FACTOR = 4;

export interface DiscoveryAttempt {
  startedAt: number;
  finishedAt: number;
  complete: boolean;
  failure?: string;
  // What the refresh threw, kept so the tick can feed it to the critical-failure
  // detector with its SafeFetchError breadcrumb. Absent for a discarded refresh
  // and for an incomplete result that did not throw (platform disabled).
  error?: unknown;
  discarded?: "stale_generation" | "stopped";
  coalesced: number;
  metrics?: DiscoveryRefreshMetrics;
}

export interface DiscoverySnapshotState {
  snapshot?: DiscoverySnapshot;
  lastAttempt?: DiscoveryAttempt;
}

export interface DiscoveryRefreshResult {
  accountId?: string;
  campaigns: DiscoveryCampaignObservation[];
  idleCandidates: DiscoveryCandidateObservation[];
  followedChannels: string[];
  switchId?: string;
  complete: boolean;
  failure?: string;
  metrics: DiscoveryRefreshMetrics;
}

export interface DiscoveryRefreshContext<TRequest = undefined> {
  generation: number;
  signal: AbortSignal;
  request: TRequest;
}

export type DiscoverySnapshotListener = (
  state: Readonly<DiscoverySnapshotState>,
) => void | Promise<void>;

export async function collectDiscoverySnapshot(
  adapter: Pick<
    PlatformAdapter,
    | "platform"
    | "refreshCampaigns"
    | "candidateLookupConcurrency"
    | "prepareCampaignChannels"
    | "listCandidateChannels"
    | "checkChannel"
    | "checkChannels"
    | "selectCandidateChannel"
    | "listFollowedChannels"
    | "knownChannelLimit"
    | "prepareKnownChannelChecks"
    | "prepareLanguageLookup"
    | "allowListLanguageLookup"
  >,
  session: Parameters<PlatformAdapter["refreshCampaigns"]>[0],
  signal: AbortSignal,
  now: () => number = Date.now,
  preferKnownChannels = true,
  idleCandidates: ChannelCandidate[] = [],
  retainedCampaignCandidates?: (
    campaign: DropCampaign,
    campaigns: DropCampaign[],
  ) => DiscoveryCandidateObservation[] | undefined,
  settings?: EngineSettings,
  reconcileCampaigns: (campaigns: DropCampaign[]) => DropCampaign[] = (campaigns) => campaigns,
  // Runs the selection over what was read so far. With it, campaigns are looked up
  // in farming order, and the refresh ends once the selection watches one of them
  // without asking for another. Adapters that check all channels in one batch have
  // no such point, and read them all.
  choose?: (
    read: DiscoverySnapshot,
  ) => Promise<Pick<SnapshotSelectionResult, "decision" | "needs">>,
  // The logins to check after the others, by campaign (triedChannels).
  triedChannels?: (campaigns: DropCampaign[]) => ReadonlyMap<string, readonly string[]>,
  // AdapterOperationOptions.routine.
  routine = false,
): Promise<DiscoveryRefreshResult> {
  // Both operations belong to this refresh's fetch-observation lifecycle. Drain
  // the pair even when inventory fails before a followed-channel fallback ends.
  const [campaignResult, followedResult] = await Promise.allSettled([
    // The campaigns are handed on at once, as the followed channels can take longer.
    adapter
      .refreshCampaigns(session, {
        signal,
        requireComplete: true,
        ...(routine ? { routine } : {}),
      })
      .then((refreshed) => {
        signal.throwIfAborted();
        return reconcileCampaigns(refreshed);
      }),
    preferKnownChannels
      ? (adapter.listFollowedChannels?.({ signal, requireComplete: true }) ?? Promise.resolve([]))
      : Promise.resolve([]),
  ]);
  signal.throwIfAborted();
  if (campaignResult.status === "rejected") throw campaignResult.reason;
  if (followedResult.status === "rejected") throw followedResult.reason;
  const campaigns = campaignResult.value;
  const triedLogins = triedChannels?.(campaigns);
  const followedChannels = followedResult.value;
  const excludedChannels = settings?.platform[adapter.platform].excludedChannels ?? [];
  const blocked = (channel: string | ChannelCandidate) =>
    isChannelBlocked(excludedChannels, channel);
  const switchFrom = session?.channelSwitch?.from;
  let uncheckedAlternatives = 0;
  const knownChannels = new Map<string, ChannelCandidate>();
  if (preferKnownChannels) {
    const limit = adapter.knownChannelLimit ?? 100;
    for (const candidate of idleCandidates) {
      if (knownChannels.size >= limit) break;
      const login = candidate.username.toLowerCase();
      if (!blocked(candidate)) knownChannels.set(login, candidate);
    }
    for (const username of followedChannels) {
      if (knownChannels.size >= limit) break;
      const login = username.trim().toLowerCase();
      if (login && !blocked(login) && !knownChannels.has(login)) {
        knownChannels.set(login, channelCandidateForLogin(adapter.platform, login));
      }
    }
  }
  // The order selection gives channels the user knows: Watchlist, followed, rest.
  const watchlisted = new Set(idleCandidates.map(({ username }) => username.toLowerCase()));
  const followed = new Set(followedChannels.map((username) => username.trim().toLowerCase()));
  const knownRank = (login: string) =>
    !preferKnownChannels || watchlisted.has(login) ? 0 : followed.has(login) ? 1 : 2;
  const observations: DiscoveryCampaignObservation[] = [];
  const batchRequestsToCheck: ChannelCheckRequest[] = [];
  const batchRecorders: Array<(check: ChannelCheck) => void> = [];
  let candidatesChecked = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let batchRequests = 0;
  let singleFallbacks = 0;
  let uniqueBatchChannelChecks = 0;
  const checkedLogins = new Set<string>();
  let knownChecks: KnownChannelChecks | undefined;
  const precheckedStreams = new Map<string, ChannelCheck>();
  // The logins a stream pass asked about, answered or not: none is asked twice
  // in a refresh. A rate limit on any pass ends the optional ones.
  const attemptedStreams = new Set<string>();
  const streamPasses: KnownChannelChecks[] = [];
  const turnedAway = () => streamPasses.some(({ rateLimited }) => rateLimited);
  // A best-effort stream pass. It counts the logins it attempted, failed ones
  // included, so reusing its evidence adds no unique checks.
  const readStreams = async (candidates: ChannelCandidate[]) => {
    const checks = await adapter.prepareKnownChannelChecks?.(candidates, { signal });
    if (!checks) return undefined;
    streamPasses.push(checks);
    for (const { username } of candidates.slice(0, checks.streams.checked)) {
      checkedLogins.add(username.toLowerCase());
      attemptedStreams.add(username.toLowerCase());
    }
    for (const check of recordSelection(checks.streams))
      precheckedStreams.set(check.candidate.username.toLowerCase(), check);
    return checks;
  };
  const recordSelection = (selection: CandidateChannelSelection): ChannelCheck[] => {
    cacheHits += selection.metrics?.cacheHits ?? 0;
    cacheMisses += selection.metrics?.cacheMisses ?? 0;
    batchRequests += selection.metrics?.batchRequests ?? 0;
    singleFallbacks += selection.metrics?.singleFallbacks ?? 0;
    return (
      selection.observations
      ?? (selection.channel
        ? [{ live: true, categoryMatches: true, candidate: selection.channel }]
        : [])
    );
  };
  const recordChecks = (selection: CandidateChannelSelection): ChannelCheck[] => {
    candidatesChecked += selection.checked;
    const checks = recordSelection(selection);
    for (const check of checks) checkedLogins.add(check.candidate.username.toLowerCase());
    return checks;
  };
  const observe = (
    check: ChannelCheck,
    campaign?: DropCampaign,
  ): DiscoveryCandidateObservation => ({
    candidate: check.candidate,
    live: check.live,
    categoryMatches: check.categoryMatches,
    ...(check.offlineConfirmed ? { offlineConfirmed: true as const } : {}),
    ...(check.broadcastUnknown ? { broadcastUnknown: true as const } : {}),
    eligible: campaign ? (check.campaignMatches ?? "unknown") : "unknown",
    observedAt: now(),
  });
  const passes = (check: ChannelCheck) =>
    check.live && check.categoryMatches && check.campaignMatches !== false;
  const canStart = (candidate: DiscoveryCandidateObservation) =>
    candidate.live
    && candidate.categoryMatches
    && candidate.eligible !== false
    && !candidate.broadcastUnknown;
  // A channel whose broadcast is not known is for when no campaign has another:
  // moving a watch that earns to one that may not start would stop it.
  const startable = (found: DiscoveryCampaignObservation[]): DiscoveryCampaignObservation[] => {
    if (!found.some(({ candidates }) => candidates.some(canStart))) return found;
    return found.map((observation) => {
      const candidates = observation.candidates.filter(
        ({ broadcastUnknown, candidate }) =>
          !broadcastUnknown || candidate.username === session?.channel?.username,
      );
      return candidates.length < observation.candidates.length
        ? { ...observation, candidates, unread: true }
        : observation;
    });
  };
  // Whether an ordinary candidate leaves its campaign with nothing more to
  // check. A check can be the first to say another name of the channel. Blocked
  // under that one, it is still observed, for the selection to leave it.
  const settles = (check: ChannelCheck) => passes(check) && !blocked(check.candidate);
  const eligibilityTime = now();
  const chooses = settings && !adapter.checkChannels ? choose : undefined;
  const notFarmable = new Set(
    settings
      ? campaigns.filter(
          (campaign) =>
            !evaluateCampaignFarming(campaign, settings, { now: eligibilityTime }).farmable,
        )
      : [],
  );
  const farmable = (campaign: DropCampaign) => !notFarmable.has(campaign);
  // The campaigns to look up, in that order. The others keep no channels.
  const queue =
    chooses && settings
      ? rankCampaigns(campaigns.filter(farmable), settings, eligibilityTime)
      : campaigns.filter(farmable);
  const stallsFor = (campaign: DropCampaign) => {
    const record = session?.noProgressChannels;
    return record?.campaignId === campaign.id ? noProgressEntries(record, record) : [];
  };
  const heldFor = (campaign: DropCampaign) => heldLoginGroups(stallsFor(campaign), eligibilityTime);
  const currentFor = (campaign: DropCampaign) =>
    session?.campaignId === campaign.id ? session.channel : undefined;
  // The current channel, once a progress reading came back flat.
  const stallingFor = (campaign: DropCampaign) =>
    (session?.noProgressChecks ?? 0) > 0 ? currentFor(campaign)?.username.toLowerCase() : undefined;
  // Whether the watched reward's minutes rise, one flat reading or so aside: the
  // scheduler gives up on the channel after offlineRetryLimit of them.
  const minutesRise = (campaign: DropCampaign) =>
    campaign.rewards.some(
      ({ id, watchedMinutes }) =>
        id === session?.rewardId
        && (watchedMinutes > (session.lastWatchedMinutes ?? -1)
          || (session.noProgressChecks ?? 0) + 1 < (settings?.offlineRetryLimit ?? 1)),
    );
  const languages = settings?.preferredStreamLanguages ?? [];
  // A stall in progress counts too, so the refresh before the rotation already
  // has the channels it would pick without the languages. Once the inventory
  // shows a reward as finished, its stalls say nothing about the next one.
  const earning = (campaign: DropCampaign, rewardId: string | undefined) =>
    campaign.rewards.some(
      (reward) => reward.id === rewardId && isRewardAvailableToEarn(reward, eligibilityTime),
    );
  const languagesFor = (campaign: DropCampaign) =>
    languagesForReward(
      languages,
      earning(campaign, session?.noProgressChannels?.rewardId) ? stallsFor(campaign) : [],
      session
        && stallingFor(campaign)
        && earning(campaign, session.rewardId)
        && !channelEarned(session, campaigns)
        ? currentFor(campaign)
        : undefined,
    );
  const languageCampaigns =
    settings && languages.length > 0 && adapter.prepareLanguageLookup
      ? campaignsForLanguageLookup(
          rankCampaigns(
            campaigns.filter(
              (campaign) =>
                farmable(campaign)
                && languagesFor(campaign).length > 0
                && (!campaign.allowedChannels?.length || adapter.allowListLanguageLookup),
            ),
            settings,
            eligibilityTime,
          ),
          session?.campaignId,
          (id) => (triedLogins?.get(id)?.length ?? 0) > 0,
        )
      : new Set<string>();
  const languageLookup =
    languageCampaigns.size > 0
      ? adapter.prepareLanguageLookup?.(languages, session?.channel)
      : undefined;
  // Only search the allowed categories of a multi-category campaign (#904).
  const watchCampaignFor = (campaign: DropCampaign) =>
    settings ? campaignForWatching(campaign, settings.platform[campaign.platform]) : campaign;
  let prepared: PreparedCampaignChannels | undefined;
  const prepare = async (next: DropCampaign[]) => {
    if (!adapter.prepareCampaignChannels) return;
    prepared = await adapter.prepareCampaignChannels(
      next
        .filter((campaign) => !retainedCampaignCandidates?.(campaign, campaigns))
        .map(watchCampaignFor),
      { signal, ...(prepared ? { prepared } : {}) },
    );
    batchRequests += prepared.batchRequests;
  };
  const lookup = async (campaign: DropCampaign) => {
    signal.throwIfAborted();
    const retained = retainedCampaignCandidates?.(campaign, campaigns);
    if (retained) return { campaign, retained };
    const watchCampaign = watchCampaignFor(campaign);
    const listedCandidates = await adapter.listCandidateChannels(watchCampaign, {
      signal,
      requireComplete: true,
      ...(prepared ? { prepared } : {}),
    });
    if (!languageLookup || !languageCampaigns.has(campaign.id))
      return { campaign, watchCampaign, listedCandidates };
    const stalling = stallingFor(campaign);
    const current = currentFor(campaign);
    const login = current?.username.toLowerCase();
    // While the watch goes well, only a better language than its own matters,
    // unless the user asked to leave the channel (#1456).
    const settled =
      login !== undefined
      && login !== switchFrom
      && !stalling
      && !session?.offlineChecks
      && !(current && blocked(current));
    const [left, stalled] = heldFor(campaign);
    const found = await languageLookup.find(watchCampaign, listedCandidates, {
      signal,
      skip: new Set([
        ...excludedChannels,
        ...left,
        ...stalled,
        ...(stalling ? [stalling] : []),
        ...(switchFrom ? [switchFrom] : []),
      ]),
      limit: settled ? streamLanguageRank(current?.language, languages) : languages.length,
    });
    signal.throwIfAborted();
    if (!found) return { campaign, watchCampaign, listedCandidates };
    const listedLogins = new Set(listedCandidates.map(({ username }) => username.toLowerCase()));
    // The session knows more about the current channel than a held answer does.
    if (login !== undefined && !found.fresh) listedLogins.add(login);
    return {
      campaign,
      watchCampaign,
      listedCandidates: [
        ...listedCandidates.map((candidate) => withLanguage(candidate, found)),
        ...found.channels.filter(({ username }) => !listedLogins.has(username.toLowerCase())),
      ],
      found,
    };
  };
  // A watch that goes on needs the campaigns ranked above it, which had no channel
  // the last time, and its own. Without one, the top campaign may be enough.
  const firstLook = () =>
    Math.max(
      queue.findIndex(({ id }) => id === session?.campaignId),
      0,
    ) + 1;
  // Drain a group before selection or propagation of any failure so directory
  // requests never multiply the adapter's own stream-check concurrency. A failure
  // counts once its campaign's turn comes, so not after the choice.
  const width = adapter.candidateLookupConcurrency ?? 1;
  async function* channelLists() {
    let look = chooses ? firstLook() : queue.length;
    for (let from = 0; from < queue.length; look *= NEXT_LOOK_FACTOR) {
      const next = queue.slice(from, from + look);
      from += next.length;
      await prepare(next);
      for (let i = 0; i < next.length; i += width) {
        const results = await Promise.allSettled(next.slice(i, i + width).map(lookup));
        signal.throwIfAborted();
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          yield result.value;
        }
      }
    }
  }
  const inInventoryOrder = (
    found: DiscoveryCampaignObservation[],
  ): DiscoveryCampaignObservation[] => {
    const byCampaign = new Map(startable(found).map((entry) => [entry.campaign, entry]));
    return campaigns.map((campaign) => {
      const entry = byCampaign.get(campaign);
      if (entry) return entry;
      const retained = farmable(campaign) ? retainedCampaignCandidates?.(campaign, campaigns) : [];
      return retained
        ? { campaign, candidates: retained }
        : { campaign, candidates: [], skipped: true };
    });
  };
  // Whether the selection, over the campaigns read so far, has its watch. It is
  // asked again only once it knows more about the campaign it was missing.
  let needs: string | undefined;
  const settled = async (): Promise<boolean> => {
    if (!chooses || (needs !== undefined && !observations.some((o) => o.campaign.id === needs)))
      return false;
    const choice = await chooses({
      platform: adapter.platform,
      revision: 0,
      observedAt: now(),
      campaigns: inInventoryOrder(observations),
      idleCandidates: [],
      followedChannels,
      ...(session?.channelSwitch ? { switchId: session.channelSwitch.id } : {}),
      complete: false,
      metrics: {
        campaigns: campaigns.length,
        candidates: candidatesChecked,
        cacheHits,
        cacheMisses,
        batchRequests,
        singleFallbacks,
      },
    });
    signal.throwIfAborted();
    needs = choice.needs;
    return needs === undefined && choice.decision.action === "watch";
  };
  for await (const {
    campaign,
    retained,
    watchCampaign,
    listedCandidates,
    found,
  } of channelLists()) {
    signal.throwIfAborted();
    if (retained) {
      observations.push({ campaign, candidates: retained });
      continue;
    }
    const includeKnown = !campaign.allowedChannels?.length && knownChannels.size > 0;
    const listed = new Map<string, ChannelCandidate>();
    const watched = currentFor(campaign);
    // Only the lookup finds a channel below the busiest ones, so one that is
    // in neither list has nothing left saying it is live: have it checked. A
    // held answer says nothing new, so then only a watch in trouble is checked.
    const current =
      watched && found
        ? {
            ...withLanguage(watched, found),
            ...(found.fresh || session?.offlineChecks || session?.noProgressChecks
              ? { live: undefined }
              : {}),
          }
        : watched;
    for (const candidate of current ? [current, ...listedCandidates] : listedCandidates) {
      const login = candidate.username.toLowerCase();
      if (!blocked(candidate)) listed.set(login, candidate);
    }
    // Kick's batch, and the plain loop below, stop a campaign's ordinary
    // candidates at the first live match, and the current channel comes
    // first. Once a progress reading came back flat, the no-progress rotation
    // may need an alternative, so the current channel no longer stops the
    // chain: it is still checked (its liveness is what offline detection
    // reads), and the rest are checked after it. A channel the user asked to
    // leave does not stop the chain either (#1456). Channels this campaign was
    // watched on without credit go after the ones it was not. Channels on hold
    // for it go last, reached only when nothing else is live, those the user
    // left before those that stalled. The selection ranks them the same way
    // (selectWatchTarget).
    let passedOver = stallingFor(campaign);
    const [left, stalled] = heldFor(campaign);
    // A chain also has to reach a channel in a better preferred language than
    // the current one, so those come right after it and it does not stop the
    // chain. Channels the user knows still go first, and none of them is left
    // for a language, as in the selection. With no such channel listed, nothing
    // changes.
    const ranking = languagesFor(campaign);
    if (ranking.length > 0) {
      const login = current?.username.toLowerCase();
      const rankOf = (entry: [string, ChannelCandidate]) =>
        entry[0] === login ? -1 : streamLanguageRank(entry[1].language, ranking);
      const knownRankOf = ([key]: [string, ChannelCandidate]) =>
        key === login ? -1 : knownRank(key);
      const ordered = [...listed].sort(
        (left, right) => knownRankOf(left) - knownRankOf(right) || rankOf(left) - rankOf(right),
      );
      listed.clear();
      for (const [key, candidate] of ordered) listed.set(key, candidate);
      const currentRank = streamLanguageRank(
        login ? listed.get(login)?.language : undefined,
        ranking,
      );
      const outranked = ordered.some(
        (entry) =>
          login !== undefined
          && entry[0] !== login
          && !left.has(entry[0])
          && !stalled.has(entry[0])
          && knownRank(entry[0]) <= knownRank(login)
          && rankOf(entry) < currentRank,
      );
      if (login && outranked) passedOver = login;
    }
    const tried = triedLogins?.get(campaign.id) ?? [];
    if (left.size + stalled.size > 0 || tried.length > 0) {
      const place = (login: string) => (stalled.has(login) ? 2 : left.has(login) ? 1 : 0);
      // The current channel keeps its place unless it is held: a match before
      // it would leave its liveness unread.
      const attempt = (login: string) =>
        login === current?.username.toLowerCase() ? -1 : tried.indexOf(login);
      const ordered = [...listed].sort(
        ([a], [b]) => place(a) - place(b) || attempt(a) - attempt(b),
      );
      listed.clear();
      for (const [login, candidate] of ordered) listed.set(login, candidate);
    }
    const knownOnly = includeKnown
      ? [...knownChannels].filter(([login]) => !listed.has(login))
      : [];
    const observed: DiscoveryCandidateObservation[] = [];
    let unread = 0;
    if (adapter.checkChannels) {
      for (const [login, candidate] of listed) {
        batchRequestsToCheck.push({
          channel: candidate,
          campaign: watchCampaign,
          ...(includeKnown && knownChannels.has(login)
            ? { alwaysCheck: true, bestEffort: true }
            : login === passedOver || login === switchFrom
              ? { alwaysCheck: true }
              : {}),
        });
        batchRecorders.push((check) => observed.push(observe(check, watchCampaign)));
      }
      for (const [, candidate] of knownOnly) {
        batchRequestsToCheck.push({
          channel: candidate,
          campaign: watchCampaign,
          alwaysCheck: true,
          bestEffort: true,
        });
        batchRecorders.push((check) => {
          if (passes(check)) observed.push(observe(check, watchCampaign));
        });
      }
    } else if (adapter.selectCandidateChannel) {
      if (knownOnly.length && !knownChecks && !turnedAway()) {
        knownChecks = await readStreams(
          [...knownChannels].flatMap(([login, candidate]) =>
            attemptedStreams.has(login) ? [] : [candidate],
          ),
        );
      }
      if (knownChecks && knownOnly.length) {
        const streams = knownOnly.flatMap(([login]) => precheckedStreams.get(login) ?? []);
        const selection = await knownChecks.checkCampaign(watchCampaign, streams);
        for (const check of recordChecks(selection)) observed.push(observe(check, watchCampaign));
      }
      // The session remembers the watched channel as live, and the adapter takes
      // that for a listing. A game's listing that does not name it leaves nothing
      // to say so: it may be below the busiest channels, or its stream may have
      // ended or changed game with no push about it. So its stream is read
      // (#1485). A language answer has decided this above.
      const login = watched?.username.toLowerCase();
      if (
        watched
        && login
        && !found
        && !campaign.allowedChannels?.length
        && listed.has(login)
        && !listedCandidates.some(({ username }) => username.toLowerCase() === login)
      ) {
        if (!attemptedStreams.has(login) && !turnedAway()) await readStreams([watched]);
        const check = precheckedStreams.get(login);
        // No answer is no reading. The session still counts as live, also after a
        // refresh that found no stream, or the adapter would ask again and take a
        // second refusal for an offline channel. That ends the row below: two
        // wrong answers with an outage between them say nothing together.
        if (!check) listed.set(login, { ...watched, live: true });
        // The second refresh in a row without a stream ends the watch, as the
        // listing agrees. One can be a wrong answer about a small live channel. A
        // channel the user knows keeps offlineRetryLimit: it is preferred again as
        // soon as it reads live, so leaving it wrongly costs two moves.
        else if (!check.live && (session?.offlineChecks ?? 0) > 0 && !knownChannels.has(login))
          precheckedStreams.set(login, { ...check, offlineConfirmed: true });
      }
      const selection = await adapter.selectCandidateChannel([...listed.values()], watchCampaign, {
        signal,
        precheckedStreams,
        ...(watched
          ? {
              watched: { username: watched.username.toLowerCase(), earning: minutesRise(campaign) },
            }
          : {}),
        setAside: new Set([...left, ...stalled, ...(switchFrom ? [switchFrom] : [])]),
      });
      unread = selection.unread ?? 0;
      const checks = recordChecks(selection);
      // An alternative that may not start is left out (startable), not ruled out.
      if (campaign.id === session?.channelSwitch?.campaignId)
        uncheckedAlternatives +=
          unread
          + checks.filter(
            ({ broadcastUnknown, candidate }) =>
              broadcastUnknown && candidate.username.toLowerCase() !== switchFrom,
          ).length;
      for (const check of checks) observed.push(observe(check, watchCampaign));
    } else {
      for (const [login, candidate] of listed) {
        signal.throwIfAborted();
        const check = await adapter.checkChannel(candidate, { campaign: watchCampaign, signal });
        candidatesChecked += 1;
        checkedLogins.add(login);
        observed.push(observe(check, watchCampaign));
        if (
          !(includeKnown && knownChannels.has(login))
          && login !== passedOver
          && login !== switchFrom
          && settles(check)
        )
          break;
      }
    }
    observations.push({
      campaign,
      candidates: observed,
      ...(unread > 0 ? { unread: true } : {}),
    });
    // A channel that can start has to be among those read: without one, channels
    // whose broadcast is not known still count (startable). One was, if the
    // selection has asked for this campaign.
    if (
      observations.length < queue.length
      && (campaign.id === needs || observed.some(canStart))
      && (await settled())
    )
      break;
  }
  const observedIdleCandidates: DiscoveryCandidateObservation[] = [];
  if (adapter.checkChannels) {
    for (const candidate of idleCandidates) {
      batchRequestsToCheck.push({ channel: candidate });
      batchRecorders.push((check) => observedIdleCandidates.push(observe(check)));
    }
    const batch = await adapter.checkChannels(batchRequestsToCheck, {
      signal,
      requireComplete: true,
      ruledOut: blocked,
    });
    signal.throwIfAborted();
    if (batch.checks.length !== batchRequestsToCheck.length)
      throw new Error("Channel discovery batch was incomplete");
    uniqueBatchChannelChecks = batch.uniqueChannelChecks;
    const satisfiedCampaigns = new Set<string>();
    for (const [index, request] of batchRequestsToCheck.entries()) {
      const check = batch.checks[index];
      if (!check) {
        if (request.bestEffort) {
          if (
            request.campaign?.id === session?.channelSwitch?.campaignId
            && request.channel.username.toLowerCase() !== switchFrom
          )
            uncheckedAlternatives += 1;
          continue;
        }
        if (
          request.alwaysCheck
          || !request.campaign
          || !satisfiedCampaigns.has(request.campaign.id)
        ) {
          throw new Error("Channel discovery batch was incomplete");
        }
        continue;
      }
      candidatesChecked += 1;
      if (request.campaign && !request.alwaysCheck && settles(check)) {
        satisfiedCampaigns.add(request.campaign.id);
      }
      batchRecorders[index]!(check);
    }
  } else if (adapter.selectCandidateChannel) {
    const watched = session?.campaignId ? undefined : session?.channel;
    const selection = await adapter.selectCandidateChannel(idleCandidates, undefined, {
      signal,
      precheckedStreams,
      ...(watched ? { watched: { username: watched.username.toLowerCase(), earning: false } } : {}),
    });
    observedIdleCandidates.push(...recordChecks(selection).map((check) => observe(check)));
  } else {
    for (const candidate of idleCandidates) {
      signal.throwIfAborted();
      const check = await adapter.checkChannel(candidate, { signal });
      candidatesChecked += 1;
      checkedLogins.add(candidate.username.toLowerCase());
      observedIdleCandidates.push(observe(check));
    }
  }
  signal.throwIfAborted();
  const found = inInventoryOrder(observations);
  const skipped = found.filter((observation) => observation.skipped).length;
  const withoutChannel = observations.flatMap(({ campaign, candidates }) => {
    const live = candidates.filter((candidate) => candidate.live);
    if (live.some(({ categoryMatches, eligible }) => categoryMatches && eligible !== false))
      return [];
    return [{ campaign, live: live.length, checked: candidates.length }];
  });
  return {
    campaigns: found,
    idleCandidates: observedIdleCandidates,
    followedChannels,
    ...(session?.channelSwitch ? { switchId: session.channelSwitch.id } : {}),
    complete: true,
    metrics: {
      campaigns: campaigns.length,
      skippedBeforeChannelWork: notFarmable.size,
      ...(skipped > 0 ? { skipped } : {}),
      uniqueChannelChecks: adapter.checkChannels ? uniqueBatchChannelChecks : checkedLogins.size,
      candidates: candidatesChecked,
      cacheHits,
      cacheMisses,
      batchRequests,
      singleFallbacks,
      ...(uncheckedAlternatives > 0 ? { uncheckedAlternatives } : {}),
      withoutChannel,
    },
  };
}

function withLanguage(
  candidate: ChannelCandidate,
  { languages, fresh }: FoundChannelLanguages,
): ChannelCandidate {
  const language = languages.get(candidate.username.toLowerCase());
  return language && (fresh || !candidate.language) ? { ...candidate, language } : candidate;
}

// The ids of the campaigns whose channels may be looked up by language, given
// the ones that qualify in farming order. Campaigns of one category share its
// answer, so they count once. The ones `doubted` because watching them credited
// nothing go after the others, as the selection tries them last (#1448).
function campaignsForLanguageLookup(
  ranked: readonly DropCampaign[],
  currentId: string | undefined,
  doubted: (campaignId: string) => boolean,
): Set<string> {
  const categories = new Set<string>();
  const ids = new Set<string>();
  const current = ranked.filter((campaign) => campaign.id === currentId);
  const last = ranked.filter(({ id }) => doubted(id));
  const first = ranked.filter(({ id }) => !doubted(id));
  for (const campaign of [...current, ...first, ...last]) {
    const category =
      campaign.categories?.map(({ id }) => id).join(",") ?? campaign.categoryId ?? campaign.slug;
    if (!category) continue;
    if (!categories.has(category) && categories.size >= LANGUAGE_LOOKUP_CATEGORIES) continue;
    categories.add(category);
    ids.add(campaign.id);
  }
  return ids;
}

export function adapterFromDiscoverySnapshot(
  adapter: PlatformAdapter,
  snapshot: DiscoverySnapshot | undefined,
  session?: WatchSession,
): PlatformAdapter {
  const campaigns = new Map(
    (snapshot?.campaigns ?? []).map((observation) => [observation.campaign.id, observation]),
  );
  return new Proxy(adapter, {
    get(target, property, receiver) {
      if (property === "campaignScopedCandidates") return true;
      if (property === "listCandidateChannels") {
        return async (campaign: DropCampaign): Promise<ChannelCandidate[]> =>
          campaigns.get(campaign.id)?.candidates.map(({ candidate }) => candidate) ?? [];
      }
      if (property === "selectCandidateChannel") return undefined;
      if (property === "listFollowedChannels") {
        return async (): Promise<string[]> => [...(snapshot?.followedChannels ?? [])];
      }
      if (property === "checkChannel") {
        return async (candidate: ChannelCandidate, options?: { campaign?: DropCampaign }) => {
          const observations = options?.campaign
            ? (campaigns.get(options.campaign.id)?.candidates ?? [])
            : (snapshot?.idleCandidates ?? []);
          const observation = observations.find(
            ({ candidate: observed }) =>
              observed.username.toLowerCase() === candidate.username.toLowerCase(),
          );
          if (!observation) {
            const currentChannel = session?.channel;
            if (
              options?.campaign
              && session?.campaignId === options.campaign.id
              && currentChannel
              && currentChannel.username.toLowerCase() === candidate.username.toLowerCase()
            ) {
              return { live: true, categoryMatches: true, candidate: currentChannel };
            }
            return { live: false, categoryMatches: false, candidate };
          }
          return {
            live: observation.live,
            categoryMatches: observation.categoryMatches,
            campaignMatches: observation.eligible === "unknown" ? undefined : observation.eligible,
            candidate: observation.candidate,
          };
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Without a snapshot it knows no channel: only the current watch's own channel
// still reads as live for its campaign.
export function selectionAdapterFromDiscoverySnapshot(
  snapshot: DiscoverySnapshot | undefined,
  session?: WatchSession,
  // Hears of each question about a campaign the refresh skipped. What it is
  // answered says nothing, so neither does a selection made from it.
  onSkipped?: (campaignId: string) => void,
): Pick<
  PlatformAdapter,
  | "listCandidateChannels"
  | "campaignScopedCandidates"
  | "selectCandidateChannel"
  | "checkChannel"
  | "listFollowedChannels"
> {
  const campaigns = new Map(
    (snapshot?.campaigns ?? []).map((observation) => [observation.campaign.id, observation]),
  );
  const candidatesOf = (campaign: DropCampaign) => {
    const observation = campaigns.get(campaign.id);
    if (observation?.skipped) onSkipped?.(campaign.id);
    return observation?.candidates ?? [];
  };
  return {
    campaignScopedCandidates: true,
    listCandidateChannels: async (campaign) =>
      candidatesOf(campaign).map(({ candidate }) => candidate),
    selectCandidateChannel: undefined,
    listFollowedChannels: async () => [...(snapshot?.followedChannels ?? [])],
    checkChannel: async (candidate, options) => {
      const observations = options?.campaign
        ? candidatesOf(options.campaign)
        : (snapshot?.idleCandidates ?? []);
      const observation = observations.find(
        ({ candidate: observed }) =>
          observed.username.toLowerCase() === candidate.username.toLowerCase(),
      );
      if (!observation) {
        const currentChannel = session?.channel;
        if (
          options?.campaign
          && session?.campaignId === options.campaign.id
          && currentChannel
          && currentChannel.username.toLowerCase() === candidate.username.toLowerCase()
        ) {
          return { live: true, categoryMatches: true, candidate: currentChannel };
        }
        return { live: false, categoryMatches: false, candidate };
      }
      return {
        live: observation.live,
        ...(observation.offlineConfirmed ? { offlineConfirmed: true } : {}),
        categoryMatches: observation.categoryMatches,
        campaignMatches: observation.eligible === "unknown" ? undefined : observation.eligible,
        candidate: observation.candidate,
      };
    },
  };
}

export class DiscoverySnapshotLane<TRequest = undefined> {
  private state: DiscoverySnapshotState = {};
  private generation = 0;
  private revision = 0;
  private running = false;
  private pending = false;
  private pendingCount = 0;
  private pendingRequest?: TRequest;
  private stopped = false;
  private abort?: AbortController;
  private settled: Promise<void> = Promise.resolve();

  constructor(
    readonly platform: Platform,
    private readonly refresh: (
      context: DiscoveryRefreshContext<TRequest>,
    ) => Promise<DiscoveryRefreshResult>,
    private readonly onState?: DiscoverySnapshotListener,
    private readonly now: () => number = Date.now,
  ) {}

  current(): Readonly<DiscoverySnapshotState> {
    return this.state;
  }

  request(request?: TRequest): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      this.pendingCount += 1;
      this.pendingRequest = request as TRequest;
      return;
    }
    this.running = true;
    const run = this.runLoop(request as TRequest);
    this.settled = run.then(
      () => undefined,
      () => undefined,
    );
  }

  async requestAndWait(request?: TRequest): Promise<void> {
    this.request(request);
    await this.settle();
  }

  invalidate(): void {
    this.generation += 1;
    this.pending = false;
    this.pendingCount = 0;
    this.abort?.abort();
    this.state = {};
  }

  stop(): void {
    this.stopped = true;
    this.invalidate();
  }

  async settle(): Promise<void> {
    await this.settled;
  }

  private async runLoop(initialRequest: TRequest): Promise<void> {
    let request = initialRequest;
    try {
      do {
        this.pending = false;
        const coalesced = this.pendingCount;
        this.pendingCount = 0;
        await this.runOnce(coalesced, request);
        if (this.pending) request = this.pendingRequest as TRequest;
      } while (this.pending && !this.stopped);
    } finally {
      this.running = false;
    }
  }

  private async runOnce(coalesced: number, request: TRequest): Promise<void> {
    const generation = this.generation;
    const startedAt = this.now();
    const abort = new AbortController();
    this.abort = abort;
    try {
      const result = await this.refresh({ generation, signal: abort.signal, request });
      const finishedAt = this.now();
      if (this.stopped || generation !== this.generation) {
        this.state = {
          ...this.state,
          lastAttempt: {
            startedAt,
            finishedAt,
            complete: false,
            discarded: this.stopped ? "stopped" : "stale_generation",
            coalesced,
            metrics: result.metrics,
          },
        };
      } else if (!result.complete) {
        this.state = {
          ...this.state,
          lastAttempt: {
            startedAt,
            finishedAt,
            complete: false,
            failure: result.failure ?? "Discovery refresh was incomplete",
            coalesced,
            metrics: result.metrics,
          },
        };
      } else {
        this.state = {
          snapshot: {
            platform: this.platform,
            revision: ++this.revision,
            accountId: result.accountId,
            observedAt: finishedAt,
            campaigns: result.campaigns,
            idleCandidates: result.idleCandidates,
            followedChannels: result.followedChannels,
            ...(result.switchId ? { switchId: result.switchId } : {}),
            complete: !result.campaigns.some(({ skipped }) => skipped),
            metrics: result.metrics,
          },
          lastAttempt: {
            startedAt,
            finishedAt,
            complete: true,
            coalesced,
            metrics: result.metrics,
          },
        };
      }
    } catch (error) {
      const finishedAt = this.now();
      this.state = {
        ...this.state,
        lastAttempt: {
          startedAt,
          finishedAt,
          complete: false,
          failure: errorMessage(error),
          ...(this.stopped || generation !== this.generation
            ? { discarded: this.stopped ? ("stopped" as const) : ("stale_generation" as const) }
            : { error }),
          coalesced,
        },
      };
    } finally {
      if (this.abort === abort) this.abort = undefined;
      await this.onState?.(this.state);
    }
  }
}
