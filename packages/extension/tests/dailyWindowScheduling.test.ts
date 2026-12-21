import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseCampaignDecision } from "@lurkloot/core/scheduler";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type {
  ChannelCandidate,
  DropCampaign,
  DropReward,
  ExtensionSettings,
  TwitchPlatformSettings,
} from "@lurkloot/shared/models";

// Which campaign the scheduler watches first when a campaign about to end
// meets an open once-a-day reward (#1118), with Twitch's
// endingBeforeDailyRewards off and on. The default safety margin is 5 minutes.

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const inMinutes = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function reward(
  id: string,
  type: "badge" | "item",
  requiredMinutes: number,
  patch: Partial<DropReward> = {},
): DropReward {
  return {
    id,
    name: id,
    benefits: [{ id, name: id, type }],
    requiredMinutes,
    requirement: "watch",
    isWatchBased: true,
    watchedMinutes: 0,
    status: "locked",
    ...patch,
  };
}

function campaign(
  id: string,
  endsInMinutes: number,
  rewards: DropReward[],
  channels: string[],
): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    endsAt: inMinutes(endsInMinutes),
    allowedChannels: channels,
    rewards,
  };
}

// A badge earned on each of three days, with an hour to watch today, on one channel.
const daily = campaign(
  "daily",
  7 * 24 * 60,
  [reward("daily-badge", "badge", 60, { repeat: { grantCount: 0, times: 3 } })],
  ["daily-streamer"],
);

function settings(
  twitch: Partial<TwitchPlatformSettings> = {},
  patch: Partial<ExtensionSettings> = {},
): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...patch,
    platform: {
      twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true, ...twitch },
      kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false },
    },
  };
}

const channel = (username: string): ChannelCandidate => ({
  platform: "twitch",
  username,
  displayName: username,
  url: `https://www.twitch.tv/${username}`,
});

// The campaign and reward the scheduler starts watching, every channel live.
async function watchedFirst(campaigns: DropCampaign[], configured: ExtensionSettings) {
  const decision = await chooseCampaignDecision("twitch", campaigns, configured, {
    listCandidateChannels: vi.fn(async (target: DropCampaign) =>
      (target.allowedChannels ?? []).map(channel),
    ),
    checkChannel: vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    })),
  });
  expect(decision.action).toBe("watch");
  return { campaign: decision.campaign?.id, reward: decision.reward?.id };
}

describe("scheduling a campaign about to end against an open daily reward", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // With Low availability first, a campaign with two channels went ahead of a
  // daily with one only because of the setting: 76 minutes left, and after the
  // daily's hour only 16, short of its 15-minute badge and the margin.
  it("watches the campaign about to end first under Low availability first", async () => {
    const ending = campaign(
      "ending",
      76,
      [reward("ending-badge", "badge", 15)],
      ["first-streamer", "second-streamer"],
    );
    const lowest = { priorityMode: "lowest_availability" } as const;

    expect(await watchedFirst([daily, ending], settings({}, lowest))).toEqual({
      campaign: "daily",
      reward: "daily-badge",
    });
    expect(
      await watchedFirst([daily, ending], settings({ endingBeforeDailyRewards: true }, lowest)),
    ).toEqual({ campaign: "ending", reward: "ending-badge" });
  });

  // With only badges farmed, a 5-minute item unlocks a 15-minute badge in a
  // campaign ending in 70 minutes. The whole chain needs 20 minutes and the
  // margin, and after the daily's hour only 10 are left.
  // Even a later badge is lost if its prerequisite expires during the daily.
  it.each([
    { ends: 70, unlockEnds: 70 },
    { ends: 120, unlockEnds: 30 },
  ])(
    "watches the prerequisite ending in $unlockEnds minutes before the daily (badge ends in $ends)",
    async ({ ends, unlockEnds }) => {
      const chain = campaign(
        "chain",
        ends,
        [
          reward("unlock-item", "item", 5, { availableUntil: inMinutes(unlockEnds) }),
          reward("chain-badge", "badge", 15, {
            preconditionsMet: false,
            preconditionRewardIds: ["unlock-item"],
          }),
        ],
        ["chain-streamer"],
      );
      const badgesOnly = {
        rewardFilter: {
          kinds: ["badge" as const],
          subscriptions: "include" as const,
          pinnedKinds: ["badge" as const],
          favouriteKinds: ["badge" as const],
        },
      };

      expect(await watchedFirst([daily, chain], settings(badgesOnly))).toEqual({
        campaign: "daily",
        reward: "daily-badge",
      });
      // The item comes first: the badge waits on it.
      expect(
        await watchedFirst(
          [daily, chain],
          settings({ ...badgesOnly, endingBeforeDailyRewards: true }),
        ),
      ).toEqual({ campaign: "chain", reward: "unlock-item" });
    },
  );
});
