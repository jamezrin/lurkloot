import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DropCampaign,
  DropReward,
  ExtensionSettings,
  SkippedReward,
} from "@lurkloot/shared/models";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { allDiagnostics, farming, harness } from "../helpers/backgroundController";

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
    expect(skipsOf(env)).toEqual([skip("unwanted", { endsAt: "2999-01-01T00:00:00.000Z" })]);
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

describe("what the user is told after a skip", () => {
  const wanted = () => reward("wanted", { status: "claimed", watchedMinutes: 60 });
  const alerts = (env: Env) =>
    env.deps.createNotification.mock.calls.filter(([{ title }]) => title === "No drops left");

  it.each(["all", "picked"] as const)(
    "sends No drops left once, when only skipped rewards remain (%s)",
    async (campaignMode) => {
      const settings = twitchOnly([], { notifyNoDropsLeft: true });
      Object.assign(settings.platform.twitch, { campaignMode, pickedCampaignIds: [CAMPAIGN] });
      const env = reporting(settings, [campaign([wanted(), reward("unwanted")])]);
      await env.controller.tick(["twitch"]);
      expect(alerts(env)).toHaveLength(0);
      await saveSkips(env, [skip("unwanted")]);
      for (let count = 0; count < 5; count += 1) await env.controller.tick(["twitch"]);
      expect(alerts(env)).toHaveLength(1);
    },
  );

  it("does not send it while a skipped reward is farmed for a wanted one", async () => {
    const second = reward("second", {
      status: "locked",
      preconditionRewardIds: ["first"],
      preconditionsMet: false,
    });
    const env = reporting(twitchOnly([skip("first")], { notifyNoDropsLeft: true }), [
      campaign([reward("first"), second]),
    ]);
    await env.controller.tick(["twitch"]);
    expect(env.state.sessions.twitch.rewardId).toBe("first");
    expect(alerts(env)).toHaveLength(0);
  });

  it("does not call the next reward a higher-priority one", async () => {
    const env = reporting(twitchOnly(), [campaign([reward("first"), reward("second")])]);
    await env.controller.tick(["twitch"]);
    await saveSkips(env, [skip("first")]);
    const stops = env.deps.reportEvents.mock.calls.flatMap(([events]) =>
      events.filter((event) => event.category === "activity" && event.code === "farming_stopped"),
    );
    expect(stops).toMatchObject([{ data: { rewardId: "first", reason: "target_changed" } }]);
  });

  it("keeps the Watchlist back when skipping leaves only a subscription reward", async () => {
    const subscription = reward("subscription", {
      status: "locked",
      requirement: "subscription",
      isWatchBased: false,
      requiredSubs: 1,
      requiredMinutes: 0,
      watchedMinutes: 0,
    });
    const settings = twitchOnly([skip("unwanted")]);
    settings.platform.twitch.watchlistChannels = ["friend"];
    const env = reporting(settings, [campaign([reward("unwanted"), subscription])]);
    await env.controller.tick(["twitch"]);
    expect(env.state.sessions.twitch.status).toBe("idle");
    expect(env.state.sessions.twitch.channel).toBeUndefined();
  });

  it("lets the Watchlist run when the only subscription reward left is skipped", async () => {
    const subscription = reward("subscription", {
      status: "locked",
      requirement: "subscription",
      isWatchBased: false,
      requiredSubs: 1,
      requiredMinutes: 0,
      watchedMinutes: 0,
    });
    const settings = twitchOnly();
    settings.platform.twitch.watchlistChannels = ["friend"];
    const env = reporting(settings, [
      campaign([wanted(), subscription], { eligibility: "waiting_for_subscription" }),
    ]);
    await env.controller.tick(["twitch"]);
    expect(env.state.sessions.twitch.status).toBe("idle");
    await saveSkips(env, [skip("subscription")]);
    expect(env.state.sessions.twitch).toMatchObject({
      status: "watching",
      channel: { username: "friend" },
    });
  });
});

describe("forgetting the skips of a campaign that is gone", () => {
  const ended = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const gone = skip("reward", { campaignId: "gone", endsAt: ended(31) });
  const kept = skip("unwanted", { endsAt: "2999-01-01T00:00:00.000Z" });
  const running = () => [campaign([reward("wanted"), reward("unwanted")])];
  const others = () => [campaign([reward("other")], { id: "other" })];

  it("happens with the next save of any setting", async () => {
    const env = reporting(twitchOnly([gone, kept]), running());
    await env.controller.tick(["twitch"]);
    expect(skipsOf(env)).toEqual([gone, kept]);

    await save(env, { notifyRewardEarned: true }, false);
    expect(skipsOf(env)).toEqual([kept]);
  });

  it("happens when Lurkloot starts, with one save", async () => {
    const env = reporting(twitchOnly([gone, kept]), running());
    env.state.campaigns.twitch = running();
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

  it("does not follow one refresh that misses a campaign whose end was moved", async () => {
    // Moved by longer than a skip outlives its campaign, and seen by one save.
    const env = reporting(twitchOnly([skip("unwanted", { endsAt: ended(60) })]), running());
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: true });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue(others());
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: false });
    expect(skipsOf(env)).toEqual([kept]);
  });

  it("does not follow an empty list, however long ago the end known was", async () => {
    // Extended, seen only by a tick, then the sign-in is lost.
    const extended = skip("unwanted", { endsAt: ended(60) });
    const env = reporting(twitchOnly([extended]), running());
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(env.state.campaigns.twitch).toEqual([]);
    await save(env, { notifyRewardEarned: true });
    await env.controller.handleStartup();
    expect(skipsOf(env)).toEqual([extended]);
  });

  it("does not hold back a save when the scheduler state cannot be read", async () => {
    const env = reporting(twitchOnly([gone, kept]), running());
    await env.controller.tick(["twitch"]);
    env.deps.loadState.mockRejectedValue(new Error("storage is gone"));
    // The answer needs the state too, so the message itself can still fail.
    await save(env, { platform: { twitch: { enabled: false } } }, false).catch(() => undefined);
    expect(env.settings.platform.twitch.enabled).toBe(false);
    expect(skipsOf(env)).toEqual([gone, kept]);
    expect(allDiagnostics(env)).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "Could not bring the skipped rewards up to date: storage is gone",
      }),
    );
  });

  it("does not follow a missed campaign days past the end no save saw move", async () => {
    const extended = skip("unwanted", { endsAt: ended(3) });
    const env = reporting(twitchOnly([extended]), others());
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: true });
    expect(skipsOf(env)).toEqual([extended]);
  });

  it("keeps the skips of a campaign that Completed still lists", async () => {
    const endsAt = ended(60);
    const finished = skip("reward", { campaignId: "finished", endsAt });
    const env = reporting(twitchOnly([finished]), running());
    env.state.campaignHistory = {
      twitch: [
        {
          accountId: "viewer",
          campaign: campaign([reward("reward")], { id: "finished", status: "expired", endsAt }),
        },
      ],
    } as never;
    await env.controller.tick(["twitch"]);
    await save(env, { notifyRewardEarned: true }, false);
    expect(skipsOf(env)).toEqual([finished]);
  });
});
