import {
  PLATFORMS,
  type ChannelPointsBalanceEntry,
  type ChannelPointsBalances,
  type EngineSettings,
  type Platform,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS } from "@lurkloot/shared/channelPointsBalances";
import { errorMessage } from "@lurkloot/shared/errors";
import type { EventEmitter } from "@lurkloot/shared/events";
import { channelPointsOff } from "@lurkloot/shared/watchlistStatus";
import { withAbortSignal } from "../core/abort";
import { pausedBySchedule } from "../core/watchPause";
import type {
  ChannelPointsBalanceRead,
  ChannelPointsBalanceSeen,
  PlatformAdapter,
} from "../platforms/adapter";
import { CHANNEL_POINTS_BALANCE_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import { olderThan, platformLabel, signedInAccount, watchlistLogins } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { ControllerCalls } from "./types";

// The channel points balance service (#1455): keeps the account's balance on
// each Watchlist channel, for Watchlist progress and selection. It reads one channel
// at a time on its own job, never inside a tick, and takes the balances the
// platform sends anyway (a bonus chest check, a live event), which then need no
// read. How a platform answers belongs to the adapter's optional
// fetchChannelPointsBalance.
//
// It is the only writer of `channelPointsBalances`. A read that fails is never
// an auth status, a platform error or a backoff, and none opens a tab: it only
// makes this service wait before it asks again.

// The job only compares stamps until a read is due, so a channel just added to
// the Watchlist is read within a minute.
const BALANCE_JOB_PERIOD_MINUTES = 1;
// A long Watchlist is spread over several runs.
const MAX_READS_PER_RUN = 5;
const BALANCE_READ_TIMEOUT_MS = 20 * 1000;
// How long to ask nothing at all after a read failed, and after the platform
// refused one: a refusal is about the client, so the next channel would get the
// same answer.
const FAILED_HOLD_MS = 10 * 60 * 1000;
const REFUSED_HOLD_MS = 60 * 60 * 1000;
// A balance the platform keeps sending is stamped again this often, so the
// channel is not due for a read while each repeat costs no write.
const SEEN_RESTAMP_MS = CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS / 2;

export const CHANNEL_POINTS_BALANCE_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [CHANNEL_POINTS_BALANCE_ALARM_NAME]: { run: (runner) => runner.runChannelPointsBalanceReads() },
};

// Whether a hold still applies. One further away than any this service sets
// means the clock moved back.
function held(until: number, now: number): boolean {
  return Number.isFinite(until) && until > now && until - now <= REFUSED_HOLD_MS;
}

function withBalances(
  state: SchedulerState,
  platform: Platform,
  balances: ChannelPointsBalances | undefined,
): SchedulerState {
  const { [platform]: _previous, ...others } = state.channelPointsBalances ?? {};
  return {
    ...state,
    channelPointsBalances: balances ? { ...others, [platform]: balances } : others,
  };
}

// The stored balances without another account's, and without channels no longer
// in the Watchlist. While nobody is known to be signed in they stay: the same
// account may well come back.
function keptBalances(
  state: SchedulerState,
  platform: Platform,
  logins: readonly string[],
): ChannelPointsBalances | undefined {
  const stored = state.channelPointsBalances?.[platform];
  const accountId = signedInAccount(state, platform);
  if (!stored || logins.length === 0) return undefined;
  if (accountId !== undefined && stored.accountId !== accountId) return undefined;
  const listed = Object.entries(stored.channels).filter(([login]) => logins.includes(login));
  return listed.length === Object.keys(stored.channels).length
    ? stored
    : { ...stored, channels: Object.fromEntries(listed) };
}

// The account whose balances may be read now, if any.
function readableAccount(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
  now: number,
): string | undefined {
  if (!settings.platform[platform].enabled || pausedBySchedule(settings, now)) return undefined;
  return signedInAccount(state, platform);
}

// The channels to ask about: the ones never read, and the ones last asked about
// an hour ago. A channel whose first read failed waits only for the hold that
// failure set. The longest unasked go first, so one that keeps failing comes
// after the ones never asked about and the ones due by the hour.
function dueLogins(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
  balances: ChannelPointsBalances | undefined,
  now: number,
): string[] {
  const { watchlistChannels } = settings.platform[platform];
  // A stamp later than now (the clock moved back) says nothing, as a missing one.
  const lastAsked = (login: string) => {
    const at = Date.parse(balances?.channels[login]?.checkedAt ?? "");
    return at <= now ? at : 0;
  };
  return watchlistLogins(settings, platform)
    .filter((login) => {
      if (channelPointsOff(state.watchlistStatus?.[platform], login, watchlistChannels))
        return false;
      const entry = balances?.channels[login];
      return (
        entry?.fetchedAt === undefined
        || olderThan(entry.checkedAt, CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS, now)
      );
    })
    .sort((a, b) => lastAsked(a) - lastAsked(b));
}

interface AskedChannel {
  login: string;
  checkedAt: string;
  // When it was asked, by the service's own count (`moment`).
  asked: number;
  // Undefined when the read failed or was refused.
  answer?: Exclude<ChannelPointsBalanceRead, { outcome: "refused" }>;
}

function entryAfter(
  previous: ChannelPointsBalanceEntry | undefined,
  { checkedAt, answer }: Pick<AskedChannel, "checkedAt" | "answer">,
): ChannelPointsBalanceEntry {
  if (!answer) return { ...previous, checkedAt };
  const channelId = answer.channelId ?? previous?.channelId;
  return {
    checkedAt,
    fetchedAt: checkedAt,
    ...(answer.outcome === "balance" ? { points: answer.points } : { noPoints: true }),
    ...(channelId ? { channelId } : {}),
  };
}

export function createChannelPointsBalances<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "commitState"
    | "notify"
    | "tr"
    | "flushNotifications"
    | "createAdapter"
    | "reportBestEffort"
    | "trackBackgroundWork"
    | "withEventCollector"
    | "withStateLock"
  >,
): Pick<
  ControllerCalls<S>,
  | "abortChannelPointsBalanceReads"
  | "channelPointsBalanceReceiver"
  | "ensureChannelPointsBalanceJob"
  | "runChannelPointsBalanceReads"
> {
  const {
    commitState,
    notify,
    tr,
    flushNotifications,
    createAdapter,
    reportBestEffort,
    trackBackgroundWork,
    withEventCollector,
    withStateLock,
  } = lateBound(calls);
  // One run per platform at a time: a fire that lands while the last one is
  // still out skips that platform rather than stacking requests.
  const running = new Map<Platform, AbortController>();
  // Platforms whose adapter cannot read balances.
  const unsupported = new Set<Platform>();
  // Set when a run could not be stored. Without its stamps every wake would ask
  // about the same channels again.
  const unstoredUntil = new Map<Platform, number>();
  // A balance is as new as the moment it was asked for, or sent without being
  // asked. The moments are counted, since two can share a millisecond and the
  // clock can move back, and only while this service lives, as requests do.
  let moment = 0;
  const newest = new Map<string, number>();
  // Whether nothing newer is known of the channel, which this then is.
  function isNewest(platform: Platform, login: string, asked: number): boolean {
    const key = `${platform}:${login}`;
    if ((newest.get(key) ?? 0) > asked) return false;
    newest.set(key, asked);
    return true;
  }
  // Moved by every abort (shutdown, host reset), and captured before a run
  // loads anything, so one that straddles an abort never reads or commits.
  let abortGeneration = 0;
  const current = (generation: number) =>
    generation === abortGeneration
    && !lifecycleSlice.controllerShutdown
    // Closed for the length of a host reset, as for claim commits.
    && lifecycleSlice.observersOpen;

  async function ensureChannelPointsBalanceJob(): Promise<void> {
    await ports.jobs.ensure(CHANNEL_POINTS_BALANCE_ALARM_NAME, {
      periodInMinutes: BALANCE_JOB_PERIOD_MINUTES,
    });
  }

  function abortChannelPointsBalanceReads(reason: string): void {
    abortGeneration += 1;
    for (const operation of running.values()) operation.abort(new Error(reason));
  }

  // Applies `change` to the latest state. The platform lock is held for the
  // write alone: it orders this change with the operations that hold the lock
  // across more than one step.
  async function commit(
    platform: Platform,
    isCurrent: () => boolean,
    change: (latest: SchedulerState) => SchedulerState | undefined,
    settings?: S,
  ): Promise<void> {
    const result = await withStateLock(
      () => commitState([platform], isCurrent, change),
      [platform],
    );
    if (result.status !== "accepted" || !settings || !isCurrent()) return;
    const choice = settings.platform[platform];
    if (!choice.enabled || !settings.notifyChannelPointGoals) return;
    const before = result.previous.channelPointsBalances?.[platform];
    const after = result.state.channelPointsBalances?.[platform];
    if (!before || !after || before.accountId !== after.accountId) return;
    // The committed balance is the latch across restarts. A first observation,
    // a failed read or changing a goal alone is not a crossing.
    for (const [login, goal] of Object.entries(choice.channelPointGoals ?? {})) {
      const was = before.channels[login]?.points;
      const now = after.channels[login]?.points;
      if (was === undefined || was >= goal || now === undefined || now < goal) continue;
      try {
        const title = await tr("notificationChannelPointGoalTitle");
        const message = await tr("notificationChannelPointGoalMessage", [
          String(goal),
          login,
          platformLabel(platform),
        ]);
        if (!isCurrent()) return;
        await notify(settings, { type: "channel_point_goal_reached", platform, title, message });
        flushNotifications();
      } catch {
        // Delivery is best effort. A saved balance must not enter the read failure hold.
      }
    }
  }

  const debug = (emit: EventEmitter, platform: Platform, message: string) =>
    emit({ category: "diagnostic", platform, level: "debug", message });

  async function runChannelPointsBalanceReads(): Promise<void> {
    const generation = abortGeneration;
    if (!current(generation)) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (!current(generation)) return;
    await Promise.all(
      PLATFORMS.filter((platform) => !running.has(platform)).map((platform) =>
        runPlatform(platform, settings, state, generation),
      ),
    );
  }

  async function runPlatform(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    generation: number,
  ): Promise<void> {
    const operation = new AbortController();
    running.set(platform, operation);
    const isCurrent = () => !operation.signal.aborted && current(generation);
    await withEventCollector(async (emit, events) => {
      try {
        const kept = keptBalances(state, platform, watchlistLogins(settings, platform));
        if (kept !== state.channelPointsBalances?.[platform])
          await commit(platform, isCurrent, (latest) =>
            withBalances(
              latest,
              platform,
              keptBalances(latest, platform, watchlistLogins(settings, platform)),
            ),
          );
        await readDue(platform, settings, state, kept, operation.signal, isCurrent, emit);
      } catch (error) {
        if (!operation.signal.aborted) {
          unstoredUntil.set(platform, Date.now() + REFUSED_HOLD_MS);
          debug(emit, platform, `Channel points balances not stored: ${errorMessage(error)}`);
        }
      } finally {
        running.delete(platform);
        await reportBestEffort(events);
      }
    });
  }

  async function readDue(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    kept: ChannelPointsBalances | undefined,
    signal: AbortSignal,
    isCurrent: () => boolean,
    emit: EventEmitter,
  ): Promise<void> {
    const now = Date.now();
    const accountId = readableAccount(settings, state, platform, now);
    if (
      accountId === undefined
      || unsupported.has(platform)
      || held(unstoredUntil.get(platform) ?? Number.NaN, now)
      || held(Date.parse(kept?.retryAt ?? ""), now)
    )
      return;
    const due = dueLogins(settings, state, platform, kept, now).slice(0, MAX_READS_PER_RUN);
    if (due.length === 0) return;
    const adapter = createAdapter(platform, settings, emit);
    if (!adapter.fetchChannelPointsBalance) {
      unsupported.add(platform);
      return;
    }
    const asked: AskedChannel[] = [];
    let holdMs: number | undefined;
    for (const login of due) {
      if (!isCurrent()) return;
      if (asked.length > 0 && !(await stillWanted(platform, login, accountId))) break;
      const question = { login, checkedAt: new Date().toISOString(), asked: ++moment };
      const read = await readOne(adapter, login, accountId, signal, emit);
      if (!isCurrent()) return;
      asked.push({ ...question, ...("answer" in read ? { answer: read.answer } : {}) });
      if (!("answer" in read)) {
        holdMs = read.holdMs;
        break;
      }
    }
    adapter.flushRouteDiagnostics?.(emit);
    const latestSettings = await ports.storage.loadSettings();
    const listed = watchlistLogins(latestSettings, platform);
    const retryAt = holdMs === undefined ? undefined : new Date(Date.now() + holdMs).toISOString();
    await commit(
      platform,
      isCurrent,
      (latest) => {
        if (signedInAccount(latest, platform) !== accountId || listed.length === 0)
          return undefined;
        const channels = { ...keptBalances(latest, platform, listed)?.channels };
        for (const channel of asked) {
          if (!listed.includes(channel.login)) continue;
          // The platform sent a newer balance by itself while this one was read.
          if (!isNewest(platform, channel.login, channel.asked)) continue;
          channels[channel.login] = entryAfter(channels[channel.login], channel);
        }
        return withBalances(latest, platform, {
          accountId,
          ...(retryAt ? { retryAt } : {}),
          channels,
        });
      },
      latestSettings,
    );
  }

  // Whether the next channel of a run may still be asked about: settings, the
  // sign-in and the daily pause can all change while the last read was out.
  async function stillWanted(
    platform: Platform,
    login: string,
    accountId: string,
  ): Promise<boolean> {
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    return (
      readableAccount(settings, state, platform, Date.now()) === accountId
      && watchlistLogins(settings, platform).includes(login)
    );
  }

  async function readOne(
    adapter: PlatformAdapter,
    login: string,
    accountId: string,
    signal: AbortSignal,
    emit: EventEmitter,
  ): Promise<Pick<Required<AskedChannel>, "answer"> | { holdMs: number }> {
    const { platform } = adapter;
    try {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(BALANCE_READ_TIMEOUT_MS)]);
      const read = await withAbortSignal(
        (async () => adapter.fetchChannelPointsBalance?.(login, { signal: requestSignal }))(),
        requestSignal,
      );
      if (!read) throw new Error("nothing was read");
      if (read.outcome === "refused") {
        debug(
          emit,
          platform,
          `Channel points balances were refused; asking again in ${REFUSED_HOLD_MS / 60_000} min: ${read.reason}`,
        );
        return { holdMs: REFUSED_HOLD_MS };
      }
      if (read.accountId !== undefined && read.accountId !== accountId)
        throw new Error("the balance belongs to another account");
      return { answer: read };
    } catch (error) {
      if (!signal.aborted)
        debug(
          emit,
          platform,
          `Channel points balance read for ${login} failed: ${errorMessage(error)}`,
        );
      return { holdMs: FAILED_HOLD_MS };
    }
  }

  // Made when something is asked that may answer with a balance, or when a live
  // event brings one.
  function channelPointsBalanceReceiver(
    platform: Platform,
  ): (seen: ChannelPointsBalanceSeen) => void {
    const asked = ++moment;
    return (seen) => storeSeenBalance(platform, seen, asked);
  }

  // Stores a balance the platform sent by itself, for a Watchlist channel of the
  // account signed in. Returns at once, so no claim or event waits on it.
  function storeSeenBalance(
    platform: Platform,
    seen: ChannelPointsBalanceSeen,
    asked: number,
  ): void {
    const generation = abortGeneration;
    if (!current(generation)) return;
    trackBackgroundWork(
      withEventCollector(async (emit, events) => {
        try {
          const settings = await ports.storage.loadSettings();
          const logins = watchlistLogins(settings, platform);
          await commit(
            platform,
            () => current(generation),
            (latest) =>
              withSeenBalance(latest, platform, logins, seen, Date.now(), (login) =>
                isNewest(platform, login, asked),
              ),
            settings,
          );
        } catch (error) {
          debug(
            emit,
            platform,
            `Channel points balance could not be stored: ${errorMessage(error)}`,
          );
        }
        await reportBestEffort(events);
      }),
    );
  }

  return {
    abortChannelPointsBalanceReads,
    channelPointsBalanceReceiver,
    ensureChannelPointsBalanceJob,
    runChannelPointsBalanceReads,
  };
}

function withSeenBalance(
  state: SchedulerState,
  platform: Platform,
  logins: readonly string[],
  { points, login: named, channelId, accountId }: ChannelPointsBalanceSeen,
  now: number,
  isNewest: (login: string) => boolean,
): SchedulerState | undefined {
  if (signedInAccount(state, platform) !== accountId) return undefined;
  const kept = keptBalances(state, platform, logins);
  const login =
    named
    ?? (channelId
      ? Object.keys(kept?.channels ?? {}).find(
          (key) => kept?.channels[key]?.channelId === channelId,
        )
      : undefined);
  if (!login || !logins.includes(login) || !isNewest(login)) return undefined;
  const previous = kept?.channels[login];
  if (previous?.points === points && !olderThan(previous.fetchedAt, SEEN_RESTAMP_MS, now))
    return undefined;
  const checkedAt = new Date(now).toISOString();
  return withBalances(state, platform, {
    ...kept,
    accountId,
    channels: {
      ...kept?.channels,
      [login]: entryAfter(previous, {
        checkedAt,
        answer: { outcome: "balance", points, ...(channelId ? { channelId } : {}) },
      }),
    },
  });
}
