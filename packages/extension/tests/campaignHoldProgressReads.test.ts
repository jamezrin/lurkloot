import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterOperationOptions } from "@lurkloot/core/adapter";
import { createKickFetcher } from "@lurkloot/core/kick";
import { KickWafBlockedError } from "@lurkloot/core/kick/transport";
import type { DropCampaign, Platform, WatchSession } from "@lurkloot/shared/models";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";
import {
  channelUrl,
  HOUR,
  minutesOn,
  setAsideEvents,
  simulate,
  stretches,
  type SimCampaign,
} from "./helpers/campaignHoldSimulation";

// What the real adapters say about the farmed campaign's progress, and what a
// failed read means for setting it aside (#1448).

// Hours of ticks take seconds, and longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

const COMPLETE: AdapterOperationOptions = { requireComplete: true };

const watching = (platform: Platform, campaignId: string): WatchSession => ({
  platform,
  status: "watching",
  offlineChecks: 0,
  campaignId,
  rewardId: `${campaignId}-reward`,
  channel: { platform, username: "creator", url: channelUrl(platform, "creator") },
});

const reading = (campaigns: DropCampaign[], id: string) => {
  const campaign = campaigns.find((entry) => entry.id === id);
  return [campaign?.rewards[0]?.watchedMinutes, campaign?.progressUnread];
};

// Two campaigns, the first ranked first. The second is always credited.
const sims: SimCampaign[] = ["first", "second"].map((id) => ({ id, channels: [`${id}chan`] }));

interface TwitchPlatform {
  // The minutes the inventory has for the first campaign.
  inventory: () => number;
  // The answer to the read of the running session, or a throw.
  session: () => unknown;
  channelId?: () => string | undefined;
}

function twitch(platform: TwitchPlatform) {
  const drop = (id: string) => ({
    id: `${id}-reward`,
    requiredMinutesWatched: 600,
    benefitEdges: [{ benefit: { id: `${id}-benefit`, name: "Reward" } }],
  });
  const campaign = (id: string) => ({
    id,
    name: `Campaign ${id}`,
    endAt: id === "first" ? "2027-05-01T00:00:00Z" : "2027-06-01T00:00:00Z",
    game: { id: `${id}-game`, slug: `${id}-game`, displayName: `Game ${id}` },
  });
  const answer = (body: { operationName: string; variables?: { dropID?: string } }): unknown => {
    switch (body.operationName) {
      case "Inventory":
        return {
          data: {
            currentUser: {
              id: "viewer",
              inventory: {
                dropCampaignsInProgress: [
                  {
                    ...campaign("first"),
                    timeBasedDrops: [
                      {
                        ...drop("first"),
                        self: { currentMinutesWatched: platform.inventory(), isClaimed: false },
                      },
                    ],
                  },
                ],
              },
            },
          },
        };
      case "ViewerDropsDashboard":
        return {
          data: {
            currentUser: {
              id: "viewer",
              login: "viewer",
              dropCampaigns: sims.map(({ id }) => ({
                id,
                status: "ACTIVE",
                self: { isAccountConnected: true },
              })),
            },
          },
        };
      case "DropCampaignDetails": {
        const id = String(body.variables?.dropID);
        return { data: { dropCampaign: { ...campaign(id), timeBasedDrops: [drop(id)] } } };
      }
      case "VideoPlayerStreamInfoOverlayChannel": {
        const id = platform.channelId ? platform.channelId() : "channel-id";
        return { data: { user: id ? { id } : null } };
      }
      case "DropCurrentSessionContext":
        return { data: { currentUser: { dropCurrentSession: platform.session() } } };
      default:
        return { data: {} };
    }
  };
  return twitchAdapter(
    jsonFetcher((_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Array.isArray(body) ? body.map(answer) : answer(body);
    }),
  );
}

const fail = () => {
  throw new Error("The read failed");
};

describe("the farmed campaign's progress on Twitch", () => {
  const session = watching("twitch", "first");

  it("is marked when the running session could not be read", async () => {
    let current: () => unknown = () => ({ dropID: "first-reward", currentMinutesWatched: 42 });
    let channelId: string | undefined = "channel-id";
    const adapter = twitch({
      inventory: () => 20,
      session: () => current(),
      channelId: () => channelId,
    });
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([
      42,
      undefined,
    ]);

    // The minutes fall back to the inventory's, which are behind.
    current = fail;
    const failed = await adapter.refreshCampaigns(session, COMPLETE);
    expect(reading(failed, "first")).toEqual([20, true]);
    expect(reading(failed, "second")).toEqual([0, undefined]);

    current = () => ({ dropID: "first-reward" });
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([20, true]);
    current = () => undefined;
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([20, true]);

    channelId = undefined;
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([20, true]);
  });

  it("is an answer when Twitch says that no drop is being earned", async () => {
    let current: unknown = null;
    const adapter = twitch({ inventory: () => 20, session: () => current });
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([
      20,
      undefined,
    ]);
    current = { dropID: "", currentMinutesWatched: 0 };
    expect(reading(await adapter.refreshCampaigns(session, COMPLETE), "first")).toEqual([
      20,
      undefined,
    ]);
  });

  // The first campaign over hours of ticks, with the real adapter reading it.
  async function run(
    minutes: number,
    current: (minute: number, earned: number) => unknown,
    inventory: (earned: number) => number,
    // How many minutes of the first campaign Twitch credits.
    credits: number,
  ) {
    let now = 0;
    let watched: string | undefined;
    const earned = { first: 0, second: 0 };
    const adapter = twitch({
      inventory: () => inventory(earned.first),
      session: () =>
        watched === "second" ? live(earned.second, watched) : current(now, earned.first),
    });
    return simulate(sims, {
      minutes,
      refresh: async (watch, minute) => {
        now = minute;
        watched = watch?.status === "watching" ? watch.campaignId : undefined;
        if (watched === "second") earned.second += 1;
        if (watched === "first" && earned.first < credits) earned.first += 1;
        return adapter.refreshCampaigns(watch, COMPLETE);
      },
    });
  }
  const live = (earned: number, id = "first") => ({
    dropID: `${id}-reward`,
    currentMinutesWatched: earned,
  });

  it("does not set a campaign aside over reads that fail while it earns", async () => {
    const result = await run(
      4 * HOUR,
      (minute, earned) => (minute >= 60 && minute < 85 ? fail() : live(earned)),
      (earned) => Math.min(earned, 20),
      Number.POSITIVE_INFINITY,
    );
    expect(stretches(result)).toEqual([`first:${4 * HOUR}`]);
    expect(setAsideEvents(result)).toEqual([]);
  });

  it("does not set a campaign aside when no read ever succeeds", async () => {
    const result = await run(4 * HOUR, fail, () => 0, Number.POSITIVE_INFINITY);
    expect(stretches(result)).toEqual([`first:${4 * HOUR}`]);
  });

  it("does not take the inventory's older minutes for a standstill", async () => {
    // Twitch names no drop for a while, though the campaign earns.
    const result = await run(
      4 * HOUR,
      (minute, earned) => (minute >= 60 && minute < 85 ? null : live(earned)),
      (earned) => Math.min(earned, 20),
      Number.POSITIVE_INFINITY,
    );
    expect(stretches(result)).toEqual([`first:${4 * HOUR}`]);
  });

  it("sets a campaign aside that Twitch credits nothing for", async () => {
    const result = await run(
      4 * HOUR,
      () => null,
      () => 3,
      0,
    );
    expect(stretches(result)[0]).toBe("first:20");
    expect(minutesOn(result, "second")).toBe(3 * HOUR);
  });

  it("sets a campaign aside whose inventory stays behind once Twitch stops crediting it", async () => {
    const result = await run(
      12 * HOUR,
      (_, earned) => (earned < 41 ? live(earned) : null),
      (earned) => Math.max(0, earned - 1),
      41,
    );
    expect(result.timeline.indexOf("second")).toBeLessThan(100);
    expect(minutesOn(result, "second")).toBeGreaterThan(7 * HOUR);
  });

  it("sets a campaign aside whose reads succeed only every fourth time", async () => {
    for (const phase of [0, 1, 2, 3]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await run(
        3 * HOUR,
        (minute) => (minute % 4 === phase ? live(42) : fail()),
        () => 20,
        0,
      );
      expect(result.timeline.indexOf("second")).toBeGreaterThan(0);
      expect(result.timeline.indexOf("second")).toBeLessThan(HOUR);
    }
  });
});

describe("the farmed campaign's progress on Kick, read in the page context", () => {
  interface KickPlatform {
    progress: () => unknown;
  }

  // Kick refuses the background's requests, so every read goes through the page.
  function kick({ progress }: KickPlatform) {
    return kickAdapter(
      createKickFetcher({
        background: async () => {
          throw new KickWafBlockedError("Request blocked by security policy");
        },
        pageFetch: async (url) => {
          if (url.endsWith("/drops/progress")) return progress();
          return {
            data: sims.map(({ id }) => ({
              id,
              name: `Campaign ${id}`,
              status: "active",
              ends_at: id === "first" ? "2027-05-01T00:00:00Z" : "2027-06-01T00:00:00Z",
              category: { id: id === "first" ? 1 : 2, name: `Game ${id}` },
              rewards: [{ id: `${id}-reward`, name: "Reward", required_units: 600 }],
            })),
          };
        },
      }),
    );
  }
  const progressOf = (minutes: number, id = "first") => ({
    id,
    status: "in progress",
    progress_units: minutes,
    rewards: [{ id: `${id}-reward`, progress: minutes / 600, required_units: 600 }],
  });
  const earnedMinutes = (minutes: number) => ({ data: [progressOf(minutes)] });

  it("is marked when it could not be read, and fails a refresh that has to be complete", async () => {
    let progress: () => unknown = () => earnedMinutes(42);
    const adapter = kick({ progress: () => progress() });
    const session = watching("kick", "first");
    expect(reading(await adapter.refreshCampaigns(session), "first")).toEqual([42, undefined]);
    progress = fail;
    const failed = await adapter.refreshCampaigns(session);
    expect(reading(failed, "first")).toEqual([0, true]);
    expect(reading(failed, "second")).toEqual([0, undefined]);
    await expect(adapter.refreshCampaigns(session, COMPLETE)).rejects.toThrow("incomplete");
  });

  async function run(
    minutes: number,
    progress: (minute: number, earned: number) => { data: unknown[] },
  ) {
    let now = 0;
    const earned = { first: 0, second: 0 };
    const adapter = kick({
      progress: () => {
        const { data } = progress(now, earned.first);
        return { data: earned.second > 0 ? [...data, progressOf(earned.second, "second")] : data };
      },
    });
    return simulate(sims, {
      platform: "kick",
      minutes,
      refresh: async (watch, minute) => {
        now = minute;
        if (watch?.status === "watching") earned[watch.campaignId as "first" | "second"] += 1;
        return adapter.refreshCampaigns(watch, COMPLETE);
      },
    });
  }

  it("does not set a campaign aside over progress that is missing or fails while it earns", async () => {
    for (const gap of [fail, () => ({ data: [] })]) {
      vi.setSystemTime(new Date("2026-12-24T00:00:00Z"));
      const result = await run(4 * HOUR, (minute, earned) =>
        minute >= 60 && minute < 85 ? gap() : earnedMinutes(earned),
      );
      expect(setAsideEvents(result)).toEqual([]);
      expect(minutesOn(result, "second")).toBe(0);
    }
  });

  it("sets a campaign aside that Kick credits nothing for", async () => {
    // Kick lists only campaigns with progress, so this one is never in the answer.
    const result = await run(4 * HOUR, () => ({ data: [] }));
    expect(stretches(result)[0]).toBe("first:20");
    expect(minutesOn(result, "second")).toBe(3 * HOUR);
  });
});
