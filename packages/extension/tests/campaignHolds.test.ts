import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CampaignHold,
  ChannelCandidate,
  DropCampaign,
  DropReward,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { campaignsSetAside } from "@lurkloot/shared/campaignHolds";
import { mergeSettings } from "@lurkloot/shared/settings";
import {
  currentCampaignHolds,
  nextCampaignHolds,
  normalizeCampaignHolds,
} from "@lurkloot/core/campaignHolds";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import {
  channelUrl,
  dead,
  good,
  holdOf,
  HOUR,
  MINUTE,
  minutesOn,
  setAsideEvents,
  type SimCampaign,
  type SimOptions,
  simulate,
  stretches,
} from "./helpers/campaignHoldSimulation";
import { runSchedulerTick, type SchedulerMockAdapter } from "./helpers/schedulerTick";

// Hours of ticks take seconds, and longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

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

describe("a campaign that credits no watch time", () => {
  it.each(
    (["twitch", "kick"] as const).flatMap((platform) =>
      [1, 2, 3, 25].flatMap((count) =>
        [true, false].map((tabless) => ({ platform, count, tabless })),
      ),
    ),
  )(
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
          minutes: 19,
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
    // The first round stays on its channel until the evidence is there.
    expect(stretches(result).slice(0, 4)).toEqual(["dead:28", "good:30", "dead:20", "good:60"]);
    for (const login of ["dead1", "dead2"]) expect(result.channels[login]).toBeGreaterThan(10);
  });

  it("does not end the holds of campaigns that credit nothing over and over", async () => {
    const result = await simulate([dead(1, "a"), dead(1, "b"), good], { minutes: 48 * HOUR });
    // Two holds with no credit in between look like an outage, so both are tried
    // again as soon as the third campaign is credited. Once: they still credit
    // nothing, and the waits grow as they do without that.
    expect(stretches(result).slice(0, 10)).toEqual([
      "a:20",
      "b:20",
      "good:3",
      "a:20",
      "b:20",
      "good:40",
      "a:20",
      "b:20",
      "good:100",
      "a:20",
    ]);
    expect(holdOf(result, "a")).toMatchObject({ retriedEarly: true });
    expect(minutesOn(result, "good")).toBeGreaterThan(38 * HOUR);
    expect(setAsideEvents(result).length).toBeLessThanOrEqual(26);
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

describe("a campaign that credits nothing, with progress that is hard to read", () => {
  // The reading fails except on every `every`th check, in each phase, and on a
  // random half of the checks.
  const failures: Array<[string, (minute: number) => boolean]> = [];
  for (const every of [2, 3, 4])
    for (let phase = 0; phase < every; phase += 1)
      failures.push([`${every}/${phase}`, (minute) => minute % every !== phase]);
  for (const seed of [1, 2, 3]) {
    let value = seed;
    const failing = Array.from({ length: 6 * HOUR }, () => {
      value = (value * 48_271) % 2_147_483_647;
      return value % 1_000 < 500;
    });
    failures.push([`random ${seed}`, (minute) => failing[minute]!]);
  }
  // What a failed reading looks like: the last minutes, the slower inventory's
  // minutes, the same without the adapter knowing, or no campaigns at all.
  const kinds = ["last", "inventory", "unnoticed", "refresh"] as const;
  const broken = (entry: SimCampaign, kind: string, fails: (minute: number) => boolean) => ({
    ...entry,
    watched: 42,
    ...(kind === "last" || kind === "inventory" ? { unread: fails } : {}),
    ...(kind === "inventory" || kind === "unnoticed"
      ? { reported: (watched: number, minute: number) => (fails(minute) ? 20 : watched) }
      : {}),
  });

  it.each(kinds)("gives way within the hour (%s)", async (kind) => {
    for (const [name, fails] of failures)
      for (const count of [1, 3, 25]) {
        vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
        const result = await simulate([broken(dead(count), kind, fails), good], {
          platform: count === 3 ? "kick" : "twitch",
          minutes: 6 * HOUR,
          ...(kind === "refresh" ? { failing: fails } : {}),
        });
        const first = result.timeline.indexOf("good");
        expect([name, count, first >= 0 && first < HOUR]).toEqual([name, count, true]);
        expect(minutesOn(result, "good")).toBeGreaterThan(3 * HOUR);
      }
  });

  it.each(kinds)("is no reason to give up on one that pays (%s)", async (kind) => {
    for (const [name, fails] of failures) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const paying = { ...dead(3), pays: dead(3).channels };
      const result = await simulate([broken(paying, kind, fails), good], {
        minutes: 6 * HOUR,
        ...(kind === "refresh" ? { failing: fails } : {}),
      });
      expect([name, setAsideEvents(result)]).toEqual([name, []]);
      expect(minutesOn(result, "good")).toBe(0);
    }
  });

  it.each([1, 21])("gives way when the reading settles %i minutes lower", async (lower) => {
    for (const count of [1, 3, 25]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await simulate(
        [{ ...dead(count), reported: (_, minute) => (minute <= 41 ? minute : 41 - lower) }, good],
        { minutes: 12 * HOUR },
      );
      // A lower reading takes three times as long.
      expect(result.timeline.indexOf("good")).toBe(96);
      expect(minutesOn(result, "good")).toBe(450);
    }
  });

  it.each([7, 15, 60])("keeps its record over a gap every %i minutes", async (every) => {
    const repeat = { grantCount: 0, times: 3 };
    // What a reward campaign's reward looks like while no drops tray lists it.
    const unlisted = { requirement: "action", isWatchBased: false, watchedMinutes: 0 } as const;
    const gaps: Record<string, (entry: SimCampaign, gap: boolean) => void> = {
      upcoming: (entry, gap) => {
        entry.patch = gap ? { status: "upcoming" } : undefined;
      },
      "no watch reward": (entry, gap) => {
        entry.reward = gap ? unlisted : undefined;
      },
      "no watch reward, repeating": (entry, gap) => {
        entry.reward = { repeat, ...(gap ? unlisted : {}) };
      },
      missing: (entry, gap) => {
        entry.from = gap ? Number.POSITIVE_INFINITY : 0;
      },
      "missing, no end date": (entry, gap) => {
        entry.from = gap ? Number.POSITIVE_INFINITY : 0;
      },
    };
    for (const [name, change] of Object.entries(gaps))
      for (const count of [1, 3]) {
        vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
        const patch = name.endsWith("no end date") ? { endsAt: undefined } : undefined;
        const sim = [
          { ...dead(count), watched: 7, patch },
          { ...good, patch },
        ];
        const result = await simulate(sim, {
          minutes: 24 * HOUR,
          before: ({ minute, campaigns }) =>
            change(campaigns.get("dead")!, minute % every === every - 1),
        });
        // Without gaps it is watched for 160 minutes.
        const minutes = minutesOn(result, "dead");
        expect([name, count, minutes > 130 && minutes < 200]).toEqual([name, count, true]);
      }
  });

  it("gives way after its repeating reward started a new window", async () => {
    // The window ends while it is watched, so the reading starts from zero.
    const result = await simulate(
      [
        {
          ...dead(),
          reward: { repeat: { grantCount: 0, times: 3 } },
          reported: (_, minute) => (minute < 30 ? minute : 0),
        },
        good,
      ],
      { minutes: 2 * HOUR },
    );
    expect(result.timeline.indexOf("good")).toBeGreaterThan(30);
    expect(result.timeline.indexOf("good")).toBeLessThan(60);
  });
});

describe("after an outage in which no campaign is credited", () => {
  const paying = (id: string): SimCampaign => ({ id, channels: [`${id}0`], pays: [`${id}0`] });

  it.each([60, 80, 160, 300, 560])("goes back to the user's order (%i minutes)", async (length) => {
    const result = await simulate(["a", "b", "c", "d"].map(paying), {
      minutes: HOUR + length + 4 * HOUR,
      outage: (minute) => minute >= HOUR && minute < HOUR + length,
    });
    expect(setAsideEvents(result).length).toBeGreaterThan(1);
    const after = result.timeline.slice(HOUR + length);
    expect(after.indexOf("a")).toBeLessThanOrEqual(3);
    expect(after.slice(3).every((id) => id === "a")).toBe(true);
    // The others may go first again too, once it is done.
    expect(result.state.campaignHolds?.twitch?.some(({ until }) => until) ?? false).toBe(false);
  });

  it("waits out a single hold, which can be the campaign's own fault", async () => {
    const result = await simulate(["a", "b"].map(paying), {
      minutes: 3 * HOUR,
      outage: (minute) => minute < 21,
    });
    expect(stretches(result)).toEqual(["a:20", "b:30", "a:130"]);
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

  it("progress on another of its rewards", async () => {
    const rewards = (watched: number): DropReward[] =>
      ["first", "second"].map((id) => {
        const minutes = id === "first" ? 3 + Math.max(0, watched - 60) : Math.min(watched, 60);
        return {
          id,
          name: id,
          requiredMinutes: 60,
          watchedMinutes: Math.min(minutes, 60),
          status: minutes >= 60 ? "claimed" : "in_progress",
        };
      });
    for (const count of [1, 3]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const campaign = dead(count);
      const result = await simulate([{ ...campaign, pays: campaign.channels, rewards }, good], {
        minutes: 4 * HOUR,
      });
      expect(setAsideEvents(result)).toEqual([]);
      expect(stretches(result)[0]).toMatch(/^dead:1[12]\d$/);
    }
  });

  it("a lower reading that recovers within 40 minutes", async () => {
    // Progress is also late, so the reading was flat for a while before.
    for (const late of [1, 5, 15]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await simulate(
        [
          {
            ...dead(),
            pays: ["dead0"],
            reported: (watched, minute) =>
              minute >= 60 && minute < 100 ? 20 : Math.floor(watched / late) * late,
          },
          good,
        ],
        { minutes: 3 * HOUR },
      );
      expect(stretches(result)).toEqual([`dead:${3 * HOUR}`]);
      expect(setAsideEvents(result)).toEqual([]);
    }
  });

  it("lower readings that rise themselves, however far they are behind", async () => {
    const result = await simulate(
      [
        {
          ...dead(),
          pays: ["dead0"],
          reported: (watched, minute) =>
            minute < 120 ? watched : Math.max(0, Math.floor((watched - 100) / 10) * 10),
        },
        good,
      ],
      { minutes: 6 * HOUR },
    );
    expect(stretches(result)).toEqual([`dead:${6 * HOUR}`]);
  });

  it("late progress below a campaign with no live channel, which stays on its channel", async () => {
    for (const platform of ["twitch", "kick"] as const) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const late = dead(4, "late");
      const result = await simulate(
        [
          { id: "top", channels: ["topchan"] },
          {
            ...late,
            pays: late.channels,
            reported: (watched) => Math.floor(watched / 10) * 10,
          },
        ],
        { platform, minutes: 6 * HOUR, offline: (login) => login === "topchan" },
      );
      expect(result.channels).toEqual({ late0: 6 * HOUR });
    }
  });

  it("a Watchlist channel that takes turns with the drop", async () => {
    const late = dead(2, "late");
    const result = await simulate(
      [
        { ...late, pays: late.channels, reported: (watched) => Math.floor(watched / 10) * 10 },
        good,
      ],
      {
        minutes: 8 * HOUR,
        settings: {
          platform: {
            twitch: {
              watchlistChannels: ["friend"],
              watchSourcePriority: ["watchlist", "drops"],
            },
          },
        },
        offline: (login, minute) => login === "friend" && minute % 10 >= 5,
      },
    );
    expect(result.channels.friend).toBe(4 * HOUR);
    expect(minutesOn(result, "late")).toBe(4 * HOUR);
    expect(setAsideEvents(result)).toEqual([]);
  });

  it("a reward that only counts once the one before it is claimed", async () => {
    // Progress is reported a few minutes late, and so is the claim.
    const late = (minutes: number) => Math.floor(minutes / 4) * 4;
    for (const autoClaim of [true, false]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      let now = 0;
      let claimedAt = Number.POSITIVE_INFINITY;
      let secondFrom = 0;
      const rewards = (watched: number): DropReward[] => {
        const claimed = now >= claimedAt + 3;
        if (!claimed) secondFrom = watched;
        const first = Math.min(late(watched), 60);
        const second = claimed ? Math.min(late(watched - secondFrom), 60) : 0;
        return [
          {
            id: "first",
            name: "First",
            requiredMinutes: 60,
            watchedMinutes: first,
            status: claimed ? "claimed" : first >= 60 ? "claimable" : "in_progress",
          },
          {
            id: "second",
            name: "Second",
            requiredMinutes: 60,
            watchedMinutes: second,
            preconditionRewardIds: ["first"],
            preconditionsMet: claimed,
            status: second >= 60 ? "claimed" : claimed ? "in_progress" : "locked",
          },
        ];
      };
      const chain = dead(1, "chain");
      const result = await simulate([{ ...chain, pays: chain.channels, rewards }, good], {
        minutes: 5 * HOUR,
        settings: { autoClaim },
        before: ({ minute }) => {
          now = minute;
        },
        claimReward: () => {
          claimedAt = Math.min(claimedAt, now);
          return true;
        },
      });
      expect(setAsideEvents(result)).toEqual([]);
      // Both rewards are earned, or the queue moves on at the unclaimed first one.
      const minutes = minutesOn(result, "chain");
      expect(minutes).toBeGreaterThanOrEqual(autoClaim ? 120 : 60);
      expect(minutes).toBeLessThan(autoClaim ? 135 : 70);
    }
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
    // One reading answers for five minutes at most, however long the gap.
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
    expect(holdOf(slept, "dead")?.uncreditedMs).toBeLessThanOrEqual(6 * MINUTE);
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
    // The minute waits for a newer one.
    expect(again.state.campaignHolds?.twitch).toMatchObject([
      { uncreditedMs: 0, uncheckedMs: MINUTE },
    ]);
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

  const reward = (id: string, watchedMinutes: number): DropReward => ({
    id,
    name: id,
    requiredMinutes: 120,
    watchedMinutes,
    status: "in_progress",
  });

  it("a credited minute on another of its rewards", async () => {
    let bonus = 0;
    const result = await simulate(
      [{ ...dead(), rewards: () => [reward("first", 3), reward("second", bonus)] }, good],
      at(30, () => {
        bonus = 1;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:10", "dead:15"]);
  });

  it("a credited minute of another reward while it is watched, which is no evidence", async () => {
    const evidence = async (minutes: number) => {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const item: SimCampaign = {
        ...dead(),
        rewards: (_, minute) => [reward("first", 3), reward("second", minute < 10 ? 0 : 1)],
      };
      return holdOf(await simulate([item, good], { minutes }), "dead")?.uncreditedMs;
    };
    expect(await evidence(10)).toBe(8 * MINUTE);
    // The minute in which the other reward earned does not count.
    expect(await evidence(11)).toBeUndefined();
    expect(await evidence(12)).toBe(MINUTE);
  });

  it("not a reading that only drops back once the watch left", async () => {
    const result = await simulate(
      [{ ...dead(), watched: 40 }, good],
      at(25, (campaigns) => {
        campaigns.get("dead")!.watched = 35;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:25"]);
    expect(holdOf(result, "dead")).toMatchObject({
      holds: 1,
      watched: { "reward-dead": 40 },
    });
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

  it("the user unpinning it at the top and pinning it again", async () => {
    const result = await simulate(
      [dead(), good],
      withPins((minute) => (minute === 29 ? [] : ["dead"])),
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

  it("not a wobble in a repeating reward's minutes", async () => {
    const result = await simulate(
      [{ ...dead(), reward: { repeat: { grantCount: 0, times: 3 } }, watched: 40 }, good],
      at(30, (campaigns) => {
        campaigns.get("dead")!.watched = 39;
      }),
    );
    expect(stretches(result)).toEqual(["dead:20", "good:25"]);
  });

  it("not the user excluding the campaign for a while", async () => {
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
    expect(stretches(result)).toEqual(["dead:20", "good:25"]);
  });
});

describe("a search that ended before every campaign", () => {
  const until = new Date(Date.UTC(2026, 11, 24, 0, 30)).toISOString();
  const hold: CampaignHold = {
    campaignId: "dead",
    rewardId: "reward-dead",
    watched: {},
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
          {
            campaign: campaign("good"),
            candidates: [],
            ...(complete ? {} : { skipped: true as const }),
          },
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

  it("does not settle on a campaign set aside before the rest was searched", async () => {
    const first = await select(false, []);
    expect(first.decision.campaign?.id).toBe("dead");
    expect(first.needs).toBeUndefined();
    expect((await select(false, [hold])).needs).toBe("good");
    // Once the search is done and nothing else is live, it is tried.
    const searched = await select(true, [hold]);
    expect(searched.decision.campaign?.id).toBe("dead");
    expect(searched.needs).toBeUndefined();
  });
});

describe("a switch by hand (#1456)", () => {
  it("prefers a channel the doubted campaign was not watched on yet", async () => {
    const live = (login: string, viewerCount: number) => ({
      candidate: { ...channel(login), viewerCount },
      live: true,
      categoryMatches: true,
      eligible: true,
      observedAt: Date.now(),
    });
    const channelSwitch = {
      id: "press",
      from: "dead0",
      campaignId: "dead",
      rewardId: "reward-dead",
    };
    const press = (campaignHolds: CampaignHold[]) =>
      selectWatchTargetFromSnapshot({
        snapshot: {
          platform: "twitch",
          revision: 1,
          observedAt: Date.now(),
          campaigns: [
            {
              campaign: campaign("dead"),
              candidates: [live("dead0", 30), live("dead1", 20), live("dead2", 10)],
            },
          ],
          idleCandidates: [],
          followedChannels: [],
          complete: true,
          switchId: channelSwitch.id,
          metrics: {
            campaigns: 1,
            candidates: 3,
            cacheHits: 0,
            cacheMisses: 0,
            batchRequests: 0,
            singleFallbacks: 0,
          },
        },
        previous: {
          platform: "twitch",
          status: "watching",
          offlineChecks: 0,
          channel: channel("dead0"),
          campaignId: "dead",
          rewardId: "reward-dead",
          channelSwitch,
        },
        previousCampaigns: [],
        settings: mergeSettings({ platform: { twitch: { enabled: true } } } as never),
        campaignHolds,
      });
    const doubted: CampaignHold = {
      campaignId: "dead",
      rewardId: "reward-dead",
      watched: {},
      uncreditedMs: 20 * MINUTE,
      channels: ["dead0", "dead1"],
      holds: 0,
    };

    const ordinary = await press([]);
    expect(ordinary.channelSwitch).toBe("moved");
    expect(ordinary.decision.channel?.username).toBe("dead1");
    const untried = await press([doubted]);
    expect(untried.channelSwitch).toBe("moved");
    expect(untried.decision.channel?.username).toBe("dead2");
    // The press itself is no evidence against the campaign.
    expect(untried.setAside).toBeUndefined();
  });
});

describe("campaign hold records", () => {
  const now = Date.parse("2026-12-24T00:00:00Z");
  const scope = { pins: [], accountId: undefined };
  const hold = (patch: Partial<CampaignHold> = {}): CampaignHold => ({
    campaignId: "dead",
    rewardId: "reward-dead",
    watched: {},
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

  it("outlives refreshes that miss the campaign, until it ends", () => {
    const missing = { ...input, campaigns: [] };
    const endsAt = new Date(now + HOUR * MINUTE).toISOString();
    expect(currentCampaignHolds([hold({ endsAt, until: undefined })], missing)).toHaveLength(1);
    expect(
      currentCampaignHolds([hold({ endsAt })], { ...missing, now: now + 2 * HOUR * MINUTE }),
    ).toEqual([]);
    expect(currentCampaignHolds([hold()], missing)).toEqual([]);
  });

  it("keeps the record of a campaign without an end date for a day after its hold", () => {
    const endless = { ...campaign("dead"), endsAt: undefined };
    const watching = { ...input, campaigns: [endless], activeReward: () => endless.rewards[0] };
    const watch = {
      campaignId: "dead",
      rewardId: endless.rewards[0]!.id,
      watchedMs: MINUTE,
      read: true,
    };
    const kept = (record: CampaignHold, minutes: number) =>
      currentCampaignHolds([record], { ...input, campaigns: [], now: now + minutes * MINUTE })
        .length;
    const [evidence] = nextCampaignHolds(undefined, watching, watch, false, false);
    expect([kept(evidence!, 24 * HOUR - 1), kept(evidence!, 24 * HOUR)]).toEqual([1, 0]);
    const [held] = nextCampaignHolds(undefined, watching, watch, true, false);
    expect(held!.until).toBe(new Date(now + 30 * MINUTE).toISOString());
    expect([kept(held!, 24 * HOUR + 29), kept(held!, 24 * HOUR + 30)]).toEqual([1, 0]);
  });

  it("goes with its reward: claimed, expired or gone", () => {
    const withReward = (patch: Partial<DropReward>) => {
      const item = campaign("dead");
      return { ...input, campaigns: [{ ...item, rewards: [{ ...item.rewards[0]!, ...patch }] }] };
    };
    const past = new Date(now - MINUTE).toISOString();
    expect(currentCampaignHolds([hold()], withReward({}))).toHaveLength(1);
    expect(currentCampaignHolds([hold()], withReward({ status: "claimed" }))).toEqual([]);
    expect(currentCampaignHolds([hold()], withReward({ availableUntil: past }))).toEqual([]);
    expect(currentCampaignHolds([hold()], withReward({ id: "other" }))).toEqual([]);
  });

  it("drops what it cannot read from storage, and keeps the rest", () => {
    const stored = {
      twitch: [
        hold(),
        { campaignId: "broken" },
        "text",
        hold({ holds: -1 }),
        hold({ watched: { reward: "3" } as never }),
        hold({ lowerMinutes: "3" as never }),
        hold({ uncheckedMs: null as never }),
      ],
      kick: "text",
      other: [hold()],
    };
    expect(normalizeCampaignHolds(stored)).toEqual({ twitch: [hold()] });
    const full = hold({
      accountId: "1",
      endsAt: new Date(now).toISOString(),
      lowerMinutes: 2,
      uncheckedMs: MINUTE,
      maybeOutage: true,
      retriedEarly: true,
      pinsAbove: ["other"],
    });
    expect(normalizeCampaignHolds({ twitch: [full] })).toEqual({ twitch: [full] });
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
