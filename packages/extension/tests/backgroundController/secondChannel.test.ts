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
const id = (login: string) => `${login}-id`;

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
  const events: Array<{ login: string; at: number }> = [];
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
      events.push({ login, at: Date.now() });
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

  // One minute: the farmed channel's own event, then the lane's job.
  async function minutes(count: number, each?: (minute: number) => void | Promise<void>) {
    for (let minute = 0; minute < count; minute += 1) {
      const { env } = runtime;
      env.state.watchlistStatus = { twitch: poll() };
      await each?.(minute);
      const watching = runtime.env.state.sessions.twitch;
      if (watching.status === "watching" && watching.watchMode === "tabless") {
        if (!runtime.gate()) await runtime.env.controller.runWatchHeartbeat();
        const login = watching.channel!.username;
        if (runtime.gate()!(id(login))) events.push({ login, at: Date.now() });
        else refused.push(Date.now());
      }
      vi.setSystemTime(Date.now() + 10_000);
      await runtime.env.controller.runJob(WATCH_STREAK_ALARM_NAME);
      vi.setSystemTime(Date.now() + MINUTE - 10_000);
    }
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

// Twitch credits two channels: whatever it goes by, the farmed channel keeps
// its credit while it is one of the last two channels it heard of.
function expectFarmedNeverThird(
  events: ReadonlyArray<{ login: string; at: number }>,
  farmed: (at: number) => string | undefined,
  streaks: ReadonlySet<string> = new Set(),
) {
  for (const [index, event] of events.entries()) {
    if (event.login === farmed(event.at) || streaks.has(event.login)) continue;
    const recent = eventsWithin(events, index, 115_000).map(({ login }) => login);
    if (new Set(recent).size > 2) expect(recent).toEqual("two channels at most");
  }
}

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
      expectFarmedNeverThird(events, () => "farmed");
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
    expectFarmedNeverThird(events, () => "farmed");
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
    expectFarmedNeverThird(events, () => "farmed");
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
    expectFarmedNeverThird(events, (at) => (at < START + 10 * MINUTE ? "farmed" : "next"));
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
    expectFarmedNeverThird(events, () => "farmed");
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
    const farmedAt: Array<{ from: number; login: string }> = [{ from: START, login: "farmed" }];
    await run.minutes(24 * 60, (minute) => {
      const { watchlist, due } = run;
      // Deterministic, and with periods that keep meeting in new ways.
      if (minute % 47 === 13) watchlist.a!.live = !(watchlist.a!.live ?? true);
      if (minute % 71 === 5) watchlist.b!.live = !(watchlist.b!.live ?? true);
      if (minute % 90 === 30) due.add(`streak${minute}`);
      if (minute % 90 === 45) due.clear();
      if (minute % 130 === 100) due.add("c");
      if (minute % 61 === 60) {
        const login = ["farmed", "a", "other", "d"][Math.floor(minute / 61) % 4]!;
        run.farm(login);
        farmedAt.push({ from: Date.now(), login });
      }
      if (minute % 173 === 172) run.restart();
    });
    const farmedNow = (at: number) => farmedAt.filter(({ from }) => from <= at).at(-1)?.login;
    const streaks = new Set(
      run.events.map(({ login }) => login).filter((login) => login.startsWith("streak")),
    ).add("c");
    expectFarmedNeverThird(run.events, farmedNow, streaks);
    // One event a channel a minute, whoever sends it.
    const doubled = run.events.filter(
      ({ login }, index) =>
        eventsWithin(run.events, index, 50_000).filter((other) => other.login === login).length > 1,
    );
    expect(doubled).toEqual([]);
    // And it gets a good part of the day.
    const second = run.events.filter(
      ({ login, at }) => login !== farmedNow(at) && !streaks.has(login),
    );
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
});
