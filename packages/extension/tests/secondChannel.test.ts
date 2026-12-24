import { describe, expect, it } from "vitest";
import {
  currentSecondChannel,
  nextSecondChannel,
  normalizeSecondChannels,
  recordSecondChannelEvent,
  SECOND_CHANNEL_MIN_EVENTS,
} from "@lurkloot/core/secondChannel";
import type {
  SchedulerState,
  SecondChannelWatch,
  WatchlistStatusPoll,
} from "@lurkloot/shared/models";
import { secondChannelWanted, secondChannelWatched } from "@lurkloot/shared/secondChannel";
import { DEFAULT_ENGINE_SETTINGS } from "@lurkloot/shared/settings";
import { DEFAULT_STATE } from "../src/core/storage";

// The rules for the Watchlist channel watched beside the farmed one (#1458).
// How it shares the credited places is tested on the lane, in
// backgroundController/secondChannel.test.ts.

const NOW = Date.parse("2026-12-24T12:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const live = (login: string): WatchlistStatusPoll["channels"][string] => ({
  checkedAt: at(1),
  fetchedAt: at(1),
  status: {
    live: true,
    displayName: login.toUpperCase(),
    channelId: `${login}-id`,
    stream: { broadcastId: `${login}-b` },
  },
});
const poll = (channels: WatchlistStatusPoll["channels"]): WatchlistStatusPoll => ({
  lastCheckedAt: at(1),
  channels,
});
const watch = (login: string, sent = 1): SecondChannelWatch => ({
  accountId: "42",
  channelId: `${login}-id`,
  login,
  sent,
  lastSentAt: at(1),
});
const list = (...watchlistChannels: string[]) => ({
  watchlistChannels,
  excludedChannels: [] as string[],
});

describe("choosing the second channel", () => {
  const status = poll({ a: live("a"), b: live("b"), c: live("c") });
  const next = (
    settings: ReturnType<typeof list>,
    current?: SecondChannelWatch,
    busy: string[] = [],
    from = status,
  ) => nextSecondChannel(from, settings, new Set(busy), current, NOW)?.login;

  it("follows the Watchlist order, not the order of the answers", () => {
    expect(next(list("c", "a", "b"))).toBe("c");
    expect(next(list("c", "a", "b"), undefined, ["c"])).toBe("a");
    expect(next({ ...list("c", "a"), excludedChannels: ["C"] })).toBe("a");
    expect(next(list())).toBeUndefined();
  });

  it("needs a fresh answer with the stream in it", () => {
    const stale = { ...live("a"), fetchedAt: at(10) };
    const bare = { ...live("b"), status: { live: true } };
    const offline = { ...live("c"), status: { live: false } };
    expect(
      next(list("a", "b", "c"), undefined, [], poll({ a: stale, b: bare, c: offline })),
    ).toBeUndefined();
  });

  it("skips a channel with channel points off, and takes an unknown one", () => {
    const from = poll({ a: { ...live("a"), pointsEnabled: false }, b: live("b") });
    expect(next(list("a", "b"), undefined, [], from)).toBe("b");
  });

  it("stays for a whole stay, then goes by the order again", () => {
    expect(next(list("a", "b"), watch("b", SECOND_CHANNEL_MIN_EVENTS - 1))).toBe("b");
    expect(next(list("a", "b"), watch("b", SECOND_CHANNEL_MIN_EVENTS))).toBe("a");
    expect(next(list("a", "b"), watch("a", 500))).toBe("a");
    // Gone, blocked or farmed itself: no stay to finish.
    expect(next(list("a"), watch("b"))).toBe("a");
    expect(next(list("a", "b"), watch("b"), ["b"])).toBe("a");
  });

  it("outlives a short break, not a long one or another account", () => {
    const stay = (minutesAgo: number) => ({ ...watch("a", 4), lastSentAt: at(minutesAgo) });
    expect(currentSecondChannel(stay(9), "42", NOW)).toEqual(stay(9));
    expect(currentSecondChannel(stay(10), "42", NOW)).toBeUndefined();
    expect(currentSecondChannel(stay(1), "43", NOW)).toBeUndefined();
    // The clock moved back.
    expect(currentSecondChannel(stay(-1), "42", NOW)).toBeUndefined();
    expect(currentSecondChannel(undefined, "42", NOW)).toBeUndefined();
  });

  it("counts the events of a stay, and starts over on another channel", () => {
    const { stream } = live("a").status!;
    const channel = { channelId: "a-id", login: "a", displayName: "A", stream: stream! };
    const first = recordSecondChannelEvent(watch("b", 9), channel, "42", NOW);
    expect(first).toEqual({ ...watch("a"), displayName: "A", lastSentAt: at(0) });
    expect(recordSecondChannelEvent(first, channel, "42", NOW).sent).toBe(2);
  });
});

describe("the stored second channel", () => {
  it("survives a reload, without anything malformed", () => {
    const stored = { twitch: watch("a", 7) };
    expect(normalizeSecondChannels(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    for (const broken of [
      undefined,
      [],
      { twitch: 5 },
      { twitch: { ...watch("a"), sent: 0 } },
      { twitch: { ...watch("a"), sent: "7" } },
      { twitch: { ...watch("a"), channelId: undefined } },
      { twitch: { ...watch("a"), lastSentAt: "soon" } },
      { elsewhere: watch("a") },
    ])
      expect(normalizeSecondChannels(broken)).toBeUndefined();
  });
});

describe("whether a second channel is being watched", () => {
  const settings = (watchlistSecondChannel: boolean) => ({
    platform: {
      ...DEFAULT_ENGINE_SETTINGS.platform,
      twitch: { ...DEFAULT_ENGINE_SETTINGS.platform.twitch, watchlistSecondChannel },
    },
  });
  const state = (patch: Partial<SchedulerState> = {}): SchedulerState => ({
    ...structuredClone(DEFAULT_STATE),
    authHealth: { twitch: { status: "healthy", accountId: "42" }, kick: { status: "healthy" } },
    sessions: {
      ...structuredClone(DEFAULT_STATE).sessions,
      twitch: { platform: "twitch", status: "watching", offlineChecks: 0 },
    },
    secondChannels: { twitch: watch("a") },
    ...patch,
  });
  const watched = (on = true, patch: Partial<SchedulerState> = {}, now = NOW) =>
    secondChannelWatched(settings(on), state(patch), "twitch", now)?.login;

  it("is off until the user asks, and never on a platform without the setting", () => {
    expect(secondChannelWanted(DEFAULT_ENGINE_SETTINGS, "twitch")).toBe(false);
    expect(secondChannelWanted(settings(true), "twitch")).toBe(true);
    expect(secondChannelWanted(settings(true), "kick")).toBe(false);
  });

  it("goes by a recent event of the signed-in account beside a running watch", () => {
    expect(watched()).toBe("a");
    expect(watched(false)).toBeUndefined();
    expect(watched(true, {}, NOW + 89_000)).toBe("a");
    expect(watched(true, {}, NOW + 90_000)).toBeUndefined();
    expect(watched(true, { sessions: DEFAULT_STATE.sessions })).toBeUndefined();
    expect(watched(true, { secondChannels: undefined })).toBeUndefined();
    for (const twitch of [
      { status: "healthy", accountId: "7" },
      { status: "missing_credentials", accountId: "42" },
    ] as const)
      expect(
        watched(true, { authHealth: { twitch, kick: { status: "healthy" } } }),
      ).toBeUndefined();
  });
});
