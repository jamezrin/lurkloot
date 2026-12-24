import type {
  ChannelCandidate,
  ChannelIdentity,
  EngineSettings,
  Platform,
  SchedulerState,
  SecondChannelWatch,
} from "@lurkloot/shared/models";
import type { EventEmitter } from "@lurkloot/shared/events";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import { secondChannelWanted, secondChannelWatched } from "@lurkloot/shared/secondChannel";
import { autoClaimChannelPointsFor } from "@lurkloot/shared/settings";
import { keepsAnyWatchStreak, watchStreakChoiceFor } from "@lurkloot/shared/watchStreaks";
import { twitchExtensionProvider } from "../extensions/registry";
import { pausedForManualWatch, recentManualWatch } from "../core/manualWatch";
import { pausedBySchedule } from "../core/watchPause";
import { channelCandidateForLogin, type PlatformAdapter } from "../platforms/adapter";
import {
  type ChannelPointsClaimNotice,
  type ChannelPointsPushController,
  type PlaybackNotice,
  type PointsBalanceNotice,
  type PointsEarnedNotice,
  RaidJoinUnsupportedError,
  type RaidNotice,
  type WatchStreakNotice,
} from "../core/channelPointsPush";
import { TWITCH_CHANNEL_POINTS_ALARM_NAME } from "./constants";
import { requestedAdapterSettings } from "./adapterSettings";
import { type ControllerSlices, lateBound } from "./context";
import { emitHostCallbackError } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type { StateTransaction } from "./stateTransaction";
import type { BackgroundJob } from "./jobs";
import { ObserverSlot } from "./observerSlot";
import type { TickEffectExecutor } from "./tickEffects";
import type { ControllerCalls } from "./types";
import { errorMessage } from "@lurkloot/shared/errors";

function eligibleTwitchChannelPointsChannel(
  settings: EngineSettings,
  state: SchedulerState,
  now = Date.now(),
): ChannelCandidate | undefined {
  if (pausedForManualWatch(settings, state, "twitch", now)) {
    return recentManualWatch(state, "twitch", now)?.channel;
  }
  const session = state.sessions.twitch;
  return session.status === "watching" ? session.channel : undefined;
}

// How long after a stream-down push the watched channel is checked (#759).
// Twitch's own stream query still reports a just-ended stream as live for
// several seconds, and a quick restart sends stream-up within the minute.
export const TWITCH_STREAM_DOWN_CHECK_DELAY_MS = 60_000;

// How often, in its watch events of a minute each, the second channel's bonus
// is looked for (#1458). Twitch offers one about every fifteen minutes of
// watching. While it announces them, looking is only a safety net.
const SECOND_CHANNEL_CLAIM_EVENTS = 5;
const SECOND_CHANNEL_CLAIM_EVENTS_ANNOUNCED = 15;
const SECOND_CHANNEL_CLAIM_TIMEOUT_MS = 20_000;

// The channel LurkLoot itself is watching on Twitch, whose playback topic the
// Hermes connection follows. Not during a manual watch: LurkLoot is not
// watching then.
function watchedTwitchChannelId(
  settings: EngineSettings,
  state: SchedulerState,
  now = Date.now(),
): string | undefined {
  if (!settings.platform.twitch.enabled || state.authHealth.twitch.status !== "healthy")
    return undefined;
  if (pausedForManualWatch(settings, state, "twitch", now)) return undefined;
  const session = state.sessions.twitch;
  const channelId = session.status === "watching" ? session.channel?.channelId : undefined;
  // Only a real Twitch id names a playback topic.
  return channelId && /^\d{1,20}$/.test(channelId) ? channelId : undefined;
}

// The channel whose raids are joined (#1457): the watched one, while the setting
// is on. The daily pause is read here too, because the tick that ends the watch
// runs a moment after the window begins.
function raidChannelId(settings: EngineSettings, state: SchedulerState): string | undefined {
  if (!settings.platform.twitch.joinRaids || pausedBySchedule(settings)) return undefined;
  return watchedTwitchChannelId(settings, state);
}

// Raids remembered as joined. A countdown lasts about a minute and a half, so a
// few cover any channel switch inside one.
const RAID_JOINS_KEPT = 10;

// The watching Twitch Extension provider whose Hermes broadcast topic says
// when to refresh it (#757), on the channel LurkLoot itself watches.
function watchedExtensionBroadcast(
  settings: EngineSettings,
  state: SchedulerState,
  now = Date.now(),
) {
  const channelId = watchedTwitchChannelId(settings, state, now);
  const session = state.sessions.twitch;
  const provider =
    session.watchMode === "tabless" && session.supplementalWatch
      ? twitchExtensionProvider(session.supplementalWatch.id)
      : undefined;
  if (!channelId || !provider?.broadcastRefreshEvents?.length) return undefined;
  return { channelId, provider };
}

// One channel-points claim request at a time, whether the tick, the one-minute
// job or a push asks for it. None of them holds a lock while claiming (#590).
export class ChannelPointsClaimGate {
  private running: Promise<boolean> | undefined;

  // The tick and the job claim whatever bonus is available, so while a request
  // is already running they skip instead of sending a second one.
  async unlessRunning(claim: () => Promise<boolean>): Promise<boolean> {
    if (this.running) return false;
    return await this.run(claim);
  }

  // A push names one claim, which a request already running may predate, so
  // the push waits its turn instead. The farmed channel's push claims reach this
  // one at a time (their queue in createChannelPoints); the second channel's can
  // wait together and are admitted one by one.
  // The last check and the admission are one synchronous step, so this never
  // awaits when nothing runs: a claim could start in that gap.
  async afterRunning(claim: () => Promise<boolean>): Promise<boolean> {
    while (this.running) await this.running.catch(() => undefined);
    return await this.run(claim);
  }

  // Resolves after a moment with no claim running. Another may start before the
  // caller goes on, so it gives way to this gate's claims but admits nothing.
  async idle(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
  }

  private async run(claim: () => Promise<boolean>): Promise<boolean> {
    // Set before the first await, so a caller that checks next sees it.
    const running = claim();
    this.running = running;
    try {
      return await running;
    } finally {
      if (this.running === running) this.running = undefined;
    }
  }
}

// The channel-points claim effect a scheduler tick plans (#599). This is its
// only handler, and it shares `gate` with the job and the push.
export function registerChannelPointsClaimEffect(
  executor: TickEffectExecutor,
  gate: ChannelPointsClaimGate,
  balanceReceiver?: ControllerCalls<EngineSettings>["channelPointsBalanceReceiver"],
): TickEffectExecutor {
  return executor.register("claimChannelPoints", async ({ platform, channel }, context) => {
    const adapter = context.adapters[platform];
    if (!adapter) throw new Error(`No ${platform} adapter for the scheduler effect`);
    return await gate.unlessRunning(
      async () =>
        (await adapter.claimChannelPoints?.(channel, {
          signal: context.signal,
          onBalance: balanceReceiver?.(platform),
        })) ?? false,
    );
  });
}

// The one-minute job, on every host: the CLI runs it too since #590, so it no
// longer claims only at poll cadence.
export const TWITCH_CHANNEL_POINTS_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [TWITCH_CHANNEL_POINTS_ALARM_NAME]: { run: (runner) => runner.runTwitchChannelPointsClaim() },
};

// Twitch channel points (#590): the push observer, its claim queue, the raid
// joins it asks for (#1457), the claim effect and the one-minute job. Their
// state is this service's own.
export function createChannelPoints<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  transaction: Pick<StateTransaction<S>, "commit" | "onCommit" | "onTickConcluded">,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "createAdapter"
    | "diagnosticEvent"
    | "reportBestEffort"
    | "withEventCollector"
    | "trackBackgroundWork"
    | "tickInBackground"
    | "recordWatchStreakPayout"
    | "channelPointsBalanceReceiver"
  >,
): Pick<
  ControllerCalls<S>,
  | "abortTwitchChannelPointsClaims"
  | "claimSecondChannelPoints"
  | "clearTwitchChannelPointsAlarmBestEffort"
  | "reconcileTwitchChannelPointsAlarm"
  | "rescheduleTwitchChannelPointsJob"
  | "stopTwitchChannelPointsPush"
  | "stopTwitchChannelPointsPushAndReport"
  | "stopTwitchChannelPointsPushInBackground"
  | "twitchChannelPointsPushEpoch"
  | "registerTwitchChannelPointsEffects"
  | "runTwitchChannelPointsClaim"
> {
  const {
    createAdapter,
    diagnosticEvent,
    reportBestEffort,
    withEventCollector,
    trackBackgroundWork,
    tickInBackground,
    recordWatchStreakPayout,
    channelPointsBalanceReceiver,
  } = lateBound(calls);
  // The Hermes observer: the channel-points topic and, since #759, the watched
  // channel's playback topic. A failed start stops and clears it, so the next
  // reconcile creates a fresh one.
  const push = new ObserverSlot<ChannelPointsPushController>(
    "twitch",
    "Twitch channel-points observer",
    "discard",
  );
  const pushAvailabilityReports = new WeakMap<ChannelPointsPushController, "debug" | "warn">();
  // The check a stream-down push scheduled; a stream-up or a stop cancels it.
  let streamDownCheck: { timer: ReturnType<typeof setTimeout>; channelId: string } | undefined;
  function cancelStreamDownCheck(): void {
    if (streamDownCheck !== undefined) clearTimeout(streamDownCheck.timer);
    streamDownCheck = undefined;
  }
  const claims = new ChannelPointsClaimGate();
  // The second channel's claims (#1458) have a gate of their own, so one that
  // hangs never keeps the farmed channel's waiting.
  const secondClaims = new ChannelPointsClaimGate();
  // Push notices whose claim is queued or running, so a repeated notice
  // coalesces into the claim already on its way.
  const pushClaimsInFlight = new Set<string>();
  // Push claims run one after another, in the order their notices arrived.
  let pushClaimQueue: Promise<void> = Promise.resolve();
  // The job's and the push's claim requests in flight. Disable, auth loss,
  // reset and shutdown abort them (#590); the tick's claim follows the tick's
  // own signal.
  const claimOperations = new Set<AbortController>();
  // The second channel's own (#1458), which its option being turned off aborts
  // too.
  const secondClaimOperations = new Set<AbortController>();
  // The announced bonuses of that channel still being handled. Twitch can
  // announce one twice.
  const secondClaimsAnnounced = new Set<string>();
  // The raid join on its way, and the last raid acted on. Updates repeat all
  // through a countdown; every one after the first ends here, unread.
  let raidJoin: { raidId: string; channelId: string; operation: AbortController } | undefined;
  let lastRaidId: string | undefined;
  // Set once Twitch says it does not know the request: raids are left alone
  // until this controller is created again.
  let raidsUnsupported = false;
  function abortRaidJoin(reason: string): void {
    raidJoin?.operation.abort(new Error(reason));
  }
  let jobReschedule: Promise<void> = Promise.resolve();

  function abortTwitchChannelPointsClaims(reason: string): void {
    for (const operation of claimOperations) operation.abort(new Error(reason));
    abortSecondChannelClaims(reason);
  }

  function abortSecondChannelClaims(reason: string): void {
    for (const operation of secondClaimOperations) operation.abort(new Error(reason));
  }

  // After a commit that leaves Twitch auth unhealthy (#595): logout, a
  // rejected or unavailable probe, an account change being checked. The hook
  // acts on the commit it observes even when auth was restored since, so an
  // account change always ends the old viewer's work; a push restarted in
  // between is started again by the next reconcile. Claims are aborted before
  // any await.
  transaction.onCommit(async (change) => {
    if (change.kind !== "state" || !change.platforms.includes("twitch")) return;
    if (change.state.authHealth.twitch.status === "healthy") return;
    abortTwitchChannelPointsClaims("Twitch authentication lost");
    await stopTwitchChannelPointsPushAndReport();
  });

  // A settings save that disables Twitch or channel-points claiming cancels a
  // claim still in flight, once it is saved. One that turns the second channel
  // off cancels only that channel's.
  transaction.onCommit((change) => {
    if (change.kind !== "settings" || change.startup) return;
    abortIneligibleTwitchChannelPointsClaims(change.settings, "Channel points claiming disabled");
    if (!secondChannelWanted(change.settings, "twitch"))
      abortSecondChannelClaims("Second channel turned off");
  });

  function abortIneligibleTwitchChannelPointsClaims(
    settings: EngineSettings,
    reason: string,
  ): void {
    if (settings.platform.twitch.enabled && autoClaimChannelPointsFor(settings, "twitch")) return;
    abortTwitchChannelPointsClaims(reason);
  }

  // Runs one job or push claim under its own abort controller. An aborted
  // claim ends quietly, like the other claim jobs.
  async function runClaimOperation(
    emit: EventEmitter,
    channel: ChannelCandidate,
    claim: (signal: AbortSignal) => Promise<boolean>,
  ): Promise<void> {
    const operation = new AbortController();
    claimOperations.add(operation);
    try {
      emitClaimResult(emit, channel, await claim(operation.signal));
    } catch (error) {
      if (operation.signal.aborted) return;
      emitClaimFailure(emit, error);
    } finally {
      claimOperations.delete(operation);
    }
  }

  function observersOpen(): boolean {
    return lifecycleSlice.observersOpen && !lifecycleSlice.controllerShutdown;
  }

  async function clearTwitchChannelPointsAlarmBestEffort(): Promise<void> {
    try {
      await ports.jobs.cancel(TWITCH_CHANNEL_POINTS_ALARM_NAME);
    } catch {
      await reportBestEffort([
        {
          category: "diagnostic",
          platform: "twitch",
          level: "warn",
          message: "Could not clear the Twitch channel-points alarm",
        },
      ]);
    }
  }

  async function reconcileTwitchChannelPointsAlarm(settings: S): Promise<void> {
    if (settings.platform.twitch.enabled && autoClaimChannelPointsFor(settings, "twitch")) {
      await ports.jobs.ensure(TWITCH_CHANNEL_POINTS_ALARM_NAME, { periodInMinutes: 1 });
    } else {
      await ports.jobs.cancel(TWITCH_CHANNEL_POINTS_ALARM_NAME);
    }
    reconcileTwitchChannelPointsPushFromSettingsInBackground(settings);
  }

  // After a settings commit, with the settings lock released: the job and the
  // push follow the latest stored settings. Runs are serialized, so commits
  // that finish out of order still leave the job matching the last one.
  function rescheduleTwitchChannelPointsJob(): Promise<void> {
    const run = jobReschedule.then(async () => {
      if (lifecycleSlice.controllerShutdown) return;
      await reconcileTwitchChannelPointsAlarm(await ports.storage.loadSettings());
    });
    jobReschedule = run.catch(() => undefined);
    return run;
  }

  // Kept under this name: auth transitions still call it under their lock
  // until #595 gives them after-commit hooks.
  async function stopTwitchChannelPointsPush(emit: EventEmitter): Promise<void> {
    cancelStreamDownCheck();
    abortRaidJoin("Twitch live events stopped");
    await push.stop(emit);
  }

  async function stopTwitchChannelPointsPushAndReport(): Promise<void> {
    await withEventCollector(async (emit, events) => {
      await stopTwitchChannelPointsPush(emit);
      await reportBestEffort(events);
    });
  }

  function stopTwitchChannelPointsPushInBackground(): Promise<void> {
    const run = stopTwitchChannelPointsPushAndReport().catch((error) => {
      diagnosticEvent(
        "warn",
        `Twitch channel-points observer cleanup failed: ${errorMessage(error)}`,
        "twitch",
      );
    });
    trackBackgroundWork(run);
    return run;
  }

  function reconcileTwitchChannelPointsPushFromSettingsInBackground(settings: S): void {
    const run = reconcileTwitchChannelPointsPushFromSettings(settings).catch((error) => {
      diagnosticEvent(
        "warn",
        `Twitch channel-points observer reconcile failed: ${errorMessage(error)}`,
        "twitch",
      );
    });
    trackBackgroundWork(run);
  }

  function pushSettingsAllow(settings: EngineSettings): boolean {
    return (
      settings.platform.twitch.enabled
      && autoClaimChannelPointsFor(settings, "twitch")
      && settings.platform.twitch.channelPointsPushClaim
    );
  }

  function claimsWanted(settings: EngineSettings, state: SchedulerState): boolean {
    return (
      pushSettingsAllow(settings)
      && state.authHealth.twitch.status === "healthy"
      && Boolean(eligibleTwitchChannelPointsChannel(settings, state))
    );
  }

  // Watch-streak payouts (#897) arrive on the channel-points topic, which is
  // followed for them while any streak is kept, whatever the claim settings say. Observing never claims.
  function streaksWanted(settings: EngineSettings, state: SchedulerState): boolean {
    const health = state.authHealth.twitch;
    return (
      settings.platform.twitch.enabled
      && health.status === "healthy"
      && health.accountId !== undefined
      && keepsAnyWatchStreak(watchStreakChoiceFor(settings, "twitch"))
    );
  }

  // Points gains feed the activity summary for as long as a Twitch farming
  // session is open, whatever the claim settings say. The topic covers the
  // whole account, so gains made on other devices are counted too.
  function pointsWanted(settings: EngineSettings, state: SchedulerState): boolean {
    return (
      settings.platform.twitch.enabled
      && state.authHealth.twitch.status === "healthy"
      && state.farmingSessions?.twitch !== undefined
    );
  }

  // Channel names for points gains, which carry only the channel id. One
  // lookup per channel per controller run; a failed lookup is not retried, and
  // the gain is shown under the id.
  const channelIdentities = new Map<string, Promise<ChannelIdentity | undefined>>();
  const CHANNEL_LOOKUP_TIMEOUT_MS = 10_000;

  function channelIdentity(channelId: string): Promise<ChannelIdentity | undefined> {
    const known = channelIdentities.get(channelId);
    if (known) return known;
    const lookup = (async () => {
      try {
        const [settings, state] = await Promise.all([
          ports.storage.loadSettings(),
          ports.storage.loadState(),
        ]);
        const watched = state.sessions.twitch.channel;
        if (watched?.channelId === channelId)
          return {
            login: watched.username,
            ...(watched.displayName ? { displayName: watched.displayName } : {}),
          };
        // A live Watchlist channel, such as the second one being watched
        // (#1458), is already known by id.
        for (const [login, { status, imageUrl }] of Object.entries(
          state.watchlistStatus?.twitch?.channels ?? {},
        ))
          if (status?.channelId === channelId)
            return {
              login,
              ...(status.displayName ? { displayName: status.displayName } : {}),
              ...(imageUrl ? { imageUrl } : {}),
            };
        // Bounded: the GQL transport has no timeout of its own, and every later
        // gain for this channel waits on this lookup.
        const resolved = await createAdapter("twitch", settings, () => undefined).resolveChannels?.(
          [channelId],
          { signal: AbortSignal.timeout(CHANNEL_LOOKUP_TIMEOUT_MS) },
        );
        return resolved?.[channelId];
      } catch {
        return undefined;
      }
    })();
    channelIdentities.set(channelId, lookup);
    return lookup;
  }

  function handlePointsEarned(
    controller: ChannelPointsPushController,
    notice: PointsEarnedNotice,
  ): void {
    if (push.current !== controller || lifecycleSlice.controllerShutdown) return;
    const run = withEventCollector(async (emit, events) => {
      const identity = await channelIdentity(notice.channelId);
      if (push.current !== controller || lifecycleSlice.controllerShutdown) return;
      emit({
        category: "activity",
        code: "points_earned",
        level: "info",
        platform: "twitch",
        data: {
          channelId: notice.channelId,
          ...(identity?.login ? { channelLogin: identity.login } : {}),
          ...(identity?.displayName ? { channelDisplayName: identity.displayName } : {}),
          ...(identity?.imageUrl ? { channelImageUrl: identity.imageUrl } : {}),
          reason: notice.reason,
          amount: notice.amount,
        },
      });
      await reportBestEffort(events);
    });
    trackBackgroundWork(
      run.catch((error) => {
        diagnosticEvent(
          "warn",
          `Twitch points gain could not be recorded: ${errorMessage(error)}`,
          "twitch",
        );
      }),
    );
  }

  function pushWanted(settings: EngineSettings, state: SchedulerState): boolean {
    return (
      claimsWanted(settings, state)
      || streaksWanted(settings, state)
      || pointsWanted(settings, state)
      || watchedTwitchChannelId(settings, state) !== undefined
    );
  }

  function reportPersistentPushFailure(
    controller: ChannelPointsPushController,
    settings: EngineSettings,
    claims: boolean,
    raids: boolean,
    emit: EventEmitter,
  ): void {
    if (controller.pointsAvailable !== false) return;
    const previousLevel = pushAvailabilityReports.get(controller);
    if (previousLevel === "warn") return;
    const requestedClaims =
      claims
      && requestedAdapterSettings("twitch", settings, ports.capabilities).some(
        ({ entry }) => entry.field === "channelPointsPushClaim",
      );
    const level = requestedClaims || raids ? "warn" : "debug";
    if (level === previousLevel) return;
    // A settings change can promote a previous debug report to a warning.
    pushAvailabilityReports.set(controller, level);
    const detail = [
      requestedClaims ? " Channel-point bonus claims will use polling." : "",
      raids ? " Raids cannot be joined meanwhile." : "",
    ].join("");
    emit({
      category: "diagnostic",
      platform: "twitch",
      level,
      message: `Twitch channel-points push is unavailable after repeated connection failures.${detail}`,
    });
  }

  // A stream-down for the watched channel checks it once the stream query has
  // caught up; the tick then ends the watch on one offline check, since the
  // push agrees (ChannelCheck.offlineConfirmed). A stream-up cancels it.
  function handlePlaybackNotice(
    controller: ChannelPointsPushController,
    notice: PlaybackNotice,
  ): void {
    if (push.current !== controller || lifecycleSlice.controllerShutdown) return;
    cancelStreamDownCheck();
    if (notice.type !== "stream-down") return;
    diagnosticEvent(
      "debug",
      `Twitch reported the watched stream ended; checking it in ${TWITCH_STREAM_DOWN_CHECK_DELAY_MS / 1000} s`,
      "twitch",
    );
    const timer = setTimeout(() => {
      streamDownCheck = undefined;
      if (push.current !== controller || lifecycleSlice.controllerShutdown) return;
      tickInBackground(["twitch"], "stream_offline");
    }, TWITCH_STREAM_DOWN_CHECK_DELAY_MS);
    streamDownCheck = { timer, channelId: notice.channelId };
  }

  // Joins a raid as soon as it is announced (#1457). Waiting for the end of the
  // countdown would lose it to a sleeping service worker, and a raid cancelled
  // after joining needs no answer.
  function handleRaidNotice(controller: ChannelPointsPushController, notice: RaidNotice): void {
    if (push.current !== controller || lifecycleSlice.controllerShutdown || raidsUnsupported)
      return;
    if (notice.type === "raid-over") {
      if (raidJoin?.raidId === notice.raidId) abortRaidJoin("The raid is over");
      return;
    }
    if (lastRaidId === notice.raidId) return;
    lastRaidId = notice.raidId;
    abortRaidJoin("Another raid started");
    const join = {
      raidId: notice.raidId,
      channelId: notice.channelId,
      operation: new AbortController(),
    };
    raidJoin = join;
    const run = withEventCollector(async (emit, events) => {
      try {
        await joinRaid(controller, notice, join.operation.signal, emit);
      } catch (error) {
        // A refusal is this raid's alone: it reaches no session, backoff or auth
        // health, and the raid is not tried again.
        if (join.operation.signal.aborted) return;
        raidsUnsupported = error instanceof RaidJoinUnsupportedError;
        emit({
          category: "diagnostic",
          platform: "twitch",
          level: "warn",
          message: raidsUnsupported
            ? `Raids cannot be joined until Lurkloot is updated: ${errorMessage(error)}`
            : `Could not join the raid: ${errorMessage(error)}`,
        });
      } finally {
        if (raidJoin === join) raidJoin = undefined;
        await reportBestEffort(events);
      }
    });
    trackBackgroundWork(run);
  }

  // Not joined, so a later update may still find the channel watched.
  function forgetRaid(raidId: string): void {
    if (lastRaidId === raidId) lastRaidId = undefined;
  }

  async function joinRaid(
    controller: ChannelPointsPushController,
    { raidId, channelId }: RaidNotice,
    signal: AbortSignal,
    emit: EventEmitter,
  ): Promise<void> {
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (push.current !== controller || signal.aborted) return;
    const adapter =
      raidChannelId(settings, state) === channelId
        ? createAdapter("twitch", settings, emit, true)
        : undefined;
    if (!adapter?.joinRaid || push.observerFor(adapter.channelPointsPushRevision) !== controller) {
      forgetRaid(raidId);
      return;
    }
    // Recorded before the request, so a restart in between loses this raid
    // rather than joining it twice.
    const recorded = await transaction.commit(["twitch"], signal, (latest) => {
      // The watch may have moved since the read above.
      if (raidChannelId(settings, latest) !== channelId) {
        forgetRaid(raidId);
        return undefined;
      }
      const joined = latest.raidJoins?.twitch ?? [];
      if (joined.includes(raidId)) return undefined;
      return {
        ...latest,
        raidJoins: {
          ...latest.raidJoins,
          twitch: [...joined, raidId].slice(-RAID_JOINS_KEPT),
        },
      };
    });
    if (recorded.status !== "accepted") return;
    // The commit can wait for its lock, and the user may have switched raids off
    // or the daily pause begun meanwhile. The raid stays recorded, so it is lost.
    const [currentSettings, currentState] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (signal.aborted || raidChannelId(currentSettings, currentState) !== channelId) return;
    await adapter.joinRaid(raidId, { signal });
    const channel = state.sessions.twitch.channel;
    emit({
      category: "diagnostic",
      platform: "twitch",
      level: "info",
      message: `Joined the raid from ${channel?.displayName ?? channel?.username ?? channelId}`,
    });
  }

  // Starts or stops the push for `state`. `since` is the slot's epoch read
  // before `state` was: a stop in between means `state` is out of date.
  async function reconcileTwitchChannelPointsPush(
    settings: EngineSettings,
    state: SchedulerState,
    adapter: PlatformAdapter,
    emit: EventEmitter,
    since: number,
  ): Promise<void> {
    const claims = claimsWanted(settings, state);
    const streaks = streaksWanted(settings, state);
    const points = pointsWanted(settings, state);
    const channelId = watchedTwitchChannelId(settings, state);
    const raidsFrom = raidsUnsupported ? undefined : raidChannelId(settings, state);
    if (raidJoin && raidJoin.channelId !== raidsFrom) abortRaidJoin("The watch moved on");
    const sources = ports.twitch.supplementalSources;
    const watched = sources?.refreshNow ? watchedExtensionBroadcast(settings, state) : undefined;
    const token = watched
      ? sources?.broadcastToken?.(watched.provider.id, watched.channelId)
      : undefined;
    const broadcast = watched && token ? { ...watched, token } : undefined;
    // A playback check pending for a channel no longer watched is moot.
    if (streamDownCheck && streamDownCheck.channelId !== channelId) cancelStreamDownCheck();
    await push.reconcile({
      wanted: claims || streaks || points || channelId !== undefined,
      factory: adapter.createChannelPointsPushController,
      revision: adapter.channelPointsPushRevision,
      onChange: cancelStreamDownCheck,
      open: observersOpen,
      since,
      emit,
      start: (controller) => {
        reportPersistentPushFailure(controller, settings, claims, raidsFrom !== undefined, emit);
        return controller.start({
          ...(claims
            ? {
                onClaimAvailable: (notice: ChannelPointsClaimNotice) => {
                  if (push.current !== controller) return;
                  queueTwitchChannelPointsPushClaim(controller, notice);
                },
              }
            : {}),
          ...(streaks
            ? {
                onWatchStreakEarned: (notice: WatchStreakNotice) => {
                  if (push.current !== controller) return;
                  recordWatchStreakPayout("twitch", notice);
                },
              }
            : {}),
          ...(points
            ? {
                onPointsEarned: (notice: PointsEarnedNotice) =>
                  handlePointsEarned(controller, notice),
              }
            : {}),
          onBalance: ({ userId, channelId: on, balance }: PointsBalanceNotice) => {
            if (push.current !== controller) return;
            channelPointsBalanceReceiver("twitch")({
              accountId: userId,
              channelId: on,
              points: balance,
            });
          },
          ...(channelId !== undefined
            ? {
                playback: {
                  channelId,
                  onNotice: (notice: PlaybackNotice) => handlePlaybackNotice(controller, notice),
                },
              }
            : {}),
          ...(raidsFrom !== undefined
            ? {
                raid: {
                  channelId: raidsFrom,
                  onNotice: (notice: RaidNotice) => handleRaidNotice(controller, notice),
                },
              }
            : {}),
          ...(broadcast
            ? {
                extensionBroadcast: {
                  channelId: broadcast.channelId,
                  extensionId: broadcast.provider.extensionId,
                  token: broadcast.token,
                  onEvent: (event: string) => {
                    if (push.current !== controller || lifecycleSlice.controllerShutdown) return;
                    if (!broadcast.provider.broadcastRefreshEvents?.includes(event)) return;
                    diagnosticEvent(
                      "debug",
                      `${broadcast.provider.id} announced ${event} on its Twitch broadcast; refreshing it now`,
                      "twitch",
                    );
                    ports.twitch.supplementalSources?.refreshNow?.(
                      broadcast.provider.id,
                      broadcast.channelId,
                    );
                  },
                },
              }
            : {}),
        });
      },
    });
  }

  // Read where the state the push follows is committed, under its lock.
  function twitchChannelPointsPushEpoch(): number {
    return push.epoch;
  }

  // After a Twitch tick commits (#695), with no lock held: the push follows
  // the state the tick committed. A stop since the commit bumps the epoch, so
  // the push backs off.
  transaction.onTickConcluded((tick) => {
    if (tick.signal.aborted || !tick.platforms.includes("twitch")) return;
    tick.follow(
      withEventCollector(async (emit, events) => {
        await reconcileTwitchChannelPointsPushAfterCommit(
          tick.state,
          tick.observerEpochs.channelPointsPush,
          tick.settings,
          tick.adapters.twitch,
          emit,
        );
        await reportBestEffort(tick.correlate(events));
      }),
    );
  });

  async function reconcileTwitchChannelPointsPushAfterCommit(
    committed: SchedulerState,
    since: number,
    settings: EngineSettings,
    adapter: PlatformAdapter,
    emit: EventEmitter,
  ): Promise<void> {
    try {
      await reconcileTwitchChannelPointsPush(settings, committed, adapter, emit, since);
    } catch (error) {
      diagnosticEvent(
        "warn",
        `Twitch channel-points observer reconcile failed: ${errorMessage(error)}`,
        "twitch",
      );
    }
  }

  async function reconcileTwitchChannelPointsPushFromSettings(settings: S): Promise<void> {
    await withEventCollector(async (emit, events) => {
      let adapter: PlatformAdapter | undefined;
      try {
        if (!observersOpen() || !settings.platform.twitch.enabled) {
          await stopTwitchChannelPointsPush(emit);
          return;
        }
        // Before the state is read: a stop after this point makes it stale.
        const since = push.epoch;
        const state = await ports.storage.loadState();
        if (!pushWanted(settings, state)) {
          // Only an observer this state no longer wants is stopped: the read
          // may predate a tick's commit, whose own reconcile then decides.
          if (push.current) await stopTwitchChannelPointsPush(emit);
          return;
        }
        adapter = createAdapter("twitch", settings, emit);
        await reconcileTwitchChannelPointsPush(settings, state, adapter, emit, since);
      } catch (error) {
        emitHostCallbackError(
          emit,
          "twitch",
          error,
          "Could not reconcile the Twitch channel-points observer",
        );
        await stopTwitchChannelPointsPush(emit);
      } finally {
        adapter?.flushRouteDiagnostics?.(emit);
        await reportBestEffort(events);
      }
    });
  }

  function drainPushEvents(emit: EventEmitter): void {
    const controller = push.current;
    if (controller) for (const event of controller.drainEvents()) emit(event);
  }

  function queueTwitchChannelPointsPushClaim(
    controller: ChannelPointsPushController,
    notice: ChannelPointsClaimNotice,
  ): void {
    if (lifecycleSlice.controllerShutdown) return;
    if (pushClaimsInFlight.has(notice.claimId)) return;
    pushClaimsInFlight.add(notice.claimId);
    const run = pushClaimQueue.then(() =>
      withEventCollector(async (emit, events) => {
        try {
          drainPushEvents(emit);
          await claimTwitchChannelPointsFromPush(controller, notice, emit);
        } finally {
          pushClaimsInFlight.delete(notice.claimId);
          drainPushEvents(emit);
          await reportBestEffort(events);
        }
      }),
    );
    pushClaimQueue = run.catch(() => undefined);
    trackBackgroundWork(run);
  }

  function emitClaimResult(emit: EventEmitter, channel: ChannelCandidate, claimed: boolean): void {
    if (!claimed) return;
    emit({
      category: "diagnostic",
      platform: "twitch",
      level: "info",
      message: `Claimed channel points for ${channel.displayName ?? channel.username}`,
    });
  }

  function emitClaimFailure(emit: EventEmitter, error: unknown): void {
    emit({
      category: "diagnostic",
      platform: "twitch",
      level: "warn",
      message: error instanceof Error ? error.message : "Channel points claim failed",
    });
  }

  async function claimTwitchChannelPointsFromPush(
    controller: ChannelPointsPushController,
    notice: ChannelPointsClaimNotice,
    emit: EventEmitter,
  ): Promise<void> {
    if (lifecycleSlice.controllerShutdown) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (
      push.current !== controller
      || !pushSettingsAllow(settings)
      || state.authHealth.twitch.status !== "healthy"
    )
      return;
    const channel = eligibleTwitchChannelPointsChannel(settings, state);
    if (!channel) return;
    const second = secondChannelWatched(settings, state, "twitch", Date.now());
    if (second?.channelId === notice.channelId && channel.channelId !== notice.channelId) {
      claimForSecondChannel("twitch", second, { controller, claimId: notice.claimId });
      return;
    }
    if (channel.channelId !== undefined && channel.channelId !== notice.channelId) return;
    if (!pushClaimsInFlight.has(notice.claimId)) return;
    await runClaimOperation(
      emit,
      channel,
      async (signal) =>
        await claims.afterRunning(async () => {
          signal.throwIfAborted();
          const adapter = createAdapter("twitch", settings, emit, true);
          if (push.observerFor(adapter.channelPointsPushRevision) !== controller) return false;
          return (
            (await adapter.claimChannelPoints?.(channel, {
              claimId: notice.claimId,
              channelId: notice.channelId,
              signal,
            })) ?? false
          );
        }),
    );
  }

  function claimSecondChannelPoints(platform: Platform, watch: SecondChannelWatch): void {
    const every = push.current?.claimsSubscribed
      ? SECOND_CHANNEL_CLAIM_EVENTS_ANNOUNCED
      : SECOND_CHANNEL_CLAIM_EVENTS;
    // The first event looks too: a bonus may be waiting from before.
    if ((watch.sent - 1) % every === 0) claimForSecondChannel(platform, watch);
  }

  // Claims the second channel's bonus, the announced one or whichever is there.
  // The farmed channel's claims go first and never wait for this one. It renews
  // no token and opens no page, and a failure is only worth a debug line: the
  // next look comes in a few minutes.
  function claimForSecondChannel(
    platform: Platform,
    { channelId, login, displayName }: SecondChannelWatch,
    announced?: { controller: ChannelPointsPushController; claimId: string },
  ): void {
    if (announced) {
      if (secondClaimsAnnounced.has(announced.claimId)) return;
      secondClaimsAnnounced.add(announced.claimId);
    }
    const operation = new AbortController();
    secondClaimOperations.add(operation);
    const channel = {
      ...channelCandidateForLogin(platform, login),
      channelId,
      ...(displayName ? { displayName } : {}),
    };
    const run = withEventCollector(async (emit, events) => {
      try {
        const claim = async () => {
          await claims.idle();
          const [settings, state] = await Promise.all([
            ports.storage.loadSettings(),
            ports.storage.loadState(),
          ]);
          operation.signal.throwIfAborted();
          if (
            lifecycleSlice.controllerShutdown
            || !settings.platform[platform].enabled
            || !autoClaimChannelPointsFor(settings, platform)
            || secondChannelWatched(settings, state, platform, Date.now())?.channelId !== channelId
            || isChannelBlocked(settings.platform[platform].excludedChannels, login)
          )
            return false;
          // The farmed channel's own claims cover it once it has become that.
          const farmed = eligibleTwitchChannelPointsChannel(settings, state);
          if (
            farmed?.channelId === channelId
            || farmed?.username.toLowerCase() === login.toLowerCase()
          )
            return false;
          const adapter = createAdapter(platform, settings, emit);
          // As for the farmed channel: the connection that announced it may have
          // been replaced meanwhile.
          if (
            announced
            && push.observerFor(adapter.channelPointsPushRevision) !== announced.controller
          )
            return false;
          return (
            (await adapter.claimChannelPoints?.(channel, {
              ...(announced ? { claimId: announced.claimId } : {}),
              channelId,
              bestEffort: true,
              onBalance: channelPointsBalanceReceiver(platform),
              signal: AbortSignal.any([
                operation.signal,
                AbortSignal.timeout(SECOND_CHANNEL_CLAIM_TIMEOUT_MS),
              ]),
            })) ?? false
          );
        };
        // An announced bonus waits: the claim under way can predate it.
        const claimed = announced
          ? await secondClaims.afterRunning(claim)
          : await secondClaims.unlessRunning(claim);
        emitClaimResult(emit, channel, claimed);
      } catch (error) {
        if (!operation.signal.aborted)
          emit({
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Channel points bonus for ${channel.displayName} not claimed: ${errorMessage(error)}`,
          });
      } finally {
        secondClaimOperations.delete(operation);
        if (announced) secondClaimsAnnounced.delete(announced.claimId);
        await reportBestEffort(events);
      }
    });
    trackBackgroundWork(run.catch(() => undefined));
  }

  // The one-minute job. It takes no lock: a tick or push claim already running
  // makes it skip (ChannelPointsClaimGate), and Twitch farming never waits on it.
  async function runTwitchChannelPointsClaim(): Promise<void> {
    if (lifecycleSlice.controllerShutdown) return;
    await withEventCollector(async (emit, events) => {
      if (push.current?.claimsSubscribed) {
        drainPushEvents(emit);
        await reportBestEffort(events);
        return;
      }
      const [settings, state] = await Promise.all([
        ports.storage.loadSettings(),
        ports.storage.loadState(),
      ]);
      if (
        lifecycleSlice.controllerShutdown
        || !settings.platform.twitch.enabled
        || !autoClaimChannelPointsFor(settings, "twitch")
        || state.authHealth.twitch.status !== "healthy"
      )
        return;
      const channel = eligibleTwitchChannelPointsChannel(settings, state);
      if (!channel) return;
      try {
        await runClaimOperation(emit, channel, async (signal) => {
          const adapter = createAdapter("twitch", settings, emit, true);
          return await claims.unlessRunning(
            async () =>
              (await adapter.claimChannelPoints?.(channel, {
                signal,
                onBalance: channelPointsBalanceReceiver("twitch"),
              })) ?? false,
          );
        });
      } finally {
        await reportBestEffort(events);
      }
    });
  }

  function registerTwitchChannelPointsEffects(executor: TickEffectExecutor): TickEffectExecutor {
    return registerChannelPointsClaimEffect(executor, claims, channelPointsBalanceReceiver);
  }

  return {
    abortTwitchChannelPointsClaims,
    claimSecondChannelPoints,
    clearTwitchChannelPointsAlarmBestEffort,
    reconcileTwitchChannelPointsAlarm,
    rescheduleTwitchChannelPointsJob,
    stopTwitchChannelPointsPush,
    stopTwitchChannelPointsPushAndReport,
    stopTwitchChannelPointsPushInBackground,
    twitchChannelPointsPushEpoch,
    registerTwitchChannelPointsEffects,
    runTwitchChannelPointsClaim,
  };
}
