import { describe, expect, it, vi } from "vitest";
import type { DropCampaign, DropReward, SchedulerState } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  dropRemovedCampaigns,
  normalizeRemovedCampaigns,
  removeCampaigns,
} from "@lurkloot/core/removedCampaigns";
import { DEFAULT_STATE } from "../../src/core/storage";
import { allDiagnostics, deferred, farming, harness } from "../helpers/backgroundController";

// Campaigns removed from Completed (#1238): deleted from the stored campaigns,
// and kept out of them however often the platform reports them again.

const drops = (
  id: string,
  status: DropReward["status"],
  overrides: Partial<DropCampaign> = {},
): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  status: "active",
  rewards: [
    {
      id: `${id}-reward`,
      name: "Reward",
      requiredMinutes: 60,
      watchedMinutes: status === "claimed" ? 60 : 10,
      status,
      claimKey: `user#${id}`,
    },
  ],
  ...overrides,
});
const finished = (id: string) => drops(id, "claimed", { status: "completed" });
const expired = (id: string) => drops(id, "in_progress", { status: "expired" });

const stored = (campaigns: DropCampaign[]): SchedulerState => ({
  ...DEFAULT_STATE,
  authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
  campaigns: { twitch: campaigns, kick: [] },
});

const twitchOnly = () => {
  const settings = farming(DEFAULT_SETTINGS);
  return {
    ...settings,
    platform: { ...settings.platform, kick: { ...settings.platform.kick, enabled: false } },
  };
};

function reporting(campaigns: DropCampaign[]) {
  const env = harness(twitchOnly(), { initialState: stored(campaigns) });
  vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue(campaigns);
  return env;
}

const ids = (env: ReturnType<typeof harness>) => env.state.campaigns.twitch.map(({ id }) => id);

const remove = (env: ReturnType<typeof harness>, campaignIds: string[]) =>
  env.controller.handleMessage({
    type: "removeCompletedCampaigns",
    platform: "twitch",
    campaignIds,
  });

describe("removing campaigns from Completed", () => {
  it("deletes finished and expired campaigns and ignores any other id", async () => {
    const env = reporting([finished("done"), expired("ended"), drops("open", "in_progress")]);

    const snapshot = await remove(env, ["done", "ended", "open", "unknown"]);

    expect(ids(env)).toEqual(["open"]);
    expect(snapshot).toMatchObject({ state: { campaigns: { twitch: [{ id: "open" }] } } });
    expect(env.state.removedCampaigns?.twitch?.map(({ id }) => id)).toEqual(["done", "ended"]);
    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Removed 2 campaigns from Completed",
    );
  });

  it("never stores a removed campaign again while the platform keeps reporting it", async () => {
    const env = reporting([finished("done"), finished("kept"), expired("ended")]);
    await remove(env, ["done", "ended"]);

    for (let tick = 0; tick < 20; tick += 1) {
      await env.controller.tick(["twitch"]);
      expect(ids(env)).toEqual(["kept"]);
    }
    // A removed campaign is not news on every tick.
    const changes = allDiagnostics(env).filter(({ message }) =>
      message.startsWith("Campaign inventory changed"),
    );
    expect(changes).toHaveLength(0);
  });

  it("stays removed when the platform leaves it out and reports it again", async () => {
    const env = reporting([finished("done"), finished("kept")]);
    await remove(env, ["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("kept")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("done"), finished("kept")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual(["kept"]);
  });

  it("stays removed when the removal lands during a tick", async () => {
    const env = reporting([finished("done"), finished("kept")]);
    const refresh = deferred<DropCampaign[]>();
    vi.mocked(env.twitch.refreshCampaigns).mockReturnValueOnce(refresh.promise);

    const ticking = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    await env.rawController.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["done"],
    });
    refresh.resolve([finished("done"), { ...finished("kept"), name: "Renamed" }]);
    await ticking;

    expect(ids(env)).toEqual(["kept"]);
    expect(env.state.campaigns.twitch[0]?.name).toBe("Renamed");
  });

  it("stays removed when the platform stops reporting its claim", async () => {
    const env = reporting([finished("done")]);
    await remove(env, ["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([drops("done", "locked")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual([]);
  });

  it("farms a removed campaign that has a new reward, then drops it once that is claimed", async () => {
    const env = reporting([finished("done")]);
    await remove(env, ["done"]);
    const [old] = finished("done").rewards;
    const added = { ...old!, id: "added", claimKey: "user#added", watchedMinutes: 0 };
    const reopened = (status: DropReward["status"]): DropCampaign => ({
      ...drops("done", "claimed"),
      rewards: [old!, { ...added, status }],
    });

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([reopened("in_progress")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual(["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([reopened("claimed")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
    expect(env.state.removedCampaigns?.twitch).toEqual([
      {
        id: "done",
        claimed: [
          { id: "done-reward", claimKey: "user#done" },
          { id: "added", claimKey: "user#added" },
        ],
      },
    ]);
  });

  it("still claims a reward left in a removed expired campaign", async () => {
    const ended = drops("ended", "claimable", { status: "expired" });
    const env = reporting([ended]);
    await remove(env, ["ended"]);

    await env.controller.tick(["twitch"]);

    expect(env.twitch.claimReward).toHaveBeenCalledOnce();
    expect(ids(env)).toEqual([]);
    expect(env.state.removedCampaigns?.twitch?.[0]?.claimed).toEqual([
      { id: "ended-reward", claimKey: "user#ended" },
    ]);
  });

  it("does not repeat the no-drops alert once nothing is left in Completed", async () => {
    const env = reporting([finished("done")]);
    await env.controller.tick(["twitch"]);
    const before = env.deps.createNotification.mock.calls.length;
    await remove(env, ["done"]);

    for (let tick = 0; tick < 5; tick += 1) await env.controller.tick(["twitch"]);

    expect(env.deps.createNotification.mock.calls).toHaveLength(before);
  });
});

describe("removed campaign records", () => {
  it("writes nothing for an id that is not over", () => {
    const state = stored([drops("open", "in_progress")]);
    expect(removeCampaigns(state, "twitch", ["open", "unknown"])).toBe(state);
  });

  it("leaves a state with nothing to drop as it is", () => {
    const state = removeCampaigns(stored([finished("done"), finished("kept")]), "twitch", ["done"]);
    expect(dropRemovedCampaigns(state)).toBe(state);
  });

  it("drops unreadable records on load", () => {
    expect(normalizeRemovedCampaigns({ twitch: "x", kick: [null, {}, { id: "" }] })).toBe(
      undefined,
    );
    expect(
      normalizeRemovedCampaigns({
        twitch: [
          { id: "done", claimed: [{ id: "r", claimKey: "k", extra: 1 }, null] },
          { id: "b" },
        ],
      }),
    ).toEqual({
      twitch: [
        { id: "done", claimed: [{ id: "r", claimKey: "k" }] },
        { id: "b", claimed: [] },
      ],
    });
  });
});
