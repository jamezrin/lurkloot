import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_SWITCH_LIMIT, CHANNEL_SWITCH_WINDOW_MS } from "@lurkloot/core/noProgressHold";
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
        switchedAt: START,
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
    await press("one");
    // The next reward starts with no hold from the one before.
    expect(session()).toMatchObject({ rewardId: "next-reward" });
    expect(session().channelSwitch).toBeUndefined();
    expect(held().map(({ stalls }) => stalls)).toEqual(held().map(() => 0));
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

  it("stops after a few switches in ten minutes, and opens no more tabs", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `channel-${index}`);
    const { env, press, session } = await watching(...names);
    const { tabId } = session();
    env.watchTabs[platform].open.mockClear();
    const outcomes: string[] = [];
    for (let count = 0; count < 10; count += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      outcomes.push((await press()).outcome);
    }
    expect(outcomes).toEqual(
      outcomes.map((_, index) => (index < CHANNEL_SWITCH_LIMIT ? "switched" : "limited")),
    );
    const tabs = env.watchTabs[platform].open.mock.calls.map(([, watched]) => watched?.tabId);
    expect(tabs).toEqual(Array.from({ length: CHANNEL_SWITCH_LIMIT }, () => tabId));
    expect(session().status).toBe("watching");
    expect(env.state.criticalHealth?.[platform]?.status).not.toBe("flagged");

    vi.setSystemTime(Date.now() + CHANNEL_SWITCH_WINDOW_MS);
    expect((await press()).outcome).toBe("switched");
    expect(session().status).toBe("watching");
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
