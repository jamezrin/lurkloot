import type {
  Platform,
  SchedulerState,
  WatchStreakAttempt,
  WatchStreakDayOutcome,
  WatchStreakEntry,
  WatchStreakList,
  WatchStreakOutcome,
  WatchStreakState,
} from "@lurkloot/shared/models";
import { keepsWatchStreak, type WatchStreakChoice } from "@lurkloot/shared/watchStreaks";
import { isRecord } from "@lurkloot/shared/records";
import {
  isWatchStreakDayKey,
  localDayKey,
  pruneWatchStreakHistory,
  strongerDayOutcome,
  WATCH_STREAK_HISTORY_MAX_CHANNELS,
  type WatchStreakHistory,
} from "@lurkloot/shared/watchStreakHistory";

// The rules for keeping watch streaks (#1272): which channels need one, what a
// watch event adds to an attempt, and when an attempt ends. Pure and
// platform-free. background/watchStreakLane.ts reads the list, sends the events
// and stores what these return.
//
// One attempt is stored per account and channel: the latest. It stays in place
// when its stream ends or its flame goes off, and simply stops being due. So a
// list that loses a live channel for one read never hands it fresh tries.

// Watch events in one round. Streaks counted after 3 to 5 in live tests.
export const WATCH_STREAK_ROUND_EVENTS = 15;
export const WATCH_STREAK_REST_MS = 30 * 60_000;
export const WATCH_STREAK_MAX_ROUNDS = 3;
// A stream gets a new set of tries this long after the first one. A stream can
// run for days, and the platform may count each day.
export const WATCH_STREAK_RETRY_RESET_MS = 24 * 60 * 60_000;
// How long after its last event an attempt can still be confirmed, and how long
// the last round waits before it ends as not confirmed. Longer than the gap
// between two reads of the list.
export const WATCH_STREAK_CONFIRM_MS = 10 * 60_000;

const WATCH_STREAK_MAX_EVENTS = WATCH_STREAK_ROUND_EVENTS * WATCH_STREAK_MAX_ROUNDS;
const WATCH_STREAK_RETENTION_MS = 7 * 24 * 60 * 60_000;
const WATCH_STREAK_MAX_ATTEMPTS = 200;
// Clocks differ, so a payout stamped a little before the attempt is its own.
const WATCH_STREAK_CLOCK_SKEW_MS = 5 * 60_000;

const OUTCOMES: ReadonlySet<unknown> = new Set<WatchStreakOutcome>([
  "pending",
  "credited",
  "not_confirmed",
]);
const PLATFORM_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function watchStreakStateFor(state: SchedulerState, platform: Platform): WatchStreakState {
  return state.watchStreaks?.[platform] ?? { attempts: [] };
}

function attemptFor(
  attempts: readonly WatchStreakAttempt[],
  accountId: string,
  channelId: string,
): WatchStreakAttempt | undefined {
  return attempts.find(
    (attempt) => attempt.accountId === accountId && attempt.channelId === channelId,
  );
}

function withAttempt(state: WatchStreakState, attempt: WatchStreakAttempt): WatchStreakState {
  return {
    ...state,
    attempts: [
      ...state.attempts.filter(
        (other) => other.accountId !== attempt.accountId || other.channelId !== attempt.channelId,
      ),
      attempt,
    ],
  };
}

// Whether the attempt is for what the channel needs now. A new broadcast, a
// newer stamp from the platform or a day since the first try starts a new one.
function stands(attempt: WatchStreakAttempt, entry: WatchStreakEntry, now: number): boolean {
  const age = now - Date.parse(attempt.startedAt);
  return (
    attempt.broadcastId === entry.stream?.broadcastId
    && attempt.startCountedAt === entry.countedAt
    && age >= 0
    && age < WATCH_STREAK_RETRY_RESET_MS
  );
}

// An attempt that has sent part of a round keeps its place until the round ends.
function inRound(attempt: WatchStreakAttempt): boolean {
  return attempt.outcome === "pending" && attempt.sent % WATCH_STREAK_ROUND_EVENTS !== 0;
}

// The channels part way through a round whose last event is this recent.
export function streaksInRound(
  attempts: readonly WatchStreakAttempt[],
  accountId: string,
  ms: number,
  now: number,
): string[] {
  return attempts
    .filter(
      (attempt) =>
        attempt.accountId === accountId && inRound(attempt) && now - lastEvent(attempt) < ms,
    )
    .map(({ channelId }) => channelId);
}

function mayTry(attempt: WatchStreakAttempt, now: number): boolean {
  if (attempt.outcome !== "pending" || attempt.sent >= WATCH_STREAK_MAX_EVENTS) return false;
  return attempt.retryAt === undefined || !(Date.parse(attempt.retryAt) > now);
}

// The channels that need a watch event now, the most important first: ones
// already part way through a round, then the highest count, then channels with
// no streak yet in Watchlist order.
export function dueWatchStreaks(
  list: WatchStreakList,
  choice: WatchStreakChoice,
  attempts: readonly WatchStreakAttempt[],
  now: number,
): WatchStreakEntry[] {
  const due = list.entries.flatMap((entry) => {
    if (!entry.due || !entry.stream || !keepsWatchStreak(choice, entry.login)) return [];
    const place = choice.watchlistChannels.indexOf(entry.login);
    // Only a Watchlist channel may have a streak started from nothing.
    if (entry.count === 0 && place < 0) return [];
    const attempt = attemptFor(attempts, list.accountId, entry.channelId);
    const current = attempt && stands(attempt, entry, now) ? attempt : undefined;
    if (current && !mayTry(current, now)) return [];
    return [{ entry, place, running: current !== undefined && inRound(current) }];
  });
  return due
    .sort(
      (left, right) =>
        Number(right.running) - Number(left.running)
        || right.entry.count - left.entry.count
        || left.place - right.place,
    )
    .map(({ entry }) => entry);
}

// Counts one watch event for the channel, starting an attempt when the stored
// one is for something else. The last event of a round rests the attempt.
export function recordWatchEvent(
  state: WatchStreakState,
  entry: WatchStreakEntry,
  accountId: string,
  now: number,
): WatchStreakState {
  if (!entry.stream) return state;
  const at = new Date(now).toISOString();
  const stored = attemptFor(state.attempts, accountId, entry.channelId);
  const base: WatchStreakAttempt =
    stored && stands(stored, entry, now)
      ? stored
      : {
          accountId,
          channelId: entry.channelId,
          broadcastId: entry.stream.broadcastId,
          username: entry.login,
          outcome: "pending",
          startCount: entry.count,
          ...(entry.countedAt ? { startCountedAt: entry.countedAt } : {}),
          sent: 0,
          startedAt: at,
          updatedAt: at,
        };
  if (base.outcome !== "pending") return state;
  const { retryAt: _rested, ...running } = base;
  const sent = base.sent + 1;
  const rests = sent % WATCH_STREAK_ROUND_EVENTS === 0 && sent < WATCH_STREAK_MAX_EVENTS;
  return pruneWatchStreaks(
    withAttempt(state, {
      ...running,
      sent,
      ...(rests ? { retryAt: new Date(now + WATCH_STREAK_REST_MS).toISOString() } : {}),
      lastSentAt: at,
      updatedAt: at,
    }),
    now,
  );
}

// Whether an attempt has sent enough to be counted any minute now, so the list
// is worth reading again at once.
export function awaitsConfirmation(
  attempts: readonly WatchStreakAttempt[],
  accountId: string,
  events: number,
  now: number,
): boolean {
  return attempts.some(
    (attempt) =>
      attempt.accountId === accountId
      && inRound(attempt)
      && attempt.sent % WATCH_STREAK_ROUND_EVENTS >= events
      && now - lastEvent(attempt) < WATCH_STREAK_CONFIRM_MS,
  );
}

function lastEvent(attempt: WatchStreakAttempt): number {
  return attempt.lastSentAt ? Date.parse(attempt.lastSentAt) : Number.NaN;
}

// Whether the platform's answer shows a stream counted since the attempt began.
function wasCounted(attempt: WatchStreakAttempt, entry: WatchStreakEntry): boolean {
  if (entry.count > attempt.startCount) return true;
  if (!entry.countedAt) return false;
  return (
    attempt.startCountedAt === undefined
    || Date.parse(entry.countedAt) > Date.parse(attempt.startCountedAt)
  );
}

// Ends the attempts a list confirms and the ones out of tries, and returns those
// that just ended. A streak counted long after Lurkloot's last event is someone
// else's watch: that attempt is dropped with no outcome.
export function settleWatchStreaks(
  state: WatchStreakState,
  list: WatchStreakList,
  now: number,
): { state: WatchStreakState; ended: WatchStreakAttempt[] } {
  const entries = new Map(list.entries.map((entry) => [entry.channelId, entry]));
  const ended: WatchStreakAttempt[] = [];
  let changed = false;
  const at = new Date(now).toISOString();
  const attempts = state.attempts.flatMap((attempt) => {
    if (attempt.accountId !== list.accountId || attempt.outcome === "credited") return [attempt];
    const entry = entries.get(attempt.channelId);
    const last = lastEvent(attempt);
    if (entry && wasCounted(attempt, entry)) {
      changed = true;
      const ours =
        now - last <= WATCH_STREAK_CONFIRM_MS
        || Date.parse(entry.countedAt ?? "") <= last + WATCH_STREAK_CONFIRM_MS;
      if (!ours) return attempt.outcome === "pending" ? [] : [attempt];
      const credited = end(attempt, "credited", at);
      ended.push(credited);
      return [credited];
    }
    if (
      attempt.outcome === "pending"
      && attempt.sent >= WATCH_STREAK_MAX_EVENTS
      && now - last >= WATCH_STREAK_CONFIRM_MS
    ) {
      changed = true;
      const failed = end(attempt, "not_confirmed", at);
      ended.push(failed);
      return [failed];
    }
    return [attempt];
  });
  return { state: changed ? pruneWatchStreaks({ ...state, attempts }, now) : state, ended };
}

function end(
  attempt: WatchStreakAttempt,
  outcome: Exclude<WatchStreakOutcome, "pending">,
  at: string,
): WatchStreakAttempt {
  const { retryAt: _rested, ...rest } = attempt;
  return { ...rest, outcome, updatedAt: at, completedAt: at };
}

// Ends the channel's attempt on a payout the platform announced. The payout
// names no broadcast, so it only counts near the attempt's own events. Returns
// undefined when nothing matched.
export function recordWatchStreakCredit(
  state: WatchStreakState,
  seen: { accountId: string; channelId: string; at: number },
): { state: WatchStreakState; attempt: WatchStreakAttempt } | undefined {
  const attempt = attemptFor(state.attempts, seen.accountId, seen.channelId);
  if (!attempt || attempt.outcome === "credited" || !Number.isFinite(seen.at)) return undefined;
  if (!(seen.at >= Date.parse(attempt.startedAt) - WATCH_STREAK_CLOCK_SKEW_MS)) return undefined;
  if (!(seen.at <= lastEvent(attempt) + WATCH_STREAK_CONFIRM_MS)) return undefined;
  const credited = end(attempt, "credited", new Date(seen.at).toISOString());
  return { attempt: credited, state: pruneWatchStreaks(withAttempt(state, credited), seen.at) };
}

// Folds finished attempts into the day history, then drops the oldest, so the
// record cannot grow without bound and pruning never loses a day.
export function pruneWatchStreaks(state: WatchStreakState, now: number): WatchStreakState {
  const history = pruneWatchStreakHistory(
    foldWatchStreakHistory(state.history, state.attempts),
    now,
  );
  const attempts = state.attempts
    .filter((attempt) => now - Date.parse(attempt.updatedAt) <= WATCH_STREAK_RETENTION_MS)
    .slice(-WATCH_STREAK_MAX_ATTEMPTS);
  return { attempts, ...(history ? { history } : {}) };
}

// A finished attempt counts for the local day it started.
function foldWatchStreakHistory(
  history: WatchStreakHistory | undefined,
  attempts: readonly { username: string; outcome: string; startedAt: string }[],
): WatchStreakHistory | undefined {
  let next = history;
  for (const { username, outcome, startedAt } of attempts) {
    const started = Date.parse(startedAt);
    if (outcome === "pending" || !Number.isFinite(started)) continue;
    const day = localDayKey(started);
    const current = next?.[username]?.[day];
    const stronger = strongerDayOutcome(current, outcome === "credited" ? "credited" : "missed")!;
    if (current === stronger) continue;
    next = { ...next, [username]: { ...next?.[username], [day]: stronger } };
  }
  return next;
}

const isPlatformId = (value: unknown): value is string =>
  typeof value === "string" && PLATFORM_ID.test(value);
const isStamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function normalizeAttempt(value: unknown): WatchStreakAttempt | undefined {
  if (!isRecord(value)) return undefined;
  const { accountId, channelId, broadcastId, username, outcome, startedAt, updatedAt } = value;
  if (
    !isPlatformId(accountId)
    || !isPlatformId(channelId)
    || !isPlatformId(broadcastId)
    || typeof username !== "string"
    || !OUTCOMES.has(outcome)
    || !isCount(value.startCount)
    || !isCount(value.sent)
    || !isStamp(startedAt)
    || !isStamp(updatedAt)
  )
    return undefined;
  return {
    accountId,
    channelId,
    broadcastId,
    username: username.toLowerCase().slice(0, 64),
    outcome: outcome as WatchStreakOutcome,
    startCount: value.startCount,
    ...(isStamp(value.startCountedAt) ? { startCountedAt: value.startCountedAt } : {}),
    sent: value.sent,
    ...(isStamp(value.lastSentAt) ? { lastSentAt: value.lastSentAt } : {}),
    ...(isStamp(value.retryAt) ? { retryAt: value.retryAt } : {}),
    startedAt,
    updatedAt,
    ...(isStamp(value.completedAt) ? { completedAt: value.completedAt } : {}),
  };
}

// Attempts stored before watch events (#1272) counted watched time. Only their
// outcome still means anything, and the day history keeps that.
function legacyOutcomes(
  stored: readonly unknown[],
): { username: string; outcome: string; startedAt: string }[] {
  return stored.flatMap((value) => {
    if (!isRecord(value) || value.sent !== undefined) return [];
    const { username, outcome, startedAt } = value;
    if (typeof username !== "string" || typeof outcome !== "string" || !isStamp(startedAt))
      return [];
    return HISTORY_CHANNEL.test(username) ? [{ username, outcome, startedAt }] : [];
  });
}

// Restores stored streak state, dropping anything malformed.
export function normalizeWatchStreakState(value: unknown): WatchStreakState | undefined {
  if (!isRecord(value)) return undefined;
  const stored: unknown[] = Array.isArray(value.attempts) ? value.attempts : [];
  const history = foldWatchStreakHistory(normalizeHistory(value.history), legacyOutcomes(stored));
  return {
    attempts: stored
      .flatMap((attempt) => normalizeAttempt(attempt) ?? [])
      .slice(-WATCH_STREAK_MAX_ATTEMPTS),
    ...(history ? { history } : {}),
  };
}

const HISTORY_CHANNEL = /^[a-z0-9_-]{1,64}$/;

function normalizeHistory(value: unknown): WatchStreakHistory | undefined {
  if (!isRecord(value)) return undefined;
  const history: WatchStreakHistory = {};
  for (const [channel, days] of Object.entries(value).slice(0, WATCH_STREAK_HISTORY_MAX_CHANNELS)) {
    if (!HISTORY_CHANNEL.test(channel) || !isRecord(days)) continue;
    const kept: Record<string, WatchStreakDayOutcome> = {};
    for (const [day, outcome] of Object.entries(days)) {
      if (isWatchStreakDayKey(day) && (outcome === "credited" || outcome === "missed"))
        kept[day] = outcome;
    }
    if (Object.keys(kept).length > 0) history[channel] = kept;
  }
  return Object.keys(history).length > 0 ? history : undefined;
}
