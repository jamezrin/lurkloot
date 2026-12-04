import { afterEach, describe, expect, it, vi } from "vitest";
import type { DropCampaign, SchedulerState } from "@lurkloot/shared/models";
import type { RewardLaneSelection } from "@lurkloot/shared/messages";
import { DEFAULT_STATE } from "../../src/core/storage";
import { campaign, deferred, harness } from "../helpers/backgroundController";

// The popup's lane picker (#904): the reply waits for the platform's answer
// only, and the refresh that shows the lane runs afterwards, for that platform.

function withLaneCampaign(): { initialState: SchedulerState; listed: DropCampaign } {
  const listed: DropCampaign = { ...campaign("twitch"), id: "evolutions", name: "Evolutions" };
  return {
    listed,
    initialState: {
      ...DEFAULT_STATE,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { ...DEFAULT_STATE.campaigns, twitch: [listed] },
    },
  };
}

const pick = {
  type: "selectRewardLane",
  platform: "twitch",
  campaignId: "evolutions",
  track: "pokemon#t",
  lane: "bulbasaur",
} as const;

describe("reward lane selection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers before the refresh and then refreshes only the lane's platform", async () => {
    const { initialState, listed } = withLaneCampaign();
    const env = harness(undefined, { initialState });
    const selectLane = vi.fn(async () => undefined);
    env.twitch.selectRewardLane = selectLane;
    const discovery = deferred<DropCampaign[]>();
    let laneChangedBeforeRefresh: boolean | undefined;
    vi.mocked(env.twitch.refreshCampaigns).mockImplementation(() => {
      laneChangedBeforeRefresh = selectLane.mock.calls.length === 1;
      return discovery.promise;
    });

    // The raw controller, so the harness does not settle the background tick
    // before the reply is seen.
    const reply = (await env.rawController.handleMessage(pick)) as RewardLaneSelection;

    expect(reply).toEqual({ selected: true });
    expect(selectLane).toHaveBeenCalledWith(listed, "pokemon#t", "bulbasaur");
    // The refresh has started but not finished: the reply did not wait for it.
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalledOnce());
    expect(laneChangedBeforeRefresh).toBe(true);

    discovery.resolve([listed]);
    await env.rawController.settleBackgroundWork();
    expect(env.kick.refreshCampaigns).not.toHaveBeenCalled();
    expect(env.twitch.refreshCampaigns).toHaveBeenCalledOnce();
  });

  it("forces the platform's refresh, as a manual refresh does", async () => {
    const { initialState } = withLaneCampaign();
    const env = harness(undefined, { initialState });
    env.twitch.selectRewardLane = vi.fn(async () => undefined);
    const tick = vi.spyOn(env.rawController, "tick");

    await env.controller.handleMessage(pick);

    const diagnostics = env.reportEvents.mock.calls.flatMap(([events]) => events);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        message: expect.stringContaining("trigger=manual_tick"),
      }),
    );
    expect(tick).not.toHaveBeenCalled();
  });

  it("answers a refused lane as not selected and still refreshes that platform", async () => {
    const { initialState } = withLaneCampaign();
    const env = harness(undefined, { initialState });
    env.twitch.selectRewardLane = vi.fn(async () => {
      throw new Error("NOT_OWNED");
    });

    const reply = await env.controller.handleMessage(pick);

    expect(reply).toEqual({ selected: false });
    expect(env.reportEvents.mock.calls.flatMap(([events]) => events)).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        level: "warn",
        message: "Lane selection failed: NOT_OWNED",
      }),
    );
    expect(env.twitch.refreshCampaigns).toHaveBeenCalled();
    expect(env.kick.refreshCampaigns).not.toHaveBeenCalled();
  });

  it("answers a campaign that is no longer listed as not selected", async () => {
    const env = harness();
    env.twitch.selectRewardLane = vi.fn(async () => undefined);

    const reply = await env.controller.handleMessage(pick);

    expect(reply).toEqual({ selected: false });
    expect(env.twitch.selectRewardLane).not.toHaveBeenCalled();
  });
});
