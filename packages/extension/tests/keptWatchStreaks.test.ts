import { describe, expect, it } from "vitest";
import type {
  WatchStreakAttempt,
  WatchStreakDefault,
  WatchStreakEntry,
  WatchStreakList,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS, mergeSettings } from "@lurkloot/shared/settings";
import {
  keepsAnyWatchStreak,
  keepsWatchStreak,
  setWatchStreakKept,
  type WatchStreakChoice,
  type WatchStreakRow,
  watchStreakChoiceFor,
  watchStreakRows,
  watchStreaksOff,
  viewWatchStreakRows,
} from "@lurkloot/shared/watchStreaks";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const choice = (overrides: Partial<WatchStreakChoice> = {}): WatchStreakChoice => ({
  watchStreakDefault: "picked",
  watchStreakChannels: [],
  watchStreakIgnoredChannels: [],
  watchlistChannels: ["listed"],
  ...overrides,
});

describe("which watch streaks are kept", () => {
  it.each<[WatchStreakDefault, boolean, boolean]>([
    ["picked", false, false],
    ["watchlist", true, false],
    ["all", true, true],
  ])("decides untouched channels by the default: %s", (watchStreakDefault, listed, other) => {
    const settings = choice({ watchStreakDefault });
    expect(keepsWatchStreak(settings, "Listed")).toBe(listed);
    expect(keepsWatchStreak(settings, "other")).toBe(other);
  });

  it.each<WatchStreakDefault>(["picked", "watchlist", "all"])(
    "keeps a click whatever the default becomes: %s",
    (watchStreakDefault) => {
      const on = { ...choice(), ...setWatchStreakKept(choice(), "Other", true) };
      expect(keepsWatchStreak({ ...on, watchStreakDefault }, "other")).toBe(true);
      const off = { ...on, ...setWatchStreakKept(on, "other", false) };
      expect(keepsWatchStreak({ ...off, watchStreakDefault }, "other")).toBe(false);
      expect(off.watchStreakChannels).toEqual([]);
      expect(off.watchStreakIgnoredChannels).toEqual(["other"]);
    },
  );

  it.each<WatchStreakDefault>(["picked", "watchlist", "all"])(
    "never keeps a blocked channel's streak: %s",
    (watchStreakDefault) => {
      const blocked = choice({
        watchStreakDefault,
        watchStreakChannels: ["listed"],
        excludedChannels: ["listed"],
      });
      expect(keepsWatchStreak(blocked, "Listed")).toBe(false);
      expect(keepsAnyWatchStreak({ ...blocked, watchStreakDefault: "picked" })).toBe(false);
    },
  );

  it("passes the platform's blocked channels to the choice", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedChannels: ["Spoiler"], watchStreakDefault: "all" } },
    } as never);
    const twitch = watchStreakChoiceFor(settings, "twitch")!;
    expect(keepsWatchStreak(twitch, "spoiler")).toBe(false);
    expect(keepsWatchStreak(twitch, "friend")).toBe(true);
  });

  it("knows when no channel can be kept", () => {
    expect(keepsAnyWatchStreak(undefined)).toBe(false);
    expect(keepsAnyWatchStreak(choice())).toBe(false);
    expect(keepsAnyWatchStreak(choice({ watchStreakDefault: "all", watchlistChannels: [] }))).toBe(
      true,
    );
    expect(
      keepsAnyWatchStreak(
        choice({ watchStreakDefault: "watchlist", watchStreakIgnoredChannels: ["listed"] }),
      ),
    ).toBe(false);
  });

  it("is a choice only where the platform's settings have one", () => {
    expect(watchStreakChoiceFor(DEFAULT_SETTINGS, "twitch")?.watchStreakDefault).toBe("picked");
    expect(watchStreakChoiceFor(DEFAULT_SETTINGS, "kick")).toBeUndefined();
  });

  it("never holds a channel on and off at once", () => {
    const { twitch } = mergeSettings({
      platform: {
        twitch: {
          watchStreakDefault: "sometimes" as never,
          watchStreakChannels: ["Alpha", "beta"],
          watchStreakIgnoredChannels: ["BETA"],
        },
      },
    } as never).platform;
    expect(twitch.watchStreakDefault).toBe("picked");
    expect(twitch.watchStreakChannels).toEqual(["alpha"]);
    expect(twitch.watchStreakIgnoredChannels).toEqual(["beta"]);
  });
});

describe("the rows of the Streaks tab", () => {
  const entry = (login: string, overrides: Partial<WatchStreakEntry> = {}): WatchStreakEntry => ({
    channelId: `${login}-id`,
    login,
    count: 4,
    due: true,
    ...overrides,
  });
  const live = (login: string, overrides: Partial<WatchStreakEntry> = {}) =>
    entry(login, { stream: { broadcastId: "b1" }, ...overrides });
  const list = (
    entries: WatchStreakEntry[],
    overrides: Partial<WatchStreakList> = {},
  ): WatchStreakList => ({
    accountId: "42",
    checkedAt: ago(1),
    fetchedAt: ago(1),
    entries,
    ...overrides,
  });
  const attempt = (
    login: string,
    overrides: Partial<WatchStreakAttempt> = {},
  ): WatchStreakAttempt => ({
    accountId: "42",
    channelId: `${login}-id`,
    broadcastId: "b1",
    username: login,
    outcome: "pending",
    startCount: 4,
    sent: 2,
    lastSentAt: ago(1),
    startedAt: ago(2),
    updatedAt: ago(1),
    ...overrides,
  });
  const statuses = (
    entries: WatchStreakEntry[],
    attempts: WatchStreakAttempt[] = [],
    settings = choice({ watchStreakDefault: "all", watchlistChannels: [] }),
  ) =>
    watchStreakRows(list(entries), attempts, settings, NOW)?.map(({ login, status }) => [
      login,
      status,
    ]);

  it("adds the Watchlist channels without a streak", () => {
    expect(watchStreakRows(list([entry("dano")]), [], choice(), NOW)).toEqual([
      { login: "dano", count: 4, kept: false, blocked: false, status: "offline" },
      { login: "listed", count: 0, kept: false, blocked: false, status: "offline" },
    ]);
  });

  it("carries when the platform last counted the channel", () => {
    const counted = ago(60 * 24);
    const [row] = watchStreakRows(
      list([entry("dano", { countedAt: counted })]),
      [],
      choice(),
      NOW,
    )!;
    expect(row).toMatchObject({ login: "dano", countedAt: counted });
  });

  it("marks a blocked channel's row, and never as being kept", () => {
    const blocked = choice({ watchStreakDefault: "all", excludedChannels: ["due"] });
    const [row] = watchStreakRows(list([live("due")]), [attempt("due")], blocked, NOW)!;
    expect(row).toMatchObject({ login: "due", kept: false, blocked: true });
    expect(row!.status).not.toBe("keeping");
  });

  it("drops a new channel once it leaves the Watchlist", () => {
    const rows = [live("new", { count: 0 })];
    expect(statuses(rows, [], choice({ watchlistChannels: ["new"] }))).toEqual([["new", "due"]]);
    expect(statuses(rows)).toEqual([]);
  });

  it("orders keeping, due, then the rest by count", () => {
    expect(
      statuses(
        [
          entry("small", { count: 1, due: false }),
          live("due", { count: 2 }),
          entry("big", { count: 70 }),
          live("kept", { count: 1 }),
        ],
        [attempt("kept")],
      ),
    ).toEqual([
      ["kept", "keeping"],
      ["due", "due"],
      ["big", "offline"],
      ["small", "counted"],
    ]);
  });

  it("does not move a row on a click", () => {
    const entries = [live("a", { count: 1 }), live("b", { count: 9 }), entry("c", { count: 30 })];
    const order = (settings: WatchStreakChoice) =>
      watchStreakRows(list(entries), [attempt("a")], settings, NOW)!.map(({ login }) => login);
    const on = choice({ watchStreakChannels: ["a", "c"], watchlistChannels: [] });
    const off = { ...on, ...setWatchStreakKept(on, "a", false) };
    expect(order(on)).toEqual(["a", "b", "c"]);
    expect(order(off)).toEqual(order(on));
    expect(watchStreakRows(list(entries), [attempt("a")], off, NOW)![0]!.status).toBe("due");
  });

  it("shows counted for a streak of 1, which pays nothing", () => {
    expect(statuses([live("one", { count: 1, due: false })])).toEqual([["one", "counted"]]);
  });

  it("shows not confirmed for this broadcast only", () => {
    const failed = attempt("a", { outcome: "not_confirmed", sent: 45 });
    expect(statuses([live("a")], [failed])).toEqual([["a", "not_confirmed"]]);
    expect(statuses([live("a", { stream: { broadcastId: "b2" } })], [failed])).toEqual([
      ["a", "due"],
    ]);
  });

  it("stops saying it is kept once no event has gone out for a while", () => {
    expect(statuses([live("a")], [attempt("a", { lastSentAt: ago(5) })])).toEqual([["a", "due"]]);
  });

  it("has no rows while the list is missing or older than 15 minutes", () => {
    expect(watchStreakRows(undefined, [], choice(), NOW)).toBeUndefined();
    expect(watchStreakRows(list([], { fetchedAt: undefined }), [], choice(), NOW)).toBeUndefined();
    expect(watchStreakRows(list([], { fetchedAt: ago(15) }), [], choice(), NOW)).toBeUndefined();
    expect(watchStreakRows(list([], { fetchedAt: ago(14) }), [], choice(), NOW)).toHaveLength(1);
  });
});

describe("the Streaks tab's view of its rows", () => {
  // Built the way the popup builds them: the live due channel first, then the
  // rest by count, equal counts in the list's order.
  const entry = (
    login: string,
    count: number,
    followed?: boolean,
    live = false,
  ): WatchStreakEntry => ({
    channelId: `${login}-id`,
    login,
    count,
    due: live,
    ...(followed !== undefined ? { followed } : {}),
    ...(live ? { stream: { broadcastId: `${login}-b` } } : {}),
  });
  const rows = watchStreakRows(
    {
      accountId: "42",
      checkedAt: ago(1),
      fetchedAt: ago(1),
      entries: [
        entry("due", 2, true, true),
        entry("big", 70, false),
        entry("mid", 9),
        entry("top", 70, true),
      ],
    },
    [],
    choice({ watchlistChannels: [] }),
    NOW,
  )!;
  const logins = (shown: WatchStreakRow[]) => shown.map(({ login }) => login);

  it("keeps the rows' order and every channel by default", () => {
    expect(logins(rows)).toEqual(["due", "big", "top", "mid"]);
    expect(logins(viewWatchStreakRows(rows, {}))).toEqual(["due", "big", "top", "mid"]);
    expect(logins(viewWatchStreakRows(rows, { sort: "due", followedOnly: false }))).toEqual([
      "due",
      "big",
      "top",
      "mid",
    ]);
  });

  it("shows only channels known to be followed", () => {
    expect(logins(viewWatchStreakRows(rows, { followedOnly: true }))).toEqual(["due", "top"]);
  });

  it("orders by the highest streak, equal counts in the rows' order", () => {
    expect(logins(viewWatchStreakRows(rows, { sort: "count" }))).toEqual([
      "big",
      "top",
      "mid",
      "due",
    ]);
    expect(logins(viewWatchStreakRows(rows, { sort: "count", followedOnly: true }))).toEqual([
      "top",
      "due",
    ]);
  });

  it("never changes the rows it is given", () => {
    const before = structuredClone(rows);
    viewWatchStreakRows(rows, { sort: "count", followedOnly: true });
    expect(rows).toEqual(before);
  });

  it("carries the follow from the list to the row, and leaves it out while unknown", () => {
    const list: WatchStreakList = {
      accountId: "42",
      checkedAt: ago(1),
      fetchedAt: ago(1),
      entries: [
        { channelId: "a-id", login: "a", count: 3, due: false, followed: true },
        { channelId: "b-id", login: "b", count: 2, due: false, followed: false },
        { channelId: "c-id", login: "c", count: 1, due: false },
      ],
    };
    const shown = watchStreakRows(list, [], choice({ watchlistChannels: [] }), NOW)!;
    expect(shown.map(({ login, followed }) => [login, followed])).toEqual([
      ["a", true],
      ["b", false],
      ["c", undefined],
    ]);
    expect(shown[2]).not.toHaveProperty("followed");
  });
});

describe("a channel with watch streaks switched off", () => {
  const credited = (...days: string[]) =>
    Object.fromEntries(days.map((day) => [day, "credited" as const]));
  // Local noon on 14 December 2026.
  const now = new Date(2026, 11, 14, 12).getTime();

  it("is one when days were credited but the platform never counted it", () => {
    expect(watchStreaksOff({ count: 0 }, credited("2026-12-10", "2026-12-11"), now)).toBe(true);
  });

  it("waits for a second credited day", () => {
    expect(watchStreaksOff({ count: 0 }, credited("2026-12-11"), now)).toBe(false);
    expect(watchStreaksOff({ count: 0 }, undefined, now)).toBe(false);
  });

  it("counts only credited days, not missed ones", () => {
    expect(
      watchStreaksOff({ count: 0 }, { "2026-12-10": "missed", "2026-12-11": "credited" }, now),
    ).toBe(false);
  });

  it("is never one while the platform counts a streak", () => {
    expect(watchStreaksOff({ count: 3 }, credited("2026-12-10", "2026-12-11"), now)).toBe(false);
  });

  it("is not a streak that ended: only days after the platform's last count", () => {
    // Twitch counted it on the 11th and the count has since gone back to 0.
    const countedAt = new Date(2026, 11, 11, 20).toISOString();
    const days = credited("2026-12-09", "2026-12-10", "2026-12-11");
    expect(watchStreaksOff({ count: 0, countedAt }, days, now)).toBe(false);
    expect(
      watchStreaksOff({ count: 0, countedAt }, { ...days, ...credited("2026-12-12") }, now),
    ).toBe(false);
    expect(
      watchStreaksOff(
        { count: 0, countedAt },
        { ...days, ...credited("2026-12-12", "2026-12-13") },
        now,
      ),
    ).toBe(true);
  });

  it("is not a streak that ended and left the list: only days after the last missed one", () => {
    // Twitch dropped the broken streak, so the row has no count and no
    // countedAt. The days before the miss belonged to the old streak.
    const days = {
      ...credited("2026-12-08", "2026-12-09", "2026-12-10"),
      "2026-12-11": "missed" as const,
    };
    expect(watchStreaksOff({ count: 0 }, days, now)).toBe(false);
    expect(watchStreaksOff({ count: 0 }, { ...days, ...credited("2026-12-12") }, now)).toBe(false);
    expect(
      watchStreaksOff({ count: 0 }, { ...days, ...credited("2026-12-12", "2026-12-13") }, now),
    ).toBe(true);
  });

  it("is not one when the newest credited day is old", () => {
    // A streak can break unseen after its last credit, while Lurkloot was not
    // running, and Twitch can drop it: old credits prove nothing.
    const days = credited("2026-11-20", "2026-11-21", "2026-12-06");
    expect(watchStreaksOff({ count: 0 }, days, now)).toBe(false);
    expect(watchStreaksOff({ count: 0 }, { ...days, ...credited("2026-12-07") }, now)).toBe(true);
  });
});
