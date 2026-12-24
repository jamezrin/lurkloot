import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordManagedTabOpen,
  TAB_CHURN_LIMIT,
  TAB_CHURN_WINDOW_MS,
} from "@lurkloot/core/criticalHealth";
import type { ChannelCheckRequest } from "@lurkloot/core/adapter";
import type { ChannelSwitchResult } from "@lurkloot/shared/messages";
import type { ChannelCandidate, DropCampaign, Platform } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  allDiagnostics,
  campaign,
  channel,
  deferred,
  farming,
  harness,
} from "../helpers/backgroundController";

// Moving a drop to another channel at the user's request (#1456), through the
// message the popup sends. Only Date is faked, so the holds are deterministic.

const START = "2026-12-01T12:00:00.000Z";
const MINUTE = 60_000;

describe.each(["twitch", "kick"] as const)("switch channel on %s", (platform) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const named = (username: string): ChannelCandidate =>
    channel(platform, { username, displayName: username, url: `https://example.com/${username}` });

  // One campaign with channels in the platform's own order, all live unless
  // named in `offline`, farmed on the first of them.
  async function watching(...usernames: string[]) {
    const settings = farming(structuredClone(DEFAULT_SETTINGS));
    const other: Platform = platform === "twitch" ? "kick" : "twitch";
    settings.platform[other].enabled = false;
    settings.platform.twitch.watchlistChannels = [];
    settings.platform.kick.watchlistChannels = [];
    settings.tablessMode = false;
    const env = harness(settings);
    const adapter = env[platform];
    const offline = new Set<string>();
    const world = { minutes: 10, rewardId: "reward", candidates: usernames.map(named) };
    const drops = (): DropCampaign => {
      const base = campaign(platform);
      return {
        ...base,
        endsAt: "2027-12-01T00:00:00.000Z",
        rewards: [
          {
            ...base.rewards[0]!,
            id: world.rewardId,
            status: "in_progress",
            requiredMinutes: 6_000,
            watchedMinutes: world.minutes,
          },
        ],
      };
    };
    vi.mocked(adapter.refreshCampaigns).mockImplementation(async () => [drops()]);
    vi.mocked(adapter.listCandidateChannels).mockImplementation(async () => world.candidates);
    vi.mocked(adapter.checkChannel).mockImplementation(async (candidate) => ({
      live: !offline.has(candidate.username),
      categoryMatches: true,
      campaignMatches: true,
      candidate,
    }));
    await env.controller.tick([platform], "alarm");
    await env.controller.settleBackgroundWork();
    const session = () => env.state.sessions[platform];
    expect(session().channel?.username).toBe(usernames[0]);
    const press = (from = session().channel?.username ?? "") =>
      env.controller.handleMessage({
        type: "switchChannel",
        platform,
        channel: from,
      }) as Promise<ChannelSwitchResult>;
    const tick = async () => {
      await env.controller.tick([platform], "alarm");
      await env.controller.settleBackgroundWork();
    };
    const held = () => session().noProgressChannels?.channels ?? [];
    return { env, adapter, offline, world, session, press, tick, held };
  }

  it("moves the drop to another channel and holds the one it left", async () => {
    const { env, session, press, held } = await watching("one", "two");

    expect(await press()).toEqual({ outcome: "switched", channel: "two" });

    expect(session()).toMatchObject({
      status: "watching",
      channel: { username: "two" },
      campaignId: `${platform}-campaign`,
      rewardId: "reward",
      reasonCode: "channel_switched",
    });
    expect(session().channelSwitch).toBeUndefined();
    // As long as a first stall is held, and no stall on record.
    expect(held()).toEqual([
      {
        login: "one",
        until: new Date(Date.parse(START) + 30 * MINUTE).toISOString(),
        stalls: 0,
      },
    ]);
    // It is not a channel that failed: nothing above an informational line.
    expect(
      allDiagnostics(env).filter(({ level }) => level !== "info" && level !== "debug"),
    ).toEqual([]);
  });

  it("moves the managed tab instead of opening another", async () => {
    const { env, session, press } = await watching("one", "two");
    const { tabId } = session();
    env.watchTabs[platform].stop.mockClear();

    await press();

    expect(env.watchTabs[platform].open).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: "two" }),
      expect.objectContaining({ tabId }),
      expect.anything(),
    );
    expect(env.watchTabs[platform].stop).not.toHaveBeenCalled();
  });

  it("stays, unheld, when no other channel is live", async () => {
    const { offline, env, session, press, held } = await watching("one", "two");
    offline.add("two");
    env.watchTabs[platform].stop.mockClear();

    expect(await press()).toEqual({ outcome: "no_other_channel" });

    expect(session()).toMatchObject({ status: "watching", channel: { username: "one" } });
    expect(session().channelSwitch).toBeUndefined();
    expect(held()).toEqual([]);
    expect(env.watchTabs[platform].stop).not.toHaveBeenCalled();
  });

  it("does not offer the channel it just left", async () => {
    const { session, press } = await watching("one", "two");
    await press();
    expect(await press()).toEqual({ outcome: "no_other_channel" });
    expect(session().channel?.username).toBe("two");
  });

  it("does not say there is no other channel when the search failed", async () => {
    const { adapter, session, press, tick } = await watching("one", "two");
    vi.mocked(adapter.refreshCampaigns).mockRejectedValueOnce(new Error("no connection"));

    expect(await press()).toEqual({ outcome: "failed" });
    expect(session().channel?.username).toBe("one");
    expect(session().channelSwitch).toBeUndefined();

    // The request ended with its answer: a later tick does not move the watch.
    vi.setSystemTime(Date.parse(START) + 10 * MINUTE);
    await tick();
    expect(session().channel?.username).toBe("one");
  });

  it("answers a second press with the switch that is running", async () => {
    const { env, adapter, press, session } = await watching("one", "two", "three");
    const gate = deferred<void>();
    const refresh = vi.mocked(adapter.refreshCampaigns).getMockImplementation()!;
    vi.mocked(adapter.refreshCampaigns).mockImplementation(async (...args) => {
      await gate.promise;
      return refresh(...args);
    });
    const opens = env.watchTabs[platform].open.mock.calls.length;

    const presses = [press("one"), press("one"), press("ONE")];
    gate.resolve();

    expect(await Promise.all(presses)).toEqual([
      { outcome: "switched", channel: "two" },
      { outcome: "switched", channel: "two" },
      { outcome: "switched", channel: "two" },
    ]);
    expect(session().channel?.username).toBe("two");
    expect(env.watchTabs[platform].open.mock.calls.length).toBe(opens + 1);
  });

  it("is answered after a tick that was already running", async () => {
    const { env, adapter, press, session } = await watching("one", "two");
    const gate = deferred<void>();
    const refresh = vi.mocked(adapter.refreshCampaigns).getMockImplementation()!;
    vi.mocked(adapter.refreshCampaigns).mockImplementationOnce(async (...args) => {
      await gate.promise;
      return refresh(...args);
    });
    vi.setSystemTime(Date.parse(START) + 10 * MINUTE);
    const running = env.rawController.tick([platform], "manual_tick");
    const pressed = press("one");
    gate.resolve();

    await running;
    expect(await pressed).toEqual({ outcome: "switched", channel: "two" });
    expect(session().channel?.username).toBe("two");
  });

  // The running tick read the state before the press, so what it selects says
  // nothing about the request, and must leave it for the tick of the press.
  describe("a press while an ordinary refresh runs", () => {
    async function pressDuringRefresh(...usernames: string[]) {
      const run = await watching(...usernames);
      const { env, adapter, press } = run;
      const refresh = vi.mocked(adapter.refreshCampaigns).getMockImplementation()!;
      const started = deferred<void>();
      const gate = deferred<void>();
      vi.mocked(adapter.refreshCampaigns).mockImplementationOnce(async (...args) => {
        started.resolve();
        await gate.promise;
        return refresh(...args);
      });
      vi.setSystemTime(Date.now() + 10 * MINUTE);
      const running = env.rawController.tick([platform], "alarm");
      await started.promise;
      const pressed = press("one");
      await vi.waitFor(() => expect(run.session().channelSwitch).toBeDefined());
      return { ...run, pressed, finish: () => (gate.resolve(), running) };
    }

    it("is answered by a search of its own", async () => {
      const { pressed, finish, session } = await pressDuringRefresh("one", "two");
      await finish();
      expect(await pressed).toEqual({ outcome: "switched", channel: "two" });
      expect(session().channel?.username).toBe("two");
      expect(session().channelSwitch).toBeUndefined();
    });

    it("ends, with a bounded number of ticks, when there is no other channel", async () => {
      const { env, adapter, offline, pressed, finish, session, tick, held } =
        await pressDuringRefresh("one", "two");
      offline.add("two");
      const refreshes = vi.mocked(adapter.refreshCampaigns).mock.calls.length;
      const tabs = env.state.criticalHealth?.[platform]?.managedTabOpens.length;
      await finish();
      expect(await pressed).toEqual({ outcome: "no_other_channel" });
      await env.controller.settleBackgroundWork();
      // One search for the press, and nothing left behind that asks for more.
      expect(vi.mocked(adapter.refreshCampaigns).mock.calls.length).toBe(refreshes + 1);
      expect(session()).toMatchObject({ channel: { username: "one" } });
      expect(session().channelSwitch).toBeUndefined();
      offline.delete("two");
      for (let count = 0; count < 180; count += 1) {
        vi.setSystemTime(Date.now() + MINUTE);
        await tick();
        expect(session().channelSwitch).toBeUndefined();
      }
      expect(held().filter(({ stalls }) => stalls === 0)).toEqual([]);
      expect(vi.mocked(adapter.refreshCampaigns).mock.calls.length).toBeLessThanOrEqual(
        refreshes + 1 + 180,
      );
      expect(env.state.criticalHealth?.[platform]?.managedTabOpens.length ?? 0).toBeLessThanOrEqual(
        tabs ?? 0,
      );
    }, 20_000);
  });

  it("does not repeat an answer that was for another reward", async () => {
    const { adapter, env, offline, world, press, session } = await watching("one", "two");
    offline.add("two");
    expect(await press()).toEqual({ outcome: "no_other_channel" });
    const searches = vi.mocked(adapter.refreshCampaigns).mock.calls.length;
    // The reward was claimed and the next one is farmed on the same channel.
    world.rewardId = "next-reward";
    env.state.sessions[platform] = { ...session(), rewardId: "next-reward" };
    offline.delete("two");
    vi.setSystemTime(Date.now() + 2_000);
    expect(await press("one")).toEqual({ outcome: "switched", channel: "two" });
    expect(vi.mocked(adapter.refreshCampaigns).mock.calls.length).toBe(searches + 1);
  });

  it("does not say there is no other channel when a channel could not be checked", async () => {
    const { env, adapter, offline, press, session } = await watching("one", "two");
    offline.add("two");
    env.settings.platform[platform].watchlistChannels = ["known"];
    let reachable = false;
    adapter.checkChannels = vi.fn(async (requests: readonly ChannelCheckRequest[]) => ({
      checks: requests.map(({ channel: candidate, bestEffort }) =>
        candidate.username === "known" && bestEffort && !reachable
          ? undefined
          : {
              live: !offline.has(candidate.username),
              categoryMatches: true,
              campaignMatches: true,
              candidate,
            },
      ),
      uniqueChannelChecks: requests.length,
    }));
    expect(await press()).toEqual({ outcome: "failed" });
    expect(session()).toMatchObject({ status: "watching", channel: { username: "one" } });

    // So the next press looks again at once.
    reachable = true;
    expect(await press()).toEqual({ outcome: "switched", channel: "known" });
  });

  it("does nothing when the watch already left the channel the user saw", async () => {
    const { press, session, held } = await watching("one", "two");
    expect(await press("two")).toEqual({ outcome: "switched", channel: "one" });
    expect(session().channel?.username).toBe("one");
    expect(held()).toEqual([]);
  });

  it("does nothing when no drop is being watched", async () => {
    const { env, press, session } = await watching("one", "two");
    env.state.sessions[platform] = { ...session(), campaignId: undefined, rewardId: undefined };
    expect(await press("one")).toEqual({ outcome: "not_watching" });

    env.state.sessions[platform] = { platform, status: "idle", offlineChecks: 0 };
    expect(await press("one")).toEqual({ outcome: "not_watching" });
    expect(await press("")).toEqual({ outcome: "not_watching" });
  });

  it("does nothing while the platform is turned off", async () => {
    const { env, press } = await watching("one", "two");
    env.settings.platform[platform].enabled = false;
    expect(await press("one")).toEqual({ outcome: "not_watching" });
  });

  it("leaves a reward that finished meanwhile to the ordinary selection", async () => {
    const { world, press, session, held } = await watching("one", "two");
    world.rewardId = "next-reward";
    // The drop the user asked about is over. The next one is not moved for it.
    expect(await press("one")).toEqual({ outcome: "not_watching" });
    expect(session()).toMatchObject({ rewardId: "next-reward", channel: { username: "one" } });
    expect(session().channelSwitch).toBeUndefined();
    expect(held()).toEqual([]);
  });

  it("does not restart a watch when the campaign ended meanwhile", async () => {
    const { adapter, press, session } = await watching("one", "two");
    vi.mocked(adapter.refreshCampaigns).mockResolvedValue([]);
    expect(await press("one")).toEqual({ outcome: "not_watching" });
    expect(session().channel).toBeUndefined();
    expect(session().channelSwitch).toBeUndefined();
  });

  it("does not switch while signed out", async () => {
    const { adapter, press, session } = await watching("one", "two");
    vi.mocked(adapter.checkAuthHealth).mockResolvedValue({
      status: "signed_out",
      message: "signed out",
    } as never);
    const answer = await press("one");
    expect(answer.outcome).not.toBe("switched");
    expect(answer.outcome).not.toBe("no_other_channel");
    expect(session().channelSwitch).toBeUndefined();
  });

  // A press runs a tick of its own, seconds after another one. What that tick
  // finds unchanged is no evidence against the channel (#1456 review).
  describe("a press is not a reading", () => {
    it("does not take the third flat reading for a stall", async () => {
      const { env, press, session, held } = await watching("one", "two");
      env.state.sessions[platform] = {
        ...session(),
        noProgressChecks: 2,
        lastWatchedMinutes: 10,
      };
      expect(await press()).toEqual({ outcome: "switched", channel: "two" });
      expect(session().reasonCode).toBe("channel_switched");
      expect(held().map(({ stalls }) => stalls)).toEqual([0]);
    });

    it("leaves the checks as they were when it finds nothing", async () => {
      const { env, adapter, offline, press, session } = await watching("one", "two");
      offline.add("two");
      // Offline once, not confirmed, with a tab that does not play and flat
      // minutes: every counter would advance.
      vi.mocked(adapter.checkChannel).mockImplementation(async (candidate) => ({
        live: false,
        categoryMatches: true,
        candidate,
      }));
      const before = {
        offlineChecks: 1,
        playbackChecks: 1,
        noProgressChecks: 1,
        lastWatchedMinutes: 9,
      };
      env.state.sessions[platform] = {
        ...session(),
        ...before,
        watchTabOpenedAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
      };
      for (let count = 0; count < 5; count += 1) {
        vi.setSystemTime(Date.now() + 15_000);
        expect((await press("one")).outcome).toBe("no_other_channel");
        expect(session()).toMatchObject({ ...before, channel: { username: "one" } });
      }
    });

    it("does not make the next tick leave a channel that is paying", async () => {
      const { env, offline, world, press, session, tick } = await watching("one", "two");
      offline.add("two");
      env.state.sessions[platform] = {
        ...session(),
        noProgressChecks: 0,
        lastWatchedMinutes: 10,
      };
      await press();
      vi.setSystemTime(Date.now() + 2_000);
      await press();
      offline.delete("two");
      vi.setSystemTime(Date.now() + MINUTE);
      await tick();
      expect(session()).toMatchObject({ channel: { username: "one" }, noProgressChecks: 1 });
      world.minutes += 1;
      vi.setSystemTime(Date.now() + MINUTE);
      await tick();
      expect(session()).toMatchObject({ channel: { username: "one" }, noProgressChecks: 0 });
    });
  });

  it("ignores and clears a request of a process that is gone", async () => {
    const { env, press, session, tick, held } = await watching("one", "two");
    env.state.sessions[platform] = {
      ...session(),
      channelSwitch: {
        id: "gone",
        from: "one",
        campaignId: `${platform}-campaign`,
        rewardId: "reward",
      },
    };
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    await tick();
    expect(session().channel?.username).toBe("one");
    expect(session().channelSwitch).toBeUndefined();
    expect(held()).toEqual([]);
    // Neither does it get in the way of a new one.
    env.state.sessions[platform] = {
      ...session(),
      channelSwitch: {
        id: "gone",
        from: "one",
        campaignId: `${platform}-campaign`,
        rewardId: "reward",
      },
    };
    expect(await press()).toEqual({ outcome: "switched", channel: "two" });
  });

  it("does not answer from what an earlier press found", async () => {
    const { adapter, offline, press, session } = await watching("one", "two");
    offline.add("two");
    expect(await press()).toEqual({ outcome: "no_other_channel" });

    vi.setSystemTime(Date.now() + MINUTE);
    vi.mocked(adapter.refreshCampaigns).mockRejectedValueOnce(new Error("no connection"));
    expect(await press()).toEqual({ outcome: "failed" });
    expect(session().channel?.username).toBe("one");
  });

  it("does not move on what an earlier press found", async () => {
    const { env, adapter, press, session, held } = await watching("one", "two");
    await press();
    expect(session().channel?.username).toBe("two");
    // Back on the first channel with its hold over, and the refresh fails.
    env.state.sessions[platform] = {
      ...session(),
      channel: named("one"),
      noProgressChannels: undefined,
    };
    vi.setSystemTime(Date.now() + MINUTE);
    vi.mocked(adapter.refreshCampaigns).mockRejectedValueOnce(new Error("no connection"));
    expect(await press("one")).toEqual({ outcome: "failed" });
    expect(session().channel?.username).toBe("one");
    expect(held()).toEqual([]);
  });

  it("does not search again for a press right after one that found nothing", async () => {
    const { adapter, offline, press } = await watching("one", "two");
    offline.add("two");
    await press();
    const searches = vi.mocked(adapter.refreshCampaigns).mock.calls.length;
    vi.setSystemTime(Date.now() + 2_000);
    expect(await press()).toEqual({ outcome: "no_other_channel" });
    expect(vi.mocked(adapter.refreshCampaigns).mock.calls.length).toBe(searches);

    offline.delete("two");
    vi.setSystemTime(Date.now() + 10_000);
    expect(await press()).toEqual({ outcome: "switched", channel: "two" });
  });

  // Driven through the real detector: every switch needs a new tab, the way it
  // does when each tab is gone by the next press.
  it("never trips the tab churn detector, however often it is pressed", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `channel-${index}`);
    const { env, world, press, session } = await watching(...names);
    let tabId = 100;
    env.watchTabs[platform].open.mockImplementation(async () => ({
      tabId: tabId++,
      managedByExtension: true,
    }));
    const outcomes: string[] = [];
    const opens = () => env.state.criticalHealth?.[platform]?.managedTabOpens.length;
    // The tab of the watch itself was opened just now.
    expect(opens()).toBe(1);
    for (let count = 0; count < 10; count += 1) {
      vi.setSystemTime(Date.now() + 15_000);
      // The limit is the platform's: another reward does not start it over.
      if (count % 2 === 1) {
        world.rewardId = `reward-${count}`;
        env.state.sessions[platform] = { ...session(), rewardId: world.rewardId };
      }
      outcomes.push((await press()).outcome);
      expect(env.state.criticalHealth?.[platform]).toMatchObject({
        status: "ok",
        breakerOpen: false,
      });
    }
    expect(outcomes).toContain("switched");
    expect(outcomes.at(-1)).toBe("limited");
    // Room for the page tab a tick may open besides.
    expect(opens()).toBeLessThanOrEqual(TAB_CHURN_LIMIT - 2);
    const withPage = recordManagedTabOpen(env.state, platform, Date.now(), {
      source: "page_context",
      reason: "integrity_readiness",
    });
    expect(withPage.event).toBeUndefined();
    expect(withPage.state.criticalHealth?.[platform]?.breakerOpen).toBe(false);

    vi.setSystemTime(Date.now() + TAB_CHURN_WINDOW_MS + 1);
    expect((await press()).outcome).toBe("switched");
    expect(session().status).toBe("watching");
  });

  // The hold of a channel the user left says nothing against it, so it goes
  // before the channels that credited nothing (#1456 review).
  describe("when the channel it moved to does not pay", () => {
    const seen = (username: string, viewerCount?: number) => ({ ...named(username), viewerCount });

    // Ticks every minute. Only "one" earns.
    async function earnFor(
      minutes: number,
      { env, world, session, tick }: Awaited<ReturnType<typeof watching>>,
    ) {
      const start = world.minutes;
      const watched: Array<string | undefined> = [];
      for (let minute = 1; minute <= minutes; minute += 1) {
        vi.setSystemTime(Date.now() + MINUTE);
        if (session().channel?.username === "one") world.minutes += 1;
        // The tab plays, so flat minutes are the channel's fault.
        env.state.sessions[platform] = {
          ...session(),
          playback: {
            platform,
            checkedAt: new Date().toISOString(),
            videoCount: 1,
            playingVideoCount: 1,
            mutedVideoCount: 1,
            unmutedVideoCount: 0,
            blockedPlaybackCount: 0,
            documentHidden: true,
          },
        };
        await tick();
        watched.push(session().channel?.username);
      }
      return { earned: world.minutes - start, watched };
    }

    it.each([
      ["has more viewers", 10, 5_000],
      ["has fewer viewers", 5_000, 10],
      ["has as many viewers as it, unknown", undefined, undefined],
    ])("goes back at the first stall when that one %s", async (_, one, two) => {
      const run = await watching("one", "two");
      run.world.candidates = [seen("two", two), seen("one", one)];
      expect(await run.press()).toEqual({ outcome: "switched", channel: "two" });

      const { earned, watched } = await earnFor(45, run);
      expect(watched.lastIndexOf("two")).toBeLessThan(5);
      expect(earned).toBeGreaterThanOrEqual(40);
    });

    it("tries every channel the user left before one that stalled", async () => {
      const run = await watching("one", "two", "three");
      run.world.candidates = [seen("three", 9_000), seen("two", 5_000), seen("one", 10)];
      expect(await run.press()).toEqual({ outcome: "switched", channel: "three" });
      expect(await run.press()).toEqual({ outcome: "switched", channel: "two" });

      // "two" stalls, then "three", which the user left as well; "one" is next
      // although both have more viewers and are still live.
      const { earned, watched } = await earnFor(45, run);
      expect([...new Set(watched)]).toEqual(["two", "three", "one"]);
      expect(watched.lastIndexOf("three")).toBeLessThan(9);
      expect(watched.slice(watched.indexOf("one")).every((name) => name === "one")).toBe(true);
      expect(earned).toBeGreaterThanOrEqual(35);
    });

    it("goes back when the presses end on a channel that goes offline", async () => {
      const run = await watching("one", "two", "three");
      run.world.candidates = [seen("three", 9_000), seen("two", 5_000), seen("one", 10)];
      await run.press();
      await run.press();
      run.offline.add("two");
      run.offline.add("three");
      const { earned } = await earnFor(45, run);
      expect(run.session().channel?.username).toBe("one");
      expect(earned).toBeGreaterThanOrEqual(40);
    });
  });

  // Nothing acts on the detector then, so an open breaker must not refuse
  // presses, for good if the platform was flagged.
  it("does not read the tab churn detector while it is turned off", async () => {
    const { env, press } = await watching("one", "two");
    let state = env.state;
    for (let count = 0; count < TAB_CHURN_LIMIT; count += 1)
      state = recordManagedTabOpen(state, platform, Date.now(), { source: "watch_tab" }).state;
    env.state.criticalHealth = state.criticalHealth;
    expect(await press()).toEqual({ outcome: "limited" });

    env.settings.criticalFailurePromptEnabled = false;
    expect(await press()).toEqual({ outcome: "switched", channel: "two" });
  });

  it("keeps the new channel, on the same tab, for hours of ticks", async () => {
    const { env, world, press, session, tick } = await watching("one", "two");
    const { tabId } = session();
    await press();
    env.watchTabs[platform].open.mockClear();
    for (let minute = 1; minute <= 6 * 60; minute += 5) {
      vi.setSystemTime(Date.parse(START) + minute * MINUTE);
      world.minutes += 5;
      await tick();
      expect(session().channel?.username).toBe("two");
    }
    // Every tick reattaches to the tab the watch has.
    const tabs = env.watchTabs[platform].open.mock.calls.map(([, watched]) => watched?.tabId);
    expect(tabs).toEqual(tabs.map(() => tabId));
  }, 20_000);

  it("keeps a Watchlist channel the user left waiting for as long as the hold", async () => {
    const { env, adapter, world, press, session, tick } = await watching("one", "two");
    env.settings.platform[platform].watchlistChannels = ["one"];
    // A preferred channel is looked up past the one being watched.
    adapter.checkChannels = vi.fn(async (requests: readonly ChannelCheckRequest[]) => ({
      checks: requests.map(({ channel: candidate }) => ({
        live: true,
        categoryMatches: true,
        candidate,
      })),
      uniqueChannelChecks: requests.length,
    }));
    await press();
    for (const minute of [1, 6, 12, 18, 24, 29]) {
      vi.setSystemTime(Date.parse(START) + minute * MINUTE);
      world.minutes += 5;
      await tick();
      expect(session().channel?.username).toBe("two");
    }
    vi.setSystemTime(Date.parse(START) + 36 * MINUTE);
    world.minutes += 5;
    await tick();
    expect(session().channel?.username).toBe("one");
  });
});
