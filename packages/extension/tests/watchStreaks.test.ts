import { describe, expect, it } from "vitest";
import type { WatchStreakEntry, WatchStreakList, WatchStreakState } from "@lurkloot/shared/models";
import type { WatchStreakChoice } from "@lurkloot/shared/watchStreaks";
import { localDayKey } from "@lurkloot/shared/watchStreakHistory";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import {
  awaitsConfirmation,
  dueWatchStreaks,
  normalizeWatchStreakState,
  pruneWatchStreaks,
  recordWatchEvent,
  recordWatchStreakCredit,
  settleWatchStreaks,
  WATCH_STREAK_CONFIRM_MS,
  WATCH_STREAK_MAX_ROUNDS,
  WATCH_STREAK_REST_MS,
  WATCH_STREAK_RETRY_RESET_MS,
  WATCH_STREAK_ROUND_EVENTS,
} from "@lurkloot/core/watchStreaks";

const START = Date.parse("2026-12-12T12:00:00Z");
const MIN = 60_000;
const ME = "42";
const EMPTY: WatchStreakState = { attempts: [] };

const choice: WatchStreakChoice = {
  watchStreakDefault: "all",
  watchStreakChannels: [],
  watchStreakIgnoredChannels: [],
  watchlistChannels: ["new"],
};
const live = (login: string, overrides: Partial<WatchStreakEntry> = {}): WatchStreakEntry => ({
  channelId: `${login}-id`,
  login,
  count: 5,
  countedAt: "2026-12-01T00:00:00Z",
  due: true,
  stream: { broadcastId: "b1" },
  ...overrides,
});
const list = (...entries: WatchStreakEntry[]): WatchStreakList => ({
  accountId: ME,
  checkedAt: new Date(START).toISOString(),
  fetchedAt: new Date(START).toISOString(),
  entries,
});
const due = (state: WatchStreakState, now: number, ...entries: WatchStreakEntry[]) =>
  dueWatchStreaks(list(...entries), choice, state.attempts, now).map(({ login }) => login);

// Sends once a minute for as long as the channel is due.
function watch(
  state: WatchStreakState,
  entry: WatchStreakEntry,
  from: number,
  minutes: number,
): { state: WatchStreakState; sent: number } {
  let sent = 0;
  let next = state;
  for (let now = from; now < from + minutes * MIN; now += MIN) {
    next = settleWatchStreaks(next, list(entry), now).state;
    if (due(next, now, entry).length === 0) continue;
    next = recordWatchEvent(next, entry, ME, now);
    sent += 1;
  }
  return { state: next, sent };
}

describe("due watch streaks", () => {
  it("takes kept channels that are live and still need this stream", () => {
    expect(
      due(
        EMPTY,
        START,
        live("a"),
        live("done", { due: false }),
        live("offline", { stream: undefined }),
      ),
    ).toEqual(["a"]);
    expect(
      dueWatchStreaks(
        list(live("a"), live("b")),
        { ...choice, watchStreakIgnoredChannels: ["a"] },
        [],
        START,
      ).map(({ login }) => login),
    ).toEqual(["b"]);
  });

  it("starts a streak from nothing only on a Watchlist channel, after the existing ones", () => {
    expect(
      due(
        EMPTY,
        START,
        live("new", { count: 0 }),
        live("stranger", { count: 0 }),
        live("small", { count: 1 }),
        live("big", { count: 70 }),
      ),
    ).toEqual(["big", "small", "new"]);
  });

  it("finishes a round before a bigger streak that goes live", () => {
    const state = recordWatchEvent(EMPTY, live("small", { count: 1 }), ME, START);
    expect(
      due(state, START + MIN, live("big", { count: 70 }), live("small", { count: 1 })),
    ).toEqual(["small", "big"]);
  });
});

describe("watch streak attempts", () => {
  it("rests after a round and ends as not confirmed after the last one", () => {
    const entry = live("a");
    const first = watch(EMPTY, entry, START, 20);
    expect(first.sent).toBe(WATCH_STREAK_ROUND_EVENTS);
    expect(first.state.attempts[0]).toMatchObject({ outcome: "pending", sent: 15 });
    expect(due(first.state, START + 14 * MIN + WATCH_STREAK_REST_MS - 1, entry)).toEqual([]);
    expect(due(first.state, START + 14 * MIN + WATCH_STREAK_REST_MS, entry)).toEqual(["a"]);

    // Twelve hours of the same stream end in the cap, not in a retry for ever.
    const all = watch(EMPTY, entry, START, 12 * 60);
    expect(all.sent).toBe(WATCH_STREAK_ROUND_EVENTS * WATCH_STREAK_MAX_ROUNDS);
    expect(all.state.attempts).toEqual([expect.objectContaining({ outcome: "not_confirmed" })]);
  });

  it("gives a new broadcast, a newer count and the next day a fresh set of tries", () => {
    const entry = live("a");
    const { state } = watch(EMPTY, entry, START, 12 * 60);
    const later = START + 13 * 60 * MIN;
    expect(due(state, later, entry)).toEqual([]);
    expect(due(state, later, live("a", { stream: { broadcastId: "b2" } }))).toEqual(["a"]);
    expect(due(state, later, live("a", { countedAt: "2026-12-12T20:00:00Z" }))).toEqual(["a"]);
    expect(due(state, START + WATCH_STREAK_RETRY_RESET_MS, entry)).toEqual(["a"]);
  });

  it("keeps the same tries when a stream drops out of the list and returns", () => {
    const entry = live("a");
    const { state } = watch(EMPTY, entry, START, 5);
    const gone = settleWatchStreaks(state, list(live("a", { stream: undefined })), START + 6 * MIN);
    expect(gone.ended).toEqual([]);
    expect(settleWatchStreaks(gone.state, list(), START + 7 * MIN).state).toBe(gone.state);
    const again = recordWatchEvent(gone.state, entry, ME, START + 8 * MIN);
    expect(again.attempts).toEqual([expect.objectContaining({ sent: 6 })]);
  });

  it("is credited when the count or its stamp moves on", () => {
    for (const counted of [
      live("a", { count: 6, due: false }),
      // A first stream: the count stays 1 in no case, but the stamp moves.
      live("a", { countedAt: new Date(START + 3 * MIN).toISOString(), due: false }),
    ]) {
      const { state } = watch(EMPTY, live("a"), START, 4);
      const settled = settleWatchStreaks(state, list(counted), START + 5 * MIN);
      expect(settled.ended).toEqual([expect.objectContaining({ outcome: "credited" })]);
      expect(settled.state.history?.a?.[localDayKey(START)]).toBe("credited");
      // Ended once.
      expect(settleWatchStreaks(settled.state, list(counted), START + 6 * MIN).ended).toEqual([]);
    }
  });

  it("is credited on a first stream, which the platform lists without a stamp before", () => {
    const entry = live("new", { count: 0, countedAt: undefined });
    const state = recordWatchEvent(EMPTY, entry, ME, START);
    const counted = { ...entry, count: 1, countedAt: new Date(START + MIN).toISOString() };
    expect(settleWatchStreaks(state, list(counted), START + 2 * MIN).ended).toHaveLength(1);
  });

  it("does not take credit for a count that came long after its last event", () => {
    const { state } = watch(EMPTY, live("a"), START, 4);
    const later = START + 3 * 60 * MIN;
    const counted = live("a", { count: 6, countedAt: new Date(later - MIN).toISOString() });
    const settled = settleWatchStreaks(state, list(counted), later);
    expect(settled.ended).toEqual([]);
    expect(settled.state.attempts).toEqual([]);
  });

  it("turns a late count into credit after it was given up", () => {
    const { state } = watch(EMPTY, live("a"), START, 12 * 60);
    const last = Date.parse(state.attempts[0]!.lastSentAt!);
    const counted = live("a", { count: 6, countedAt: new Date(last + MIN).toISOString() });
    const settled = settleWatchStreaks(state, list(counted), last + 20 * MIN);
    expect(settled.ended).toEqual([expect.objectContaining({ outcome: "credited" })]);
    expect(settled.state.history?.a?.[localDayKey(START)]).toBe("credited");
  });

  it("leaves another account's attempts alone", () => {
    const state = recordWatchEvent(EMPTY, live("a"), "7", START);
    expect(settleWatchStreaks(state, list(live("a", { count: 6 })), START + MIN).ended).toEqual([]);
    expect(recordWatchEvent(state, live("a"), ME, START + MIN).attempts).toHaveLength(2);
  });

  it("asks for a quick read once enough events went out, until the round or the wait ends", () => {
    const waits = (minutes: number, at: number) =>
      awaitsConfirmation(watch(EMPTY, live("a"), START, minutes).state.attempts, ME, 4, at);
    expect(waits(3, START + 3 * MIN)).toBe(false);
    expect(waits(4, START + 4 * MIN)).toBe(true);
    expect(waits(4, START + 3 * MIN + WATCH_STREAK_CONFIRM_MS)).toBe(false);
    expect(waits(15, START + 15 * MIN)).toBe(false);
  });
});

describe("watch streak payouts", () => {
  const state = watch(EMPTY, live("a"), START, 4).state;
  const payout = { accountId: ME, channelId: "a-id", at: START + 4 * MIN };

  it("ends the account's attempt on that channel", () => {
    const recorded = recordWatchStreakCredit(state, payout)!;
    expect(recorded.attempt).toMatchObject({ username: "a", outcome: "credited" });
    expect(due(recorded.state, START + 5 * MIN, live("a"))).toEqual([]);
    expect(recordWatchStreakCredit(recorded.state, payout)).toBeUndefined();
  });

  it.each([
    ["another account", { accountId: "7" }],
    ["another channel", { channelId: "b-id" }],
    ["a payout from before the attempt", { at: START - 6 * MIN }],
    ["a payout long after its last event", { at: START + 60 * MIN }],
  ])("ignores %s", (_name, overrides) => {
    expect(recordWatchStreakCredit(state, { ...payout, ...overrides })).toBeUndefined();
  });
});

describe("watch streak storage", () => {
  it("drops old attempts and keeps their day", () => {
    const { state } = watch(EMPTY, live("a"), START, 12 * 60);
    const pruned = pruneWatchStreaks(state, START + 9 * 24 * 60 * MIN);
    expect(pruned.attempts).toEqual([]);
    expect(pruned.history?.a).toEqual({ [localDayKey(START)]: "missed" });
  });

  it("restores valid attempts and drops malformed ones", () => {
    const { state } = watch(EMPTY, live("a"), START, 4);
    const stored = JSON.parse(JSON.stringify(state)) as WatchStreakState;
    expect(normalizeWatchStreakState(stored)).toEqual(stored);
    expect(
      normalizeWatchStreakState({
        attempts: [null, { ...stored.attempts[0], channelId: "no spaces" }, { sent: 1 }],
      }),
    ).toEqual({ attempts: [] });
  });

  it("keeps only the outcome of attempts stored before events were counted", () => {
    const at = new Date(START).toISOString();
    const old = {
      accountId: ME,
      channelId: "a-id",
      broadcastId: "b1",
      username: "a",
      watchedMs: 900_000,
      startedAt: at,
      updatedAt: at,
    };
    expect(
      normalizeWatchStreakState({
        observerAvailable: true,
        attempts: [
          { ...old, outcome: "credited" },
          { ...old, username: "b", outcome: "playback_failed" },
          { ...old, username: "c", outcome: "pending" },
        ],
      }),
    ).toEqual({
      attempts: [],
      history: {
        a: { [localDayKey(START)]: "credited" },
        b: { [localDayKey(START)]: "missed" },
      },
    });
  });

  it("keeps the account id only on healthy auth", () => {
    const restored = mergeSchedulerState({
      authHealth: {
        twitch: { status: "healthy", accountId: "123" },
        kick: { status: "missing_credentials", accountId: "9" },
      },
    } as never);
    expect(restored.authHealth.twitch.accountId).toBe("123");
    expect(restored.authHealth.kick.accountId).toBeUndefined();
  });
});
