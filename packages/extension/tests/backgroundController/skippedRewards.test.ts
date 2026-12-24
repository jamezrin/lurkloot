import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DropCampaign,
  DropReward,
  ExtensionSettings,
  SkippedReward,
} from "@lurkloot/shared/models";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { farming, harness } from "../helpers/backgroundController";

// Rewards the user skipped (#1459), from the save to the farming decision and
// back, and when a skip is forgotten.

const CAMPAIGN = "twitch-campaign";
const DAY = 24 * 60 * 60_000;

const reward = (id: string, patch: Partial<DropReward> = {}): DropReward => ({
  id,
  name: id,
  requiredMinutes: 60,
  watchedMinutes: 10,
  status: "in_progress",
  requirement: "watch",
  isWatchBased: true,
  ...patch,
});
const campaign = (rewards: DropReward[], patch: Partial<DropCampaign> = {}): DropCampaign => ({
  id: CAMPAIGN,
  platform: "twitch",
  name: "Twitch campaign",
  status: "active",
  endsAt: "2999-01-01T00:00:00.000Z",
  rewards,
  ...patch,
});
const skip = (rewardId: string, patch: Partial<SkippedReward> = {}): SkippedReward => ({
  campaignId: CAMPAIGN,
  rewardId,
  ...patch,
});

function twitchOnly(
  skippedRewards: SkippedReward[] = [],
  patch: Partial<ExtensionSettings> = {},
): ExtensionSettings {
  const settings = farming({ ...DEFAULT_SETTINGS, ...patch });
  return {
    ...settings,
    platform: {
      twitch: { ...settings.platform.twitch, skippedRewards },
      kick: { ...settings.platform.kick, enabled: false },
    },
  };
}

function reporting(settings: ExtensionSettings, campaigns: DropCampaign[]) {
  const env = harness(settings);
  vi.mocked(env.twitch.refreshCampaigns).mockImplementation(async () => campaigns);
  return env;
}

type Env = ReturnType<typeof harness>;
const save = (env: Env, settingsPatch: SettingsPatch, tickAfterSave = true) =>
  env.controller.handleMessage({
    type: "saveSettings",
    settingsPatch,
    tickAfterSave,
    tickAfterSavePlatforms: ["twitch"],
  });
const saveSkips = (env: Env, skippedRewards: SkippedReward[]) =>
  save(env, { platform: { twitch: { skippedRewards } } });
const skipsOf = (env: Env) => env.settings.platform.twitch.skippedRewards;

afterEach(() => vi.useRealTimers());

describe("skipping the reward being farmed", () => {
  it("moves on to the next wanted reward on the same watch, and undoing goes back", async () => {
    const env = reporting(twitchOnly(), [campaign([reward("first"), reward("second")])]);
    await env.controller.tick(["twitch"]);
    expect(env.state.sessions.twitch).toMatchObject({ status: "watching", rewardId: "first" });
    const opened = env.watchTabs.twitch.open.mock.calls.length;
    const { channel } = env.state.sessions.twitch;

    await saveSkips(env, [skip("first")]);
    expect(env.state.sessions.twitch).toMatchObject({ status: "watching", rewardId: "second" });
    expect(env.state.sessions.twitch.channel).toEqual(channel);

    await saveSkips(env, []);
    expect(env.state.sessions.twitch).toMatchObject({ status: "watching", rewardId: "first" });
    // The watch keeps its tab: every later call hands the open one back.
    const reused = env.watchTabs.twitch.open.mock.calls.slice(opened);
    expect(reused.map(([, session]) => session?.tabId)).toEqual(reused.map(() => 10));
    expect(env.watchTabs.twitch.stop).not.toHaveBeenCalled();
    // Nothing the platform reported was changed on the way.
    expect(
      env.state.campaigns.twitch[0].rewards.map(({ watchedMinutes }) => watchedMinutes),
    ).toEqual([10, 10]);
  });

  it("stops for good once only skipped rewards are left, and says why", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = reporting(twitchOnly(), [
      campaign([reward("wanted", { status: "claimed", watchedMinutes: 60 }), reward("unwanted")]),
    ]);
    await env.controller.tick(["twitch"]);
    expect(env.state.sessions.twitch.rewardId).toBe("unwanted");

    await saveSkips(env, [skip("unwanted")]);
    expect(env.state.sessions.twitch).toMatchObject({
      status: "idle",
      message: "Only skipped rewards are left and no Watchlist channels",
    });
    const opened = env.watchTabs.twitch.open.mock.calls.length;
    const saves = env.deps.saveSettings.mock.calls.length;

    for (let minute = 0; minute < 6 * 60; minute += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await env.controller.tick(["twitch"]);
    }

    expect(env.state.sessions.twitch.status).toBe("idle");
    expect(env.watchTabs.twitch.open.mock.calls.length).toBe(opened);
    expect(env.deps.saveSettings.mock.calls.length).toBe(saves);
    expect(skipsOf(env)).toEqual([skip("unwanted")]);
  });

  it("still claims a skipped reward that became ready anyway", async () => {
    const env = reporting(twitchOnly([skip("unwanted")]), [
      campaign([
        reward("wanted"),
        reward("unwanted", { status: "claimable", watchedMinutes: 60, claimId: "claim" }),
      ]),
    ]);
    await env.controller.tick(["twitch"]);

    expect(env.twitch.claimReward).toHaveBeenCalledWith(
      expect.objectContaining({ id: CAMPAIGN }),
      expect.objectContaining({ id: "unwanted" }),
      expect.anything(),
    );
    expect(env.state.sessions.twitch.rewardId).toBe("wanted");
  });
});

describe("forgetting the skips of a campaign that is gone", () => {
  const ended = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const gone = skip("reward", { campaignId: "gone", endsAt: ended(2) });
  const kept = skip("unwanted", { endsAt: "2999-01-01T00:00:00.000Z" });
  const running = () => [campaign([reward("wanted"), reward("unwanted")])];

  it("happens with the next save of any setting", async () => {
    const env = reporting(twitchOnly([gone, kept]), running());
    await env.controller.tick(["twitch"]);
    expect(skipsOf(env)).toEqual([gone, kept]);

    await save(env, { notifyRewardEarned: true }, false);
    expect(skipsOf(env)).toEqual([kept]);
  });

  it("happens when Lurkloot starts, with one save", async () => {
    const env = reporting(twitchOnly([gone, kept]), running());
    await env.controller.handleStartup();
    expect(skipsOf(env)).toEqual([kept]);
    expect(env.deps.saveSettings).toHaveBeenCalledTimes(1);
    // Nothing to forget writes nothing.
    await env.controller.handleStartup();
    expect(env.deps.saveSettings).toHaveBeenCalledTimes(1);
  });

  it("does not follow a refresh that failed or left the campaign out", async () => {
    const env = reporting(twitchOnly([kept]), running());
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: true });
    vi.mocked(env.twitch.refreshCampaigns).mockRejectedValue(new Error("offline"));
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: false });
    expect(skipsOf(env)).toEqual([kept]);
  });

  it("keeps the skips of a campaign that was extended, or that Completed still lists", async () => {
    const extended = skip("unwanted", { endsAt: ended(3) });
    const finished = skip("reward", { campaignId: "finished", endsAt: ended(30) });
    const env = reporting(twitchOnly([extended, finished]), running());
    env.state.campaignHistory = {
      twitch: [
        {
          accountId: "viewer",
          campaign: campaign([reward("reward")], { id: "finished", status: "expired" }),
        },
      ],
    } as never;
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: true }, false);
    expect(skipsOf(env)).toEqual([extended, finished]);
  });
});
