import { describe, expect, it, vi } from "vitest";
import {
  PLATFORMS,
  type DropCampaign,
  type Platform,
  type SchedulerState,
} from "@lurkloot/shared/models";
import type { RewardLaneSelection } from "@lurkloot/shared/messages";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  asSnapshot,
  campaign,
  channel,
  deferred,
  harness,
  notFarming,
} from "../helpers/backgroundController";

// The list a refresh has read is shown before the channels of its campaigns are
// looked up, which takes a request or more for each. It is only shown: the state
// a tick stores, and all that follows from it, waits for the decision.

const ACCOUNT = { status: "healthy" as const, accountId: "account-1" };

const campaignsOf = (platform: Platform, count = 40): DropCampaign[] =>
  Array.from({ length: count }, (_, index) => ({
    ...campaign(platform),
    id: `${platform}-${index}`,
    name: `${platform} campaign ${index}`,
  }));

// Switches `platform` on and waits until the first channel lookup is under way.
// It answers only when the test opens the gate.
async function lookingUpChannels(
  platform: Platform,
  { overrides, listed = campaignsOf(platform) }: HarnessOptions = {},
) {
  const env = harness(notFarming(DEFAULT_SETTINGS), overrides);
  const gate = deferred<void>();
  const adapter = env[platform];
  vi.mocked(adapter.checkAuthHealth).mockResolvedValue(ACCOUNT);
  vi.mocked(adapter.refreshCampaigns).mockResolvedValue(listed);
  vi.mocked(adapter.listCandidateChannels).mockImplementation(async () => {
    await gate.promise;
    return [channel(platform)];
  });
  const switchPlatform = (enabled: boolean) =>
    env.rawController.handleMessage({ type: "setPlatformEnabled", platform, enabled });
  const shown = async () =>
    asSnapshot(await env.rawController.handleMessage({ type: "getSnapshot" })).state;
  await switchPlatform(true);
  await vi.waitFor(() => expect(adapter.listCandidateChannels).toHaveBeenCalled());
  return { env, adapter, gate, listed, shown, switchPlatform };
}

interface HarnessOptions {
  overrides?: Parameters<typeof harness>[1];
  listed?: DropCampaign[];
}

// A tick adds what it worked out to the campaigns it stores.
const ids = (campaigns: DropCampaign[]): string[] => campaigns.map(({ id }) => id);

const storedLists = (env: ReturnType<typeof harness>, platform: Platform): SchedulerState[] =>
  env.deps.saveState.mock.calls
    .map(([state]) => state)
    .filter((state) => state.campaigns[platform].length > 0);

describe.each(PLATFORMS)("campaigns listed by the first refresh (%s)", (platform) => {
  it("shows them after the list alone, with no channel looked up yet", async () => {
    const { env, adapter, gate, listed, shown } = await lookingUpChannels(platform);

    const early = await shown();
    expect(early.campaigns[platform]).toEqual(listed);
    expect(early.campaignAccounts?.[platform]).toBe("account-1");
    // Still starting: nothing says yet that no channel is live.
    expect(early.sessions[platform]).toMatchObject({ status: "starting" });
    // The guard: one list read, and not one of the 40 lookups has answered.
    expect(adapter.refreshCampaigns).toHaveBeenCalledOnce();
    expect(adapter.checkChannel).not.toHaveBeenCalled();

    gate.resolve();
    await env.rawController.settleBackgroundWork();
    expect(ids(env.state.campaigns[platform])).toEqual(ids(listed));
    expect((await shown()).campaigns[platform]).toBe(env.state.campaigns[platform]);
  });

  it("shows them while the followed channels are still being read", async () => {
    const followed = deferred<string[]>();
    const env = harness(notFarming(DEFAULT_SETTINGS));
    const adapter = env[platform];
    vi.mocked(adapter.checkAuthHealth).mockResolvedValue(ACCOUNT);
    vi.mocked(adapter.refreshCampaigns).mockResolvedValue(campaignsOf(platform));
    adapter.listFollowedChannels = vi.fn(() => followed.promise);
    await env.rawController.handleMessage({
      type: "setPlatformEnabled",
      platform,
      enabled: true,
    });
    await vi.waitFor(async () => {
      const { state } = asSnapshot(await env.rawController.handleMessage({ type: "getSnapshot" }));
      expect(state.campaigns[platform]).toHaveLength(40);
    });
    expect(adapter.listCandidateChannels).not.toHaveBeenCalled();

    followed.resolve([]);
    await env.rawController.settleBackgroundWork();
    expect(env.state.campaigns[platform]).toHaveLength(40);
  });

  it("removes a finished one for good, and stores no list for it", async () => {
    const [finished, ...rest] = campaignsOf(platform);
    const over: DropCampaign = {
      ...finished,
      rewards: finished.rewards.map((reward) => ({
        ...reward,
        status: "claimed" as const,
        claimId: "claim-1",
      })),
    };
    const { env, gate, shown, switchPlatform } = await lookingUpChannels(platform, {
      listed: [over, ...rest],
    });
    expect(ids((await shown()).campaigns[platform])).toContain(over.id);
    const before = env.state.campaignAccounts?.[platform];

    const reply = asSnapshot(
      await env.rawController.handleMessage({
        type: "removeCompletedCampaigns",
        platform,
        campaignIds: [over.id, rest[0].id],
        owners: { [over.id]: "account-1", [rest[0].id]: "account-1" },
      }),
    );
    // Only the finished one goes, as with a stored list.
    expect(ids(reply.state.campaigns[platform])).toEqual(ids(rest));
    expect(storedLists(env, platform)).toEqual([]);
    expect(env.state.campaignAccounts?.[platform]).toBe(before);
    // Its claim is kept, for the day the platform stops reporting it.
    expect(env.state.removedCampaigns?.[platform]).toMatchObject([
      { claimed: [{ id: over.rewards[0].id, claimId: "claim-1" }] },
    ]);

    gate.resolve();
    await env.rawController.settleBackgroundWork();
    expect(ids(env.state.campaigns[platform])).toEqual(ids(rest));

    // And the next early list leaves it out too.
    await switchPlatform(false);
    await env.deps.saveState({
      ...env.state,
      campaigns: { ...env.state.campaigns, [platform]: [] },
    });
    const again = deferred<void>();
    vi.mocked(env[platform].listCandidateChannels).mockClear();
    vi.mocked(env[platform].listCandidateChannels).mockImplementation(async () => {
      await again.promise;
      return [channel(platform)];
    });
    await switchPlatform(true);
    await vi.waitFor(() => expect(env[platform].listCandidateChannels).toHaveBeenCalled());
    expect(ids((await shown()).campaigns[platform])).toEqual(ids(rest));
    again.resolve();
    await env.rawController.settleBackgroundWork();
  });

  it("stores, reports and notifies nothing before the tick decides", async () => {
    const { env, gate, shown } = await lookingUpChannels(platform);
    const savesBefore = env.deps.saveState.mock.calls.length;
    for (let poll = 0; poll < 5; poll += 1) await shown();

    expect(env.deps.saveState).toHaveBeenCalledTimes(savesBefore);
    expect(storedLists(env, platform)).toEqual([]);
    expect(env.deps.createNotification).not.toHaveBeenCalled();
    expect(env.deps.openWatchTab).not.toHaveBeenCalled();
    const inventoryReports = () =>
      env.reportEvents.mock.calls
        .flatMap(([events]) => events)
        .filter((event) => "message" in event && /Campaign inventory/.test(event.message ?? ""));
    expect(inventoryReports()).toEqual([]);

    gate.resolve();
    await env.rawController.settleBackgroundWork();
    // Reported once, by the tick that stored the list.
    expect(inventoryReports()).toHaveLength(1);
  });

  it("hides them once the platform is switched off, and when it is on again", async () => {
    const { env, adapter, gate, shown, switchPlatform } = await lookingUpChannels(platform);
    await switchPlatform(false);
    expect((await shown()).campaigns[platform]).toEqual([]);

    gate.resolve();
    await env.rawController.settleBackgroundWork();
    expect((await shown()).campaigns[platform]).toEqual([]);

    const relisted = deferred<DropCampaign[]>();
    vi.mocked(adapter.refreshCampaigns).mockImplementation(() => relisted.promise);
    await switchPlatform(true);
    await vi.waitFor(() => expect(adapter.refreshCampaigns).toHaveBeenCalledTimes(2));
    expect((await shown()).campaigns[platform]).toEqual([]);
    relisted.resolve(campaignsOf(platform));
    await env.rawController.settleBackgroundWork();
  });

  it("hides them from another account, and after a sign-out", async () => {
    const { env, gate, shown } = await lookingUpChannels(platform);
    const health = (next: SchedulerState["authHealth"][Platform]) =>
      env.deps.saveState({
        ...env.state,
        authHealth: { ...env.state.authHealth, [platform]: next },
      });
    const before = env.state.authHealth[platform];
    await health({ ...before, accountId: "account-2" });
    expect((await shown()).campaigns[platform]).toEqual([]);
    await health({ status: "missing_credentials" });
    expect((await shown()).campaigns[platform]).toEqual([]);
    await health(before);
    expect((await shown()).campaigns[platform]).not.toEqual([]);

    // What a changed login cookie does: the list is dropped, not only hidden.
    const checked = env.rawController.invalidateAuthHealth(platform);
    await checked;
    await health(before);
    expect((await shown()).campaigns[platform]).toEqual([]);
    gate.resolve();
    await env.rawController.settleBackgroundWork();
  });

  it("keeps showing them after the refresh fails, and stores the next one", async () => {
    const { env, adapter, gate, listed, shown } = await lookingUpChannels(platform);
    gate.reject(new Error("lookup lost"));
    await env.rawController.settleBackgroundWork();

    expect(env.state.campaigns[platform]).toEqual([]);
    expect(storedLists(env, platform)).toEqual([]);
    expect((await shown()).campaigns[platform]).toEqual(listed);

    vi.mocked(adapter.listCandidateChannels).mockResolvedValue([channel(platform)]);
    await env.rawController.tick([platform], "manual_tick");
    expect(ids(env.state.campaigns[platform])).toEqual(ids(listed));
  });

  it("keeps showing them while a settings change starts the refresh again", async () => {
    const { env, gate, listed, shown } = await lookingUpChannels(platform);
    await env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: { platform: { [platform]: { excludedChannels: ["someone"] } } },
      tickAfterSave: true,
      tickAfterSavePlatforms: [platform],
    });
    expect((await shown()).campaigns[platform]).toEqual(listed);

    gate.resolve();
    await env.rawController.settleBackgroundWork();
    expect(ids(env.state.campaigns[platform])).toEqual(ids(listed));
    expect(env.state.sessions[platform].status).toBe("watching");
  });

  it("does not bring them back once a tick has stored the list", async () => {
    const { env, gate, shown } = await lookingUpChannels(platform);
    gate.resolve();
    await env.rawController.settleBackgroundWork();
    await env.deps.saveState({
      ...env.state,
      campaigns: { ...env.state.campaigns, [platform]: [] },
    });
    expect((await shown()).campaigns[platform]).toEqual([]);
  });

  it("starts empty again when the browser stops the worker in between", async () => {
    const { env, gate } = await lookingUpChannels(platform);
    const restarted = harness(env.settings, { initialState: env.state });
    const snapshot = asSnapshot(
      await restarted.rawController.handleMessage({ type: "getSnapshot" }),
    );
    expect(snapshot.state).toEqual(env.state);
    expect(snapshot.state.campaigns[platform]).toEqual([]);
    gate.resolve();
    await env.rawController.settleBackgroundWork();
  });

  it("leaves a stored list alone while it is refreshed", async () => {
    const stored = campaignsOf(platform, 3);
    const { env, adapter, gate, shown } = await lookingUpChannels(platform, { listed: stored });
    gate.resolve();
    await env.rawController.settleBackgroundWork();

    const again = deferred<void>();
    vi.mocked(adapter.refreshCampaigns).mockResolvedValue(campaignsOf(platform, 5));
    vi.mocked(adapter.listCandidateChannels).mockClear();
    vi.mocked(adapter.listCandidateChannels).mockImplementation(async () => {
      await again.promise;
      return [channel(platform)];
    });
    const tick = env.rawController.tick([platform], "manual_tick");
    await vi.waitFor(() => expect(adapter.listCandidateChannels).toHaveBeenCalled());
    expect((await shown()).campaigns[platform]).toHaveLength(3);
    again.resolve();
    await tick;
    expect((await shown()).campaigns[platform]).toHaveLength(5);
  });

  it("takes the user's choices on them", async () => {
    const { env, adapter, gate, listed } = await lookingUpChannels(platform);
    adapter.selectRewardLane = vi.fn(async () => undefined);
    const reply = (await env.rawController.handleMessage({
      type: "selectRewardLane",
      platform,
      campaignId: listed[0].id,
      track: "track",
      lane: "lane",
    })) as RewardLaneSelection;
    expect(reply).toEqual({ selected: true });

    await env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: {
        platform: {
          [platform]: {
            excludedCampaignIds: [listed[0].id],
            skippedRewards: [{ campaignId: listed[1].id, rewardId: "reward" }],
          },
        },
      },
      tickAfterSave: true,
      tickAfterSavePlatforms: [platform],
    });
    gate.resolve();
    await env.rawController.settleBackgroundWork();
    expect(env.settings.platform[platform]).toMatchObject({
      excludedCampaignIds: [listed[0].id],
      skippedRewards: [{ campaignId: listed[1].id, rewardId: "reward" }],
    });
    expect(env.state.sessions[platform].status).toBe("watching");
    expect([listed[0].id, listed[1].id]).not.toContain(env.state.sessions[platform].campaignId);
  });
});
