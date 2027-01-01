import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { HeartbeatResult, TablessWatchController } from "@lurkloot/core/tablessWatch";
import {
  allDiagnostics,
  campaign,
  channel,
  deferred,
  fakeTablessWatcher,
  farming,
  harness,
} from "../helpers/backgroundController";

// The one check a tabless watcher asks for when it finds its stream over.

const MINUTE = 60_000;
const OVER: HeartbeatResult = { ok: false, live: false, streamEnded: true };

describe("a stream the watcher finds over", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-02T12:00:00.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // A watch on the first of two channels, with a poll every `pollMinutes`. The
  // CLI's host, so a failing heartbeat never moves the watch to a tab.
  async function watching(
    pollMinutes: number,
    { platform = "kick", browserTabs = false }: { platform?: Platform; browserTabs?: boolean } = {},
  ) {
    const settings = farming(structuredClone(DEFAULT_SETTINGS));
    settings.tablessMode = true;
    settings.pollIntervalMinutes = pollMinutes;
    settings.platform[platform === "kick" ? "twitch" : "kick"].enabled = false;
    settings.platform.twitch.watchlistChannels = [];
    settings.platform.kick.watchlistChannels = [];
    const env = harness(settings, { capabilities: { browserTabs } });
    const adapter = env[platform];
    const named = (username: string) =>
      channel(platform, { username, url: `https://kick.com/${username}` });
    const world = {
      minutes: 0,
      // What the platform says about the first channel, and what its watcher does.
      live: true,
      result: (): HeartbeatResult => ({ ok: true, live: true }),
      refreshes: 0,
    };
    const session = () => env.state.sessions[platform];
    const watcher = fakeTablessWatcher(async () => world.result(), platform);
    adapter.supportsTabless = true;
    adapter.createTablessWatcher = () => watcher as unknown as TablessWatchController;
    adapter.refreshCampaigns = vi.fn(async () => {
      world.refreshes += 1;
      const base = campaign(platform);
      const reward = { ...base.rewards[0]!, requiredMinutes: 6_000, watchedMinutes: world.minutes };
      return [{ ...base, rewards: [reward] }];
    });
    adapter.listCandidateChannels = vi.fn(async () =>
      ["first", "second"].map(named).filter(({ username }) => username !== "first" || world.live),
    );
    adapter.checkChannel = vi.fn(async (candidate) => ({
      live: candidate.username !== "first" || world.live,
      categoryMatches: true,
      candidate,
    }));
    await env.controller.tick([platform], "alarm");
    expect(session()).toMatchObject({ status: "watching", channel: { username: "first" } });
    let elapsed = 0;
    // A minute of both schedules. The heartbeat is due half a minute after the
    // poll, as it is when the watch started between two polls.
    const minute = async () => {
      elapsed += 1;
      vi.setSystemTime(Date.now() + MINUTE / 2);
      if (world.live) world.minutes += 1;
      await env.controller.runWatchHeartbeat();
      await env.controller.settleBackgroundWork();
      vi.setSystemTime(Date.now() + MINUTE / 2);
      if (elapsed % pollMinutes === 0) await env.controller.tick([platform], "alarm");
      await env.controller.settleBackgroundWork();
    };
    // Minutes until the watch is on another channel.
    const minutesToLeave = async () => {
      for (let waited = 1; waited <= 60; waited += 1) {
        await minute();
        if (session().channel?.username !== "first") return waited;
      }
      return Number.POSITIVE_INFINITY;
    };
    // Ticks beyond the first one and the polls.
    const extraTicks = () => world.refreshes - 1 - Math.floor(elapsed / pollMinutes);
    return { env, world, watcher, session, minute, minutesToLeave, extraTicks };
  }

  // The guard: how long a watch sits on a stream that ended. Its first reading
  // comes from the check instead of the next poll.
  it.each([
    [5, 15, 10],
    [15, 45, 30],
  ])(
    "leaves one poll sooner at a %d-minute interval",
    async (pollMinutes, minutesBefore, minutesNow) => {
      const run = async (over: HeartbeatResult) => {
        const { world, minutesToLeave, extraTicks } = await watching(pollMinutes);
        world.live = false;
        world.result = () => over;
        return [await minutesToLeave(), extraTicks()];
      };

      await expect(run({ ok: false, live: false })).resolves.toEqual([minutesBefore, 0]);
      await expect(run(OVER)).resolves.toEqual([minutesNow, 1]);
    },
  );

  it("leaves the default one-minute interval as it was", async () => {
    const run = async (over: HeartbeatResult) => {
      const { world, minutesToLeave, extraTicks } = await watching(1);
      world.live = false;
      world.result = () => over;
      return [await minutesToLeave(), extraTicks()];
    };

    await expect(run({ ok: false, live: false })).resolves.toEqual([3, 0]);
    await expect(run(OVER)).resolves.toEqual([3, 0]);
  });

  it("stays on a channel its watcher wrongly calls offline, after one check", async () => {
    const { world, session, minute, extraTicks } = await watching(15);
    world.result = () => OVER;

    for (let waited = 0; waited < 6 * 60; waited += 1) await minute();

    expect(session()).toMatchObject({ channel: { username: "first" }, offlineChecks: 0 });
    expect(extraTicks()).toBe(1);
  });

  // Minutes that stand still are a stall only from poll to poll. The check can
  // come seconds after one, so it must not be the reading that ends the watch.
  it("counts no stalled progress in the check, and the next poll still does", async () => {
    const { env, world, session } = await watching(15);
    const poll = async () => {
      vi.setSystemTime(Date.now() + 15 * MINUTE);
      await env.controller.tick(["kick"], "alarm");
      await env.controller.settleBackgroundWork();
    };
    // The first one only reads where the minutes stand.
    for (let polls = 0; polls < 3; polls += 1) await poll();
    expect(env.settings.offlineRetryLimit).toBe(3);
    expect(session()).toMatchObject({ channel: { username: "first" }, noProgressChecks: 2 });

    world.result = () => OVER;
    vi.setSystemTime(Date.now() + MINUTE);
    await env.controller.runWatchHeartbeat();
    await env.controller.settleBackgroundWork();
    expect(world.refreshes).toBe(5);
    expect(session()).toMatchObject({ channel: { username: "first" }, noProgressChecks: 2 });

    await poll();
    expect(session().channel?.username).toBe("second");
  });

  it("stays on a channel that flaps, and asks no second time", async () => {
    const { world, session, minute, extraTicks } = await watching(5);

    // Two minutes offline in every ten, for six hours.
    for (let waited = 0; waited < 6 * 60; waited += 1) {
      world.live = waited % 10 < 2 || waited % 10 > 3;
      world.result = () => (world.live ? { ok: true, live: true } : OVER);
      await minute();
    }

    expect(session().channel?.username).toBe("first");
    expect(extraTicks()).toBe(1);
  });

  it("opens no more tabs while the watcher keeps saying so for hours", async () => {
    const opens = async (over: HeartbeatResult) => {
      const { env, world, minute } = await watching(15, { browserTabs: true });
      world.result = () => over;
      for (let waited = 0; waited < 6 * 60; waited += 1) await minute();
      const tabs = new Set(
        env.watchTabs.kick.open.mock.calls.map(([target, session]) =>
          session?.tabId === undefined ? `${target.url} new` : target.url,
        ),
      );
      return [env.watchTabs.kick.open.mock.calls.length, tabs.size];
    };

    const [calls, tabs] = await opens(OVER);
    const [callsBefore, tabsBefore] = await opens({ ok: false, live: false });
    expect(calls).toBeLessThanOrEqual(callsBefore!);
    expect(tabs).toBe(tabsBefore);
  });

  it("asks again for the next watch", async () => {
    const { world, session, minute, extraTicks } = await watching(15);
    world.result = () => OVER;
    world.live = false;
    while (session().channel?.username === "first") await minute();
    expect(extraTicks()).toBe(1);

    // Its first heartbeat is due a minute after the poll that chose it.
    await minute();
    await minute();
    expect(session().channel?.username).toBe("second");
    expect(extraTicks()).toBe(2);
  });

  it("keeps the next watch's check when the watch changes while its end is reported", async () => {
    const { env, world, session } = await watching(15);
    const [reporting, released] = [deferred<void>(), deferred<void>()];
    env.reportEvents.mockImplementation(async (events) => {
      const heartbeat = events.some(
        (event) => event.category === "diagnostic" && event.message.includes("heartbeat timing"),
      );
      if (!heartbeat || world.refreshes !== 1) return;
      reporting.resolve();
      await released.promise;
    });
    world.result = () => OVER;
    vi.setSystemTime(Date.now() + MINUTE);
    const heartbeat = env.controller.runWatchHeartbeat();
    await reporting.promise;
    vi.mocked(env.kick.checkChannel).mockImplementation(async (candidate) => ({
      live: true,
      categoryMatches: candidate.username !== "first",
      candidate,
    }));
    await env.controller.tick(["kick"], "alarm");
    expect(session().channel?.username).toBe("second");
    released.resolve();
    await heartbeat;
    await env.controller.settleBackgroundWork();
    // The stream that ended is no longer watched: there is nothing to check.
    expect(world.refreshes).toBe(2);

    vi.setSystemTime(Date.now() + MINUTE);
    await env.controller.runWatchHeartbeat();
    await env.controller.settleBackgroundWork();
    expect(session().channel?.username).toBe("second");
    expect(world.refreshes).toBe(3);
  });

  it("asks nothing once the engine is shut down", async () => {
    const { env, world, extraTicks } = await watching(15);
    world.result = () => {
      env.controller.shutdown();
      return OVER;
    };
    vi.setSystemTime(Date.now() + MINUTE);
    await env.controller.runWatchHeartbeat();
    await env.controller.settleBackgroundWork();

    expect(extraTicks()).toBe(0);
  });

  it("asks nothing when the heartbeat fails or the platform reports stream ends itself", async () => {
    const { world, minute, extraTicks, env } = await watching(15, { platform: "twitch" });
    world.result = () => ({ ok: false, live: false, message: "offline" });
    for (let waited = 0; waited < 5; waited += 1) await minute();
    world.result = () => {
      throw new Error("HTTP 503");
    };
    for (let waited = 0; waited < 5; waited += 1) await minute();

    expect(extraTicks()).toBe(0);
    expect(allDiagnostics(env).some(({ message }) => message.includes("outcome=failed"))).toBe(
      true,
    );
  });
});
