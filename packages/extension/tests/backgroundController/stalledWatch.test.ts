import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelCandidate, DropCampaign, Platform } from "@lurkloot/shared/models";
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
// its lock. What another writer saves in between, a heartbeat result above all,
// must not cost the check it makes of the current watch: a channel that earns
// nothing would be watched forever. Only Date is faked, and the minutes the
// campaign reports are the ones a healthy heartbeat earned.

const START = "2026-12-01T12:00:00.000Z";
const LIMIT = DEFAULT_SETTINGS.offlineRetryLimit;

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
  async function watching(usernames: string[], { tabless = true } = {}) {
    const settings = farming(structuredClone(DEFAULT_SETTINGS));
    const other: Platform = platform === "twitch" ? "kick" : "twitch";
    settings.platform[other].enabled = false;
    settings.platform.twitch.watchlistChannels = [];
    settings.platform.kick.watchlistChannels = [];
    settings.tablessMode = tabless;
    const env = harness(settings, tabless ? { capabilities: { browserTabs: false } } : {});
    const adapter = env[platform];
    const world = {
      minutes: 10,
      offline: new Set<string>(),
      // Whether a heartbeat on a channel is accepted, and whether it earns.
      accepts: (_username: string): boolean => true,
      earns: (_username: string): boolean => true,
      duringRefresh: async (): Promise<void> => undefined,
    };
    const drops = (): DropCampaign => {
      const base = campaign(platform);
      const reward = { ...base.rewards[0]!, requiredMinutes: 6_000, watchedMinutes: world.minutes };
      return { ...base, endsAt: "2027-12-01T00:00:00.000Z", rewards: [reward] };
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
      const read = [drops()];
      await world.duringRefresh();
      return read;
    });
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
    const minute = async () => {
      vi.setSystemTime(Date.now() + 60_000);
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

  it("counts a watch tab that stopped playing during the refresh", async () => {
    const { world, session, minute, report } = await watching(["one"], { tabless: false });
    world.duringRefresh = async () => {
      world.minutes += 1;
      await report(true);
    };
    for (let i = 0; i < 3; i += 1) await minute();
    expect(session()).toMatchObject({ watchMode: "tab", playbackChecks: 0 });

    world.duringRefresh = async () => {
      await report(false);
    };
    await minute();

    expect(session().playbackChecks).toBe(1);
  });
});
