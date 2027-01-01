import { describe, expect, it, vi } from "vitest";
import type { DropCampaign, Platform, WatchSession } from "@lurkloot/shared/models";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// Each adapter's read of the minutes of the reward being watched: one request,
// and nothing said about any other reward.

const session = (platform: Platform): WatchSession => ({
  platform,
  status: "watching",
  offlineChecks: 0,
  campaignId: "campaign",
  rewardId: "reward",
  channel: {
    platform,
    username: "creator",
    url: platform === "twitch" ? "https://www.twitch.tv/creator" : "https://kick.com/creator",
    channelId: "42",
  },
});

const campaign = (platform: Platform): DropCampaign => ({
  id: "campaign",
  platform,
  name: "Campaign",
  status: "active",
  rewards: [
    {
      id: "reward",
      name: "Reward",
      requiredMinutes: 60,
      watchedMinutes: 58,
      status: "in_progress",
    },
  ],
});

describe("Twitch readWatchedMinutes", () => {
  const answer = (dropCurrentSession: unknown) => ({
    data: { currentUser: { dropCurrentSession } },
  });
  const read = (fetcher: ReturnType<typeof jsonFetcher>) =>
    twitchAdapter(fetcher).readWatchedMinutes(session("twitch"), campaign("twitch"));

  it("asks for the channel's current drop once", async () => {
    const fetcher = jsonFetcher(() => answer({ dropID: "reward", currentMinutesWatched: 59 }));

    await expect(read(fetcher)).resolves.toBe(59);
    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    const [, init] = vi.mocked(fetcher.fetchJson).mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      operationName: "DropCurrentSessionContext",
      variables: { channelID: "42" },
    });
  });

  it("says nothing when Twitch names another drop or none", async () => {
    for (const current of [{ dropID: "other", currentMinutesWatched: 59 }, null])
      await expect(read(jsonFetcher(() => answer(current)))).resolves.toBeUndefined();
  });

  it("leaves a rejected integrity token to the next tick", async () => {
    const ensureIntegrity = vi.fn(async () => true);
    const fetcher = jsonFetcher(() => ({ error: "failed integrity check" }));

    await expect(
      twitchAdapter(fetcher, ensureIntegrity).readWatchedMinutes(
        session("twitch"),
        campaign("twitch"),
      ),
    ).rejects.toThrow();
    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    expect(ensureIntegrity).not.toHaveBeenCalled();
  });
});

describe("Kick readWatchedMinutes", () => {
  const answer = (id: string) => ({
    data: [
      {
        id,
        status: "in_progress",
        progress_units: 59,
        rewards: [{ id: "reward", required_units: 60, progress: 59 / 60, claimed: false }],
      },
    ],
  });

  it("asks for the progress once, never through the route that opens a Kick page", async () => {
    const fetcher = jsonFetcher(() => {
      throw new Error("the route that may open a page");
    });
    const balanceFetcher = jsonFetcher(() => answer("campaign"));
    const adapter = kickAdapter(fetcher, undefined, undefined, { balanceFetcher });
    const watched = campaign("kick");

    await expect(adapter.readWatchedMinutes(session("kick"), watched)).resolves.toBe(59);
    expect(balanceFetcher.fetchJson).toHaveBeenCalledOnce();
    expect(balanceFetcher.fetchJson).toHaveBeenCalledWith(
      "https://web.kick.com/api/v1/drops/progress",
      expect.objectContaining({ headers: { "X-Client-Token": expect.any(String) } }),
      expect.anything(),
    );
    expect(fetcher.fetchJson).not.toHaveBeenCalled();
    // What is stored changes only in a tick.
    expect(watched).toEqual(campaign("kick"));
  });

  it("knows nothing when Kick leaves the campaign out", async () => {
    const adapter = kickAdapter(jsonFetcher(() => answer("other")));

    await expect(
      adapter.readWatchedMinutes(session("kick"), campaign("kick")),
    ).resolves.toBeUndefined();
  });
});
