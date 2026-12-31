import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PlatformAuthHealth,
  SchedulerState,
  TwitchPlatformSettings,
  WatchlistStatusPoll,
  WatchStreakEntry,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type {
  PlatformAdapter,
  TablessWatcherOptions,
  WatchStreakSource,
} from "@lurkloot/core/adapter";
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

// A second Watchlist channel beside the farmed one (#1458): the streak lane
// sends its watch events, only on a place neither the farmed channel nor a due
// streak needs.

const START = Date.parse("2026-12-24T12:00:00Z");
const MINUTE = 60_000;
const STEP = 10_000;
const id = (login: string) => `${login}-id`;

interface Sent {
  login: string;
  at: number;
  // What the event was sent for.
  as: "farmed" | "second" | "streak";
}

interface Live {
  live?: boolean;
  pointsEnabled?: boolean;
}

interface Options {
  twitch?: Partial<TwitchPlatformSettings>;
  settings?: Partial<typeof DEFAULT_SETTINGS>;
  // The channel being farmed. `null` farms nothing.
  farmed?: string | null;
  mode?: "tab" | "tabless";
  watchlist?: Record<string, Live>;
  streaks?: string[];
  initialState?: Partial<SchedulerState>;
  onSend?: (login: string) => Promise<void>;
}

function scenario({
  twitch = {},
  settings = {},
  farmed = "farmed",
  mode = "tabless",
  watchlist = { a: {}, b: {} },
  streaks = [],
  initialState = {},
  onSend = async () => undefined,
}: Options = {}) {
  const base = farming({
    ...DEFAULT_SETTINGS,
    tablessMode: mode === "tabless",
    // Starting the live connection would otherwise run a tick too.
    autoStartDropFarming: false,
    ...settings,
  });
  const engineSettings = {
    ...base,
    platform: {
      ...base.platform,
      twitch: {
        ...base.platform.twitch,
        watchlistChannels: Object.keys(watchlist),
        watchlistSecondChannel: true,
        ...twitch,
      },
    },
  };
  const session = (login: string | null): SchedulerState["sessions"]["twitch"] =>
    login === null
      ? structuredClone(DEFAULT_STATE).sessions.twitch
      : {
          platform: "twitch",
          status: "watching",
          offlineChecks: 0,
          startedAt: new Date(Date.now()).toISOString(),
          channel: channel("twitch", { username: login, channelId: id(login) }),
          ...(mode === "tabless" ? { watchMode: "tabless" as const } : { tabId: 10 }),
        };
  const poll = (): WatchlistStatusPoll => {
    const at = new Date(Date.now()).toISOString();
    return {
      lastCheckedAt: at,
      channels: Object.fromEntries(
        Object.entries(watchlist).map(([login, { live = true, pointsEnabled }]) => [
          login,
          {
            checkedAt: at,
            fetchedAt: at,
            status: live
              ? { live, channelId: id(login), stream: { broadcastId: `${login}-b` } }
              : { live },
            ...(pointsEnabled === undefined ? {} : { pointsEnabled }),
          },
        ]),
      ),
    };
  };
  const events: Sent[] = [];
  const due = new Set(streaks);
  const source = {
    limits: { creditedChannels: 2, confirmAfterEvents: 4 },
    read: vi.fn(async () => ({
      accountId: "42",
      entries: [...due].map(
        (login): WatchStreakEntry => ({
          channelId: id(login),
          login,
          count: 3,
          due: true,
          stream: { broadcastId: `${login}-b` },
        }),
      ),
    })),
    findStreams: vi.fn(async () => []),
    sendEvent: vi.fn(async ({ login }: Pick<WatchStreakEntry, "login">) => {
      const second = runtime.env.state.secondChannels?.twitch;
      const isSecond = second?.login === login && Date.parse(second.lastSentAt) === Date.now();
      events.push({ login, at: Date.now(), as: isSecond ? "second" : "streak" });
      await onSend(login);
    }),
  } satisfies WatchStreakSource;
  const claim = vi.fn<NonNullable<PlatformAdapter["claimChannelPoints"]>>(async () => false);

  function start(state: SchedulerState) {
    const env = harness(engineSettings, { initialState: state });
    let given: TablessWatcherOptions | undefined;
    env.twitch.supportsTabless = true;
    env.twitch.createTablessWatcher = (options) => {
      given = options;
      return fakeTablessWatcher(async () => ({ ok: true, live: true })) as never;
    };
    Object.assign(env.twitch, { watchStreaks: source, claimChannelPoints: claim });
    // The mocked probe reports no account id; the real one does.
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "42" });
    return { env, gate: () => given?.mayCreditPoints };
  }
  let runtime = start({
    ...structuredClone(DEFAULT_STATE),
    authHealth: { twitch: { status: "healthy", accountId: "42" }, kick: { status: "healthy" } },
    sessions: { ...structuredClone(DEFAULT_STATE).sessions, twitch: session(farmed) },
    watchlistStatus: { twitch: poll() },
    ...initialState,
  });
  const refused: number[] = [];

  // When the farmed channel's watcher last sent, which a new one does not know.
  let watcher: { login: string; at: number } | undefined;
  let later: Array<{ at: number; action: () => void }> = [];

  // Every ten seconds the farmed channel's watcher sends its event if it is due,
  // and asks again when it was refused. The lane's job runs ten seconds into
  // each minute.
  async function minutes(count: number, each?: (minute: number) => void | Promise<void>) {
    for (let minute = 0; minute < count; minute += 1) {
      runtime.env.state.watchlistStatus = { twitch: poll() };
      await each?.(minute);
      for (let step = 0; step < MINUTE / STEP; step += 1) {
        const now = Date.now();
        for (const { at, action } of later) if (at <= now) action();
        later = later.filter(({ at }) => at > now);
        await pollFarmed(now);
        if (step === 1) await runtime.env.controller.runJob(WATCH_STREAK_ALARM_NAME);
        vi.setSystemTime(now + STEP);
      }
    }
  }
  async function pollFarmed(now: number) {
    const watching = runtime.env.state.sessions.twitch;
    if (watching.status !== "watching" || watching.watchMode !== "tabless") return;
    if (!runtime.gate()) await runtime.env.controller.runWatchHeartbeat();
    const login = watching.channel!.username;
    if (watcher?.login === login && now - watcher.at < MINUTE) return;
    if (!runtime.gate()!(id(login))) {
      refused.push(now);
      return;
    }
    watcher = { login, at: now };
    events.push({ login, at: now, as: "farmed" });
    runtime.env.state.sessions.twitch = {
      ...runtime.env.state.sessions.twitch,
      lastHeartbeatAt: new Date(now).toISOString(),
    };
  }
  return {
    get env() {
      return runtime.env;
    },
    source,
    claim,
    events,
    refused,
    due,
    watchlist,
    minutes,
    farm: (login: string | null) => {
      runtime.env.state.sessions.twitch = session(login);
    },
    restart: () => {
      const stored = mergeSchedulerState(JSON.parse(JSON.stringify(runtime.env.state)));
      runtime = start(stored);
      watcher = undefined;
    },
    // Runs the action in the middle of a minute.
    later: (seconds: number, action: () => void) => {
      later.push({ at: Date.now() + seconds * 1_000, action });
    },
    // The minutes in which an event went out for the channel.
    sentIn: (login: string) =>
      events
        .filter((event) => event.login === login)
        .map(({ at }) => Math.floor((at - START) / MINUTE)),
    others: () => events.filter(({ login }) => login !== farmed).map(({ login }) => login),
    second: () => runtime.env.state.secondChannels?.twitch,
  };
}

// What holds at any moment (docs/architecture.md, "Second Watchlist channel"):
// - Two events for one channel are at least 55 seconds apart.
// - An event for the second channel never makes a third channel in 115 seconds.
// - Without the second channel's events there are never three channels in a
//   minute, as when the option is off.
// - So a third one appears only when another channel takes over just after an
//   event for the second channel. That is then the older one.
function expectPlacesRespected(events: readonly Sent[]) {
  const broken: unknown[] = [];
  for (const [index, event] of events.entries()) {
    const twice = eventsWithin(events, index, 55_000).filter(({ login }) => login === event.login);
    if (twice.length > 1) broken.push(["twice", twice]);
    const settled = eventsWithin(events, index, 115_000);
    if (event.as === "second" && channels(settled) > 2) broken.push(["second", settled]);
    const minute = eventsWithin(events, index, MINUTE);
    if (channels(minute.filter(({ as }) => as !== "second")) > 2) broken.push(["others", minute]);
    if (channels(minute) > 3) broken.push(["all", minute]);
  }
  expect(broken).toEqual([]);
}

const channels = (events: readonly Sent[]) => new Set(events.map(({ login }) => login)).size;

// The events of the last `ms` up to and including this one, which are in order.
function eventsWithin<T extends { at: number }>(events: readonly T[], index: number, ms: number) {
  let first = index;
  while (first > 0 && events[index]!.at - events[first - 1]!.at < ms) first -= 1;
  return events.slice(first, index + 1);
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_value, index) => from + index);

describe("A second Watchlist channel", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is off by default and asks nothing then", async () => {
    const { minutes, source, others, env, claim } = scenario({
      twitch: { watchlistSecondChannel: DEFAULT_SETTINGS.platform.twitch.watchlistSecondChannel },
    });
    await minutes(60);
    expect(others()).toEqual([]);
    expect(source.sendEvent).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(env.state.secondChannels).toBeUndefined();
  });

  it.each(["tabless", "tab"] as const)(
    "gets one event a minute beside a channel farmed in %s mode",
    async (mode) => {
      const { minutes, sentIn, others, refused, second, events } = scenario({ mode });
      await minutes(20);
      // Quiet at first: the lane has just started, and so has the farmed watch.
      expect(sentIn("a")).toEqual(range(2, 20));
      expect(new Set(others())).toEqual(new Set(["a"]));
      expect(refused).toEqual([]);
      expect(second()).toMatchObject({ accountId: "42", channelId: "a-id", login: "a", sent: 18 });
      expectPlacesRespected(events);
    },
  );

  it("sends nothing while no channel is being watched", async () => {
    const { minutes, others } = scenario({ farmed: null });
    await minutes(20);
    expect(others()).toEqual([]);
  });

  it("follows the Watchlist order past channels it may not or cannot use", async () => {
    const { minutes, others } = scenario({
      farmed: "farmed",
      watchlist: {
        farmed: {},
        offline: { live: false },
        blocked: {},
        pointless: { pointsEnabled: false },
        good: { pointsEnabled: true },
        later: {},
      },
      twitch: { excludedChannels: ["blocked"] },
    });
    await minutes(10);
    expect(new Set(others())).toEqual(new Set(["good"]));
  });

  it("takes the next one when the farmed channel is on the Watchlist itself", async () => {
    const { minutes, others } = scenario({ farmed: "a" });
    await minutes(10);
    expect(new Set(others())).toEqual(new Set(["b"]));
  });

  it("does not guess whether a channel is live", async () => {
    const { minutes, others, env } = scenario();
    await minutes(20, (minute) => {
      const entries = env.state.watchlistStatus!.twitch!.channels;
      // Read eleven minutes ago, and answered without the stream.
      entries.a!.fetchedAt = new Date(Date.now() - 11 * MINUTE).toISOString();
      if (minute >= 0) entries.b!.status = { live: true };
    });
    expect(others()).toEqual([]);
  });

  it("moves on when the channel goes offline, with two empty minutes in between", async () => {
    const { minutes, sentIn, watchlist, events } = scenario();
    await minutes(8);
    watchlist.a!.live = false;
    await minutes(8);
    expect(sentIn("a")).toEqual(range(2, 8));
    expect(sentIn("b")).toEqual(range(9, 16));
    expectPlacesRespected(events);
  });

  it("lets a channel higher in the list take over only after a full stay", async () => {
    const { minutes, sentIn, watchlist, events } = scenario({
      watchlist: { a: { live: false }, b: {} },
    });
    await minutes(5);
    watchlist.a!.live = true;
    await minutes(25);
    expect(sentIn("b")).toEqual(range(2, 17));
    expect(sentIn("a")).toEqual(range(18, 30));
    expectPlacesRespected(events);
  });

  it("gives its place to a due streak at once and takes it back after", async () => {
    const { minutes, sentIn, due, source, refused } = scenario({
      twitch: { watchStreakDefault: "all" },
    });
    await minutes(7);
    const list = () => source.read.mock.calls.length;
    const before = list();
    due.add("streak");
    await minutes(8);
    expect(list()).toBeGreaterThan(before);
    const first = sentIn("streak")[0]!;
    // Nothing for the second channel from the first streak event on.
    expect(Math.max(...sentIn("a"))).toBe(first - 1);
    due.delete("streak");
    await minutes(10);
    const last = Math.max(...sentIn("streak"));
    expect(sentIn("a").find((minute) => minute > first)).toBe(last + 2);
    expect(refused).toEqual([]);
  });

  it("goes quiet for two minutes when the farmed channel changes", async () => {
    const { minutes, sentIn, farm, events, refused } = scenario();
    await minutes(10);
    farm("next");
    await minutes(10);
    expect(sentIn("a")).toEqual([...range(2, 10), ...range(12, 20)]);
    expect(refused).toEqual([]);
    expectPlacesRespected(events);
  });

  it("never holds back a channel that takes over in the middle of a minute", async () => {
    const { minutes, farm, later, events, refused } = scenario();
    await minutes(10);
    later(20, () => farm("next"));
    await minutes(5);
    const at = (seconds: number) => START + 10 * MINUTE + seconds * 1_000;
    expect(events.filter((event) => event.at >= at(0) && event.at < at(150))).toEqual([
      { login: "farmed", at: at(0), as: "farmed" },
      { login: "a", at: at(10), as: "second" },
      // The third channel in this minute. The second one is silent from here.
      { login: "next", at: at(20), as: "farmed" },
      { login: "next", at: at(80), as: "farmed" },
      { login: "next", at: at(140), as: "farmed" },
    ]);
    expect(refused).toEqual([]);
    expectPlacesRespected(events);
  });

  it("leaves nothing behind that costs the farmed channel its place, once turned off", async () => {
    const { env, minutes, events } = scenario({
      twitch: { watchStreakDefault: "all", watchlistSecondChannel: false },
      streaks: ["one", "two"],
      initialState: {
        // Yesterday's second channel is farmed now, and was sent for just before
        // this runtime started.
        secondChannels: {
          twitch: {
            accountId: "42",
            channelId: id("farmed"),
            login: "farmed",
            sent: 7,
            lastSentAt: new Date(START - 24 * 60 * MINUTE).toISOString(),
          },
        },
        sessions: {
          ...structuredClone(DEFAULT_STATE).sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            offlineChecks: 0,
            startedAt: new Date(START - 60 * MINUTE).toISOString(),
            lastHeartbeatAt: new Date(START - 5_000).toISOString(),
            channel: channel("twitch", { username: "farmed", channelId: id("farmed") }),
            watchMode: "tabless",
          },
        },
      },
    });
    const before: Sent = { login: "farmed", at: START - 5_000, as: "farmed" };
    // Both streaks are due, but only one place is left in this minute.
    await env.controller.runJob(WATCH_STREAK_ALARM_NAME);
    expect(events).toHaveLength(1);
    await minutes(10);
    expectPlacesRespected([before, ...events]);
  });

  it("starts a new stay after hours without one, and says so", async () => {
    const { minutes, farm, second, env } = scenario();
    await minutes(6);
    expect(second()?.sent).toBe(4);
    farm(null);
    await minutes(5 * 60);
    farm("farmed");
    await minutes(4);
    expect(second()?.sent).toBe(2);
    expect(
      allDiagnostics(env).filter(({ message }) => message.startsWith("Also watching")),
    ).toHaveLength(2);
  });

  it("moves on when its own channel becomes the farmed one", async () => {
    const { minutes, sentIn, farm } = scenario();
    await minutes(6);
    farm("a");
    await minutes(6);
    // Its own events go on as the farmed channel's.
    expect(sentIn("b")).toEqual(range(8, 12));
  });

  it("starts over quietly after a restart, and never costs the farmed channel an event", async () => {
    const { minutes, sentIn, restart, refused, second, events } = scenario();
    await minutes(5);
    restart();
    await minutes(5);
    expect(sentIn("a")).toEqual([2, 3, 4, 7, 8, 9]);
    expect(second()?.sent).toBe(6);
    expect(refused).toEqual([]);
    expectPlacesRespected(events);
  });

  it("never runs when the runtime keeps restarting, instead of guessing", async () => {
    const { minutes, others, restart, refused } = scenario();
    await minutes(60, () => restart());
    expect(others()).toEqual([]);
    expect(refused).toEqual([]);
  });

  it("steps aside while the user plays a stream in a tab of their own", async () => {
    const run = scenario({ settings: { pauseOnManualWatch: false } });
    const play = (login: string) =>
      run.env.controller.handleMessage(
        {
          type: "playbackTelemetry",
          platform: "twitch",
          telemetry: {
            videoCount: 1,
            mutedVideoCount: 0,
            unmutedVideoCount: 1,
            playingVideoCount: 1,
            blockedPlaybackCount: 0,
            documentHidden: true,
          },
        },
        { tab: { id: 900, url: `https://www.twitch.tv/${login}` } },
      );
    await run.minutes(5);
    await run.minutes(5, async () => void (await play("theirs")));
    await run.minutes(5);
    expect(run.sentIn("a")).toEqual([2, 3, 4, ...range(11, 15)]);
    // Their own tab on the farmed channel takes no further place.
    await run.minutes(5, async () => void (await play("farmed")));
    expect(run.sentIn("a")).toEqual([2, 3, 4, ...range(11, 20)]);
  });

  it.each<[string, Options, PlatformAuthHealth?]>([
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
    ["Twitch is signed out", {}, { status: "missing_credentials" }],
    ["the account is unknown", {}, { status: "healthy" }],
  ])("sends nothing while %s", async (_name, options, health) => {
    const { minutes, source, env } = scenario({ ...options, mode: "tab" });
    if (health) env.state.authHealth.twitch = health;
    await minutes(15);
    expect(source.sendEvent).not.toHaveBeenCalled();
  });

  it("sends nothing while Twitch is off", async () => {
    const { minutes, source, env } = scenario({ mode: "tab" });
    const off = notFarming(env.settings);
    await env.deps.saveSettings(off);
    await minutes(15);
    expect(source.sendEvent).not.toHaveBeenCalled();
  });

  it("keeps a failure to itself, and rests after three in a row", async () => {
    const { minutes, source, env, claim } = scenario({
      mode: "tab",
      onSend: async () => {
        throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
      },
    });
    const before = structuredClone(env.state);
    await minutes(12 * 60);
    // Three tries, then half an hour of nothing.
    expect(source.sendEvent.mock.calls.length).toBeLessThanOrEqual(12 * 6);
    expect(source.sendEvent.mock.calls.length).toBeGreaterThanOrEqual(12 * 5);
    expect(env.state.authHealth).toEqual(before.authHealth);
    expect(env.state.sessions).toEqual(before.sessions);
    expect(env.state.criticalHealth).toEqual(before.criticalHealth);
    expect(env.state.campaignSearchBackoffs).toEqual(before.campaignSearchBackoffs);
    expect(env.deps.openWatchTab).not.toHaveBeenCalled();
    const failed = allDiagnostics(env).filter(({ message }) => message.includes("Second channel"));
    expect(new Set(failed.map(({ level }) => level))).toEqual(new Set(["debug"]));
    expect(claim).not.toHaveBeenCalled();
  });

  it("tries again after a restart, at most three more times before it rests", async () => {
    const { minutes, source, restart } = scenario({
      onSend: async () => {
        throw new Error("refused");
      },
    });
    await minutes(10);
    expect(source.sendEvent).toHaveBeenCalledTimes(3);
    restart();
    await minutes(20);
    expect(source.sendEvent).toHaveBeenCalledTimes(6);
  });

  it("says once in the log which channel it chose", async () => {
    const { minutes, env, watchlist } = scenario();
    await minutes(8);
    watchlist.a!.live = false;
    await minutes(8);
    expect(
      allDiagnostics(env)
        .filter(({ message }) => message.includes("for channel points"))
        .map(({ message, level }) => [level, message]),
    ).toEqual([
      ["info", "Also watching a for channel points"],
      ["info", "Also watching b for channel points"],
    ]);
  });

  it("starts afresh for another account", async () => {
    const { minutes, env, second } = scenario();
    await minutes(8);
    env.state.authHealth.twitch = { status: "healthy", accountId: "7" };
    await minutes(3);
    expect(second()).toMatchObject({ accountId: "7", sent: 3 });
  });

  it("never costs the farmed channel its credit over a day of changes", async () => {
    const run = scenario({
      twitch: { watchStreakDefault: "all" },
      watchlist: { a: {}, b: {}, c: {}, d: {} },
    });
    await run.minutes(24 * 60, (minute) => {
      const { watchlist, due } = run;
      // Deterministic, and with periods that keep meeting in new ways.
      if (minute % 47 === 13) watchlist.a!.live = !(watchlist.a!.live ?? true);
      if (minute % 71 === 5) watchlist.b!.live = !(watchlist.b!.live ?? true);
      if (minute % 90 === 30) due.add(`streak${minute}`);
      if (minute % 90 === 45) due.clear();
      if (minute % 130 === 100) due.add("c");
      // At another ten seconds of the minute each time.
      const seconds = 10 * (minute % 6);
      if (minute % 61 === 60)
        run.later(seconds, () =>
          run.farm(["farmed", "a", "other", "d"][Math.floor(minute / 61) % 4]!),
        );
      if (minute % 173 === 172) run.later(seconds, run.restart);
    });
    expectPlacesRespected(run.events);
    // And it gets a good part of the day.
    const second = run.events.filter(({ as }) => as === "second");
    expect(second.length).toBeGreaterThan(10 * 60);
    expect(run.source.sendEvent.mock.calls.length).toBeLessThanOrEqual(2 * 24 * 60);
  });
});

// Its bonus chest, claimed under Auto-claim channel points. The farmed channel's
// claims never wait for one of these.
describe("The second channel's bonus", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = (run: ReturnType<typeof scenario>) => run.env.rawController.settleBackgroundWork();
  // The minute of every claim for the channel.
  function claimsFor(run: ReturnType<typeof scenario>, login: string): number[] {
    const at: number[] = [];
    run.claim.mockImplementation(async ({ username }) => {
      if (username === login) at.push(Math.floor((Date.now() - START) / MINUTE));
      return true;
    });
    return at;
  }

  it("is looked for at the first event and every fifth after it, with one plain attempt", async () => {
    const run = scenario();
    const at = claimsFor(run, "a");
    await run.minutes(20, () => settle(run));
    await settle(run);
    expect(at).toEqual([2, 7, 12, 17]);
    for (const [, options] of run.claim.mock.calls)
      expect(options).toMatchObject({ bestEffort: true });
    expect(
      allDiagnostics(run.env).filter(({ message }) => message === "Claimed channel points for a"),
    ).toHaveLength(4);
  });

  it("is looked for three times less often while Twitch announces bonuses", async () => {
    const run = scenario();
    const at = claimsFor(run, "a");
    await run.env.controller.ensureAlarm();
    await settle(run);
    run.env.channelPointsPushController.claimsSubscribed = true;
    await run.minutes(33, () => settle(run));
    await settle(run);
    expect(at).toEqual([2, 17, 32]);
  });

  it("is left alone with Auto-claim channel points off", async () => {
    const run = scenario({ twitch: { autoClaimChannelPoints: false } });
    await run.minutes(20);
    await settle(run);
    expect(run.sentIn("a")).toEqual(range(2, 20));
    expect(run.claim).not.toHaveBeenCalled();
  });

  it("waits for the farmed channel's claim, and never holds one up", async () => {
    const run = scenario();
    const farmed = deferred<boolean>();
    const second = deferred<boolean>();
    run.claim.mockImplementation(async ({ username }) =>
      username === "a" ? second.promise : farmed.promise,
    );
    const names = () => run.claim.mock.calls.map(([{ username }]) => username);
    const job = run.env.controller.runTwitchChannelPointsClaim();
    await vi.waitFor(() => expect(names()).toEqual(["farmed"]));
    await run.minutes(3);
    expect(names()).toEqual(["farmed"]);
    farmed.resolve(true);
    await job;
    await vi.waitFor(() => expect(names()).toEqual(["farmed", "a"]));
    // The second channel's request is still out.
    await run.env.controller.runTwitchChannelPointsClaim();
    expect(names()).toEqual(["farmed", "a", "farmed"]);
    second.resolve(false);
    await settle(run);
  });

  it("reports a failed claim in the debug log only", async () => {
    const run = scenario();
    run.claim.mockRejectedValue(new SafeFetchError({ kind: "http_error", status: 403 }));
    const before = structuredClone(run.env.state);
    await run.minutes(20, () => settle(run));
    await settle(run);
    expect(run.env.state.authHealth).toEqual(before.authHealth);
    expect(run.env.state.criticalHealth).toEqual(before.criticalHealth);
    const failed = allDiagnostics(run.env).filter(({ message }) => message.includes("bonus"));
    expect(failed.length).toBeGreaterThan(0);
    expect(new Set(failed.map(({ level }) => level))).toEqual(new Set(["debug"]));
  });

  it("is claimed when Twitch announces it, but only for the channel watched now", async () => {
    const run = scenario();
    await run.env.controller.ensureAlarm();
    await settle(run);
    const push = run.env.channelPointsPushController;
    await run.minutes(3);
    await settle(run);
    run.claim.mockClear();
    push.emitClaim({ claimId: "claim-b", channelId: "b-id" });
    await settle(run);
    expect(run.claim).not.toHaveBeenCalled();

    push.emitClaim({ claimId: "claim-a", channelId: "a-id" });
    await settle(run);
    expect(run.claim).toHaveBeenCalledOnce();
    expect(run.claim).toHaveBeenCalledWith(
      expect.objectContaining({ username: "a", channelId: "a-id" }),
      expect.objectContaining({ claimId: "claim-a", channelId: "a-id", bestEffort: true }),
    );
  });

  it("does not keep an announced bonus of the farmed channel waiting", async () => {
    const run = scenario();
    await run.env.controller.ensureAlarm();
    await settle(run);
    await run.minutes(3);
    await settle(run);
    run.claim.mockClear();
    const second = deferred<boolean>();
    run.claim.mockImplementation(async ({ username }) =>
      username === "a" ? second.promise : true,
    );
    const push = run.env.channelPointsPushController;
    push.emitClaim({ claimId: "claim-a", channelId: "a-id" });
    await vi.waitFor(() => expect(run.claim).toHaveBeenCalledOnce());
    push.emitClaim({ claimId: "claim-farmed", channelId: "farmed-id" });
    await vi.waitFor(() => expect(run.claim).toHaveBeenCalledTimes(2));
    expect(run.claim.mock.calls[1]![1]).not.toHaveProperty("bestEffort");
    second.resolve(true);
    await settle(run);
  });

  it("names the channel it may claim for in every look", async () => {
    const run = scenario();
    await run.minutes(3);
    await settle(run);
    expect(run.claim).toHaveBeenCalledOnce();
    expect(run.claim.mock.calls[0]![1]).toMatchObject({ channelId: "a-id", bestEffort: true });
    expect(run.claim.mock.calls[0]![1]).not.toHaveProperty("claimId");
  });

  it("stores the balance the look answers with", async () => {
    const run = scenario();
    run.claim.mockImplementation(async (_channel, options) => {
      const accountId = run.env.state.authHealth.twitch.accountId!;
      options?.onBalance?.({ login: "a", channelId: "a-id", accountId, points: 730 });
      return false;
    });
    await run.minutes(3);
    await settle(run);
    expect(run.env.state.channelPointsBalances?.twitch?.channels.a).toMatchObject({ points: 730 });
  });

  it("is not claimed for a live connection that was replaced while it waited", async () => {
    const run = scenario();
    await run.env.controller.ensureAlarm();
    await settle(run);
    await run.minutes(3);
    await settle(run);
    run.claim.mockClear();
    const farmed = deferred<boolean>();
    run.claim.mockImplementation(async () => farmed.promise);
    const job = run.env.controller.runTwitchChannelPointsClaim();
    await vi.waitFor(() => expect(run.claim).toHaveBeenCalledOnce());
    run.env.channelPointsPushController.emitClaim({ claimId: "claim-a", channelId: "a-id" });
    // The notice is read and waits for the farmed channel's claim.
    await new Promise((resolve) => setTimeout(resolve, 0));
    Object.assign(run.env.twitch, { channelPointsPushRevision: Symbol("replaced") });
    farmed.resolve(true);
    await job;
    await settle(run);
    expect(run.claim).toHaveBeenCalledOnce();
  });

  it("is claimed once after a look that was already under way when Twitch announced it", async () => {
    const run = scenario();
    await run.env.controller.ensureAlarm();
    await settle(run);
    const look = deferred<boolean>();
    run.claim.mockImplementation(async (_channel, options) =>
      options?.claimId ? true : look.promise,
    );
    await run.minutes(3);
    await vi.waitFor(() => expect(run.claim).toHaveBeenCalledOnce());
    const push = run.env.channelPointsPushController;
    push.emitClaim({ claimId: "claim-a", channelId: "a-id" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Twitch can repeat an announcement.
    push.emitClaim({ claimId: "claim-a", channelId: "a-id" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run.claim).toHaveBeenCalledOnce();
    look.resolve(false);
    await settle(run);
    expect(run.claim.mock.calls.map(([, options]) => options?.claimId)).toEqual([
      undefined,
      "claim-a",
    ]);
  });

  it.each(["was blocked", "became the farmed one"])(
    "is not claimed when its channel %s while it waited",
    async (change) => {
      const run = scenario();
      await run.env.controller.ensureAlarm();
      await settle(run);
      await run.minutes(3);
      await settle(run);
      run.claim.mockClear();
      const farmed = deferred<boolean>();
      run.claim.mockImplementation(async () => farmed.promise);
      const job = run.env.controller.runTwitchChannelPointsClaim();
      await vi.waitFor(() => expect(run.claim).toHaveBeenCalledOnce());
      run.env.channelPointsPushController.emitClaim({ claimId: "claim-a", channelId: "a-id" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (change === "was blocked") run.env.settings.platform.twitch.excludedChannels = ["a"];
      else run.farm("a");
      farmed.resolve(true);
      await job;
      await settle(run);
      expect(run.claim).toHaveBeenCalledOnce();
    },
  );

  it("is dropped when the option is turned off, and the farmed channel's claim goes on", async () => {
    const run = scenario();
    const farmed = deferred<boolean>();
    const second = deferred<boolean>();
    const signals = new Map<string, AbortSignal | undefined>();
    run.claim.mockImplementation(async ({ username }, options) => {
      signals.set(username, options?.signal);
      return username === "a" ? second.promise : farmed.promise;
    });
    await run.minutes(3);
    await vi.waitFor(() => expect(signals.has("a")).toBe(true));
    const job = run.env.controller.runTwitchChannelPointsClaim();
    await vi.waitFor(() => expect(signals.has("farmed")).toBe(true));
    const saved = run.env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { platform: { twitch: { watchlistSecondChannel: false } } },
    });
    await vi.waitFor(() => expect(signals.get("a")?.aborted).toBe(true));
    expect(signals.get("farmed")?.aborted).toBe(false);
    second.resolve(false);
    farmed.resolve(true);
    await Promise.all([job, saved]);
    await settle(run);
  });
});
