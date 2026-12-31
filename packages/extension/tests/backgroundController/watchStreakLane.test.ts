import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type {
  SchedulerState,
  TwitchPlatformSettings,
  WatchStreakEntry,
  WatchStreakList,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { TablessWatcherOptions, WatchStreakSource } from "@lurkloot/core/adapter";
import { WATCH_STREAK_ALARM_NAME } from "@lurkloot/core/controller";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { DEFAULT_STATE } from "../../src/core/storage";
import {
  allDiagnostics,
  channel,
  deferred,
  fakeTablessWatcher,
  farming,
  harness,
  notFarming,
} from "../helpers/backgroundController";

// The streak lane (#1272): its own job reads the platform's list of the
// account's watch streaks and sends the watch events that keep them. No tick
// waits on it, and only it writes streak state.

type Env = ReturnType<typeof harness>;
type Read = Awaited<ReturnType<WatchStreakSource["read"]>>;

const entry = (login: string, count = 4): WatchStreakEntry => ({
  channelId: `${login}-id`,
  login,
  count,
  due: false,
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function state(extra: Partial<SchedulerState> = {}): SchedulerState {
  return {
    ...structuredClone(DEFAULT_STATE),
    authHealth: { twitch: { status: "healthy", accountId: "42" }, kick: { status: "healthy" } },
    ...extra,
  };
}

function stored(list: Partial<WatchStreakList> = {}): Partial<SchedulerState> {
  return {
    watchStreakLists: {
      twitch: {
        accountId: "42",
        checkedAt: ago(6),
        fetchedAt: ago(6),
        entries: [entry("old")],
        ...list,
      },
    },
  };
}

const LIMITS = { creditedChannels: 2, confirmAfterEvents: 4 };

// The adapter's streak source with a stubbed read that nothing can be sent for.
function stubRead(
  env: Env,
  read: () => Promise<Read> = async () => ({ accountId: "42", entries: [entry("dano")] }),
) {
  const stub = vi.fn(read);
  Object.assign(env.twitch, {
    watchStreaks: {
      limits: LIMITS,
      read: stub,
      findStreams: async () => [],
      sendEvent: async () => undefined,
    } satisfies WatchStreakSource,
  });
  return stub;
}

const runJob = (env: Env) => env.controller.runJob(WATCH_STREAK_ALARM_NAME);
const logins = (env: Env) =>
  env.state.watchStreakLists?.twitch?.entries.map((streak) => streak.login);

describe("Watch streak job", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is ensured with the cadence jobs, every minute", async () => {
    const env = harness(farming(DEFAULT_SETTINGS));
    await env.controller.ensureCadenceJobs();
    expect(env.deps.createAlarm).toHaveBeenCalledWith(WATCH_STREAK_ALARM_NAME, {
      periodInMinutes: 1,
    });
  });

  it("stores the list and reads again only after five minutes", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = stubRead(env);

    await runJob(env);
    expect(env.state.watchStreakLists?.twitch).toEqual({
      accountId: "42",
      checkedAt: "2026-12-12T12:00:00.000Z",
      fetchedAt: "2026-12-12T12:00:00.000Z",
      entries: [entry("dano")],
    });

    vi.setSystemTime(Date.now() + 4 * 60_000);
    await runJob(env);
    expect(read).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 60_000);
    await runJob(env);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reaches the popup's snapshot, also after the stored state is loaded again", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    stubRead(env);
    await runJob(env);

    const snapshot = (await env.controller.handleMessage({
      type: "getSnapshot",
    })) as RuntimeSnapshot;
    expect(snapshot.state.watchStreakLists?.twitch?.entries).toEqual([entry("dano")]);
    // Both hosts load stored state through mergeSchedulerState.
    const reloaded = mergeSchedulerState(JSON.parse(JSON.stringify(env.state)));
    expect(reloaded.watchStreakLists).toEqual(snapshot.state.watchStreakLists);
  });

  it("reads again after a clock rollback", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(stored({ checkedAt: new Date(Date.now() + 3_600_000).toISOString() })),
    });
    const read = stubRead(env);
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps the last good entries when a read fails", async () => {
    const before = state(stored());
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: structuredClone(before) });
    const read = stubRead(env, async () => {
      throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
    });

    await runJob(env);

    const previous = before.watchStreakLists!.twitch!;
    const list = env.state.watchStreakLists!.twitch!;
    expect(list.entries).toEqual(previous.entries);
    expect(list.fetchedAt).toBe(previous.fetchedAt);
    expect(Date.parse(list.checkedAt)).toBeGreaterThan(Date.parse(previous.checkedAt));
    // Never an auth status, a platform error or a backoff.
    expect(env.state.authHealth).toEqual(before.authHealth);
    expect(env.state.sessions).toEqual(before.sessions);
    expect(
      allDiagnostics(env).filter(({ message }) => message.includes("Watch streak read failed")),
    ).toEqual([expect.objectContaining({ level: "debug", platform: "twitch" })]);
    // A failure waits for the interval like any other read.
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });

  it("does not read while Twitch is off or signed out", async () => {
    const off = harness(notFarming(DEFAULT_SETTINGS), { initialState: state() });
    const signedOut = harness(farming(DEFAULT_SETTINGS), {
      initialState: state({
        ...stored(),
        authHealth: { twitch: { status: "missing_credentials" }, kick: { status: "healthy" } },
      }),
    });
    for (const env of [off, signedOut]) {
      const read = stubRead(env);
      await runJob(env);
      expect(read).not.toHaveBeenCalled();
    }
    expect(logins(signedOut)).toEqual(["old"]);
  });

  // Kick's probe reports an account id too, but Kick keeps no watch streaks.
  it("starts no streak read for a healthy Kick account with an id", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state({
        authHealth: {
          twitch: { status: "healthy", accountId: "42" },
          kick: { status: "healthy", accountId: "7", login: "NightOwl" },
        },
      }),
    });
    const read = stubRead(env);

    await runJob(env);

    expect(read).toHaveBeenCalledOnce();
    expect(env.state.watchStreakLists?.kick).toBeUndefined();
  });

  it("drops a list that belongs to another account", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(stored({ accountId: "7", checkedAt: ago(1) })),
    });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    const run = runJob(env);
    // A new account is read at once, and the old list is gone meanwhile.
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    expect(env.state.watchStreakLists?.twitch).toBeUndefined();
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;
    expect(logins(env)).toEqual(["dano"]);
  });

  it("discards an answer for an account other than the signed-in one", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state(stored()) });
    stubRead(env, async () => ({ accountId: "7", entries: [entry("theirs")] }));

    await runJob(env);

    expect(logins(env)).toEqual(["old"]);
    expect(env.state.watchStreakLists?.twitch?.accountId).toBe("42");
  });

  it("commits nothing when the account changes while it reads", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    env.state.authHealth.twitch = { status: "healthy", accountId: "7" };
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;

    expect(env.state.watchStreakLists?.twitch).toBeUndefined();
  });

  it("does not commit a read that finishes after shutdown or a host reset", async () => {
    for (const stop of [
      (env: Env) => env.controller.shutdown(),
      (env: Env) => env.controller.prepareForHostReset(),
    ]) {
      const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
      const read = deferred<Read>();
      const reading = stubRead(env, async () => read.promise);

      const run = runJob(env);
      await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
      await stop(env);
      read.resolve({ accountId: "42", entries: [entry("dano")] });
      await run;

      expect(env.state.watchStreakLists?.twitch).toBeUndefined();
    }
  });

  it("never reads for a job that shutdown or a host reset overtook while it loaded", async () => {
    for (const stop of [
      (env: Env) => env.controller.shutdown(),
      (env: Env) => env.controller.prepareForHostReset(),
    ]) {
      const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
      const read = stubRead(env);
      const run = runJob(env);
      await Promise.all([run, stop(env)]);
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("never runs inside a tick and holds no tick while reading", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    await env.controller.tick(["twitch"]);
    expect(reading).not.toHaveBeenCalled();
    // The mocked auth probe reports no account id; the real one does.
    env.state.authHealth.twitch = { status: "healthy", accountId: "42" };
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "42",
    });

    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    await env.controller.tick(["twitch"]);
    // One read at a time.
    await runJob(env);
    expect(reading).toHaveBeenCalledOnce();
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;

    expect(logins(env)).toEqual(["dano"]);
  });

  it("keeps the new list when a tick that started before the read commits after it", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state(stored()) });
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "42",
    });
    const discovery = deferred<[]>();
    vi.mocked(env.twitch.refreshCampaigns).mockImplementation(async () => discovery.promise);
    const reading = stubRead(env);

    const tick = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    discovery.resolve([]);
    await Promise.all([tick, run]);

    expect(logins(env)).toEqual(["dano"]);
  });

  it("stores nothing for a platform without streaks", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state({
        authHealth: {
          twitch: { status: "healthy", accountId: "42" },
          kick: { status: "healthy", accountId: "9" },
        },
      }),
    });
    stubRead(env);
    await runJob(env);
    await runJob(env);
    expect(env.state.watchStreakLists?.kick).toBeUndefined();
  });

  it("asks over hours of minute fires at most once per interval", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = stubRead(env, async () => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });

    for (let minute = 0; minute < 180; minute += 1) {
      await runJob(env);
      vi.setSystemTime(Date.now() + 60_000);
    }

    expect(read).toHaveBeenCalledTimes(36);
  });
});

// A Twitch that counts a streak after so many events on a live channel.
describe("Which streak channels are followed", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The stubbed read lists these logins; the lookup answers from `followed`.
  function withFollows(
    env: Env,
    listed: () => string[],
    findFollows: WatchStreakSource["findFollows"],
  ) {
    stubRead(env, async () => ({
      accountId: "42",
      entries: listed().map((login) => entry(login)),
    }));
    const lookup = vi.fn(findFollows);
    Object.assign(env.twitch.watchStreaks!, { findFollows: lookup });
    return lookup;
  }
  const followedOf = (env: Env) =>
    Object.fromEntries(
      env.state.watchStreakLists!.twitch!.entries.map(({ login, followed }) => [login, followed]),
    );
  const askedFor = (lookup: ReturnType<typeof withFollows>, call: number) =>
    [...lookup.mock.calls[call]![0]].sort();

  it("marks the listed channels after a read, and asks again only after fifteen minutes", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const lookup = withFollows(
      env,
      () => ["dano", "other"],
      async (ids) => new Map(ids.map((id) => [id, id === "dano-id"])),
    );

    await runJob(env);
    expect(followedOf(env)).toEqual({ dano: true, other: false });
    expect(env.state.watchStreakLists!.twitch!.followsCheckedAt).toBe("2026-12-12T12:00:00.000Z");
    expect(askedFor(lookup, 0)).toEqual(["dano-id", "other-id"]);

    // Reads at five and ten minutes keep what is known and ask nothing.
    for (const minutes of [5, 5]) {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await runJob(env);
    }
    expect(lookup).toHaveBeenCalledOnce();
    expect(followedOf(env)).toEqual({ dano: true, other: false });

    vi.setSystemTime(Date.now() + 5 * 60_000);
    await runJob(env);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(env.state.watchStreakLists!.twitch!.followsCheckedAt).toBe("2026-12-12T12:15:00.000Z");
  });

  it("asks only about a channel new to the list in between", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    let listed = ["dano"];
    const lookup = withFollows(
      env,
      () => listed,
      async (ids) => new Map(ids.map((id) => [id, true])),
    );
    await runJob(env);

    listed = ["dano", "newcomer"];
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await runJob(env);

    expect(askedFor(lookup, 1)).toEqual(["newcomer-id"]);
    expect(followedOf(env)).toEqual({ dano: true, newcomer: true });
    // The full lookup's time stands, so the next one is still due at 12:15.
    expect(env.state.watchStreakLists!.twitch!.followsCheckedAt).toBe("2026-12-12T12:00:00.000Z");
  });

  it("keeps the list and what it knew when the lookup fails", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const known = entry("dano");
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(
        stored({ entries: [{ ...known, followed: true }], followsCheckedAt: ago(20) }),
      ),
    });
    withFollows(
      env,
      () => ["dano", "newcomer"],
      async () => {
        throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
      },
    );

    await runJob(env);

    const list = env.state.watchStreakLists!.twitch!;
    expect(list.fetchedAt).toBe("2026-12-12T12:00:00.000Z");
    expect(followedOf(env)).toEqual({ dano: true, newcomer: undefined });
    expect(list.followsCheckedAt).toBe(ago(20));
    expect(env.state.authHealth).toEqual(state().authHealth);
    expect(
      allDiagnostics(env).filter(({ message }) =>
        message.includes("Watch streak follow lookup failed"),
      ),
    ).toEqual([expect.objectContaining({ level: "debug", platform: "twitch" })]);
  });

  it("never carries another account's follows over", async () => {
    const theirs = ago(1);
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(
        stored({
          accountId: "7",
          entries: [{ ...entry("dano"), followed: true }],
          followsCheckedAt: theirs,
        }),
      ),
    });
    const lookup = withFollows(
      env,
      () => ["dano"],
      async () => new Map(),
    );

    await runJob(env);

    expect(lookup).toHaveBeenCalledOnce();
    expect(followedOf(env)).toEqual({ dano: undefined });
    // Its own lookup, not the other account's time.
    expect(env.state.watchStreakLists!.twitch!.followsCheckedAt).not.toBe(theirs);
  });
});

describe("Keeping watch streaks", () => {
  const START = Date.parse("2026-12-12T12:00:00Z");

  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  interface Streak {
    login: string;
    count: number;
    countedAt?: string;
    live?: boolean;
    // Events Twitch wants before it counts the stream. Infinity never counts.
    countsAfter?: number;
  }

  function keeping(
    streaks: Streak[],
    {
      twitch = { watchStreakDefault: "all" },
      initialState = {},
      onSend = async () => undefined,
      settings = {},
    }: {
      twitch?: Partial<TwitchPlatformSettings>;
      initialState?: Partial<SchedulerState>;
      onSend?: (login: string) => Promise<void>;
      settings?: Partial<typeof DEFAULT_SETTINGS>;
    } = {},
  ) {
    const base = farming({ ...DEFAULT_SETTINGS, ...settings });
    const env = harness(
      {
        ...base,
        platform: {
          ...base.platform,
          twitch: { ...base.platform.twitch, watchlistChannels: [], ...twitch },
        },
      },
      { initialState: state(initialState) },
    );
    const sends: Array<{ login: string; minute: number }> = [];
    const events = new Map<string, number>();
    const counted = new Set<string>();
    const server = streaks.map((streak) => ({ live: true, countsAfter: 4, ...streak }));
    const stream = { broadcastId: "b1" };
    const source = {
      limits: LIMITS,
      read: vi.fn(async () => ({
        accountId: "42",
        entries: server
          .filter(({ count, login }) => count > 0 || counted.has(login))
          .map(({ login, count, countedAt, live }) => ({
            channelId: `${login}-id`,
            login,
            count,
            ...(countedAt ? { countedAt } : {}),
            due: !counted.has(login),
            ...(live ? { stream } : {}),
          })),
      })),
      findStreams: vi.fn(async (wanted: readonly string[]) =>
        server
          .filter(({ login, live }) => live && wanted.includes(login))
          .map(({ login }) => ({ login, channelId: `${login}-id`, stream })),
      ),
      sendEvent: vi.fn(async ({ login }: WatchStreakEntry) => {
        sends.push({ login, minute: (Date.now() - START) / 60_000 });
        await onSend(login);
        const total = (events.get(login) ?? 0) + 1;
        events.set(login, total);
        const streak = server.find((candidate) => candidate.login === login)!;
        if (total === streak.countsAfter) {
          streak.count += 1;
          streak.countedAt = new Date(Date.now()).toISOString();
          counted.add(login);
        }
      }),
    } satisfies WatchStreakSource;
    Object.assign(env.twitch, { watchStreaks: source });
    const minutes = async (count: number, each?: () => void) => {
      for (let minute = 0; minute < count; minute += 1) {
        each?.();
        await runJob(env);
        vi.setSystemTime(Date.now() + 60_000);
      }
    };
    const activity = () =>
      env.reportEvents.mock.calls
        .flatMap(([reported]) => reported)
        .filter((event) => event.category === "activity" && event.code === "watch_streak_ended")
        .map((event) => ("data" in event ? event.data : undefined));
    return { env, server, source, sends, minutes, activity };
  }

  // Whatever the situation: two channels in any minute, one channel never twice.
  function expectWithinLimits(sends: ReadonlyArray<{ login: string; minute: number }>): void {
    for (const { login, minute } of sends) {
      const window = sends.filter((other) => other.minute <= minute && minute - other.minute < 1);
      expect(new Set(window.map((other) => other.login)).size).toBeLessThanOrEqual(2);
      expect(window.filter((other) => other.login === login)).toHaveLength(1);
    }
  }

  const watchingInTab = (login: string, playing = true): Partial<SchedulerState> => ({
    sessions: {
      ...structuredClone(DEFAULT_STATE).sessions,
      twitch: {
        platform: "twitch",
        status: "watching",
        offlineChecks: 0,
        tabId: 10,
        channel: channel("twitch", { username: login, channelId: `${login}-id` }),
        playback: {
          platform: "twitch",
          checkedAt: new Date(START + 365 * 24 * 60 * 60_000).toISOString(),
          videoCount: 1,
          mutedVideoCount: 0,
          unmutedVideoCount: 1,
          playingVideoCount: playing ? 1 : 0,
          blockedPlaybackCount: 0,
          documentHidden: true,
        },
      },
    },
  });

  it("respects a channel blocked while the streak list is loading", async () => {
    const { env, source, sends, minutes } = keeping([
      { login: "blocked", count: 70 },
      { login: "allowed", count: 1 },
    ]);
    const read = source.read.getMockImplementation()!;
    source.read.mockImplementationOnce(async () => {
      const current = env.settings;
      await env.deps.saveSettings({
        ...current,
        platform: {
          ...current.platform,
          twitch: { ...current.platform.twitch, excludedChannels: ["blocked"] },
        },
      });
      return read();
    });
    await minutes(1);
    expect(sends.map(({ login }) => login)).toEqual(["allowed"]);
  });

  it("sends nothing for a Watchlist channel found with channel points off, until it leaves the Watchlist", async () => {
    const at = new Date(START).toISOString();
    const sent = async (watchlistChannels: string[]) => {
      const { sends, minutes } = keeping(
        [
          { login: "pointless", count: 70 },
          { login: "earning", count: 1 },
        ],
        {
          twitch: { watchStreakDefault: "all", watchlistChannels },
          initialState: {
            watchlistStatus: {
              twitch: {
                lastCheckedAt: at,
                channels: {
                  pointless: { checkedAt: at, pointsEnabled: false },
                  earning: { checkedAt: at, pointsEnabled: true },
                },
              },
            },
          },
        },
      );
      await minutes(3);
      return new Set(sends.map(({ login }) => login));
    };
    expect(await sent(["pointless", "earning"])).toEqual(new Set(["earning"]));
    // Its stored answer outlives the removal, but no longer holds the streak back.
    expect(await sent(["earning"])).toEqual(new Set(["earning", "pointless"]));
  });

  it("sends for two channels at a time, the highest count first, until each is counted", async () => {
    const { sends, minutes, activity, env } = keeping([
      { login: "small", count: 1 },
      { login: "big", count: 70 },
      { login: "middle", count: 12 },
      { login: "offline", count: 99, live: false },
    ]);
    await minutes(30);

    const first = (login: string) => sends.findIndex((send) => send.login === login);
    expect(first("big")).toBe(0);
    expect(first("middle")).toBe(1);
    expect(sends.filter(({ login }) => login === "small").length).toBeGreaterThanOrEqual(4);
    expect(first("offline")).toBe(-1);
    expectWithinLimits(sends);
    expect(activity()).toEqual([
      { channel: "big", outcome: "credited" },
      { channel: "middle", outcome: "credited" },
      { channel: "small", outcome: "credited" },
    ]);
    // Nothing more is sent once they are counted.
    const total = sends.length;
    await minutes(60);
    expect(sends).toHaveLength(total);
    expect(env.state.watchStreaks?.twitch?.history).toMatchObject({ big: expect.anything() });
  });

  it("reads the list every minute while a streak is about to be counted", async () => {
    const { source, minutes } = keeping([{ login: "a", count: 3, countsAfter: 6 }]);
    await minutes(4);
    expect(source.read).toHaveBeenCalledTimes(1);
    await minutes(4);
    expect(source.read.mock.calls.length).toBeGreaterThanOrEqual(4);
    await minutes(10);
    // Counted: back to every five minutes.
    expect(source.read.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("stops after three rounds on a channel Twitch never counts, over twelve hours", async () => {
    const { sends, minutes, activity, env } = keeping([
      { login: "never", count: 3, countsAfter: Infinity },
    ]);
    await minutes(12 * 60);
    expect(sends).toHaveLength(45);
    expect(activity()).toEqual([{ channel: "never", outcome: "not_confirmed" }]);
    expect(env.state.authHealth.twitch.status).toBe("healthy");
    expect(env.state.sessions).toEqual(state().sessions);
  });

  it("counts rejected events as tries and reports them as debug diagnostics only", async () => {
    const { sends, minutes, env } = keeping([{ login: "a", count: 3 }], {
      onSend: async () => {
        throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
      },
    });
    await minutes(12 * 60);
    expect(sends).toHaveLength(45);
    const failed = allDiagnostics(env).filter(({ message }) =>
      message.includes("Watch streak event for a failed"),
    );
    expect(failed).toHaveLength(45);
    expect(new Set(failed.map(({ level }) => level))).toEqual(new Set(["debug"]));
    expect(env.state.authHealth).toEqual(state().authHealth);
    expect(env.deps.openWatchTab).not.toHaveBeenCalled();
  });

  it("sends nothing by default", async () => {
    const { sends, minutes, source } = keeping([{ login: "a", count: 3 }], { twitch: {} });
    await minutes(20);
    expect(sends).toEqual([]);
    expect(source.read).toHaveBeenCalled();
  });

  it("starts a first streak on a kept Watchlist channel, and only there", async () => {
    const { sends, minutes, source, activity } = keeping(
      [
        { login: "new", count: 0 },
        { login: "stranger", count: 0 },
      ],
      {
        twitch: {
          watchStreakDefault: "watchlist",
          watchStreakChannels: ["stranger"],
          watchlistChannels: ["new", "off"],
          watchStreakIgnoredChannels: ["off"],
        },
      },
    );
    await minutes(12);
    expect(source.findStreams.mock.calls[0]?.[0]).toEqual(["new"]);
    expect(new Set(sends.map(({ login }) => login))).toEqual(new Set(["new"]));
    expect(activity()).toEqual([{ channel: "new", outcome: "credited" }]);
  });

  it("keeps the streaks it read when the Watchlist check fails", async () => {
    const { sends, minutes, source } = keeping([{ login: "a", count: 3 }], {
      twitch: { watchStreakDefault: "all", watchlistChannels: ["new"] },
    });
    source.findStreams.mockRejectedValue(new Error("offline"));
    await minutes(3);
    expect(sends.map(({ login }) => login)).toEqual(["a", "a", "a"]);
  });

  it("stops sending on a list older than fifteen minutes", async () => {
    const { sends, minutes, source } = keeping([{ login: "a", count: 3, countsAfter: Infinity }]);
    await minutes(1);
    source.read.mockRejectedValue(new Error("offline"));
    await minutes(60);
    expect(Math.max(...sends.map(({ minute }) => minute))).toBeLessThan(15);
  });

  it.each<[string, Parameters<typeof keeping>[1]]>([
    [
      "the user closed the watch tab",
      {
        initialState: {
          manualClosePause: {
            twitch: { platform: "twitch", closedAt: new Date(START).toISOString() },
          },
        },
      },
    ],
    [
      "a scheduled pause is on",
      {
        settings: {
          watchPauseSchedule: { enabled: true, start: "10:00", end: "14:00", timeZone: "UTC" },
        },
      },
    ],
  ])("sends nothing while %s, and still reads the list", async (_name, options) => {
    const { sends, minutes, source } = keeping([{ login: "a", count: 3 }], {
      twitch: { watchStreakDefault: "all" },
      ...options,
    });
    await minutes(10);
    expect(sends).toEqual([]);
    expect(source.read).toHaveBeenCalled();
  });

  it("leaves one place to a playing tab", async () => {
    const { sends, minutes } = keeping(
      [
        { login: "a", count: 9 },
        { login: "b", count: 5 },
      ],
      { initialState: watchingInTab("farmed") },
    );
    await minutes(3);
    expect(sends.map(({ login }) => login)).toEqual(["a", "a", "a"]);
  });

  it("lets a playing tab earn its own channel's streak, and counts its minutes", async () => {
    const { sends, minutes, env } = keeping([{ login: "farmed", count: 9 }], {
      initialState: watchingInTab("farmed"),
    });
    await minutes(3);
    expect(sends).toEqual([]);
    expect(env.state.watchStreaks?.twitch?.attempts[0]?.sent ?? 0).toBe(0);
    env.state.sessions.twitch.playback!.checkedAt = new Date(Date.now()).toISOString();
    await runJob(env);
    expect(env.state.watchStreaks?.twitch?.attempts).toEqual([
      expect.objectContaining({ username: "farmed", sent: 1 }),
    ]);
  });

  it("steps aside for what the user plays, with Pause on manual watch off", async () => {
    const { sends, minutes, env } = keeping(
      [
        { login: "a", count: 9 },
        { login: "b", count: 5 },
      ],
      { settings: { pauseOnManualWatch: false } },
    );
    const play = (tabId: number, login: string) =>
      env.controller.handleMessage(
        {
          type: "playbackTelemetry",
          platform: "twitch",
          telemetry: {
            videoCount: 1,
            mutedVideoCount: 0,
            unmutedVideoCount: 1,
            playingVideoCount: 1,
            blockedPlaybackCount: 0,
            // Playing in a background tab earns too.
            documentHidden: true,
          },
        },
        { tab: { id: tabId, url: `https://www.twitch.tv/${login}` } },
      );
    // Their own channel is theirs, and one place is left for the other.
    await play(900, "a");
    await minutes(1);
    expect(sends.map(({ login }) => login)).toEqual(["b"]);
    await play(900, "a");
    await play(901, "c");
    await minutes(1);
    expect(sends).toHaveLength(1);
    // Back to two once the user stops: b first, part way through its round.
    vi.setSystemTime(Date.now() + 120_000);
    await minutes(1);
    expect(sends.slice(1).map(({ login }) => login)).toEqual(["b", "a"]);
  });

  describe("beside the tabless heartbeat", () => {
    async function withHeartbeat(...args: Parameters<typeof keeping>) {
      const lane = keeping(...args);
      let options: TablessWatcherOptions | undefined;
      lane.env.twitch.supportsTabless = true;
      lane.env.twitch.createTablessWatcher = (given) => {
        options = given;
        return fakeTablessWatcher(async () => ({ ok: true, live: true })) as never;
      };
      return { ...lane, gate: () => options?.mayCreditPoints };
    }
    const tabless = (login: string): Partial<SchedulerState> => ({
      sessions: {
        ...structuredClone(DEFAULT_STATE).sessions,
        twitch: {
          platform: "twitch",
          status: "watching",
          watchMode: "tabless",
          offlineChecks: 0,
          channel: channel("twitch", { username: login, channelId: `${login}-id` }),
        },
      },
    });

    async function startHeartbeat(env: Env): Promise<void> {
      await env.controller.runWatchHeartbeat();
    }

    it("holds the watched channel's points back while two streaks are due", async () => {
      const { env, gate, minutes, sends } = await withHeartbeat(
        [
          { login: "a", count: 9 },
          { login: "b", count: 5 },
        ],
        { settings: { tablessMode: true }, initialState: tabless("farmed") },
      );
      await startHeartbeat(env);
      expect(gate()).toBeDefined();
      await minutes(1);
      expect(gate()!("farmed-id")).toBe(false);
      await minutes(20);
      expect(sends.length).toBeGreaterThanOrEqual(8);
      // Both counted: the points event goes out again.
      expect(gate()!("farmed-id")).toBe(true);
    });

    it("counts the heartbeat's own event for a due channel instead of sending another", async () => {
      const { env, gate, minutes, sends } = await withHeartbeat(
        [{ login: "farmed", count: 9, countsAfter: Infinity }],
        { settings: { tablessMode: true }, initialState: tabless("farmed") },
      );
      await startHeartbeat(env);
      for (let minute = 0; minute < 3; minute += 1) {
        expect(gate()!("farmed-id")).toBe(true);
        vi.setSystemTime(Date.now() + 30_000);
        await runJob(env);
        vi.setSystemTime(Date.now() + 30_000);
      }
      expect(sends).toEqual([]);
      expect(env.state.watchStreaks?.twitch?.attempts[0]?.sent).toBe(3);
      // The heartbeat stops sending its points event: the lane takes over.
      vi.setSystemTime(Date.now() + 60_000);
      await minutes(2);
      expect(sends).toHaveLength(2);
    });

    it("starts from the stored events, so a restarted runtime sends no third channel", async () => {
      const at = new Date(START - 20_000).toISOString();
      const attempt = (login: string) => ({
        accountId: "42",
        channelId: `${login}-id`,
        broadcastId: "b1",
        username: login,
        outcome: "pending" as const,
        startCount: 9,
        sent: 2,
        lastSentAt: at,
        startedAt: at,
        updatedAt: at,
      });
      const { env, gate, minutes, sends } = await withHeartbeat(
        [
          { login: "a", count: 9 },
          { login: "b", count: 9 },
          { login: "c", count: 70 },
        ],
        {
          settings: { tablessMode: true },
          initialState: {
            ...tabless("farmed"),
            watchStreaks: { twitch: { attempts: [attempt("a"), attempt("b")] } },
          },
        },
      );
      await startHeartbeat(env);
      expect(gate()!("farmed-id")).toBe(false);
      await minutes(1);
      expect(sends).toEqual([]);
      await minutes(1);
      expect(sends.map(({ login }) => login)).toEqual(["a", "b"]);
    });
  });

  it("commits nothing to a tick's copy of the state", async () => {
    const { env, minutes } = keeping([{ login: "a", count: 3, countsAfter: Infinity }]);
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "42" });
    const discovery = deferred<[]>();
    vi.mocked(env.twitch.refreshCampaigns).mockImplementation(async () => discovery.promise);
    const tick = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    await minutes(3);
    discovery.resolve([]);
    await tick;
    expect(env.state.watchStreaks?.twitch?.attempts[0]?.sent).toBe(3);
  });

  it("stores the event before it goes out", async () => {
    const stored: Array<number | undefined> = [];
    const lane = keeping([{ login: "a", count: 3 }], {
      onSend: async () => {
        stored.push(lane.env.state.watchStreaks?.twitch?.attempts[0]?.sent);
      },
    });
    await lane.minutes(3);
    expect(stored).toEqual([1, 2, 3]);
  });

  it("sends nothing more once it is shut down", async () => {
    const read = deferred<void>();
    const { env, source, sends } = keeping([{ login: "a", count: 3 }]);
    const answer = source.read.getMockImplementation()!;
    source.read.mockImplementation(async () => {
      await read.promise;
      return answer();
    });
    const run = runJob(env);
    await vi.waitFor(() => expect(source.read).toHaveBeenCalledOnce());
    await env.controller.shutdown();
    read.resolve();
    await run;
    expect(sends).toEqual([]);
  });
});
