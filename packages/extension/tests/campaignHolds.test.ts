import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent, EngineEvent } from "@lurkloot/shared/events";
import type {
  CampaignHold,
  ChannelCandidate,
  DropCampaign,
  DropReward,
  ExtensionSettings,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { campaignsSetAside } from "@lurkloot/shared/campaignHolds";
import { mergeSettings } from "@lurkloot/shared/settings";
import { currentCampaignHolds, normalizeCampaignHolds } from "@lurkloot/core/campaignHolds";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import { runSchedulerTick, type SchedulerMockAdapter } from "./helpers/schedulerTick";

const MINUTE = 60_000;
const HOUR = 60;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const channelUrl = (platform: Platform, username: string) =>
  platform === "twitch" ? `https://www.twitch.tv/${username}` : `https://kick.com/${username}`;

const channel = (username: string): ChannelCandidate => ({
  platform: "twitch",
  username,
  url: channelUrl("twitch", username),
  live: true,
});

const campaign = (id: string): DropCampaign => ({
  id,
  platform: "twitch",
  name: `Campaign ${id}`,
  status: "active",
  endsAt: "2027-06-01T00:00:00Z",
  rewards: [
    {
      id: `reward-${id}`,
      name: `Reward ${id}`,
      requiredMinutes: 120,
      watchedMinutes: 0,
      status: "locked",
    },
  ],
});

function mockAdapters(): Record<Platform, SchedulerMockAdapter> {
  const adapter = (platform: Platform): SchedulerMockAdapter => ({
    platform,
    checkAuthHealth: vi.fn(async () => ({ status: "healthy" as const })),
    refreshCampaigns: vi.fn(async () => []),
    listCandidateChannels: vi.fn(async ({ id }: DropCampaign) => [channel(`${id}0`)]),
    checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    claimReward: vi.fn(async () => true),
    prepareWatchTab: vi.fn(async () => ({ tabId: 1, managedByExtension: true })),
    stopWatchTab: vi.fn(async () => undefined),
  });
  return { twitch: adapter("twitch"), kick: adapter("kick") };
}

// Watching the campaign's channel since the last check, with healthy playback.
function watchingState(campaignId: string, lastCheckedAt: number): SchedulerState {
  return {
    authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
    sessions: {
      twitch: {
        platform: "twitch",
        status: "watching",
        channel: channel(`${campaignId}0`),
        campaignId,
        rewardId: `reward-${campaignId}`,
        offlineChecks: 0,
        noProgressChecks: 0,
        lastWatchedMinutes: 0,
        lastCheckedAt: new Date(lastCheckedAt).toISOString(),
        tabId: 1,
        playback: {
          platform: "twitch",
          checkedAt: new Date().toISOString(),
          videoCount: 1,
          mutedVideoCount: 1,
          unmutedVideoCount: 0,
          playingVideoCount: 1,
          blockedPlaybackCount: 0,
          documentHidden: true,
        },
      },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [], kick: [] },
  };
}

// A campaign as the platform holds it: what the account has watched of it, and
// which of its channels are live and pay.
interface SimCampaign {
  id: string;
  channels: string[];
  // The channels a watched minute is credited on. None by default.
  pays?: readonly string[];
  watched?: number;
  required?: number;
  // The reading the platform reports, when it is not `watched`.
  reported?: (watched: number) => number;
  // When it can be farmed at all, in minutes from the start.
  from?: number;
  patch?: Partial<DropCampaign>;
  reward?: Partial<DropReward>;
}

interface SimOptions {
  platform?: Platform;
  settings?: Record<string, unknown>;
  tabless?: boolean;
  minutes: number;
  // Runs before each tick and may change the world or the state.
  before?: (context: {
    minute: number;
    state: SchedulerState;
    campaigns: Map<string, SimCampaign>;
  }) => SchedulerState | void;
  // Settings that change over the run.
  settingsAt?: (minute: number, settings: ExtensionSettings) => ExtensionSettings;
  offline?: (login: string, minute: number) => boolean;
  healthy?: (minute: number) => boolean;
  failing?: (minute: number) => boolean;
}

interface SimResult {
  state: SchedulerState;
  events: ActivityEvent[];
  // Minutes spent on each channel, and the campaign watched each minute.
  channels: Record<string, number>;
  timeline: Array<string | undefined>;
  tabOpens: number;
}

async function simulate(sim: SimCampaign[], options: SimOptions): Promise<SimResult> {
  const platform = options.platform ?? "twitch";
  const campaigns = new Map(sim.map((entry) => [entry.id, { ...entry }]));
  let minute = 0;
  let openTab: number | undefined;
  let tabOpens = 0;

  const read = (entry: SimCampaign): DropCampaign => {
    const watched = entry.watched ?? 0;
    const required = entry.required ?? 10_000;
    const reported = Math.min(entry.reported?.(watched) ?? watched, required);
    return {
      id: entry.id,
      platform,
      name: `Campaign ${entry.id}`,
      status: "active",
      // In list order, so the first campaign ranks first.
      endsAt: new Date(
        Date.UTC(2027, 5, 1 + [...campaigns.keys()].indexOf(entry.id)),
      ).toISOString(),
      categoryId: `category-${entry.id}`,
      gameName: `Game ${entry.id}`,
      rewards: [
        {
          id: `reward-${entry.id}`,
          name: `Reward ${entry.id}`,
          requiredMinutes: required,
          watchedMinutes: reported,
          status: reported >= required ? "claimed" : reported > 0 ? "in_progress" : "locked",
          ...entry.reward,
        },
      ],
      ...entry.patch,
    };
  };
  const adapter = (): SchedulerMockAdapter => ({
    platform,
    ...(options.tabless ? { supportsTabless: true } : {}),
    checkAuthHealth: vi.fn(async () => ({ status: "healthy" as const })),
    refreshCampaigns: vi.fn(async () => {
      if (options.failing?.(minute)) throw new Error("The platform is down");
      return [...campaigns.values()].filter((entry) => (entry.from ?? 0) <= minute).map(read);
    }),
    listCandidateChannels: vi.fn(async (campaign: DropCampaign) =>
      (campaigns.get(campaign.id)?.channels ?? []).map(
        (username, index): ChannelCandidate => ({
          platform,
          username,
          url: channelUrl(platform, username),
          live: true,
          viewerCount: 1_000 - index,
        }),
      ),
    ),
    checkChannel: vi.fn(async (candidate) => ({
      live: !options.offline?.(candidate.username, minute),
      categoryMatches: true,
      candidate,
    })),
    claimReward: vi.fn(async () => true),
    prepareWatchTab: vi.fn(async (_channel, session) => {
      const reused = openTab !== undefined && session?.tabId === openTab;
      if (!reused) {
        tabOpens += 1;
        openTab = 100 + tabOpens;
      }
      return { tabId: openTab!, managedByExtension: true };
    }),
    stopWatchTab: vi.fn(async () => {
      openTab = undefined;
    }),
  });
  const other: Platform = platform === "twitch" ? "kick" : "twitch";
  const idle = { ...adapter(), platform: other };
  const adapters = { [platform]: adapter(), [other]: idle } as Record<
    Platform,
    SchedulerMockAdapter
  >;
  const baseSettings = mergeSettings({
    tablessMode: options.tabless ?? false,
    ...options.settings,
    platform: {
      [platform]: {
        enabled: true,
        ...(options.settings?.platform as Record<string, object> | undefined)?.[platform],
      },
      [other]: { enabled: false },
    },
  } as never) as ExtensionSettings;

  let state = {
    authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
    sessions: {
      twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [], kick: [] },
  } as SchedulerState;
  const events: ActivityEvent[] = [];
  const channels: Record<string, number> = {};
  const timeline: Array<string | undefined> = [];

  for (; minute < options.minutes; minute += 1) {
    const watching = state.sessions[platform];
    const healthy = options.healthy?.(minute) ?? true;
    if (watching.status === "watching") {
      const checkedAt = new Date().toISOString();
      state = {
        ...state,
        sessions: {
          ...state.sessions,
          [platform]: {
            ...watching,
            ...(watching.watchMode === "tabless"
              ? { lastHeartbeatAt: checkedAt, lastHeartbeatOk: healthy }
              : {
                  playback: {
                    platform,
                    checkedAt,
                    videoCount: 1,
                    mutedVideoCount: 1,
                    unmutedVideoCount: 0,
                    playingVideoCount: healthy ? 1 : 0,
                    blockedPlaybackCount: 0,
                    documentHidden: true,
                  },
                }),
          },
        },
      };
    }
    state = options.before?.({ minute, state, campaigns }) ?? state;
    const settings = options.settingsAt?.(minute, baseSettings) ?? baseSettings;
    const result = await runSchedulerTick(state, settings, adapters, { platforms: [platform] });
    state = result.state;
    events.push(
      ...result.events.filter(
        (event: EngineEvent): event is ActivityEvent => event.category === "activity",
      ),
    );
    const session = state.sessions[platform];
    const login = session.status === "watching" ? session.channel?.username : undefined;
    channels[login ?? session.status] = (channels[login ?? session.status] ?? 0) + 1;
    timeline.push(session.status === "watching" ? session.campaignId : undefined);
    const watched = session.campaignId ? campaigns.get(session.campaignId) : undefined;
    if (watched && login && watched.pays?.includes(login))
      watched.watched = (watched.watched ?? 0) + 1;
    vi.advanceTimersByTime(MINUTE);
  }
  return { state, events, channels, timeline, tabOpens };
}

const setAsideEvents = (result: SimResult) =>
  result.events.flatMap((event) => (event.code === "campaign_set_aside" ? [event] : []));
const minutesOn = (result: SimResult, campaignId: string) =>
  result.timeline.filter((id) => id === campaignId).length;
const holdOf = (result: SimResult, campaignId: string, platform: Platform = "twitch") =>
  result.state.campaignHolds?.[platform]?.find((hold) => hold.campaignId === campaignId);
// The run as "campaign:minutes" stretches.
const stretches = (result: SimResult) => {
  const out: Array<[string, number]> = [];
  for (const id of result.timeline) {
    const last = out.at(-1);
    if (last && last[0] === (id ?? "-")) last[1] += 1;
    else out.push([id ?? "-", 1]);
  }
  return out.map(([id, minutes]) => `${id}:${minutes}`);
};

const good: SimCampaign = { id: "good", channels: ["goodchan"], pays: ["goodchan"] };
const dead = (count = 1, id = "dead"): SimCampaign => ({
  id,
  channels: Array.from({ length: count }, (_, index) => `${id}${index}`),
});

describe("a campaign that credits no watch time", () => {
  it.each([
    { platform: "twitch" as const, count: 1, tabless: true },
    { platform: "twitch" as const, count: 1, tabless: false },
    { platform: "twitch" as const, count: 3, tabless: true },
    { platform: "kick" as const, count: 1, tabless: true },
    { platform: "kick" as const, count: 3, tabless: false },
  ])(
    "gives way to the next one ($platform, $count channels, tabless $tabless)",
    async ({ platform, count, tabless }) => {
      const result = await simulate([dead(count), good], {
        platform,
        tabless,
        minutes: 12 * HOUR,
      });
      // Each round takes 20 minutes, and the next one waits longer.
      expect(stretches(result)).toEqual([
        "dead:20",
        "good:30",
        "dead:20",
        "good:60",
        "dead:20",
        "good:120",
        "dead:20",
        "good:240",
        "dead:20",
        "good:170",
      ]);
      // One event per hold, not one per tick.
      const events = setAsideEvents(result);
      expect(events).toHaveLength(5);
      expect(events[0]).toMatchObject({
        level: "warn",
        platform,
        data: {
          campaignId: "dead",
          campaignName: "Campaign dead",
          rewardId: "reward-dead",
          until: "2026-12-24T00:50:00.000Z",
          minutes: 15,
        },
      });
      expect(Object.keys(result.channels).filter((login) => login.startsWith("dead"))).toHaveLength(
        count,
      );
      expect(result.state.sessions[platform].watchMode).toBe(tabless ? "tabless" : "tab");
      expect(result.tabOpens).toBe(tabless ? 0 : 1);
    },
  );

  it("tries a few channels before it gives up on a campaign that has more", async () => {
    // With this retry limit two channels alone take longer than the evidence.
    const result = await simulate([dead(5), good], {
      minutes: 50,
      settings: { offlineRetryLimit: 10 },
    });
    expect(result.channels).toMatchObject({ dead0: 11, dead1: 11, dead2: 11, goodchan: 17 });
    expect(result.channels.dead3).toBeUndefined();
    expect(holdOf(result, "dead")?.channels).toEqual(["dead0", "dead1", "dead2"]);
  });

  it("goes on with channels it has not tried in the next round", async () => {
    const result = await simulate([{ ...dead(10), pays: ["dead8"] }, good], {
      minutes: 6 * HOUR,
    });
    expect(stretches(result)).toEqual(["dead:20", "good:30", "dead:310"]);
    // Every other channel had one turn, and the one that pays was kept.
    for (const login of ["dead0", "dead4", "dead5", "dead7"])
      expect(result.channels[login]).toBe(4);
    expect(result.channels.dead9).toBeUndefined();
    expect(holdOf(result, "dead")).toBeUndefined();
  });

  it("gives way below a campaign that has no live channel", async () => {
    const result = await simulate([{ id: "top", channels: ["topchan"] }, dead(3), good], {
      minutes: 6 * HOUR,
      offline: (login) => login === "topchan",
    });
    expect(stretches(result).slice(0, 4)).toEqual(["dead:20", "good:30", "dead:20", "good:60"]);
    expect(result.channels).toMatchObject({ dead1: 16, dead2: 16 });
  });

  it("keeps trying when nothing else can be farmed, without reopening its tab", async () => {
    const result = await simulate([dead(3)], { minutes: 48 * HOUR });
    expect(minutesOn(result, "dead")).toBe(48 * HOUR);
    expect(result.tabOpens).toBe(1);
    // The wait between two events grows to 4 hours and stays there.
    expect(setAsideEvents(result).length).toBeLessThanOrEqual(14);
    expect(result.state.criticalHealth?.twitch?.status ?? "ok").not.toBe("flagged");
  });

  it("settles into long stretches when every campaign was set aside", async () => {
    const result = await simulate([dead(1, "a"), dead(3, "b"), dead(2, "c")], {
      minutes: 48 * HOUR,
    });
    expect(result.timeline.every((id) => id !== undefined)).toBe(true);
    for (const id of ["a", "b", "c"]) expect(minutesOn(result, id)).toBeGreaterThan(100);
    expect(result.tabOpens).toBe(1);
    const lastDay = { ...result, timeline: result.timeline.slice(24 * HOUR) };
    // Three campaigns, retried every four hours or so.
    expect(stretches(lastDay).length).toBeLessThanOrEqual(26);
  });

  it("gives way at once when another campaign turns up during a hold", async () => {
    const result = await simulate([dead(), { ...good, from: 30 }], { minutes: 45 });
    expect(stretches(result)).toEqual(["dead:30", "good:15"]);
  });

  it("starts over when the time to try it again comes, however long it takes", async () => {
    let revived: number | undefined;
    const result = await simulate([dead(), good], {
      minutes: 30 * HOUR,
      before: ({ minute, campaigns }) => {
        if (minute !== 24 * HOUR) return;
        campaigns.get("dead")!.pays = ["dead0"];
        revived = minute;
      },
    });
    // At most a 4-hour hold later it is farmed again, and stays.
    const back = result.timeline.indexOf("dead", revived);
    expect(back - revived!).toBeLessThanOrEqual(4 * HOUR);
    expect(result.timeline.slice(back).every((id) => id === "dead")).toBe(true);
    expect(holdOf(result, "dead")).toBeUndefined();
  });

  it("survives a restart on every tick", async () => {
    const world = [dead(3), good];
    const plain = await simulate(world, { minutes: 4 * HOUR });
    vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
    const restarted = await simulate(world, {
      minutes: 4 * HOUR,
      before: ({ state }) => mergeSchedulerState(JSON.parse(JSON.stringify(state))),
    });
    expect(stretches(restarted)).toEqual(stretches(plain));
    expect(holdOf(restarted, "dead")).toEqual(holdOf(plain, "dead"));
  });
});

describe("what does not set a campaign aside", () => {
  it.each([5, 10, 14])("progress the platform reports every %i minutes", async (step) => {
    const result = await simulate(
      [
        {
          ...dead(2, "late"),
          pays: ["late0", "late1"],
          reported: (watched) => Math.floor(watched / step) * step,
        },
        good,
      ],
      { minutes: 8 * HOUR },
    );
    expect(stretches(result)).toEqual([`late:${8 * HOUR}`]);
    expect(setAsideEvents(result)).toEqual([]);
  });

  it("a watch whose playback is not healthy", async () => {
    const result = await simulate([dead(), good], { minutes: 3 * HOUR, healthy: () => false });
    expect(result.state.campaignHolds?.twitch).toBeUndefined();
    expect(minutesOn(result, "good")).toBe(0);
  });

  it("a watch whose heartbeat is not accepted", async () => {
    const result = await simulate([dead(), good], {
      minutes: 3 * HOUR,
      tabless: true,
      healthy: () => false,
    });
    expect(result.state.campaignHolds?.twitch).toBeUndefined();
  });

  it("a channel that is offline", async () => {
    // Live again before the retry limit every time.
    const result = await simulate([dead(), good], {
      minutes: HOUR,
      settings: { offlineRetryLimit: 10 },
      offline: (login, minute) => login === "dead0" && minute % 6 !== 0,
    });
    expect(minutesOn(result, "dead")).toBeGreaterThan(50);
    // Only the checks that found it live count: one in six.
    expect(holdOf(result, "dead")).toMatchObject({ holds: 0 });
    expect(holdOf(result, "dead")!.uncreditedMs).toBeLessThanOrEqual(10 * MINUTE);
  });

  it("refreshes that fail", async () => {
    const result = await simulate([dead(), good], {
      minutes: 3 * HOUR,
      failing: (minute) => minute > 5,
    });
    expect(setAsideEvents(result)).toEqual([]);
    expect(holdOf(result, "dead")?.uncreditedMs).toBeLessThanOrEqual(5 * MINUTE);
  });

  it("the time farming was paused, signed out or asleep", async () => {
    const paused = (minute: number) => minute >= 10 && minute < 5 * HOUR;
    for (const pause of ["manual", "signed out"] as const) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await simulate([dead(), good], {
        minutes: 5 * HOUR + 5,
        before: ({ minute, state }) => ({
          ...state,
          manualWatch: {
            twitch: {
              active: pause === "manual" && paused(minute),
              checkedAt: new Date().toISOString(),
            },
          } as SchedulerState["manualWatch"],
          authHealth: {
            ...state.authHealth,
            twitch: {
              status: pause === "signed out" && paused(minute) ? "missing_credentials" : "healthy",
            },
          },
        }),
      });
      expect(result.timeline.slice(10, 5 * HOUR).every((id) => id === undefined)).toBe(true);
      expect(setAsideEvents(result)).toEqual([]);
      expect(holdOf(result, "dead")!.uncreditedMs).toBeLessThan(15 * MINUTE);
    }
    // One reading stands for three minutes at most, however long the gap.
    vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
    const slept = await simulate([dead(), good], {
      minutes: 4,
      before: ({ minute, state }) => {
        if (minute !== 3) return;
        vi.advanceTimersByTime(8 * HOUR * MINUTE);
        state.sessions.twitch.playback!.checkedAt = new Date().toISOString();
      },
    });
    expect(holdOf(slept, "dead")?.uncreditedMs).toBeGreaterThan(MINUTE);
    expect(holdOf(slept, "dead")?.uncreditedMs).toBeLessThanOrEqual(5 * MINUTE);
  });

  it("a Watchlist channel, which earns no reward", async () => {
    const result = await simulate([], {
      minutes: 2 * HOUR,
      settings: { platform: { twitch: { watchlistChannels: ["friend"] } } },
    });
    expect(result.channels).toEqual({ friend: 2 * HOUR });
    expect(result.state.campaignHolds?.twitch).toBeUndefined();
  });

  it("a second look at a reading it already had", async () => {
    const reading = (observedAt: number) => ({
      twitch: {
        campaigns: [campaign("dead")],
        complete: true,
        observedAt,
      },
    });
    const adapters = mockAdapters();
    const settings = mergeSettings({ platform: { twitch: { enabled: true } } } as never);
    const now = Date.now();
    const state = watchingState("dead", now - MINUTE);
    const again = await runSchedulerTick(state, settings, adapters, {
      platforms: ["twitch"],
      discovery: reading(now - 2 * MINUTE),
    });
    expect(again.state.campaignHolds?.twitch).toBeUndefined();
    const fresh = await runSchedulerTick(state, settings, adapters, {
      platforms: ["twitch"],
      discovery: reading(now),
    });
    expect(fresh.state.campaignHolds?.twitch).toMatchObject([
      { campaignId: "dead", rewardId: "reward-dead", uncreditedMs: MINUTE, holds: 0 },
    ]);
  });
});

describe("what ends a hold early", () => {
  // The hold placed after 20 minutes ends at minute 50.
  const at = (when: number, change: (campaigns: Map<string, SimCampaign>) => void): SimOptions => ({
    minutes: 45,
    before: ({ minute, campaigns }) => {
      if (minute === when) change(campaigns);
    },
  });

  it("one credited minute", async () => {
    const result = await simulate(
      [dead(), good],
      at(30, (campaigns) => {
        campaigns.get("dead")!.watched = 1;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
    expect(holdOf(result, "dead")?.holds).toBe(0);
  });

  it("not a reading that only drops back once the watch left", async () => {
    const result = await simulate(
      [{ ...dead(), watched: 40 }, good],
      at(25, (campaigns) => {
        campaigns.get("dead")!.watched = 35;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:25"]);
    expect(holdOf(result, "dead")).toMatchObject({ holds: 1, watchedMinutes: 40 });
  });

  it("a new window of a repeating reward", async () => {
    const result = await simulate(
      [{ ...dead(), reward: { repeat: { grantCount: 0, times: 3 } }, watched: 40 }, good],
      at(30, (campaigns) => {
        campaigns.get("dead")!.watched = 0;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
  });

  it("the reward being claimed, when the next one of the campaign is up", async () => {
    const result = await simulate(
      [dead(), good],
      at(30, (campaigns) => {
        campaigns.get("dead")!.reward = { id: "next-reward" };
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
    expect(holdOf(result, "dead")).toMatchObject({ rewardId: "next-reward", holds: 0 });
  });

  it("the campaign expiring", async () => {
    const result = await simulate(
      [dead(), good],
      at(30, (campaigns) => {
        campaigns.get("dead")!.patch = { status: "expired" };
      }),
    );
    expect(holdOf(result, "dead")).toBeUndefined();
    expect(minutesOn(result, "dead")).toBe(20);
  });

  const withPins = (pinsAt: (minute: number) => string[]): SimOptions => ({
    minutes: 45,
    settingsAt: (minute, settings) => ({
      ...settings,
      platform: {
        ...settings.platform,
        twitch: { ...settings.platform.twitch, campaignPins: pinsAt(minute) },
      },
    }),
  });

  it("the user pinning the campaign", async () => {
    const result = await simulate(
      [dead(), good],
      withPins((minute) => (minute < 30 ? [] : ["dead"])),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
  });

  it("the user moving its pin above another", async () => {
    const third: SimCampaign = { id: "third", channels: ["thirdchan"], from: 10_000 };
    const result = await simulate(
      [dead(), good, third],
      withPins((minute) => (minute < 30 ? ["third", "dead"] : ["dead", "third"])),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
  });

  it("not the pins above it going, or its own pin moving down", async () => {
    const third: SimCampaign = { id: "third", channels: ["thirdchan"], from: 10_000 };
    for (const after of [["dead"], ["third", "good", "dead"]]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await simulate(
        [dead(), good, third],
        withPins((minute) => (minute < 30 ? ["third", "dead"] : after)),
      );
      expect(stretches(result)).toEqual(["dead:20", "good:25"]);
    }
  });

  it("the user excluding the campaign and taking that back", async () => {
    const result = await simulate([dead(), good], {
      minutes: 45,
      settingsAt: (minute, settings) => ({
        ...settings,
        platform: {
          ...settings.platform,
          twitch: {
            ...settings.platform.twitch,
            excludedCampaignIds: minute >= 25 && minute < 30 ? ["dead"] : [],
          },
        },
      }),
    });
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
  });
});

describe("the startup search", () => {
  const until = new Date(Date.UTC(2026, 11, 24, 0, 30)).toISOString();
  const hold: CampaignHold = {
    campaignId: "dead",
    rewardId: "reward-dead",
    watchedMinutes: 0,
    uncreditedMs: 0,
    channels: ["dead0"],
    holds: 1,
    until,
  };
  const select = (complete: boolean, campaignHolds: CampaignHold[]) =>
    selectWatchTargetFromSnapshot({
      snapshot: {
        platform: "twitch",
        revision: 1,
        observedAt: Date.now(),
        campaigns: [
          {
            campaign: campaign("dead"),
            candidates: [
              {
                candidate: channel("dead0"),
                live: true,
                categoryMatches: true,
                eligible: true,
                observedAt: Date.now(),
              },
            ],
          },
          { campaign: campaign("good"), candidates: [] },
        ],
        idleCandidates: [],
        followedChannels: [],
        complete,
        metrics: {
          campaigns: 2,
          candidates: 1,
          cacheHits: 0,
          cacheMisses: 0,
          batchRequests: 0,
          singleFallbacks: 0,
        },
      },
      previous: { platform: "twitch", status: "idle", offlineChecks: 0 },
      previousCampaigns: [],
      settings: mergeSettings({ platform: { twitch: { enabled: true } } } as never),
      campaignHolds,
    });

  it("does not start on a campaign set aside before the rest was searched", async () => {
    expect((await select(false, [])).decision.campaign?.id).toBe("dead");
    expect((await select(false, [hold])).decision.action).toBe("idle");
    // Once the search is done and nothing else is live, it is tried.
    expect((await select(true, [hold])).decision.campaign?.id).toBe("dead");
  });
});

describe("campaign hold records", () => {
  const now = Date.parse("2026-12-24T00:00:00Z");
  const scope = { pins: [], accountId: undefined };
  const hold = (patch: Partial<CampaignHold> = {}): CampaignHold => ({
    campaignId: "dead",
    rewardId: "reward-dead",
    watchedMinutes: 0,
    uncreditedMs: 0,
    channels: ["dead0"],
    holds: 1,
    until: new Date(now + 30 * MINUTE).toISOString(),
    ...patch,
  });
  const input = {
    ...scope,
    campaigns: [campaign("dead")],
    activeReward: (item: DropCampaign) => item.rewards[0],
    now,
  };

  it("belongs to the account that watched", () => {
    const owned = [hold({ accountId: "1" })];
    expect([...campaignsSetAside(owned, { ...scope, accountId: "1" }, now).keys()]).toEqual([
      "dead",
    ]);
    expect(campaignsSetAside(owned, { ...scope, accountId: "2" }, now).size).toBe(0);
    // An account nobody could name yet does not lose the record.
    expect(currentCampaignHolds(owned, input)).toHaveLength(1);
    expect(currentCampaignHolds(owned, { ...input, accountId: "2" })).toEqual([]);
  });

  it("ignores a hold further out than any hold is, as after a clock change", () => {
    const far = [hold({ until: new Date(now + 5 * HOUR * MINUTE).toISOString() })];
    expect(campaignsSetAside(far, scope, now).size).toBe(0);
  });

  it("keeps a running hold while one refresh misses the campaign", () => {
    expect(currentCampaignHolds([hold()], { ...input, campaigns: [] })).toHaveLength(1);
    expect(currentCampaignHolds([hold({ until: undefined })], { ...input, campaigns: [] })).toEqual(
      [],
    );
  });

  it("drops what it cannot read from storage, and keeps the rest", () => {
    const stored = {
      twitch: [hold(), { campaignId: "broken" }, "text", hold({ holds: -1 })],
      kick: "text",
      other: [hold()],
    };
    expect(normalizeCampaignHolds(stored)).toEqual({ twitch: [hold()] });
    expect(normalizeCampaignHolds({ twitch: [hold({ until: "soon" })] })?.twitch?.[0]).toEqual(
      hold({ until: undefined }),
    );
    expect(normalizeCampaignHolds([])).toBeUndefined();
    expect(mergeSchedulerState({ campaignHolds: "text" } as never).campaignHolds).toBeUndefined();
  });

  // The scheduler owns the record (docs/architecture.md, "campaign hold").
  // Discovery and the popup read it through campaignHolds.ts in shared.
  it("is written only by the scheduler", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const packages = resolve(here, "../..");
    const sources = ["core/src", "cli/src", "extension/src", "extension/entrypoints", "ui/src"];
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) return files(full);
        return /\.tsx?$/.test(full) ? [full] : [];
      });
    const callers = sources
      .flatMap((source) => files(join(packages, source)))
      .filter((file) =>
        /nextCampaignHolds\(|\.campaignHolds\s*=(?!=)/.test(readFileSync(file, "utf8")),
      )
      .map((file) => relative(packages, file))
      .sort();
    expect(callers).toEqual(["core/src/core/campaignHolds.ts", "core/src/core/scheduler.ts"]);
  });
});
