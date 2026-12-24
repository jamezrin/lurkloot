import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type SecondChannelWatch,
  type WatchStreakAttempt,
  type WatchStreakEntry,
  type WatchStreakList,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import type { EventEmitter } from "@lurkloot/shared/events";
import { secondChannelWanted } from "@lurkloot/shared/secondChannel";
import { channelPointsOff } from "@lurkloot/shared/watchlistStatus";
import {
  keepsWatchStreak,
  WATCH_STREAK_LIST_MAX_AGE_MS,
  type WatchStreakChoice,
  watchStreakChoiceFor,
} from "@lurkloot/shared/watchStreaks";
import type { WatchStreakNotice } from "../core/channelPointsPush";
import { pausedForManualWatch } from "../core/manualWatch";
import { isPlaybackHealthy } from "../core/scheduler";
import {
  currentSecondChannel,
  nextSecondChannel,
  recordSecondChannelEvent,
} from "../core/secondChannel";
import {
  WATCH_CREDIT_MIN_GAP_MS,
  WATCH_CREDIT_RESERVATION_MS,
  WATCH_CREDIT_SETTLE_MS,
  WatchCreditSlots,
} from "../core/watchCreditSlots";
import { pausedBySchedule } from "../core/watchPause";
import {
  awaitsConfirmation,
  dueWatchStreaks,
  recordWatchEvent,
  recordWatchStreakCredit,
  settleWatchStreaks,
  streaksInRound,
  watchStreakStateFor,
} from "../core/watchStreaks";
import type {
  PlatformAdapter,
  WatchStreakLiveChannel,
  WatchStreakSource,
} from "../platforms/adapter";
import { WATCH_STREAK_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { ControllerCalls } from "./types";

// The streak lane (#1272): keeps the account's watch streaks on any platform
// whose adapter has a WatchStreakSource. It reads the platform's own list and
// sends watch events for the streaks that need them, on its own job and never
// inside a tick, so farming goes on as if it were not there.
//
// Where a credited place is still free beside the watched channel, it can give
// it to the next live Watchlist channel for its channel points (#1458,
// core/secondChannel.ts). Streaks go first, and one that becomes due takes the
// place at once.
//
// It is the only writer of `watchStreakLists`, `watchStreaks` and
// `secondChannels`, and it owns the platform's credited channels, which the
// tabless heartbeat asks for through watchCreditGate. A failure here is never an
// auth status, a platform error or a backoff, and nothing here opens a tab.

const WATCH_STREAK_JOB_PERIOD_MINUTES = 1;
const WATCH_STREAK_READ_INTERVAL_MS = 5 * 60 * 1000;
// Just under the job's period, so a run that starts a little early still reads.
const WATCH_STREAK_CONFIRM_INTERVAL_MS = 45 * 1000;
const WATCH_STREAK_REQUEST_TIMEOUT_MS = 20 * 1000;
// Follows only filter the Streaks tab, so they are looked up far less often
// than the list is read: again once this old, and for channels new to the list.
const WATCH_STREAK_FOLLOWS_INTERVAL_MS = 15 * 60 * 1000;
// A playing tab reports every few seconds, but a background tab's timers can be
// held to one a minute.
const USER_WATCH_TTL_MS = 90 * 1000;
// A second channel whose events keep failing is left alone for a while.
const SECOND_CHANNEL_MAX_FAILURES = 3;
const SECOND_CHANNEL_REST_MS = 30 * 60 * 1000;

export const WATCH_STREAK_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [WATCH_STREAK_ALARM_NAME]: { run: (runner) => runner.runWatchStreaks() },
};

// Only a healthy sign-in names its account, and a list is worth nothing without
// knowing whose it is.
function signedInAccount(state: SchedulerState, platform: Platform): string | undefined {
  const health = state.authHealth[platform];
  return health.status === "healthy" ? health.accountId : undefined;
}

// Whether a stamp is missing, in the future (the clock moved back) or this old.
function olderThan(stamp: string | undefined, ms: number, now: number): boolean {
  const at = Date.parse(stamp ?? "");
  return !Number.isFinite(at) || at > now || now - at >= ms;
}

function farmingPaused(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
  now: number,
): boolean {
  return (
    !settings.platform[platform].enabled
    || pausedBySchedule(settings, now)
    || state.manualClosePause?.[platform] !== undefined
    || pausedForManualWatch(settings, state, platform, now)
  );
}

// Drops a list that belongs to an account no longer signed in.
function withoutForeignList(
  state: SchedulerState,
  platform: Platform,
  accountId: string,
): SchedulerState | undefined {
  const list = state.watchStreakLists?.[platform];
  if (!list || list.accountId === accountId) return undefined;
  const { [platform]: _dropped, ...watchStreakLists } = state.watchStreakLists ?? {};
  return { ...state, watchStreakLists };
}

interface LaneRun {
  platform: Platform;
  accountId: string;
  choice: WatchStreakChoice | undefined;
  emit: EventEmitter;
  signal: AbortSignal;
  isCurrent: () => boolean;
}

export function createWatchStreakLane<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "claimSecondChannelPoints"
    | "commitState"
    | "createAdapter"
    | "reportBestEffort"
    | "trackBackgroundWork"
    | "withEventCollector"
    | "withStateLock"
  >,
): Pick<
  ControllerCalls<S>,
  | "abortWatchStreaks"
  | "ensureWatchStreakJob"
  | "noteUserWatch"
  | "recordWatchStreakPayout"
  | "runWatchStreaks"
  | "watchCreditGate"
> {
  const {
    claimSecondChannelPoints,
    commitState,
    createAdapter,
    reportBestEffort,
    trackBackgroundWork,
    withEventCollector,
    withStateLock,
  } = lateBound(calls);
  // One run per platform at a time: a fire that lands while the last one is
  // still out skips that platform rather than stacking requests.
  const running = new Map<Platform, AbortController>();
  // Platforms whose adapter has no watch streaks.
  const unsupported = new Set<Platform>();
  // The platform's limits and its ledger, from the first adapter seen.
  const credit = new Map<
    Platform,
    { limits: WatchStreakSource["limits"]; slots: WatchCreditSlots }
  >();
  // When the user was last seen playing each channel, by lowercase login.
  const userWatches = new Map<Platform, Map<string, number>>();
  // What the user plays is only known in memory, so it is unknown at first.
  const startedAt = Date.now();
  // Failed second-channel events in a row, and when the last one failed. In
  // memory: a restart ends the rest, after which the lane is silent for
  // WATCH_CREDIT_SETTLE_MS and fails at most as often again.
  const secondFailures = new Map<Platform, { count: number; at: number }>();
  // Moved by every abort (shutdown, host reset), and captured before a run
  // loads anything, so one that straddles an abort never reads or commits.
  let abortGeneration = 0;
  const current = (generation: number) =>
    generation === abortGeneration
    && !lifecycleSlice.controllerShutdown
    // Closed for the length of a host reset, as for claim commits.
    && lifecycleSlice.observersOpen;

  async function ensureWatchStreakJob(): Promise<void> {
    await ports.jobs.ensure(WATCH_STREAK_ALARM_NAME, {
      periodInMinutes: WATCH_STREAK_JOB_PERIOD_MINUTES,
    });
  }

  function abortWatchStreaks(reason: string): void {
    abortGeneration += 1;
    for (const operation of running.values()) operation.abort(new Error(reason));
  }

  // The platform's ledger, created by whoever needs it first. The runtime can be
  // suspended and started again at any minute, so it starts from what the last
  // one stored: the events of the last minute, and the streaks part way through
  // a round, whose places would otherwise be free until the lane runs.
  function creditFor(platform: Platform, adapter: PlatformAdapter, state: SchedulerState) {
    const known = credit.get(platform);
    if (known || !adapter.watchStreaks) return known;
    const { limits } = adapter.watchStreaks;
    const slots = new WatchCreditSlots(limits.creditedChannels);
    const now = Date.now();
    const { attempts } = watchStreakStateFor(state, platform);
    slots.seed(
      attempts.flatMap(({ channelId, lastSentAt }) =>
        lastSentAt ? [{ channelId, at: Date.parse(lastSentAt) }] : [],
      ),
    );
    const session = state.sessions[platform];
    if (session.watchMode === "tabless" && session.channel?.channelId && session.lastHeartbeatAt)
      slots.seed([
        { channelId: session.channel.channelId, at: Date.parse(session.lastHeartbeatAt) },
      ]);
    const second = state.secondChannels?.[platform];
    if (second) slots.seedSpare(second.channelId, Date.parse(second.lastSentAt));
    const accountId = signedInAccount(state, platform);
    const kept = accountId
      ? streaksInRound(attempts, accountId, WATCH_CREDIT_RESERVATION_MS, now)
      : [];
    if (kept.length > 0)
      slots.reserve(kept.slice(0, limits.creditedChannels), limits.creditedChannels, now);
    const created = { limits, slots };
    credit.set(platform, created);
    return created;
  }

  function watchCreditGate(
    platform: Platform,
    adapter: PlatformAdapter,
    state: SchedulerState,
  ): ((channelId: string) => boolean) | undefined {
    const slots = creditFor(platform, adapter, state)?.slots;
    return slots && ((channelId) => slots.claim(channelId, Date.now()));
  }

  function noteUserWatch(platform: Platform, login: string): void {
    const watches = userWatches.get(platform) ?? new Map<string, number>();
    watches.set(login, Date.now());
    userWatches.set(platform, watches);
  }

  function userWatched(platform: Platform, now: number, ms = USER_WATCH_TTL_MS): Set<string> {
    const watches = userWatches.get(platform);
    const recent = new Set<string>();
    for (const [login, at] of watches ?? []) {
      if (at <= now && now - at < ms) recent.add(login);
      else if (at > now || now - at >= WATCH_CREDIT_SETTLE_MS) watches?.delete(login);
    }
    return recent;
  }

  async function runWatchStreaks(): Promise<void> {
    const generation = abortGeneration;
    if (!current(generation)) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (!current(generation)) return;
    await Promise.all(
      PLATFORMS.map(async (platform) => {
        if (unsupported.has(platform) || running.has(platform)) return;
        if (!settings.platform[platform].enabled) return;
        const accountId = signedInAccount(state, platform);
        if (accountId === undefined) return;
        await runPlatform(platform, accountId, settings, state, generation);
      }),
    );
  }

  async function runPlatform(
    platform: Platform,
    accountId: string,
    settings: S,
    state: SchedulerState,
    generation: number,
  ): Promise<void> {
    const operation = new AbortController();
    running.set(platform, operation);
    const isCurrent = () => !operation.signal.aborted && current(generation);
    await withEventCollector(async (emit, events) => {
      const run: LaneRun = {
        platform,
        accountId,
        choice: watchStreakChoiceFor(settings, platform),
        emit,
        signal: operation.signal,
        isCurrent,
      };
      try {
        const adapter = createAdapter(platform, settings, emit);
        const source = adapter.watchStreaks;
        const shared = creditFor(platform, adapter, state);
        if (!source || !shared) {
          unsupported.add(platform);
          return;
        }
        const now = Date.now();
        const list = state.watchStreakLists?.[platform];
        const confirming = awaitsConfirmation(
          watchStreakStateFor(state, platform).attempts,
          accountId,
          shared.limits.confirmAfterEvents,
          now,
        );
        const readDue =
          list?.accountId !== accountId
          || olderThan(
            list.checkedAt,
            confirming ? WATCH_STREAK_CONFIRM_INTERVAL_MS : WATCH_STREAK_READ_INTERVAL_MS,
            now,
          );
        if (readDue) await readList(run, source, list);
        else await settle(run);
        if (isCurrent()) await keepStreaks(run, source, shared.slots, shared.limits);
        // After the streaks, which have reserved their places by now.
        if (isCurrent() && secondChannelWanted(settings, platform))
          await watchSecondChannel(run, source, shared.slots);
        adapter.flushRouteDiagnostics?.(emit);
      } catch (error) {
        if (!operation.signal.aborted)
          debug(run, `Watch streak run failed: ${errorMessage(error)}`);
      } finally {
        running.delete(platform);
        await reportBestEffort(events);
      }
    });
  }

  const debug = ({ emit, platform }: Pick<LaneRun, "emit" | "platform">, message: string) =>
    emit({ category: "diagnostic", platform, level: "debug", message });

  const requestSignal = (signal: AbortSignal) =>
    AbortSignal.any([signal, AbortSignal.timeout(WATCH_STREAK_REQUEST_TIMEOUT_MS)]);

  // Applies `change` to the latest state while the account is still signed in.
  // The platform lock is held for the write alone: it orders this
  // change with the operations that hold the lock across more than one step.
  async function commit(
    { platform, accountId, isCurrent }: Pick<LaneRun, "platform" | "accountId" | "isCurrent">,
    change: (latest: SchedulerState) => SchedulerState | undefined,
  ): Promise<boolean> {
    const result = await withStateLock(
      () =>
        commitState([platform], isCurrent, (latest) =>
          signedInAccount(latest, platform) === accountId ? change(latest) : undefined,
        ),
      [platform],
    );
    return result.status === "accepted";
  }

  // Commits `change`, then ends the attempts the resulting list settles.
  async function settle(
    run: LaneRun,
    change: (latest: SchedulerState) => SchedulerState | undefined = () => undefined,
  ): Promise<void> {
    const { platform } = run;
    let ended: WatchStreakAttempt[] = [];
    const accepted = await commit(run, (latest) => {
      const changed = change(latest);
      const next = changed ?? latest;
      const list = next.watchStreakLists?.[platform];
      const now = Date.now();
      if (!list || olderThan(list.fetchedAt, WATCH_STREAK_LIST_MAX_AGE_MS, now)) return changed;
      const before = watchStreakStateFor(next, platform);
      const settled = settleWatchStreaks(before, list, now);
      ended = settled.ended;
      if (settled.state === before) return changed;
      return { ...next, watchStreaks: { ...next.watchStreaks, [platform]: settled.state } };
    });
    if (accepted) for (const attempt of ended) reportEnded(run, attempt);
  }

  function reportEnded(
    { emit, platform }: Pick<LaneRun, "emit" | "platform">,
    { username, outcome }: WatchStreakAttempt,
  ): void {
    emit({
      category: "activity",
      code: "watch_streak_ended",
      level: "info",
      platform,
      data: {
        channel: username,
        outcome: outcome === "credited" ? "credited" : "not_confirmed",
      },
    });
  }

  async function readList(
    run: LaneRun,
    source: WatchStreakSource,
    stored: WatchStreakList | undefined,
  ): Promise<void> {
    const { platform, accountId, isCurrent } = run;
    const checkedAt = new Date().toISOString();
    await commit(run, (latest) => withoutForeignList(latest, platform, accountId));
    if (!isCurrent()) return;
    let entries: WatchStreakEntry[] | undefined;
    let followsCheckedAt = stored?.accountId === accountId ? stored.followsCheckedAt : undefined;
    try {
      const read = await source.read({ signal: requestSignal(run.signal) });
      if (read.accountId !== accountId) throw new Error("the list belongs to another account");
      entries = [...read.entries, ...(await findNewStreaks(run, source, read.entries))];
    } catch (error) {
      if (run.signal.aborted) return;
      debug(run, `Watch streak read failed: ${errorMessage(error)}`);
    }
    if (entries) {
      const follows = await readFollows(run, source, entries, stored, checkedAt);
      if (run.signal.aborted) return;
      entries = follows.entries;
      followsCheckedAt = follows.checkedAt;
    }
    await settle(run, (latest) => {
      const previous = latest.watchStreakLists?.[platform];
      const list: WatchStreakList = entries
        ? {
            accountId,
            checkedAt,
            fetchedAt: checkedAt,
            ...(followsCheckedAt ? { followsCheckedAt } : {}),
            entries,
          }
        : {
            accountId,
            checkedAt,
            ...(previous?.fetchedAt ? { fetchedAt: previous.fetchedAt } : {}),
            ...(previous?.followsCheckedAt ? { followsCheckedAt: previous.followsCheckedAt } : {}),
            entries: previous?.entries ?? [],
          };
      return { ...latest, watchStreakLists: { ...latest.watchStreakLists, [platform]: list } };
    });
  }

  // Marks which listed channels the account follows, for the Streaks tab alone:
  // nothing here decides which streak is kept. What the stored list knew stands
  // until the next lookup, and a failed lookup keeps it.
  async function readFollows(
    run: LaneRun,
    source: WatchStreakSource,
    entries: readonly WatchStreakEntry[],
    stored: WatchStreakList | undefined,
    now: string,
  ): Promise<{ entries: WatchStreakEntry[]; checkedAt: string | undefined }> {
    const own = stored?.accountId === run.accountId ? stored : undefined;
    const known = new Map<string, boolean>();
    for (const { channelId, followed } of own?.entries ?? [])
      if (followed !== undefined) known.set(channelId, followed);
    let checkedAt = own?.followsCheckedAt;
    const stale = olderThan(checkedAt, WATCH_STREAK_FOLLOWS_INTERVAL_MS, Date.parse(now));
    const ids = [...new Set(entries.map(({ channelId }) => channelId))].filter(
      (channelId) => stale || !known.has(channelId),
    );
    if (source.findFollows && ids.length > 0) {
      try {
        const found = await source.findFollows(ids, { signal: requestSignal(run.signal) });
        for (const [channelId, followed] of found) known.set(channelId, followed);
        if (stale) checkedAt = now;
      } catch (error) {
        if (!run.signal.aborted)
          debug(run, `Watch streak follow lookup failed: ${errorMessage(error)}`);
      }
    }
    return {
      entries: entries.map((entry) => {
        const followed = known.get(entry.channelId);
        return followed === undefined ? entry : { ...entry, followed };
      }),
      checkedAt,
    };
  }

  // The platform lists only streaks that exist. A kept Watchlist channel without
  // one starts it by being watched, so it is added while it is live.
  async function findNewStreaks(
    run: LaneRun,
    source: WatchStreakSource,
    listed: readonly WatchStreakEntry[],
  ): Promise<WatchStreakEntry[]> {
    const { choice } = run;
    if (!choice) return [];
    const known = new Set(listed.map(({ login }) => login));
    const wanted = choice.watchlistChannels.filter(
      (login) => !known.has(login) && keepsWatchStreak(choice, login),
    );
    if (wanted.length === 0) return [];
    try {
      const live = await source.findStreams(wanted, { signal: requestSignal(run.signal) });
      const ids = new Set(listed.map(({ channelId }) => channelId));
      return live
        .filter(({ channelId }) => !ids.has(channelId))
        .map((channel) => ({ ...channel, count: 0, due: true }));
    } catch (error) {
      if (run.signal.aborted) throw error;
      debug(run, `Watchlist check for new watch streaks failed: ${errorMessage(error)}`);
      return [];
    }
  }

  // Sends this minute's watch events, within what the platform credits at once.
  async function keepStreaks(
    run: LaneRun,
    source: WatchStreakSource,
    slots: WatchCreditSlots,
    limits: WatchStreakSource["limits"],
  ): Promise<void> {
    const { platform, accountId } = run;
    // A channel may have been blocked while the platform list was loading.
    const [state, settings] = await Promise.all([
      ports.storage.loadState(),
      ports.storage.loadSettings(),
    ]);
    if (!run.isCurrent()) return;
    const choice = watchStreakChoiceFor(settings, platform);
    const now = Date.now();
    const session = state.sessions[platform];
    const tab =
      session.status === "watching" && session.watchMode !== "tabless" ? session : undefined;
    const byUser = userWatched(platform, now);
    const capacity = Math.max(0, limits.creditedChannels - (tab ? 1 : 0) - byUser.size);
    const list = state.watchStreakLists?.[platform];
    const due =
      choice
      && list?.accountId === accountId
      && !olderThan(list.fetchedAt, WATCH_STREAK_LIST_MAX_AGE_MS, now)
      && !farmingPaused(settings, state, platform, now)
        ? dueWatchStreaks(list, choice, watchStreakStateFor(state, platform).attempts, now)
            // A channel with channel points off pays no streak bonus.
            .filter(
              ({ login }) =>
                !channelPointsOff(
                  state.watchlistStatus?.[platform],
                  login,
                  choice.watchlistChannels,
                ),
            )
        : [];
    const watchedInTab = tab?.channel?.username.toLowerCase();
    const picked = due
      .filter(({ login }) => login !== watchedInTab && !byUser.has(login))
      .slice(0, capacity);
    slots.reserve(
      picked.map(({ channelId }) => channelId),
      capacity,
      now,
    );
    // The farming tab earns its channel's streak by itself; only its minutes are
    // counted here.
    const tabEntry = due.find(({ login }) => login === watchedInTab);
    await Promise.all([
      ...(tabEntry && tab && isPlaybackHealthy(tab) ? [countMinute(run, tabEntry)] : []),
      ...picked.map((entry) => sendMinute(run, source, slots, entry)),
    ]);
  }

  // Adds one event to the channel's attempt, unless the last one is too recent
  // or `admit` refuses it at the moment of the write.
  function countMinute(
    run: LaneRun,
    entry: WatchStreakEntry,
    admit: (now: number, last: number | undefined) => boolean = () => true,
  ): Promise<boolean> {
    const { platform, accountId } = run;
    return commit(run, (latest) => {
      const now = Date.now();
      const before = watchStreakStateFor(latest, platform);
      const stored = before.attempts.find(
        (attempt) => attempt.accountId === accountId && attempt.channelId === entry.channelId,
      );
      const last = stored?.lastSentAt ? Date.parse(stored.lastSentAt) : undefined;
      if (last !== undefined && now >= last && now - last < WATCH_CREDIT_MIN_GAP_MS)
        return undefined;
      if (!admit(now, last)) return undefined;
      const after = recordWatchEvent(before, entry, accountId, now);
      return after === before
        ? undefined
        : { ...latest, watchStreaks: { ...latest.watchStreaks, [platform]: after } };
    });
  }

  // The event is stored before it is sent, so a runtime that dies in between
  // never sends more than the cap. A rejected event counts as a try.
  async function sendMinute(
    run: LaneRun,
    source: WatchStreakSource,
    slots: WatchCreditSlots,
    entry: WatchStreakEntry,
  ): Promise<void> {
    let send = false;
    const accepted = await countMinute(run, entry, (now, last) => {
      // The tabless heartbeat already sent this channel's minute.
      const heartbeat = slots.lastEventAt(entry.channelId, now);
      if (heartbeat !== undefined && (last === undefined || heartbeat > last)) return true;
      send = slots.claim(entry.channelId, now);
      return send;
    });
    if (!accepted || !send || !run.isCurrent()) return;
    try {
      await source.sendEvent(entry, run.accountId, { signal: requestSignal(run.signal) });
    } catch (error) {
      if (!run.signal.aborted)
        debug(run, `Watch streak event for ${entry.login} failed: ${errorMessage(error)}`);
    }
  }

  // Sends this minute's event for the second channel, when it is certain that
  // nothing else needs the place. Whatever cannot be known leaves it empty: the
  // watched channel must stay among the channels the platform credits.
  async function watchSecondChannel(
    run: LaneRun,
    source: WatchStreakSource,
    slots: WatchCreditSlots,
  ): Promise<void> {
    const { platform, accountId, emit } = run;
    const settled = (since: number) => Date.now() - since >= WATCH_CREDIT_SETTLE_MS;
    if (!settled(startedAt) || restsSecondChannel(platform)) return;
    const settings = await ports.storage.loadSettings();
    if (!run.isCurrent() || !secondChannelWanted(settings, platform)) return;
    let next: { channel: WatchStreakLiveChannel; watch: SecondChannelWatch } | undefined;
    let changed = false;
    // Decided on the state it is written to, so a farmed channel that changed a
    // moment ago counts. Stored before it is sent, like a streak's event.
    const accepted = await commit(run, (latest) => {
      const now = Date.now();
      const { status, channel: farmed, startedAt: farmedSince } = latest.sessions[platform];
      if (status !== "watching" || !farmed || !settled(Date.parse(farmedSince ?? "")))
        return undefined;
      if (farmingPaused(settings, latest, platform, now)) return undefined;
      const farmedLogin = farmed.username.toLowerCase();
      const played = userWatched(platform, now, WATCH_CREDIT_SETTLE_MS);
      played.delete(farmedLogin);
      const current = currentSecondChannel(latest.secondChannels?.[platform], accountId, now);
      const channel = nextSecondChannel(
        latest.watchlistStatus?.[platform],
        settings.platform[platform],
        new Set([farmedLogin, ...played]),
        current,
        now,
      );
      if (!channel) return undefined;
      if (!slots.claimSpare(channel.channelId, [farmed.channelId ?? farmedLogin, ...played], now))
        return undefined;
      const watch = recordSecondChannelEvent(current, channel, accountId, now);
      next = { channel, watch };
      changed = watch.sent === 1;
      return { ...latest, secondChannels: { ...latest.secondChannels, [platform]: watch } };
    });
    if (!accepted || !next || !run.isCurrent()) return;
    const { channel, watch } = next;
    if (changed)
      emit({
        category: "diagnostic",
        platform,
        level: "info",
        message: `Also watching ${channel.displayName ?? channel.login} for channel points`,
      });
    try {
      await source.sendEvent(channel, accountId, { signal: requestSignal(run.signal) });
      secondFailures.delete(platform);
      claimSecondChannelPoints(platform, watch);
    } catch (error) {
      if (run.signal.aborted) return;
      secondFailures.set(platform, {
        count: (secondFailures.get(platform)?.count ?? 0) + 1,
        at: Date.now(),
      });
      debug(run, `Second channel event for ${channel.login} failed: ${errorMessage(error)}`);
    }
  }

  function restsSecondChannel(platform: Platform): boolean {
    const failures = secondFailures.get(platform);
    if (!failures || failures.count < SECOND_CHANNEL_MAX_FAILURES) return false;
    const rested = Date.now() - failures.at;
    if (rested >= 0 && rested < SECOND_CHANNEL_REST_MS) return true;
    secondFailures.delete(platform);
    return false;
  }

  // Ends the attempt a payout belongs to, checked against the latest stored
  // state: a payout for an account no longer signed in, or one no attempt can be
  // attributed to, changes nothing.
  function recordWatchStreakPayout(platform: Platform, notice: WatchStreakNotice): void {
    const generation = abortGeneration;
    if (!current(generation)) return;
    trackBackgroundWork(
      withEventCollector(async (emit, events) => {
        const run = {
          platform,
          accountId: notice.userId,
          emit,
          isCurrent: () => current(generation),
        };
        let credited: WatchStreakAttempt | undefined;
        try {
          const accepted = await commit(run, (latest) => {
            const recorded = recordWatchStreakCredit(watchStreakStateFor(latest, platform), {
              accountId: notice.userId,
              channelId: notice.channelId,
              at: notice.at,
            });
            if (!recorded) return undefined;
            credited = recorded.attempt;
            return {
              ...latest,
              watchStreaks: { ...latest.watchStreaks, [platform]: recorded.state },
            };
          });
          if (accepted && credited) reportEnded(run, credited);
          else debug(run, `Watch streak payout on channel ${notice.channelId} matched no attempt`);
        } catch (error) {
          debug(run, `Watch streak payout could not be recorded: ${errorMessage(error)}`);
        }
        await reportBestEffort(events);
      }),
    );
  }

  return {
    abortWatchStreaks,
    ensureWatchStreakJob,
    noteUserWatch,
    recordWatchStreakPayout,
    runWatchStreaks,
    watchCreditGate,
  };
}
