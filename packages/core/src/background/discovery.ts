import { watchlistGoalOrder } from "@lurkloot/shared/channelPointsBalances";
import { campaignAccountId, removalsOf } from "@lurkloot/shared/campaignFilters";
import { campaignsSetAside } from "@lurkloot/shared/campaignHolds";
import { DIAGNOSTIC_MESSAGE_LIMIT, redactDiagnosticText } from "@lurkloot/shared/diagnostics";
import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type WatchSession,
} from "@lurkloot/shared/models";
import type { EngineEvent } from "@lurkloot/shared/events";
import type { CategorySearchResult, CoreRuntimeMessage } from "@lurkloot/shared/messages";
import { channelCandidateForLogin, type PlatformAdapter } from "../platforms/adapter";
import {
  campaignSearchBackoffApplies,
  isPlaybackTelemetryHealthy,
  nextRetryAfter,
  reconcileRefreshedCampaigns,
  selectWatchTargetFromSnapshot,
  watchlistBeforeDrops,
  type SnapshotSelectionInput,
  type SnapshotSelectionResult,
} from "../core/scheduler";
import {
  collectDiscoverySnapshot,
  DiscoverySnapshotLane,
  type DiscoveryRefreshMetrics,
  type DiscoverySnapshot,
  type DiscoverySnapshotState,
} from "../core/discoverySnapshot";
import { currentCampaignHolds, triedChannels } from "../core/campaignHolds";
import { authHealthFromError } from "../core/fetchError";
import { rememberedClaims, withoutRemovedCampaigns } from "../core/removedCampaigns";
import { type ControllerSlices, type DiscoverySlice, lateBound } from "./context";
import type { BackgroundHostPorts } from "./hostPorts";
import type {
  CommittedSelection,
  ControllerCalls,
  SelectionInput,
  TickAdapterHandle,
  TickTrigger,
} from "./types";
import { errorMessage } from "@lurkloot/shared/errors";

// How soon an unchanged list of campaigns without a channel is written again. The
// CLI keeps only its latest 500 diagnostics, some twenty minutes of a large
// account, and a log someone cleared starts empty.
const WITHOUT_CHANNEL_REPEAT_MS = 10 * 60_000;

// As few diagnostics as hold every campaign without being cut.
function withoutChannelLines(
  found: NonNullable<DiscoveryRefreshMetrics["withoutChannel"]>,
): string[] {
  const lines: string[] = [];
  for (const { campaign, live, checked } of found) {
    const details = `(${campaign.id}, ${live} of ${checked} channels live)`;
    const named = `${campaign.name} ${details}`;
    // A name that reads like a secret, such as "Cookie Run", would get the whole
    // line redacted, with every other campaign on it.
    const entry = redactDiagnosticText(named) === named ? named : `[redacted] ${details}`;
    const longer = `${lines.at(-1)}; ${entry}`;
    if (lines.length > 0 && longer.length <= DIAGNOSTIC_MESSAGE_LIMIT)
      lines[lines.length - 1] = longer;
    else lines.push(`No channel to watch for ${entry}`);
  }
  return lines;
}

// Discovery lanes and snapshot selection.
export function createDiscovery<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "createAdapter"
    | "withEventCollector"
    | "readSettingsAndState"
    | "createAdapters"
    | "reportBestEffort"
    | "runningSwitchId"
  >,
): Pick<
  ControllerCalls<S>,
  | "selectionFingerprint"
  | "refreshDiscovery"
  | "discoveryRejectionWait"
  | "discoverySnapshot"
  | "selectionKey"
  | "selectionIsForced"
  | "selectionBypassesBackoff"
  | "selectionBackoffDue"
  | "invalidateSelection"
  | "prepareSelection"
  | "reselectUnderLock"
  | "selectionAlreadyCommitted"
  | "invalidateDiscoveryLane"
  | "withListedCampaigns"
  | "forgetListedCampaigns"
  | "stopDiscoveryLane"
  | "recordDiscoveryEvent"
  | "drainDiscoveryEvents"
  | "selectionGeneration"
  | "selectionSettingsRevision"
  | "noteSelectionSettingsSaved"
  | "searchCategories"
  | "selectRewardLane"
> {
  const {
    createAdapter,
    readSettingsAndState,
    withEventCollector,
    createAdapters,
    reportBestEffort,
    runningSwitchId,
  } = lateBound(calls);

  // Created here rather than in context.ts: each lane refreshes through this
  // module's createDiscoveryLane.
  const discoverySlice: DiscoverySlice<S> = {
    discoveryEvents: { twitch: [], kick: [] },
    discoveryLanes: {
      twitch: createDiscoveryLane("twitch"),
      kick: createDiscoveryLane("kick"),
    },
    listedCampaigns: {},
    discoveryBackoffBypasses: { twitch: 0, kick: 0 },
    selectionCache: {},
    selectionRuns: {},
    pendingSelections: {},
    selectionGeneration: { twitch: 0, kick: 0 },
    selectionSettingsRevision: { twitch: 0, kick: 0 },
  };

  // Refreshes in a row the platform refused as signed out or blocked, and when to
  // try again (#1482). The sign-in check passes meanwhile, or there would be no
  // refresh, so nothing else slows them down.
  const rejections: Partial<Record<Platform, { count: number; retryAt: string }>> = {};

  // The campaigns without a channel last written to the diagnostics, and when.
  const reportedWithoutChannel: Partial<Record<Platform, { key: string; at: number }>> = {};

  function reportWithoutChannel(
    platform: Platform,
    found: NonNullable<DiscoveryRefreshMetrics["withoutChannel"]>,
  ): void {
    const key = found
      .map(({ campaign }) => campaign.id)
      .sort()
      .join();
    const last = reportedWithoutChannel[platform];
    if (last?.key === key && Date.now() - last.at < WITHOUT_CHANNEL_REPEAT_MS) return;
    reportedWithoutChannel[platform] = { key, at: Date.now() };
    for (const message of withoutChannelLines(found)) {
      discoverySlice.discoveryEvents[platform].push({
        category: "diagnostic",
        platform,
        level: "debug",
        message,
      });
    }
  }

  function noteRefreshRejection(
    platform: Platform,
    attempt: NonNullable<DiscoverySnapshotState["lastAttempt"]>,
  ): void {
    if (attempt.discarded) return;
    if (!authHealthFromError(attempt.error)) {
      delete rejections[platform];
      return;
    }
    const count = (rejections[platform]?.count ?? 0) + 1;
    const retryAt = nextRetryAfter(count);
    rejections[platform] = { count, retryAt };
    discoverySlice.discoveryEvents[platform].push({
      category: "diagnostic",
      platform,
      level: "warn",
      message: `Campaign refresh was rejected although the sign-in check passes (rejection #${count}); next refresh after ${retryAt}`,
    });
  }

  // Whether the platform's scheduled refreshes wait out a rejection. The failed
  // attempt stays the lane's last one, so ticks keep reporting it.
  function discoveryRejectionWait(platform: Platform): boolean {
    const retryAt = rejections[platform]?.retryAt;
    return retryAt !== undefined && Date.now() < Date.parse(retryAt);
  }

  const selectionFingerprint = (value: string): string => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  };

  // The session as discovery and selection see it: with the request to leave its
  // channel only while the press that made it waits for the answer (#1456). One
  // stored by a process that is gone must neither widen a search nor move a
  // watch.
  function requestedSession(platform: Platform, state: SchedulerState): WatchSession {
    const { channelSwitch, ...session } = state.sessions[platform];
    return channelSwitch && channelSwitch.id === runningSwitchId(platform)
      ? { ...session, channelSwitch }
      : session;
  }

  // What a selection goes by. A refresh asks with it when it may stop, and the
  // tick with it what to watch, so the two can only differ where the state or the
  // settings changed in between.
  function selectionContext(
    platform: Platform,
    snapshot: DiscoverySnapshot,
    settings: S,
    state: SchedulerState,
    bypassBackoff: boolean,
  ): SnapshotSelectionInput {
    return {
      snapshot,
      previous: requestedSession(platform, state),
      previousCampaigns: rememberedClaims(state, platform, settings, snapshot.accountId),
      settings,
      previousBackoff: state.campaignSearchBackoffs?.[platform],
      bypassBackoff,
      campaignHolds: state.campaignHolds?.[platform],
    };
  }

  // The session a selection judges. A "reward_due" or "stream_offline" tick can
  // come seconds after a poll, so finding the same minutes must not count as a stalled
  // channel: it judges without the last ones. Minutes that rose count as always.
  // The selection's key says so too, or the next poll would reuse that judgement
  // instead of counting its own.
  function judgedSession(
    platform: Platform,
    snapshot: DiscoverySnapshot,
    state: SchedulerState,
    trigger: TickTrigger,
  ): WatchSession {
    const session = requestedSession(platform, state);
    const offSchedule = trigger === "reward_due" || trigger === "stream_offline";
    if (!offSchedule || session.lastWatchedMinutes === undefined) return session;
    const minutes = snapshot.campaigns
      .find(({ campaign }) => campaign.id === session.campaignId)
      ?.campaign.rewards.find(({ id }) => id === session.rewardId)?.watchedMinutes;
    return minutes !== undefined && minutes > session.lastWatchedMinutes
      ? session
      : { ...session, lastWatchedMinutes: undefined };
  }

  function createDiscoveryLane(
    platform: Platform,
  ): DiscoverySnapshotLane<TickAdapterHandle<S> | undefined> {
    return new DiscoverySnapshotLane<TickAdapterHandle<S> | undefined>(
      platform,
      async ({ signal, request: tickAdapter }) => {
        const [settings, state] = await readSettingsAndState();
        if (!settings.platform[platform].enabled) {
          return {
            campaigns: [],
            idleCandidates: [],
            followedChannels: [],
            complete: false,
            failure: "Platform disabled",
            metrics: {
              campaigns: 0,
              candidates: 0,
              cacheHits: 0,
              cacheMisses: 0,
              batchRequests: 0,
              singleFallbacks: 0,
            },
          };
        }
        return withEventCollector(async (emit, events) => {
          const adapter =
            tickAdapter?.adapter(settings, emit, true)
            ?? createAdapter(platform, settings, emit, true);
          try {
            // A failed refresh can leave this snapshot in use after auth changes.
            const accountId = campaignAccountId(state.authHealth[platform]);
            const result = await collectDiscoverySnapshot(
              adapter,
              requestedSession(platform, state),
              signal,
              Date.now,
              settings.preferKnownChannels,
              watchlistGoalOrder(state, platform, settings.platform[platform])
                .channels.map((username) => username.trim().toLowerCase())
                .filter(Boolean)
                .map((username) => channelCandidateForLogin(platform, username)),
              (campaign, campaigns) => {
                const backoff = state.campaignSearchBackoffs?.[platform];
                if (
                  !campaignSearchBackoffApplies(
                    campaign,
                    settings,
                    state.sessions[platform],
                    backoff,
                    discoverySlice.discoveryBackoffBypasses[platform] > 0,
                    campaigns.find(
                      (candidate) => candidate.id === state.sessions[platform].campaignId,
                    ),
                  )
                )
                  return undefined;
                const last = discoverySlice.discoveryLanes[platform]
                  .current()
                  .snapshot?.campaigns.find(
                    ({ campaign: previous }) => previous.id === campaign.id,
                  );
                return last?.skipped ? undefined : (last?.candidates ?? []);
              },
              settings,
              (refreshed) => {
                const campaigns = reconcileRefreshedCampaigns(
                  refreshed,
                  rememberedClaims(state, platform, settings),
                  settings.platform[platform].subscribedRewardMarks ?? [],
                );
                discoverySlice.listedCampaigns[platform] = { campaigns, accountId };
                return campaigns;
              },
              // The Watchlist's channels are read after the campaigns, so where
              // they go first there is no choice before the end.
              tickAdapter?.everyCampaign || watchlistBeforeDrops(platform, settings)
                ? undefined
                : (read) =>
                    selectWatchTargetFromSnapshot({
                      ...selectionContext(
                        platform,
                        { ...read, accountId },
                        settings,
                        state,
                        discoverySlice.discoveryBackoffBypasses[platform] > 0,
                      ),
                      signal,
                    }),
              // Only the records the selection will go by: it cannot choose a
              // channel that was left out because of any other.
              (campaigns) =>
                new Map(
                  currentCampaignHolds(state.campaignHolds?.[platform], {
                    campaigns,
                    pins: settings.platform[platform].campaignPins,
                    accountId,
                    now: Date.now(),
                  }).map((hold) => [hold.campaignId, triedChannels(hold)]),
                ),
              tickAdapter?.routine,
            );
            return { ...result, accountId };
          } finally {
            tickAdapter?.drain(emit);
            if (!tickAdapter) adapter.flushRouteDiagnostics?.(emit);
            discoverySlice.discoveryEvents[platform].push(...events);
          }
        });
      },
      async (discoveryState) => queueDiscoveryAttempt(platform, discoveryState),
    );
  }

  function queueDiscoveryAttempt(
    platform: Platform,
    discoveryState: Readonly<DiscoverySnapshotState>,
  ): void {
    const attempt = discoveryState.lastAttempt;
    if (!attempt) return;
    noteRefreshRejection(platform, attempt);
    const snapshot = discoveryState.snapshot;
    const metrics = attempt.metrics;
    const duration = attempt.finishedAt - attempt.startedAt;
    const age = snapshot ? Math.max(0, Date.now() - snapshot.observedAt) : 0;
    const outcome = attempt.discarded
      ? `discarded=${attempt.discarded}`
      : attempt.complete
        ? "complete"
        : `incomplete (${attempt.failure ?? "unknown failure"})`;
    const workMetrics = metrics
      ? `campaigns=${metrics.campaigns}, skipped before channel work=${metrics.skippedBeforeChannelWork ?? 0}, not looked up=${metrics.skipped ?? 0}, without a channel=${metrics.withoutChannel?.length ?? 0}, candidates=${metrics.candidates}, unique channel checks=${metrics.uniqueChannelChecks ?? 0}, cache hits=${metrics.cacheHits}, cache misses=${metrics.cacheMisses}, batch requests=${metrics.batchRequests}, single fallbacks=${metrics.singleFallbacks}`
      : "work metrics=unavailable";
    discoverySlice.discoveryEvents[platform].push({
      category: "diagnostic",
      platform,
      level: attempt.complete ? "debug" : "warn",
      message: `Discovery refresh finished in ${duration}ms (${outcome}, revision=${snapshot?.revision ?? 0}, age=${age}ms, coalesced=${attempt.coalesced}, ${workMetrics})`,
    });
    if (metrics?.withoutChannel) reportWithoutChannel(platform, metrics.withoutChannel);
    if (attempt.complete && snapshot) {
      discoverySlice.discoveryEvents[platform].push({
        category: "diagnostic",
        platform,
        level: "debug",
        message: `Campaign refresh finished in ${duration}ms (${snapshot.metrics.campaigns} ${snapshot.metrics.campaigns === 1 ? "campaign" : "campaigns"})`,
      });
    }
  }

  async function refreshDiscovery(
    platforms: readonly Platform[] = PLATFORMS,
    bypassBackoff = false,
    tickAdapters?: Partial<Record<Platform, TickAdapterHandle<S>>>,
  ): Promise<void> {
    if (lifecycleSlice.controllerShutdown) return;
    const settings = await ports.storage.loadSettings();
    await Promise.all(
      platforms.map(async (platform) => {
        if (bypassBackoff) discoverySlice.discoveryBackoffBypasses[platform] += 1;
        try {
          if (!settings.platform[platform].enabled) {
            discoverySlice.discoveryLanes[platform].invalidate();
            forgetListedCampaigns(platform);
            invalidateSelection(platform);
            return;
          }
          await discoverySlice.discoveryLanes[platform].requestAndWait(tickAdapters?.[platform]);
        } finally {
          if (bypassBackoff) discoverySlice.discoveryBackoffBypasses[platform] -= 1;
        }
      }),
    );
  }

  function discoverySnapshot(platform: Platform): Readonly<DiscoverySnapshotState> {
    return discoverySlice.discoveryLanes[platform].current();
  }

  function selectionKey(
    platform: Platform,
    snapshot: DiscoverySnapshot,
    settings: S,
    state: SchedulerState,
    trigger: TickTrigger,
  ): string {
    const session = judgedSession(platform, snapshot, state, trigger);
    const accountId = campaignAccountId(state.authHealth[platform]);
    const campaignHolds = state.campaignHolds?.[platform];
    return JSON.stringify({
      discovery: {
        campaigns: snapshot.campaigns.map(({ campaign, candidates, unread, skipped }) => ({
          campaign,
          unread,
          skipped,
          candidates: candidates.map(({ observedAt: _observedAt, ...candidate }) => candidate),
        })),
        idleCandidates: snapshot.idleCandidates.map(
          ({ observedAt: _observedAt, ...candidate }) => candidate,
        ),
        followedChannels: snapshot.followedChannels,
      },
      persistedCampaigns: state.campaigns[platform],
      campaignSearchBackoff: state.campaignSearchBackoffs?.[platform],
      campaignHolds,
      // Changes by itself when a hold ends.
      campaignsSetAside: [
        ...campaignsSetAside(
          campaignHolds,
          { pins: settings.platform[platform].campaignPins, accountId },
          Date.now(),
        ).keys(),
      ],
      accountId,
      settings,
      target: {
        status: session.status,
        channel: session.channel,
        campaignId: session.campaignId,
        rewardId: session.rewardId,
        watchMode: session.watchMode,
        offlineChecks: session.offlineChecks,
        playbackHealthy: session.playback
          ? isPlaybackTelemetryHealthy(session.playback)
          : undefined,
        playbackChecks: session.playbackChecks,
        heartbeatChecks: session.heartbeatChecks,
        lastHeartbeatOk: session.lastHeartbeatOk,
        noProgressChecks: session.noProgressChecks,
        lastWatchedMinutes: session.lastWatchedMinutes,
        channelSwitch: session.channelSwitch,
      },
    });
  }

  function selectionIsForced(trigger: TickTrigger): boolean {
    return (
      trigger === "manual_tick"
      || trigger === "manual_resume"
      || trigger === "claim_handoff"
      || trigger === "startup"
    );
  }

  function selectionBypassesBackoff(trigger: TickTrigger): boolean {
    return trigger === "manual_tick" || trigger === "manual_resume" || trigger === "claim_handoff";
  }

  function selectionBackoffDue(platform: Platform, state: SchedulerState): boolean {
    const retryAt = state.campaignSearchBackoffs?.[platform]?.retryAt;
    return retryAt !== undefined && Date.parse(retryAt) <= Date.now();
  }

  // A discovery result no longer stands (a settings change, a reset).
  function invalidateDiscoveryLane(
    platform: Platform,
    { keepListed = false }: { keepListed?: boolean } = {},
  ): void {
    delete rejections[platform];
    if (!keepListed) forgetListedCampaigns(platform);
    discoverySlice.discoveryLanes[platform].invalidate();
  }

  function stopDiscoveryLane(platform: Platform): void {
    forgetListedCampaigns(platform);
    discoverySlice.discoveryLanes[platform].stop();
  }

  // Turning a platform on, or signing in, starts from an empty list. The
  // platform lists its campaigns in a few requests, but the tick stores them only
  // with its decision, once every campaign's channels are looked up. Until then a
  // snapshot shows the list from here, without what the user removed, and the
  // popup's actions on those campaigns find them in it. Nothing else reads it, so
  // no alert or decision comes from a list no tick has stored.
  function withListedCampaigns(settings: S, state: SchedulerState): SchedulerState {
    let shown = state;
    for (const platform of PLATFORMS) {
      const listed = discoverySlice.listedCampaigns[platform];
      const health = state.authHealth[platform];
      if (
        !listed
        || state.campaigns[platform].length > 0
        || !settings.platform[platform].enabled
        || health.status !== "healthy"
        || campaignAccountId(health) !== listed.accountId
      )
        continue;
      const campaigns = withoutRemovedCampaigns(
        listed.campaigns,
        removalsOf(state.removedCampaigns?.[platform], listed.accountId),
      );
      if (campaigns.length === 0) continue;
      shown = {
        ...shown,
        campaigns: { ...shown.campaigns, [platform]: campaigns },
        ...(listed.accountId
          ? { campaignAccounts: { ...shown.campaignAccounts, [platform]: listed.accountId } }
          : {}),
      };
    }
    return shown;
  }

  function forgetListedCampaigns(platform: Platform): void {
    delete discoverySlice.listedCampaigns[platform];
  }

  // Discovery and selection diagnostics wait here until the tick that consumes
  // them reports them, correlated with its own.
  function recordDiscoveryEvent(platform: Platform, event: EngineEvent): void {
    discoverySlice.discoveryEvents[platform].push(event);
  }

  function drainDiscoveryEvents(platform: Platform): EngineEvent[] {
    return discoverySlice.discoveryEvents[platform].splice(0);
  }

  // The generation a selection must still carry to be committed.
  function selectionGeneration(platform: Platform): number {
    return discoverySlice.selectionGeneration[platform];
  }

  // The settings a tick decides from. It must not commit what it chose once a
  // save has changed what may be chosen, such as by excluding that campaign.
  function selectionSettingsRevision(platform: Platform): number {
    return discoverySlice.selectionSettingsRevision[platform];
  }

  function noteSelectionSettingsSaved(platform: Platform): void {
    discoverySlice.selectionSettingsRevision[platform] += 1;
  }

  function invalidateSelection(platform: Platform): void {
    discoverySlice.selectionGeneration[platform] += 1;
    delete discoverySlice.selectionCache[platform];
    delete discoverySlice.pendingSelections[platform];
  }

  async function evaluateSelection(
    input: SelectionInput<S>,
    select: typeof selectWatchTargetFromSnapshot = ports.testing?.selectWatchTarget
      ?? selectWatchTargetFromSnapshot,
  ): Promise<CommittedSelection> {
    const startedAt = Date.now();
    const result = await select({
      ...selectionContext(
        input.platform,
        input.snapshot,
        input.settings,
        input.state,
        selectionBypassesBackoff(input.trigger),
      ),
      previous: judgedSession(input.platform, input.snapshot, input.state, input.trigger),
      signal: input.signal,
    });
    discoverySlice.discoveryEvents[input.platform].push({
      category: "diagnostic",
      platform: input.platform,
      level: "debug",
      message: `Snapshot selection finished in ${Date.now() - startedAt}ms (trigger=${input.trigger}, revision=${input.snapshot.revision}, age=${Math.max(0, Date.now() - input.snapshot.observedAt)}ms, material=${discoverySlice.selectionCache[input.platform]?.key !== input.key}, campaigns=${result.campaignsChecked}, candidates=${result.candidatesChecked}, outcome=${result.decision.action}, retention=${result.retention.reasonCode})`,
    });
    if (result.backoffSkippedMs !== undefined && result.backoff) {
      discoverySlice.discoveryEvents[input.platform].push({
        category: "diagnostic",
        platform: input.platform,
        level: "debug",
        message: `Skipped authoritative negative campaign search for ${result.backoff.campaignId} (${result.backoffSkippedMs}ms remaining)`,
      });
    } else if (
      result.backoff
      && input.state.campaignSearchBackoffs?.[input.platform]?.fingerprint
        !== result.backoff.fingerprint
    ) {
      discoverySlice.discoveryEvents[input.platform].push({
        category: "diagnostic",
        platform: input.platform,
        level: "debug",
        message: `Authoritative negative campaign search for ${result.backoff.campaignId}; retry at ${result.backoff.retryAt}`,
      });
    }
    return {
      key: input.key,
      snapshotRevision: input.snapshot.revision,
      generation: input.generation,
      result,
    };
  }

  // The cached selection for this exact key and generation, unless the input
  // forces a fresh evaluation.
  function reuseCachedSelection(input: SelectionInput<S>): CommittedSelection | undefined {
    const cached = discoverySlice.selectionCache[input.platform];
    if (!input.force && cached?.key === input.key && cached.generation === input.generation) {
      discoverySlice.discoveryEvents[input.platform].push({
        category: "diagnostic",
        platform: input.platform,
        level: "debug",
        message: `Snapshot selection skipped (trigger=${input.trigger}, revision=${input.snapshot.revision}, age=${Math.max(0, Date.now() - input.snapshot.observedAt)}ms, material=false)`,
      });
      const retryAt = cached.result.backoff
        ? Date.parse(cached.result.backoff.retryAt)
        : Number.NaN;
      if (cached.result.backoff && Number.isFinite(retryAt) && retryAt > Date.now()) {
        discoverySlice.discoveryEvents[input.platform].push({
          category: "diagnostic",
          platform: input.platform,
          level: "debug",
          message: `Skipped authoritative negative campaign search for ${cached.result.backoff.campaignId} (${retryAt - Date.now()}ms remaining)`,
        });
      }
      const reused = {
        ...cached,
        snapshotRevision: input.snapshot.revision,
        generation: input.generation,
      };
      discoverySlice.selectionCache[input.platform] = reused;
      return reused;
    }
    return undefined;
  }

  async function prepareSelection(input: SelectionInput<S>): Promise<CommittedSelection> {
    const reused = reuseCachedSelection(input);
    if (reused) return reused;
    const running = discoverySlice.selectionRuns[input.platform];
    if (running) {
      discoverySlice.pendingSelections[input.platform] = input;
      return running;
    }
    const run = (async () => {
      let current = input;
      while (true) {
        const evaluated = await evaluateSelection(current);
        const pending = discoverySlice.pendingSelections[current.platform];
        delete discoverySlice.pendingSelections[current.platform];
        if (!pending) {
          if (current.generation === discoverySlice.selectionGeneration[current.platform]) {
            discoverySlice.selectionCache[current.platform] = evaluated;
          } else {
            discoverySlice.discoveryEvents[current.platform].push({
              category: "diagnostic",
              platform: current.platform,
              level: "debug",
              message: `Snapshot selection discarded stale lifecycle work (trigger=${current.trigger}, revision=${current.snapshot.revision})`,
            });
          }
          return evaluated;
        }
        discoverySlice.discoveryEvents[current.platform].push({
          category: "diagnostic",
          platform: current.platform,
          level: "debug",
          message: `Snapshot selection discarded stale work (trigger=${current.trigger}, revision=${current.snapshot.revision})`,
        });
        current = pending;
      }
    })();
    discoverySlice.selectionRuns[input.platform] = run;
    try {
      return await run;
    } finally {
      if (discoverySlice.selectionRuns[input.platform] === run)
        delete discoverySlice.selectionRuns[input.platform];
    }
  }

  // Re-selection inside the tick's platform lock (#587), for when the selection
  // prepared before the lock no longer matches. It evaluates straight over the
  // discovery snapshot: it never joins or replaces another tick's selection run,
  // and never goes through the testing selection hook, so no work started
  // elsewhere can hold this platform's lock and no port is called under it.
  async function reselectUnderLock(input: SelectionInput<S>): Promise<CommittedSelection> {
    const reused = reuseCachedSelection(input);
    if (reused) return reused;
    const evaluated = await evaluateSelection(input, selectWatchTargetFromSnapshot);
    if (input.generation === discoverySlice.selectionGeneration[input.platform]) {
      discoverySlice.selectionCache[input.platform] = evaluated;
    }
    return evaluated;
  }

  function selectionAlreadyCommitted(
    prepared: CommittedSelection,
    snapshot: DiscoverySnapshot,
    state: SchedulerState,
    platform: Platform,
  ): SnapshotSelectionResult | undefined {
    if (prepared.snapshotRevision !== snapshot.revision) return undefined;
    if (prepared.generation !== discoverySlice.selectionGeneration[platform]) return undefined;
    if (prepared.result.needs) return undefined;
    const session = state.sessions[platform];
    // The session keeps its counts here, so a new reading would go unchecked,
    // and a heartbeat that fails in every refresh would hold a dead channel
    // forever. Where tabs exist, those failures end in the tab fallback, which
    // moving to another channel first would only put off. Without tabs only the
    // checks end the watch, so select again and count this one.
    if (
      !ports.capabilities.browserTabs
      && snapshot.observedAt > Date.parse(session.lastCheckedAt ?? "")
    )
      return undefined;
    const decision = prepared.result.decision;
    const action =
      session.status === "watching" ? (session.campaignId ? "watch" : "fallback") : "idle";
    if (
      action !== decision.action
      || session.campaignId !== decision.campaign?.id
      || session.rewardId !== decision.reward?.id
      || session.channel?.url !== decision.channel?.url
    )
      return undefined;
    return {
      ...prepared.result,
      // It answered nothing about a request that is on the session now (#1456).
      channelSwitch: undefined,
      decision: {
        ...decision,
        reason: "Keeping already committed snapshot selection",
        reasonCode: "keeping_current_watch",
      },
      retention: {
        keep: true,
        offlineChecks: session.offlineChecks,
        playbackChecks: session.playbackChecks ?? 0,
        noProgressChecks: session.noProgressChecks,
        lastWatchedMinutes: session.lastWatchedMinutes,
        channel: session.channel,
        reason: "Keeping already committed snapshot selection",
        reasonCode: "keeping_current_watch",
      },
      campaignsChecked: 0,
      candidatesChecked: 0,
      fastPath: true,
    };
  }

  // The popup's category search (#591: moved here from messages.ts).
  async function searchCategories(
    message: Extract<CoreRuntimeMessage, { type: "searchCategories" }>,
  ): Promise<CategorySearchResult> {
    return withEventCollector(async (emit, events) => {
      const settings = await ports.storage.loadSettings();
      let categories: CategorySearchResult["categories"] = [];
      let adapter: PlatformAdapter | undefined;
      try {
        adapter = createAdapters(settings, emit)[message.platform];
        categories = (await adapter.searchCategories?.(message.query)) ?? [];
      } catch (error) {
        emit({
          category: "diagnostic",
          level: "warn",
          message: `Category search failed: ${errorMessage(error)}`,
          platform: message.platform,
        });
      } finally {
        adapter?.flushRouteDiagnostics?.(emit);
      }
      await reportBestEffort(events);
      return { categories };
    });
  }

  // The popup's lane picker (#904). The platform answers for the lane, and the
  // answer is returned; the refresh that shows what it took is the router's,
  // after this resolves.
  async function selectRewardLane(
    message: Extract<CoreRuntimeMessage, { type: "selectRewardLane" }>,
  ): Promise<boolean> {
    return withEventCollector(async (emit, events) => {
      const [settings, state] = await readSettingsAndState();
      const campaign = withListedCampaigns(settings, state).campaigns[message.platform].find(
        (item) => item.id === message.campaignId,
      );
      let adapter: PlatformAdapter | undefined;
      let selected = false;
      try {
        if (!campaign) throw new Error("the campaign is no longer listed");
        adapter = createAdapters(settings, emit)[message.platform];
        if (!adapter.selectRewardLane) throw new Error("this platform has no lanes");
        await adapter.selectRewardLane(campaign, message.track, message.lane);
        selected = true;
        emit({
          category: "diagnostic",
          level: "info",
          message: `Equipped lane ${message.lane} of track ${message.track} for ${campaign.name}`,
          platform: message.platform,
        });
      } catch (error) {
        emit({
          category: "diagnostic",
          level: "warn",
          message: `Lane selection failed: ${errorMessage(error)}`,
          platform: message.platform,
        });
      } finally {
        adapter?.flushRouteDiagnostics?.(emit);
      }
      await reportBestEffort(events);
      return selected;
    });
  }

  return {
    searchCategories,
    selectRewardLane,
    selectionFingerprint,
    refreshDiscovery,
    discoveryRejectionWait,
    discoverySnapshot,
    selectionKey,
    selectionIsForced,
    selectionBypassesBackoff,
    selectionBackoffDue,
    invalidateSelection,
    prepareSelection,
    reselectUnderLock,
    selectionAlreadyCommitted,
    invalidateDiscoveryLane,
    withListedCampaigns,
    forgetListedCampaigns,
    stopDiscoveryLane,
    recordDiscoveryEvent,
    drainDiscoveryEvents,
    selectionGeneration,
    selectionSettingsRevision,
    noteSelectionSettingsSaved,
  };
}
