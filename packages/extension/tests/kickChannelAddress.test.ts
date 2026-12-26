import { describe, expect, it, vi } from "vitest";
import { channelCandidateForLogin } from "@lurkloot/core/adapter";
import { collectDiscoverySnapshot, DiscoverySnapshotLane } from "@lurkloot/core/discoverySnapshot";
import { SafeFetchError, type SafeFetchFailure } from "@lurkloot/core/fetchError";
import { KickDiscoveryState } from "@lurkloot/core/kick";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import type { DiagnosticEvent, EngineEvent } from "@lurkloot/shared/events";
import { mergeSettings } from "@lurkloot/shared/settings";
import { jsonFetcher, kickAdapter } from "./helpers/adapters";

// Kick shows an account as better_voice and has its channel at
// kick.com/better-voice, while liquid_esports keeps its underscore (#1509). A
// Watchlist entry typed as the account name has to reach its channel, and only
// that account's.

const PAGE = "https://kick.com/";
const API = "https://kick.com/api/v2/channels/";

const info = (username: string, live = true) => ({
  id: 7,
  user: { username },
  livestream: live
    ? { id: 99, is_live: true, viewer_count: 50, categories: [{ id: 15, name: "Just Chatting" }] }
    : null,
});

// Kick as the channels it has: 404 on both routes for every other name.
function kick(channels: Record<string, unknown>) {
  const asked: string[] = [];
  const fetcher = jsonFetcher((url) => {
    asked.push(url);
    const slug = url.startsWith(API) ? url.slice(API.length).split("/")[0]! : undefined;
    const answer = slug === undefined ? undefined : channels[slug];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new SafeFetchError({ kind: "http_error", status: 404 });
    return answer;
  });
  return { asked, fetcher };
}

const request = (login: string) => ({ channel: channelCandidateForLogin("kick", login) });

describe("Kick channels whose address is not their account name", () => {
  it("finds the channel under hyphens, by the name the user typed, and asks there from then on", async () => {
    const { asked, fetcher } = kick({ "better-voice": info("Better_Voice") });
    const events: EngineEvent[] = [];
    const adapter = kickAdapter(fetcher, undefined, (event) => events.push(event));

    const first = await adapter.checkChannels([request("better_voice")]);

    expect(first.checks).toMatchObject([
      {
        live: true,
        candidate: {
          username: "better_voice",
          url: "https://kick.com/better-voice",
          channelId: "7",
        },
      },
    ]);
    expect(first.checks[0]).not.toHaveProperty("notFound");
    // The name's two 404s, then the channel, read once for the lookup and the check.
    expect(asked).toEqual([
      `${API}better_voice/info`,
      `${PAGE}better_voice`,
      `${API}better-voice/info`,
    ]);

    asked.length = 0;
    await adapter.checkChannels([request("better_voice")]);
    expect(asked).toEqual([`${API}better-voice/info`]);
    expect(
      events
        .filter((event): event is DiagnosticEvent => event.category === "diagnostic")
        .filter(({ message }) => message.includes("is at kick.com/better-voice")),
    ).toHaveLength(1);
  });

  it("never looks under hyphens for a channel that has its underscore in the address", async () => {
    const { asked, fetcher } = kick({ liquid_esports: info("Liquid_Esports") });

    const { checks } = await kickAdapter(fetcher).checkChannels([request("liquid_esports")]);

    expect(checks).toMatchObject([
      { live: true, candidate: { url: "https://kick.com/liquid_esports" } },
    ]);
    expect(asked).toEqual([`${API}liquid_esports/info`]);
  });

  it.each([
    ["another account's", info("better-voice")],
    ["one without an owner", { id: 7, livestream: { id: 99, is_live: true } }],
  ])("does not take %s channel for the one asked for", async (_case, answer) => {
    const { fetcher } = kick({ "better-voice": answer });

    const { checks } = await kickAdapter(fetcher).checkChannels([request("better_voice")]);

    expect(checks).toMatchObject([
      { live: false, notFound: true, candidate: { url: "https://kick.com/better_voice" } },
    ]);
  });

  it.each<[string, SafeFetchFailure]>([
    ["a server error", { kind: "http_error", status: 503 }],
    ["a dropped connection", { kind: "network_error" }],
    ["a rejected sign-in", { kind: "authentication_rejected", status: 401 }],
    ["a security block", { kind: "security_policy_blocked", status: 403 }],
    ["a rate limit", { kind: "http_error", status: 429 }],
  ])("keeps the rest of the Watchlist when the lookup meets %s", async (_case, failure) => {
    const { fetcher } = kick({
      "better-voice": new SafeFetchError(failure),
      streamer: info("streamer"),
    });

    const { checks } = await kickAdapter(fetcher).checkChannels([
      request("better_voice"),
      request("streamer"),
    ]);

    expect(checks.map((check) => check?.live)).toEqual([false, true]);
    // Nothing said that there is no such channel.
    expect(checks[0]).not.toHaveProperty("notFound");
  });

  it("stops when the read is cancelled during the lookup", async () => {
    const abort = new AbortController();
    const fetcher = jsonFetcher((url) => {
      if (url === `${API}better-voice/info`) abort.abort(new Error("cancelled"));
      throw new SafeFetchError({ kind: "http_error", status: 404 });
    });

    await expect(
      kickAdapter(fetcher).checkChannels([request("better_voice")], { signal: abort.signal }),
    ).rejects.toThrow("cancelled");
  });

  it("starts over from the name once the address it knew is gone", async () => {
    const channels: Record<string, unknown> = { "better-voice": info("better_voice") };
    const { asked, fetcher } = kick(channels);
    const adapter = kickAdapter(fetcher);
    await adapter.checkChannels([request("better_voice")]);

    delete channels["better-voice"];
    channels.better_voice = info("better_voice");
    const gone = await adapter.checkChannels([request("better_voice")]);
    expect(gone.checks).toMatchObject([{ live: false }]);
    expect(gone.checks[0]).not.toHaveProperty("notFound");

    asked.length = 0;
    const back = await adapter.checkChannels([request("better_voice")]);
    expect(back.checks).toMatchObject([
      { live: true, candidate: { url: "https://kick.com/better_voice" } },
    ]);
    expect(asked).toEqual([`${API}better_voice/info`]);
  });

  it("finds the channel again after a restart, from a session that has its address", async () => {
    const { fetcher } = kick({ "better-voice": info("better_voice") });
    const watched = {
      ...channelCandidateForLogin("kick", "better_voice"),
      url: "https://kick.com/better-voice",
    };

    const { checks } = await kickAdapter(fetcher).checkChannels([{ channel: watched }]);

    expect(checks).toMatchObject([
      { live: true, candidate: { url: "https://kick.com/better-voice" } },
    ]);
  });

  it("watches the channel from the Watchlist, and stays on it at the next refresh", async () => {
    const { fetcher } = kick({ "better-voice": info("better_voice") });
    const adapter = kickAdapter(fetcher);
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([]);
    const settings = mergeSettings({});
    settings.platform.kick.watchlistChannels = ["nobody_here", "better_voice"];
    const lane = new DiscoverySnapshotLane("kick", ({ signal }) =>
      collectDiscoverySnapshot(
        adapter,
        undefined,
        signal,
        Date.now,
        false,
        settings.platform.kick.watchlistChannels.map((login) =>
          channelCandidateForLogin("kick", login),
        ),
      ),
    );
    const select = async (
      previous: Parameters<typeof selectWatchTargetFromSnapshot>[0]["previous"],
    ) => {
      await lane.requestAndWait();
      expect(lane.current().lastAttempt?.complete).toBe(true);
      return selectWatchTargetFromSnapshot({
        snapshot: lane.current().snapshot!,
        previous,
        previousCampaigns: [],
        settings,
      });
    };

    const { decision } = await select({ platform: "kick", status: "idle", offlineChecks: 0 });
    expect(decision).toMatchObject({
      action: "fallback",
      channel: { username: "better_voice", url: "https://kick.com/better-voice" },
    });

    const next = await select({
      platform: "kick",
      status: "watching",
      offlineChecks: 0,
      channel: decision.channel,
    });
    expect(next.decision.channel?.url).toBe(decision.channel?.url);
  });
});

describe("Kick names in the Watchlist's own reads", () => {
  it("answers by the name typed, with the page of a channel that is elsewhere", async () => {
    const { fetcher } = kick({
      "better-voice": info("better_voice"),
      liquid_esports: info("liquid_esports", false),
    });

    await expect(
      kickAdapter(fetcher).fetchWatchlistStatus([
        "better_voice",
        "liquid_esports",
        "no_body",
        "typo",
      ]),
    ).resolves.toEqual({
      better_voice: {
        live: true,
        categoryName: "Just Chatting",
        viewerCount: 50,
        url: "https://kick.com/better-voice",
        aliases: ["better-voice"],
      },
      liquid_esports: { live: false },
      no_body: { live: false, notFound: true },
      typo: { live: false, notFound: true },
    });
  });

  it("reads the balance where the channel is, looking for it only after a 404", async () => {
    const asked: string[] = [];
    const fetcher = jsonFetcher((url) => {
      asked.push(url);
      if (url === `${API}better-voice/info`) return info("better_voice");
      if (url === `${API}better-voice/points`) return { data: { points: 320 } };
      throw new SafeFetchError({ kind: "http_error", status: 404 });
    });
    const adapter = kickAdapter(fetcher);

    await expect(adapter.fetchChannelPointsBalance("better_voice")).resolves.toEqual({
      outcome: "balance",
      points: 320,
    });
    expect(asked).toEqual([
      `${API}better_voice/points`,
      `${API}better-voice/info`,
      `${API}better-voice/points`,
    ]);

    asked.length = 0;
    await adapter.fetchChannelPointsBalance("better_voice");
    expect(asked).toEqual([`${API}better-voice/points`]);
  });

  it("still reads a channel without points as one, wherever it is", async () => {
    const { fetcher } = kick({});
    for (const login of ["some_one", "someone"])
      await expect(kickAdapter(fetcher).fetchChannelPointsBalance(login)).resolves.toEqual({
        outcome: "none",
      });
  });

  it("shares what one adapter found with the next one built on the same state", async () => {
    const { asked, fetcher } = kick({ "better-voice": info("better_voice") });
    const discoveryState = new KickDiscoveryState();
    const adapter = () => kickAdapter(fetcher, undefined, undefined, { discoveryState });
    await adapter().checkChannels([request("better_voice")]);

    asked.length = 0;
    await adapter().checkChannels([request("better_voice")]);
    expect(asked).toEqual([`${API}better-voice/info`]);
  });
});
