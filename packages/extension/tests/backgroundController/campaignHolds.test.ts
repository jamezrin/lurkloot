import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelCandidate,
  DropCampaign,
  ExtensionSettings,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { harness } from "../helpers/backgroundController";

// The campaign hold (#1448) through the whole tick: discovery, which stops at a
// campaign's first live channel, the prepared selection and the commit.

const MINUTE = 60_000;
const START = Date.parse("2026-12-24T00:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

const CHANNELS = 9;
const PAYING = "dead7";

function world(platform: Platform) {
  const watched = { dead: 0, good: 0 };
  const campaign = (id: "dead" | "good", endsAt: string): DropCampaign => ({
    id,
    platform,
    name: `Campaign ${id}`,
    status: "active",
    endsAt,
    rewards: [
      {
        id: `reward-${id}`,
        name: `Reward ${id}`,
        requiredMinutes: 10_000,
        watchedMinutes: watched[id],
        status: watched[id] ? "in_progress" : "locked",
      },
    ],
  });
  const channel = (username: string, viewerCount: number): ChannelCandidate => ({
    platform,
    username,
    url:
      platform === "twitch" ? `https://www.twitch.tv/${username}` : `https://kick.com/${username}`,
    live: true,
    viewerCount,
  });
  return {
    watched,
    campaigns: () => [
      campaign("dead", "2027-01-02T00:00:00Z"),
      campaign("good", "2027-02-02T00:00:00Z"),
    ],
    candidates: (id: string) =>
      id === "dead"
        ? Array.from({ length: CHANNELS }, (_, index) => channel(`dead${index}`, 100 - index))
        : [channel("goodchan", 1)],
  };
}

interface RunOptions {
  // Minutes the platform credited before the run.
  credited?: number;
  accountId?: string;
  pins?: string[];
}

async function run(
  platform: Platform,
  minutes: number,
  restartAt?: number,
  campaignHolds?: SchedulerState["campaignHolds"],
  { credited = 0, accountId, pins = [] }: RunOptions = {},
) {
  const { watched, campaigns, candidates } = world(platform);
  watched.dead = credited;
  const settings: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    tablessMode: false,
    platform: {
      twitch: {
        ...DEFAULT_SETTINGS.platform.twitch,
        enabled: platform === "twitch",
        campaignPins: pins,
      },
      kick: {
        ...DEFAULT_SETTINGS.platform.kick,
        enabled: platform === "kick",
        campaignPins: pins,
      },
    },
  };
  const start = (initialState?: SchedulerState) => {
    const env = harness(settings, initialState ? { initialState } : {});
    env[platform].refreshCampaigns = vi.fn(async () => campaigns());
    env[platform].listCandidateChannels = vi.fn(async ({ id }: DropCampaign) => candidates(id));
    return env;
  };
  const health = { status: "healthy" as const, accountId };
  let env = start(
    campaignHolds
      && mergeSchedulerState({
        campaignHolds,
        ...(accountId ? { authHealth: { twitch: health, kick: health } } : {}),
      }),
  );
  if (accountId) env[platform].checkAuthHealth = vi.fn(async () => health);
  const timeline: string[] = [];
  for (let minute = 0; minute < minutes; minute += 1) {
    vi.setSystemTime(START + minute * MINUTE);
    if (minute === restartAt)
      env = start(mergeSchedulerState(JSON.parse(JSON.stringify(env.state))));
    const before = env.state.sessions[platform];
    if (before.status === "watching")
      before.playback = {
        platform,
        checkedAt: new Date().toISOString(),
        videoCount: 1,
        mutedVideoCount: 1,
        unmutedVideoCount: 0,
        playingVideoCount: 1,
        blockedPlaybackCount: 0,
        documentHidden: true,
      };
    await env.controller.tick([platform]);
    const login = env.state.sessions[platform].channel?.username ?? "-";
    timeline.push(login);
    if (login === "goodchan") watched.good += 1;
    if (login === PAYING) watched.dead += 1;
  }
  return { env, timeline };
}

describe("campaign holds in the background controller", () => {
  it.each(["twitch", "kick"] as const)(
    "sets the campaign aside, survives a restart, and goes on with new channels (%s)",
    async (platform) => {
      const { env, timeline } = await run(platform, 75, 35);
      const on = (login: string) => timeline.filter((entry) => entry === login).length;
      // The first round takes five channels, and the hold outlives the restart.
      expect(timeline.slice(0, 20)).toEqual(
        ["dead0", "dead1", "dead2", "dead3", "dead4"].flatMap((login) =>
          Array.from({ length: 4 }, () => login),
        ),
      );
      expect(timeline.slice(20, 50).every((login) => login === "goodchan")).toBe(true);
      // The next one starts with channels it had not tried, up to the one that pays.
      expect([on("dead5"), on("dead6")]).toEqual([4, 4]);
      expect(timeline.slice(58).every((login) => login === PAYING)).toBe(true);
      expect(env.state.campaignHolds?.[platform]).toBeUndefined();
    },
  );

  it("passes over the channels it tried only once the campaign is in doubt", async () => {
    for (const [holds, minutes, first] of [
      [0, 5, "dead0"],
      [0, 18, "dead2"],
      [1, 5, "dead2"],
    ] as const) {
      const { timeline } = await run("twitch", 1, undefined, {
        twitch: [
          {
            campaignId: "dead",
            rewardId: "reward-dead",
            watched: {},
            uncreditedMs: minutes * MINUTE,
            channels: ["dead0", "dead1"],
            holds,
          },
        ],
      });
      expect(timeline).toEqual([first]);
    }
  });

  // Discovery stops at the first live channel, so one it checks in the wrong
  // order is one that selection cannot choose.
  it.each<[string, RunOptions, string]>([
    ["applies", {}, "dead1"],
    ["ended with a credited minute", { credited: 1 }, "dead0"],
    ["belongs to another account", { accountId: "new" }, "dead0"],
    ["belongs to this account", { accountId: "old" }, "dead1"],
    ["ended when the user pinned the campaign", { pins: ["dead"] }, "dead0"],
  ])("orders the channels it finds by the record that %s", async (_case, options, first) => {
    for (const platform of ["twitch", "kick"] as const) {
      const { timeline } = await run(
        platform,
        1,
        undefined,
        {
          [platform]: [
            {
              campaignId: "dead",
              rewardId: "reward-dead",
              ...(options.accountId ? { accountId: "old" } : {}),
              watched: {},
              uncreditedMs: 0,
              channels: ["dead0"],
              holds: 1,
            },
          ],
        },
        options,
      );
      expect([platform, timeline]).toEqual([platform, [first]]);
    }
  });
});
