import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DropCampaign, Platform, PlatformSettings } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  allDiagnostics,
  campaign,
  deferred,
  drainMicrotasks,
  farming,
  harness,
} from "../helpers/backgroundController";

// A refresh looks up campaigns in farming order and ends once the selection has
// its channel. What it left out is unknown, never "no channel", and is looked up
// as soon as a selection asks for it.

const MINUTE = 60_000;
const IDS = ["a", "b", "c", "d"];

function setup(platform: Platform = "twitch", patch: Partial<PlatformSettings> = {}) {
  const defaults = farming(DEFAULT_SETTINGS);
  const other = platform === "twitch" ? "kick" : "twitch";
  const env = harness({
    ...defaults,
    platform: {
      ...defaults.platform,
      [other]: { ...defaults.platform[other], enabled: false },
      [platform]: { ...defaults.platform[platform], ...patch },
    },
  });
  const adapter = env[platform];
  const offline = new Set<string>();
  const failing = new Set<string>();
  const campaigns: DropCampaign[] = IDS.map((id) => ({
    ...campaign(platform),
    id,
    name: `Campaign ${id}`,
    rewards: [{ ...campaign(platform).rewards[0], id: `reward-${id}` }],
  }));
  let lookedUp: string[] = [];
  vi.mocked(adapter.refreshCampaigns).mockImplementation(async () => {
    lookedUp = [];
    return structuredClone(campaigns);
  });
  vi.mocked(adapter.listCandidateChannels).mockImplementation(async ({ id }) => {
    lookedUp.push(id);
    if (failing.has(id)) throw new Error(`no answer for ${id}`);
    return [{ platform, username: `live-${id}`, url: `https://example.com/live-${id}` }];
  });
  vi.mocked(adapter.checkChannel).mockImplementation(async (candidate) => ({
    live: !offline.has(candidate.username),
    offlineConfirmed: true,
    categoryMatches: true,
    candidate,
  }));
  // Progress goes up, so nothing but the test ends a watch.
  const earn = () => {
    const watched = campaigns.find(({ id }) => id === env.state.sessions[platform].campaignId);
    if (watched) watched.rewards[0].watchedMinutes += 0.01;
  };
  const settle = async () => {
    await drainMicrotasks();
    await env.controller.settleBackgroundWork();
    await drainMicrotasks();
  };
  return {
    env,
    adapter,
    campaigns,
    offline,
    failing,
    settle,
    lookedUp: () => lookedUp,
    refreshes: () => vi.mocked(adapter.refreshCampaigns).mock.calls.length,
    watched: () => env.state.sessions[platform].campaignId,
    // The channels the watch tab was opened on, without the calls that only make
    // sure it is still there.
    opened: () =>
      env.watchTabs[platform].open.mock.calls
        .map(([{ username }]) => username)
        .filter((username, index, all) => username !== all[index - 1]),
    async tick(trigger?: "alarm" | "manual_tick") {
      vi.setSystemTime(Date.now() + MINUTE);
      earn();
      await env.controller.tick([platform], trigger);
      await settle();
    },
    pin: (id: string) =>
      env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { [platform]: { campaignPins: [id] } } },
        tickAfterSave: true,
        tickAfterSavePlatforms: [platform],
      }),
    withoutChannel: () =>
      allDiagnostics(env)
        .map(({ message }) => message)
        .filter((message) => message.startsWith("No channel to watch for ")),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-24T10:00:00Z");
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(["twitch", "kick"] as const)("a %s refresh that ends at its choice", (platform) => {
  it("looks up the watched campaign and those above it, and stays on one channel for hours", async () => {
    const test = setup(platform);
    test.offline.add("live-a");
    await test.tick();
    expect(test.watched()).toBe("b");

    for (let minute = 0; minute < 3 * 60; minute += 1) {
      await test.tick();
      expect(test.lookedUp()).toEqual(["a", "b"]);
    }
    expect(test.watched()).toBe("b");
    expect(test.opened()).toEqual(["live-b"]);
  });

  it("finds the next best campaign in the refresh that sees the stream end", async () => {
    const test = setup(platform);
    await test.tick();
    expect(test.watched()).toBe("a");

    test.offline.add("live-a").add("live-b");
    await test.tick();
    expect(test.lookedUp().slice(0, 3)).toEqual(["a", "b", "c"]);
    expect(test.watched()).toBe("c");
    expect(test.opened()).toEqual(["live-a", "live-c"]);
  });

  it("moves on in the refresh that sees the last reward earned", async () => {
    const test = setup(platform);
    await test.tick();
    test.campaigns[0].rewards[0].status = "claimed";
    await test.tick();
    expect(test.lookedUp()).toEqual(["b"]);
    expect(test.watched()).toBe("b");
  });

  it("looks up a campaign it left out once the user ranks it first", async () => {
    const test = setup(platform);
    await test.tick();
    expect(test.lookedUp()).toEqual(["a"]);

    await test.pin("d");
    await test.settle();
    expect(test.refreshes()).toBe(2);
    expect(test.lookedUp()).toEqual(["d"]);
    expect(test.watched()).toBe("d");
  });

  it("keeps the watch while the campaign that was ranked first cannot be read", async () => {
    const test = setup(platform);
    await test.tick();
    test.failing.add("d");
    await test.pin("d");
    await test.settle();
    expect(test.watched()).toBe("a");

    for (let minute = 0; minute < 90; minute += 1) {
      const before = test.refreshes();
      await test.tick();
      // The refresh that failed is not repeated in the same tick.
      expect(test.refreshes() - before).toBeLessThanOrEqual(1);
      expect(test.watched()).toBe("a");
    }
    expect(test.opened()).toEqual(["live-a"]);

    test.failing.clear();
    await test.tick();
    expect(test.watched()).toBe("d");
    expect(test.opened()).toEqual(["live-a", "live-d"]);
  });

  it("fails only when it cannot read a campaign it needs", async () => {
    const test = setup(platform);
    test.failing.add("b");
    await test.tick();
    expect(test.watched()).toBe("a");

    // Now "b" is next. The refresh fails, and the watch goes on as it was.
    test.offline.add("live-a");
    await test.tick();
    expect(test.lookedUp()).toContain("b");
    expect(test.watched()).toBe("a");

    test.failing.clear();
    await test.tick();
    expect(test.watched()).toBe("b");
    expect(test.opened()).toEqual(["live-a", "live-b"]);
  });

  it("starts on a campaign whose neighbour in the same group cannot be read", async () => {
    const test = setup(platform);
    Object.assign(test.adapter, { candidateLookupConcurrency: 3 });
    test.offline.add("live-a");
    test.failing.add("c");
    await test.tick();
    expect(test.lookedUp()).toEqual(["a", "b", "c", "d"]);
    expect(test.watched()).toBe("b");
  });

  it("names no campaign it left out as one without a channel", async () => {
    const test = setup(platform);
    test.offline.add("live-a").add("live-c");
    await test.tick("alarm");
    expect(test.withoutChannel()).toEqual([expect.stringContaining("Campaign a (a, 0 of 1")]);

    // A check the user asks for looks up every campaign.
    test.env.reportEvents.mockClear();
    await test.tick("manual_tick");
    expect(test.lookedUp()).toEqual(IDS);
    expect(test.withoutChannel()).toEqual([expect.stringContaining("Campaign c (c, 0 of 1")]);
  });

  it.each(["manual_resume", "claim_handoff"] as const)(
    "looks up every campaign for a check the user asks for behind a waiting %s",
    async (waiting) => {
      const test = setup(platform);
      await test.tick();
      const running = deferred<DropCampaign[]>();
      vi.mocked(test.adapter.refreshCampaigns).mockImplementationOnce(() => running.promise);
      const first = test.env.rawController.tick([platform], "alarm");
      await vi.waitFor(() => expect(test.refreshes()).toBe(2));

      const second = test.env.rawController.tick([platform], waiting);
      const check = test.env.rawController.tick([platform], "manual_tick");
      running.resolve(structuredClone(test.campaigns));
      await Promise.all([first, second, check]);
      await test.settle();
      expect(test.refreshes()).toBe(3);
      expect(test.lookedUp()).toEqual(IDS);
    },
  );

  it("looks up every campaign while the Watchlist goes first", async () => {
    const test = setup(platform, {
      watchSourcePriority: ["watchlist", "drops"],
      watchlistChannels: ["somebody"],
    });
    test.offline.add("somebody");
    await test.tick();
    expect(test.lookedUp()).toEqual(IDS);
    expect(test.watched()).toBe("a");
  });
});
