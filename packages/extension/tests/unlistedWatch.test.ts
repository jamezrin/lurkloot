import { describe, expect, it, vi } from "vitest";
import { collectDiscoverySnapshot, DiscoverySnapshotLane } from "@lurkloot/core/discoverySnapshot";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import type {
  ChannelCandidate,
  DropCampaign,
  Platform,
  WatchSession,
} from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { TwitchDiscoveryState } from "@lurkloot/core/twitch";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// A game's listing names only its busiest channels. A watched channel that is
// not in it may be a small one, or one whose stream ended or changed game with
// no push about it, and only a read of its stream tells them apart (#1485).

const GAME = "13";
const LIVE = { category: GAME };

const campaign = (platform: Platform, extra: Partial<DropCampaign> = {}): DropCampaign => ({
  id: "drops",
  platform,
  name: "Drops",
  categoryId: GAME,
  gameName: "Game",
  slug: "game",
  status: "active",
  rewards: [
    {
      id: "reward",
      name: "Reward",
      status: "in_progress",
      requiredMinutes: 6_000,
      watchedMinutes: 5,
    },
  ],
  ...extra,
});

const watching = (platform: Platform, channel: Partial<ChannelCandidate> = {}): WatchSession => ({
  platform,
  status: "watching",
  campaignId: "drops",
  rewardId: "reward",
  offlineChecks: 0,
  noProgressChecks: 0,
  lastWatchedMinutes: 4,
  // As the listing gave it when the watch began.
  channel: {
    platform,
    username: "small",
    url: `https://${platform === "kick" ? "kick.com" : "www.twitch.tv"}/small`,
    categoryId: GAME,
    isAclMatch: false,
    live: true,
    channelId: "small-id",
    broadcastId: "small-stream",
    ...channel,
  },
});

type Stream = { category: string } | null;

interface World {
  listing: string[];
  // What another game's listing names, by its slug.
  others?: Record<string, string[]>;
  streams: Record<string, Stream>;
  // Answers a stream batch in place of the streams above.
  batch?: (logins: string[]) => unknown;
}

const refused = (status: number) => new SafeFetchError({ kind: "http_error", status });

function twitchWorld(world: World, discoveryState = new TwitchDiscoveryState()) {
  const batches: string[][] = [];
  const pages: string[] = [];
  const adapter = twitchAdapter(
    jsonFetcher((url, init) => {
      if (!url.includes("gql.twitch.tv")) {
        pages.push(url);
        return { html: "" };
      }
      type Request = { operationName: string; variables: { channel: string; slug?: string } };
      const body = JSON.parse(String(init?.body)) as Request | Request[];
      const requests = Array.isArray(body) ? body : [body];
      const logins = requests
        .filter(({ operationName }) => operationName === "StreamInfo")
        .map(({ variables }) => variables.channel);
      if (logins.length > 0) {
        batches.push(logins);
        if (world.batch) return world.batch(logins);
      }
      const answers = requests.map(({ operationName, variables }) => {
        if (operationName === "DirectoryPage_Game") {
          const listing = world.others?.[variables.slug ?? ""] ?? world.listing;
          const edges = listing.map((login) => ({
            node: {
              id: `${login}-stream`,
              viewersCount: 5_000,
              broadcaster: { id: `${login}-id`, login },
            },
          }));
          return { data: { game: { streams: { edges } } } };
        }
        if (operationName !== "StreamInfo") return { errors: [{ message: "not stubbed" }] };
        const live = world.streams[variables.channel];
        const stream = live && {
          id: `${variables.channel}-stream`,
          game: { id: live.category },
          viewersCount: 3,
        };
        return { data: { user: { id: `${variables.channel}-id`, stream: stream ?? null } } };
      });
      return Array.isArray(body) ? answers : answers[0];
    }),
    undefined,
    { strictCampaignAvailability: false, discoveryState },
  );
  return { adapter, batches, pages };
}

async function refresh(
  adapter: Parameters<typeof collectDiscoverySnapshot>[0],
  session: WatchSession,
  {
    drops = campaign(session.platform),
    later = [] as DropCampaign[],
    watchlist = [] as string[],
    followed = [] as string[],
    offlineRetryLimit = 3,
  } = {},
) {
  const { platform } = session;
  vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([drops, ...later]);
  vi.spyOn(adapter, "listFollowedChannels").mockResolvedValue(followed);
  const settings = mergeSettings(undefined);
  settings.platform[platform].watchlistChannels = watchlist;
  settings.offlineRetryLimit = offlineRetryLimit;
  const idle = watchlist.map((username) => ({
    platform,
    username,
    url: `https://www.twitch.tv/${username}`,
  }));
  const known = watchlist.length + followed.length > 0;
  const lane = new DiscoverySnapshotLane(platform, ({ signal }) =>
    collectDiscoverySnapshot(adapter, session, signal, Date.now, known, idle, undefined, settings),
  );
  await lane.requestAndWait();
  const { snapshot, lastAttempt } = lane.current();
  expect(lastAttempt?.failure).toBeUndefined();
  return selectWatchTargetFromSnapshot({
    snapshot: snapshot!,
    previous: session,
    previousCampaigns: [drops],
    settings,
  });
}

describe("a watched Twitch channel the game's listing does not name", () => {
  // What each refresh in turn reads of its stream, and whether the watch goes on
  // after it. Every refresh starts from the session the one before left.
  type Reading = "live" | "no stream" | "no answer";
  async function readings(sequence: Reading[], settings: { offlineRetryLimit?: number } = {}) {
    let next: Reading = "live";
    const { adapter, batches, pages } = twitchWorld({
      listing: ["busy"],
      streams: {},
      batch: (logins) => {
        if (next === "no answer") throw refused(503);
        return logins.map((login) => ({
          data: {
            user: {
              id: `${login}-id`,
              stream: next === "live" ? { id: `${login}-stream`, game: { id: GAME } } : null,
            },
          },
        }));
      },
    });
    let session = watching("twitch");
    const outcomes: string[] = [];
    for (const [index, reading] of sequence.entries()) {
      next = reading;
      const drops = campaign("twitch");
      drops.rewards[0]!.watchedMinutes = 5 + index;
      const { decision, retention } = await refresh(adapter, session, { drops, ...settings });
      outcomes.push(retention.keep ? "stays" : retention.reasonCode);
      if (!retention.keep) {
        expect(decision.channel?.username).toBe("busy");
        break;
      }
      expect(decision.channel?.username).toBe("small");
      session = {
        ...session,
        channel: retention.channel,
        offlineChecks: retention.offlineChecks,
        lastWatchedMinutes: retention.lastWatchedMinutes,
      };
    }
    // One lookup a refresh, whatever it says: no single check and no page read.
    expect(batches).toEqual(outcomes.map(() => ["small"]));
    expect(pages).toEqual([]);
    return outcomes;
  }

  it("is left as offline at the second refresh in a row that finds no stream", async () => {
    expect(await readings(["no stream", "no stream"])).toEqual(["stays", "channel_offline"]);
  });

  it.each<[string, Reading[]]>([
    ["one wrong answer", ["no stream", "live", "live"]],
    ["wrong answers with a live one between them", ["no stream", "live", "no stream", "live"]],
    // An outage between them would otherwise join two answers hours apart.
    ["wrong answers with a refusal between them", ["no stream", "no answer", "no stream", "live"]],
    ["a refusal after a wrong answer", ["no stream", "no answer", "no answer", "no answer"]],
  ])("stays through %s", async (_name, sequence) => {
    expect(await readings(sequence)).toEqual(sequence.map(() => "stays"));
  });

  it("is left two readings after a refusal", async () => {
    expect(await readings(["no stream", "no answer", "no stream", "no stream"])).toEqual([
      "stays",
      "stays",
      "stays",
      "channel_offline",
    ]);
  });

  it("is left at the first when the user's retry limit is one", async () => {
    expect(await readings(["no stream"], { offlineRetryLimit: 1 })).toEqual(["channel_offline"]);
  });

  it("is left at the first when a stream-down push agrees", async () => {
    const discoveryState = new TwitchDiscoveryState();
    discoveryState.recordPlaybackNotice({ channelId: "small-id", type: "stream-down" });
    const { adapter } = twitchWorld(
      { listing: ["busy"], streams: { small: null } },
      discoveryState,
    );

    const { decision, retention } = await refresh(adapter, watching("twitch"));

    expect(retention).toMatchObject({ keep: false, reasonCode: "channel_offline" });
    expect(decision.channel?.username).toBe("busy");
  });

  it("is left when it streams another game", async () => {
    const { adapter, batches } = twitchWorld({
      listing: ["busy"],
      streams: { small: { category: "99" } },
    });

    const { decision, retention } = await refresh(adapter, watching("twitch"));

    expect(batches).toEqual([["small"]]);
    expect(retention).toMatchObject({ keep: false, reasonCode: "channel_mismatch" });
    expect(decision.channel?.username).toBe("busy");
  });

  it("is watched on for hours while it is live, at one lookup a refresh", async () => {
    const { adapter, batches, pages } = twitchWorld({
      listing: ["busy"],
      streams: { small: LIVE },
    });
    let session = watching("twitch");
    const watched = new Set<string | undefined>();
    for (let minute = 5; minute < 5 + 4 * 60; minute += 1) {
      const drops = campaign("twitch");
      drops.rewards[0]!.watchedMinutes = minute;
      const { decision, retention } = await refresh(adapter, session, { drops });
      watched.add(decision.channel?.username);
      expect(retention).toMatchObject({ keep: true, offlineChecks: 0, noProgressChecks: 0 });
      session = {
        ...session,
        channel: retention.channel,
        lastWatchedMinutes: retention.lastWatchedMinutes,
      };
    }
    expect([...watched]).toEqual(["small"]);
    expect(batches).toHaveLength(4 * 60);
    expect(batches.flat().every((login) => login === "small")).toBe(true);
    expect(pages).toEqual([]);
  });

  it.each<[string, (logins: string[]) => unknown]>([
    [
      "a server error",
      () => {
        throw refused(503);
      },
    ],
    [
      "a rate limit",
      () => {
        throw refused(429);
      },
    ],
    [
      "no connection",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    ["a failed entry", () => [{ errors: [{ message: "service timeout" }], data: { user: null } }]],
    ["an answer without the stream", () => [{ data: { user: { id: "small-id" } } }]],
    ["an answer that is not a batch", () => ({ html: "<html>" })],
  ])("counts nothing on %s", async (_name, batch) => {
    const { adapter, batches, pages } = twitchWorld({ listing: ["busy"], streams: {}, batch });

    const { decision, retention } = await refresh(adapter, watching("twitch"));

    expect(retention).toMatchObject({ keep: true, offlineChecks: 0 });
    expect(decision.channel?.username).toBe("small");
    // Neither the single check nor the channel page follows.
    expect(batches).toEqual([["small"]]);
    expect(pages).toEqual([]);
  });

  it("is not asked for when the listing names it", async () => {
    const { adapter, batches } = twitchWorld({ listing: ["busy", "Small"], streams: {} });

    const { decision } = await refresh(adapter, watching("twitch"));

    expect(decision.channel?.username).toBe("small");
    expect(batches).toEqual([]);
  });

  it("is asked for once when it is in the campaign's allow list", async () => {
    const { adapter, batches } = twitchWorld({ listing: [], streams: { small: LIVE } });
    const drops = campaign("twitch", { allowedChannels: ["small", "other"] });

    await refresh(adapter, watching("twitch", { isAclMatch: true }), { drops });

    expect(batches.flat().filter((login) => login === "small")).toHaveLength(1);
  });

  // It is preferred again as soon as it reads live, so one wrong answer would
  // cost two moves.
  it("keeps the offline retry limit when the user knows it", async () => {
    const { adapter, batches } = twitchWorld({ listing: ["busy"], streams: { small: null } });
    const after = async (offlineChecks: number) =>
      (await refresh(adapter, { ...watching("twitch"), offlineChecks }, { watchlist: ["small"] }))
        .retention;

    expect(await after(0)).toMatchObject({ keep: true, offlineChecks: 1 });
    expect(await after(1)).toMatchObject({ keep: true, offlineChecks: 2 });
    expect(await after(2)).toMatchObject({ keep: false, reasonCode: "channel_offline" });
    expect(batches).toEqual([["small"], ["small"], ["small"]]);
  });

  it("is not asked for after a rate limit on the known channels", async () => {
    const { adapter, batches } = twitchWorld({
      listing: ["busy"],
      streams: {},
      batch: (logins) => {
        if (logins.includes("friend")) throw refused(429);
        return logins.map(() => ({ data: { user: { id: "small-id", stream: null } } }));
      },
    });
    // The refresh before found no stream.
    const session = { ...watching("twitch", { live: false }), offlineChecks: 1 };

    const { retention } = await refresh(adapter, session, { watchlist: ["friend"] });

    expect(retention).toMatchObject({ keep: true, offlineChecks: 0 });
    expect(batches.flat()).not.toContain("small");
  });

  it("is not asked for again when the known channels' read of it failed", async () => {
    let asked = 0;
    const { adapter, batches } = twitchWorld({
      listing: ["busy"],
      streams: {},
      batch: (logins) => {
        asked += 1;
        if (asked === 1) throw refused(503);
        return logins.map((login) => ({ data: { user: { id: `${login}-id`, stream: null } } }));
      },
    });
    const session = { ...watching("twitch", { live: false }), offlineChecks: 1 };

    const { retention } = await refresh(adapter, session, { followed: ["small", "friend"] });

    // No answer is no reading, so the count starts over.
    expect(retention).toMatchObject({ keep: true, offlineChecks: 0 });
    expect(batches).toEqual([["small", "friend"]]);
  });

  describe("with a campaign of another game after its own", () => {
    const later = [
      campaign("twitch", { id: "later", categoryId: "14", gameName: "Other", slug: "other" }),
    ];

    it("ends the optional reads of the refresh when it is rate limited", async () => {
      const { adapter, batches } = twitchWorld({
        // The friend is in its own game's listing, and not in the other's.
        listing: ["busy", "friend"],
        others: { other: ["elsewhere"] },
        streams: {},
        batch: () => {
          throw refused(429);
        },
      });

      const { retention } = await refresh(adapter, watching("twitch"), {
        later,
        followed: ["small", "friend"],
      });

      expect(retention).toMatchObject({ keep: true, offlineChecks: 0 });
      expect(batches).toEqual([["small"]]);
    });

    it("is asked for once when the user knows it", async () => {
      const { adapter, batches } = twitchWorld({
        listing: ["busy"],
        others: { other: ["elsewhere"] },
        streams: { small: LIVE },
      });

      const { retention } = await refresh(adapter, watching("twitch"), {
        later,
        followed: ["small"],
      });

      expect(retention).toMatchObject({ keep: true, offlineChecks: 0 });
      expect(batches).toEqual([["small"]]);
    });
  });
});

describe("a watched Kick channel the category's listing does not name", () => {
  it.each([
    ["small", ["busy"]],
    ["small", ["busy", "small"]],
  ])("is read once a refresh, listed or not", async (login, listing) => {
    const reads: string[] = [];
    const adapter = kickAdapter(
      jsonFetcher((url) => {
        if (url.includes("/api/v1/livestreams"))
          return {
            data: listing.map((slug) => ({ slug, viewer_count: 5_000, category: { id: GAME } })),
          };
        reads.push(new URL(url).pathname.split("/").at(-2)!);
        return { id: 1, livestream: { id: 2, is_live: true, categories: [{ id: Number(GAME) }] } };
      }),
    );

    const { decision } = await refresh(adapter, watching("kick"));

    expect(decision.channel?.username).toBe(login);
    expect(reads).toEqual([login]);
  });
});
