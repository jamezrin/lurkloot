import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelCandidate, DropCampaign, DropReward, Platform } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { TablessWatchController } from "@lurkloot/core/tablessWatch";
import {
  allDiagnostics,
  campaign,
  channel,
  deferred,
  fakeTablessWatcher,
  farming,
  harness,
} from "../helpers/backgroundController";

// A tick reads the session, refreshes discovery for seconds, and only then takes
// its lock. On a host without tabs, what another writer saves in between, a
// heartbeat result above all, must not cost the check it makes of the current
// watch: a channel that earns nothing would be watched forever. Only Date is
// faked, and the minutes the campaign reports are the ones a heartbeat earned.

const START = "2026-12-01T12:00:00.000Z";
const LIMIT = DEFAULT_SETTINGS.offlineRetryLimit;

// Plans of two hours each. Raise it to search for a counterexample.
const SEEDS = 5;

const finishedReward: DropReward = {
  id: "done",
  name: "Done",
  requiredMinutes: 5,
  watchedMinutes: 5,
  status: "claimable",
};

const seeded = (state: number) => () => {
  state = (state * 48_271) % 2_147_483_647;
  return state / 2_147_483_647;
};

const many = Array.from({ length: 40 }, (_, i) => `channel${i}`);

const moves = (watched: readonly (string | undefined)[]): number =>
  watched.filter((username, i) => i > 0 && username !== watched[i - 1]).length;

describe.each(["twitch", "kick"] as const)("a stalled watch on %s", (platform) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const named = (username: string): ChannelCandidate =>
    channel(platform, { username, displayName: username, url: `https://example.com/${username}` });

  // A host without tabs, so a failing heartbeat has no watch tab to fall back
  // to, farming one campaign on the first of the channels named.
  async function watching(
    usernames: string[],
    { tabless = true, tabs = false, watchlist = false } = {},
  ) {
    const settings = farming(structuredClone(DEFAULT_SETTINGS));
    const other: Platform = platform === "twitch" ? "kick" : "twitch";
    settings.platform[other].enabled = false;
    settings.platform.twitch.watchlistChannels = [];
    settings.platform.kick.watchlistChannels = [];
    if (watchlist) settings.platform[platform].watchlistChannels = usernames;
    settings.watchPauseSchedule = {
      ...DEFAULT_SETTINGS.watchPauseSchedule,
      enabled: true,
      start: "22:00",
      end: "06:00",
      timeZone: "UTC",
    };
    settings.tablessMode = tabless;
    const env = harness(settings, tabs ? {} : { capabilities: { browserTabs: false } });
    const adapter = env[platform];
    const world = {
      minutes: 10,
      offline: new Set<string>(),
      // Whether a heartbeat on a channel is accepted, and whether it earns.
      accepts: (_username: string): boolean => true,
      earns: (_username: string): boolean => true,
      // The minutes the platform reports, which can lag behind the earned ones.
      shown: (): number => world.minutes,
      // Rewards of the campaign ahead of the one being earned.
      finished: [] as DropReward[],
      campaigns: (): DropCampaign[] => [drops()],
      duringRefresh: async (): Promise<void> => undefined,
    };
    const drops = (): DropCampaign => {
      const base = campaign(platform);
      const reward = { ...base.rewards[0]!, requiredMinutes: 6_000, watchedMinutes: world.shown() };
      return { ...base, endsAt: "2027-12-01T00:00:00.000Z", rewards: [...world.finished, reward] };
    };
    const session = () => env.state.sessions[platform];
    const watcher = fakeTablessWatcher(async () => {
      const username = session().channel!.username;
      if (world.earns(username)) world.minutes += 1;
      return { ok: world.accepts(username), live: true };
    }, platform);
    adapter.supportsTabless = tabless;
    adapter.createTablessWatcher = () => watcher as unknown as TablessWatchController;
    vi.mocked(adapter.refreshCampaigns).mockImplementation(async () => {
      // Read before what lands meanwhile, like a refresh that takes seconds.
      const read = world.campaigns();
      await world.duringRefresh();
      return read;
    });
    if (watchlist) world.campaigns = () => [];
    vi.mocked(adapter.listCandidateChannels).mockImplementation(async () => usernames.map(named));
    vi.mocked(adapter.checkChannel).mockImplementation(async (candidate) => ({
      live: !world.offline.has(candidate.username),
      categoryMatches: true,
      candidate,
    }));
    const tick = async () => {
      await env.controller.tick([platform], "alarm");
      await env.controller.settleBackgroundWork();
    };
    await tick();
    expect(session()).toMatchObject({ status: "watching", channel: { username: usernames[0] } });
    // One minute of the schedule: the tick, with the heartbeat that is due
    // landing inside its refresh.
    world.duringRefresh = () => env.controller.runWatchHeartbeat();
    const minute = async (beforeTick?: () => Promise<void>) => {
      vi.setSystemTime(Date.now() + 60_000);
      await beforeTick?.();
      await tick();
      return session().channel?.username;
    };
    // What the watch tab's player says.
    const report = (playing: boolean) =>
      env.controller.handleMessage(
        {
          type: "playbackTelemetry",
          platform,
          telemetry: {
            href: "https://example.com/one",
            videoCount: 1,
            playingVideoCount: playing ? 1 : 0,
            mutedVideoCount: 1,
          },
        } as never,
        { tab: { id: session().tabId, url: "https://example.com/one" } } as never,
      );
    return { env, adapter, world, session, tick, minute, report };
  }

  it("leaves a channel that earns nothing while its heartbeats fail during every refresh", async () => {
    const { world, minute } = await watching(["dead", "live"]);
    world.accepts = world.earns = (username) => username !== "dead";

    const watched: (string | undefined)[] = [];
    for (let i = 0; i < 4 * 60; i += 1) watched.push(await minute());

    expect(watched.slice(0, LIMIT + 1)).toContain("live");
    // It stays away, but for the retry once a hold has ended.
    const wasted = watched.filter((username) => username === "dead").length;
    expect(wasted).toBeLessThanOrEqual(2 * LIMIT);
    expect(world.minutes).toBeGreaterThan(4 * 60 - 2 * (LIMIT + 1));
  });

  it("leaves a channel that is offline while its heartbeats fail during every refresh", async () => {
    const { world, session, minute } = await watching(["gone", "live"]);
    world.accepts = world.earns = (username) => username !== "gone";
    world.offline.add("gone");

    for (let checks = 1; checks < LIMIT; checks += 1) {
      expect(await minute()).toBe("gone");
      expect(session().offlineChecks).toBe(checks);
    }
    expect(await minute()).toBe("live");
  });

  it("keeps a channel that earns although every other heartbeat fails", async () => {
    const { world, session, minute } = await watching(["flapping", "other"]);
    let beats = 0;
    world.earns = () => (beats += 1) % 2 === 0;
    world.accepts = () => beats % 2 === 0;

    for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("flapping");
    expect(world.minutes).toBeGreaterThan(100);
    expect(session().noProgressChecks).toBeLessThan(LIMIT);
  });

  it("keeps a channel that earns although every heartbeat is reported as failed", async () => {
    const { world, minute } = await watching(["earning", "other"]);
    world.accepts = () => false;

    for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("earning");
  });

  // Ticks of one platform never overlap (#519), so the check of a refresh is
  // only ever counted by the tick that made it.
  it("counts one check for a refresh however many ticks were asked for during it", async () => {
    const { env, adapter, world, session, tick, minute } = await watching(["dead", "live"]);
    // The first reading is only what later ones are compared with.
    await minute();
    world.accepts = world.earns = () => false;
    await minute();
    expect(session().noProgressChecks).toBe(0);
    vi.setSystemTime(Date.now() + 60_000);
    vi.mocked(adapter.refreshCampaigns).mockClear();
    const reading = deferred<void>();
    world.duringRefresh = async () => {
      await env.controller.runWatchHeartbeat();
      await reading.promise;
    };

    const asked = [tick(), tick(), tick()];
    await vi.waitFor(() => expect(session().lastHeartbeatOk).toBe(false));
    asked.push(tick());
    expect(session().noProgressChecks).toBe(0);
    reading.resolve();
    await Promise.all(asked);

    // The tick that ran, and the one the rest were merged into: two refreshes, two checks.
    expect(adapter.refreshCampaigns).toHaveBeenCalledTimes(2);
    expect(session()).toMatchObject({ channel: { username: "dead" }, noProgressChecks: 2 });
  });

  // The one way two ticks decide from the same refresh to count it: the first
  // lost its commit, and with it the check.
  it("counts one check when a tick is superseded and re-selects from the same refresh", async () => {
    const { env, adapter, world, session, minute, report } = await watching(["one", "two"], {
      tabless: false,
      tabs: true,
    });
    world.duringRefresh = async () => {
      await report(true);
    };
    for (let i = 0; i < 2; i += 1) await minute();
    const before = session().noProgressChecks ?? 0;
    vi.mocked(adapter.refreshCampaigns).mockClear();
    env.watchTabs[platform].open.mockImplementationOnce(async () => {
      // Another writer changes the session while the tick's effects run.
      const touched = { ...session(), startMinutes: 1 };
      await env.deps.saveState({
        ...env.state,
        sessions: { ...env.state.sessions, [platform]: touched },
      });
      await report(false);
      return { tabId: session().tabId!, managedByExtension: true };
    });

    await minute();

    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Tick superseded before publication: the watch session changed",
    );
    expect(adapter.refreshCampaigns).toHaveBeenCalledTimes(1);
    expect(session().noProgressChecks).toBe(before + 1);
  });

  describe("keeps a watch that earns, whatever its heartbeats say", () => {
    const flapping = (world: { accepts: (username: string) => boolean }) => {
      let beats = 0;
      world.accepts = () => (beats += 1) % 2 === 0;
    };

    it.each([
      ["two minutes late", (minutes: number) => Math.max(10, minutes - 2)],
      ["three at a time", (minutes: number) => minutes - (minutes % 3)],
    ])("with its minutes reported %s", async (_label, shown) => {
      const { world, minute } = await watching(["earning", "other"]);
      flapping(world);
      world.shown = () => shown(world.minutes);

      for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("earning");
    });

    it("with a finished reward that cannot be claimed yet", async () => {
      const { env, world, minute } = await watching(["earning", "other"]);
      flapping(world);
      vi.mocked(env[platform].claimReward).mockResolvedValue(false);
      world.finished = [finishedReward];

      for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("earning");
    });

    it("with a channel the user moved to by hand", async () => {
      const { env, world, session, minute } = await watching(["first", "second"]);
      world.duringRefresh = async () => undefined;
      await env.controller.handleMessage({
        type: "switchChannel",
        platform,
        channel: session().channel!.username,
      } as never);
      expect(session().channel?.username).toBe("second");
      flapping(world);
      world.duringRefresh = () => env.controller.runWatchHeartbeat();

      for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("second");
    });

    it("until a daily pause begins during a refresh, and not again before it ends", async () => {
      const { env, world, session, minute } = await watching(["earning", "other"]);
      flapping(world);
      await minute();
      world.duringRefresh = async () => {
        vi.setSystemTime("2026-12-01T22:00:10.000Z");
        await env.controller.runWatchHeartbeat();
      };
      vi.setSystemTime("2026-12-01T21:58:50.000Z");
      await minute();
      world.duringRefresh = () => env.controller.runWatchHeartbeat();

      for (let i = 0; i < 60; i += 1) {
        await minute();
        expect(session()).toMatchObject({ status: "paused", reasonCode: "scheduled_pause" });
        expect(session().channel).toBeUndefined();
      }
    });

    it("on a Watchlist channel, which has no drop to earn", async () => {
      const { world, session, minute } = await watching(["watchlisted"], { watchlist: true });
      world.accepts = world.earns = () => false;

      for (let i = 0; i < 4 * 60; i += 1) expect(await minute()).toBe("watchlisted");
      expect(session()).toMatchObject({ status: "watching", noProgressChecks: 0 });
    });
  });

  // A heartbeat that lands before the refresh is there when the tick reads the
  // session, so that tick never has to select again. It is what one that lands
  // during the refresh must come to, whatever the channels and minutes do.
  it("decides the same whether a heartbeat lands before the refresh or during it", async () => {
    let left = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = seeded(seed * 7_919);
      const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
      const names = ["a", "b", "c", "d"];
      const plan = {
        late: pick([0, 0, 1, 2, 4]),
        lump: pick([1, 1, 2, 3, 5]),
        // Minutes of every hour in which the campaign earns at all.
        window: pick([60, 60, 30]),
        claimable: random() < 0.3,
        // Per channel, how often a heartbeat is accepted and earns, and per
        // half hour whether the channel is live.
        accepts: names.map(() => pick([1, 1, 0.5, 0])),
        earns: names.map(() => pick([1, 1, 0.5, 0])),
        live: names.map(() => Array.from({ length: 5 }, () => random() < 0.8)),
        rolls: Array.from({ length: 121 }, () => [random(), random()] as const),
      };
      const run = async (during: boolean): Promise<string[]> => {
        vi.setSystemTime(START);
        const { env, world, session, minute } = await watching(names);
        vi.mocked(env[platform].claimReward).mockResolvedValue(false);
        if (plan.claimable) world.finished = [finishedReward];
        const earned = [world.minutes];
        let now = 0;
        const of = (username: string) => names.indexOf(username);
        world.accepts = (username) => plan.rolls[now]![0] < plan.accepts[of(username)]!;
        world.earns = (username) =>
          !world.offline.has(username)
          && now % 60 < plan.window
          && plan.rolls[now]![1] < plan.earns[of(username)]!;
        world.shown = () => {
          const at = Math.max(0, now - 1 - plan.late);
          return earned[at - (at % plan.lump)]!;
        };
        const beat = () => env.controller.runWatchHeartbeat();
        world.duringRefresh = during ? beat : async () => undefined;
        const trace: string[] = [];
        for (now = 1; now <= 120; now += 1) {
          names.forEach((name, i) => {
            if (plan.live[i]![Math.floor(now / 30)]) world.offline.delete(name);
            else world.offline.add(name);
          });
          await minute(during ? undefined : beat);
          earned[now] = world.minutes;
          const { status, channel, offlineChecks, noProgressChecks } = session();
          trace.push([now, status, channel?.username, offlineChecks, noProgressChecks].join(" "));
        }
        return trace;
      };
      const before = await run(false);
      expect(await run(true), `seed ${seed}`).toEqual(before);
      left += moves(before.map((line) => line.split(" ")[2]));
    }
    // The plans do make it move.
    expect(left).toBeGreaterThan(SEEDS);
  }, 30_000);

  it("moves at most once per check limit while every channel is dead", async () => {
    const { world, minute } = await watching(many);
    world.accepts = world.earns = () => false;

    const watched: (string | undefined)[] = [];
    for (let i = 0; i < 6 * 60; i += 1) watched.push(await minute());

    for (let from = 0; from < watched.length; from += 60)
      expect(moves(watched.slice(from, from + 60))).toBeLessThanOrEqual(60 / LIMIT);
  });

  it.each([
    ["the whole network", true],
    ["everything but the sign-in check", false],
  ])("stays put while %s is down for hours", async (_label, whole) => {
    const { env, world, session, minute } = await watching(many);
    const adapter = env[platform];
    const health = vi.mocked(adapter.checkAuthHealth).getMockImplementation()!;
    const refresh = vi.mocked(adapter.refreshCampaigns).getMockImplementation()!;
    for (let i = 0; i < 5; i += 1) await minute();
    world.accepts = world.earns = () => false;
    // A flat reading has discovery list the other channels, so the last
    // refresh that worked offers somewhere to go.
    for (let i = 0; i < 3; i += 1) await minute();
    expect(session()).toMatchObject({ channel: { username: "channel0" }, noProgressChecks: 2 });
    if (whole)
      vi.mocked(adapter.checkAuthHealth).mockResolvedValue({
        status: "unavailable",
        reasonCode: "network_unavailable",
      });
    vi.mocked(adapter.refreshCampaigns).mockImplementation(async () => {
      await world.duringRefresh();
      throw new TypeError("fetch failed");
    });

    const watched: (string | undefined)[] = ["channel0"];
    for (let i = 0; i < 6 * 60; i += 1) watched.push((await minute()) ?? watched.at(-1));
    // Once at most, for the check that was due when it went down.
    expect(moves(watched)).toBeLessThanOrEqual(1);

    world.accepts = world.earns = () => true;
    vi.mocked(adapter.checkAuthHealth).mockImplementation(health);
    vi.mocked(adapter.refreshCampaigns).mockImplementation(refresh);
    const before = world.minutes;
    for (let i = 0; i < 45; i += 1) await minute();
    expect(session().status).toBe("watching");
    expect(world.minutes).toBeGreaterThan(before + 5);
  });

  // Where tabs exist, failed heartbeats end in a watch tab, and each move to
  // another channel starts their count over. Tabless may be what is broken.
  it("reaches the tab fallback of a host with tabs when tabless works on no channel", async () => {
    const { world, session, minute } = await watching(many, { tabs: true });
    world.accepts = world.earns = () => false;

    for (let i = 0; i < DEFAULT_SETTINGS.tablessFallbackFailureLimit + 1; i += 1) await minute();

    expect(session()).toMatchObject({ watchMode: "tab", channel: { username: "channel0" } });
  });
});
