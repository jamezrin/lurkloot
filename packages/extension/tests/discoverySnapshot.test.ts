import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adapterFromDiscoverySnapshot,
  collectDiscoverySnapshot,
  DiscoverySnapshotLane,
  type DiscoveryRefreshMetrics,
  type DiscoveryRefreshResult,
  type DiscoverySnapshot,
} from "@lurkloot/core/discoverySnapshot";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import type { ChannelCheckRequest } from "@lurkloot/core/adapter";
import type {
  ChannelCandidate,
  ChannelCheck,
  DropCampaign,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { TwitchDiscoveryState } from "@lurkloot/core/twitch";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { runSchedulerTick } from "./helpers/schedulerTick";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

const metrics: DiscoveryRefreshMetrics = {
  campaigns: 0,
  candidates: 0,
  cacheHits: 0,
  cacheMisses: 0,
  batchRequests: 0,
  singleFallbacks: 0,
};

const complete = (): DiscoveryRefreshResult => ({
  campaigns: [],
  idleCandidates: [],
  followedChannels: [],
  complete: true,
  metrics,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("DiscoverySnapshotLane", () => {
  it("runs one refresh and retains at most one coalesced pending refresh", async () => {
    const first = deferred<DiscoveryRefreshResult>();
    const second = deferred<DiscoveryRefreshResult>();
    const refresh = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const lane = new DiscoverySnapshotLane("twitch", refresh);

    lane.request();
    lane.request();
    lane.request();
    expect(refresh).toHaveBeenCalledTimes(1);
    first.resolve(complete());
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    second.resolve(complete());
    await lane.settle();

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(lane.current().snapshot?.revision).toBe(2);
  });

  it("keeps the latest request context with a coalesced refresh", async () => {
    const first = deferred<DiscoveryRefreshResult>();
    const seen: string[] = [];
    const lane = new DiscoverySnapshotLane<string>("twitch", async ({ request }) => {
      seen.push(request);
      if (seen.length === 1) return first.promise;
      return complete();
    });

    lane.request("first-tick");
    lane.request("superseded-tick");
    lane.request("latest-tick");
    first.resolve(complete());
    await lane.settle();

    expect(seen).toEqual(["first-tick", "latest-tick"]);
  });

  it("lets provider lanes complete independently", async () => {
    const twitchRefresh = deferred<DiscoveryRefreshResult>();
    const twitch = new DiscoverySnapshotLane("twitch", () => twitchRefresh.promise);
    const kick = new DiscoverySnapshotLane("kick", async () => complete());

    twitch.request();
    kick.request();
    await kick.settle();
    expect(kick.current().snapshot?.revision).toBe(1);
    expect(twitch.current().snapshot).toBeUndefined();
    twitchRefresh.resolve(complete());
    await twitch.settle();
  });

  it("retains the last coherent snapshot after failed and incomplete attempts", async () => {
    const refresh = vi
      .fn()
      .mockResolvedValueOnce(complete())
      .mockResolvedValueOnce({
        campaigns: [],
        idleCandidates: [],
        followedChannels: [],
        complete: false,
        failure: "partial",
        metrics,
      })
      .mockRejectedValueOnce(new Error("offline"));
    const lane = new DiscoverySnapshotLane("kick", refresh);

    lane.request();
    await lane.settle();
    const coherent = lane.current().snapshot;
    lane.request();
    await lane.settle();
    expect(lane.current().snapshot).toBe(coherent);
    expect(lane.current().lastAttempt?.failure).toBe("partial");
    lane.request();
    await lane.settle();
    expect(lane.current().snapshot).toBe(coherent);
    expect(lane.current().lastAttempt?.failure).toBe("offline");
  });

  it("keeps what a failed refresh threw, and only that, for the critical-failure detector", async () => {
    const offline = new Error("offline");
    const refresh = vi
      .fn()
      .mockResolvedValueOnce({
        campaigns: [],
        idleCandidates: [],
        followedChannels: [],
        complete: false,
        failure: "Platform disabled",
        metrics,
      })
      .mockRejectedValueOnce(offline)
      .mockResolvedValueOnce(complete());
    const lane = new DiscoverySnapshotLane("kick", refresh);

    lane.request();
    await lane.settle();
    expect(lane.current().lastAttempt?.error).toBeUndefined();
    lane.request();
    await lane.settle();
    expect(lane.current().lastAttempt?.error).toBe(offline);
    lane.request();
    await lane.settle();
    expect(lane.current().lastAttempt?.error).toBeUndefined();
  });

  it("does not keep the error of a refresh that was thrown away", async () => {
    const refresh = deferred<DiscoveryRefreshResult>();
    const lane = new DiscoverySnapshotLane("twitch", () => refresh.promise);

    lane.request();
    lane.invalidate();
    refresh.reject(new Error("offline"));
    await lane.settle();

    expect(lane.current().lastAttempt?.discarded).toBe("stale_generation");
    expect(lane.current().lastAttempt?.error).toBeUndefined();
  });

  it("discards an in-flight result after invalidation", async () => {
    const refresh = deferred<DiscoveryRefreshResult>();
    const lane = new DiscoverySnapshotLane("twitch", () => refresh.promise);

    lane.request();
    lane.invalidate();
    refresh.resolve(complete());
    await lane.settle();

    expect(lane.current().snapshot).toBeUndefined();
    expect(lane.current().lastAttempt?.discarded).toBe("stale_generation");
  });

  it("clears a previously committed snapshot when its generation is invalidated", async () => {
    const lane = new DiscoverySnapshotLane("twitch", async () => complete());
    lane.request();
    await lane.settle();

    lane.invalidate();

    expect(lane.current().snapshot).toBeUndefined();
    expect(lane.current().lastAttempt).toBeUndefined();
    lane.request();
    await lane.settle();
    expect(lane.current().snapshot?.revision).toBe(2);
  });
});

describe("collectDiscoverySnapshot", () => {
  describe.each(["kick", "twitch"] as const)("%s campaign channel preference", (platform) => {
    const cases = [
      {
        name: "prefers a followed channel outside the directory over its higher-viewer result (#1076)",
        expected: "friend",
      },
      {
        name: "ranks an outside Watchlist channel first",
        watchlist: ["watched"],
        followed: ["Friend", "Watched"],
        expected: "watched",
      },
      {
        name: "uses viewer order with preference off",
        enabled: false,
        watchlist: ["watched"],
        expected: "popular",
      },
      {
        name: "keeps ACL campaigns restricted",
        acl: true,
        watchlist: ["watched"],
        expected: "popular",
      },
      {
        name: "excludes known channels from drop candidates",
        excluded: ["friend", "watched"],
        watchlist: ["watched"],
        expected: "popular",
      },
      { name: "rejects an offline Watchlist channel", watchlist: ["offline"], expected: "friend" },
      {
        name: "rejects a Watchlist channel in the wrong category",
        watchlist: ["wrong-category"],
        expected: "friend",
      },
      {
        name: "tries a directory fallback when known channels cannot earn",
        wrongCategory: true,
        expected: "popular",
      },
      {
        name: "ranks followed peers by viewer count",
        followed: ["small", "Friend"],
        expected: "friend",
      },
      ...(platform === "twitch"
        ? [
            {
              name: "uses campaign-specific candidates when strict availability differs in the same category",
              strictAvailability: true,
              expected: "friend",
            },
          ]
        : []),
    ];

    it.each(cases)(
      "$name",
      async ({
        enabled = true,
        watchlist = [],
        excluded = [],
        acl = false,
        wrongCategory = false,
        followed = ["Friend"],
        strictAvailability = false,
        expected,
      }) => {
        const source = preferenceCampaign(platform, "first", "13");
        const other = preferenceCampaign(platform, "second", strictAvailability ? "13" : "99");
        if (acl) source.allowedChannels = ["popular"];
        const lookups: string[] = [];
        const directoryReads: string[] = [];
        const watchlistHost = platform === "kick" ? "https://kick.com" : "https://www.twitch.tv";
        const stream = (username: string) => {
          lookups.push(username);
          if (username === "offline") return null;
          const category =
            username === "wrong-category" || (username === "friend" && wrongCategory) ? "99" : "13";
          const viewers = username === "popular" ? 25_000 : username === "friend" ? 100 : 10;
          return { category, viewers };
        };
        const adapter =
          platform === "kick"
            ? kickAdapter(
                jsonFetcher((url) => {
                  if (url.includes("user/livestreams")) {
                    return followed.map((slug) => ({ channel: { slug } }));
                  }
                  if (url.includes("/api/v1/livestreams")) {
                    directoryReads.push(url);
                    return {
                      data: [{ slug: "popular", viewer_count: 25_000, category: { id: 13 } }],
                    };
                  }
                  const live = stream(new URL(url).pathname.split("/").at(-2)!);
                  return {
                    id: 1,
                    livestream: live && {
                      id: 2,
                      is_live: true,
                      categories: [{ id: Number(live.category) }],
                      viewer_count: live.viewers,
                    },
                  };
                }),
              )
            : twitchAdapter(
                jsonFetcher((_url, init) => {
                  type Request = {
                    operationName: string;
                    variables: { channel: string; channelID: string };
                  };
                  const body = JSON.parse(String(init?.body)) as Request | Request[];
                  const respond = (request: Request) => {
                    if (request.operationName === "FollowedLiveChannels") {
                      return {
                        data: {
                          currentUser: {
                            followedLiveUsers: {
                              edges: followed.map((login) => ({ node: { login } })),
                            },
                          },
                        },
                      };
                    }
                    if (request.operationName === "DropsHighlightService_AvailableDrops") {
                      const id = request.variables.channelID;
                      return {
                        data: {
                          channel: {
                            id,
                            viewerDropCampaigns: strictAvailability
                              ? id === "friend-id"
                                ? [{ id: other.id }]
                                : []
                              : [{ id: source.id }, { id: other.id }],
                          },
                        },
                      };
                    }
                    if (request.operationName !== "StreamInfo") {
                      directoryReads.push(request.operationName);
                      return {
                        data: {
                          game: {
                            streams: {
                              edges: [
                                {
                                  node: {
                                    id: "popular-stream",
                                    viewersCount: 25_000,
                                    broadcaster: { id: "popular-id", login: "popular" },
                                  },
                                },
                              ],
                            },
                          },
                        },
                      };
                    }
                    const username = request.variables.channel;
                    const live = stream(username);
                    return {
                      data: {
                        user: {
                          id: `${username}-id`,
                          stream: live && {
                            id: `${username}-stream`,
                            game: { id: live.category },
                            viewersCount: live.viewers,
                          },
                        },
                      },
                    };
                  };
                  return Array.isArray(body) ? body.map(respond) : respond(body);
                }),
                undefined,
                { strictCampaignAvailability: strictAvailability },
              );
        vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(acl ? [source] : [source, other]);
        const listFollowedChannels = vi.spyOn(adapter, "listFollowedChannels");
        const settings = mergeSettings(undefined);
        settings.preferKnownChannels = enabled;
        settings.platform[platform].campaignPins = [source.id];
        settings.platform[platform].excludedChannels = excluded;
        settings.platform[platform].watchlistChannels = watchlist;
        const idle = watchlist.map((username) => ({
          platform,
          username,
          url: `${watchlistHost}/${username}`,
        }));
        const lane = new DiscoverySnapshotLane(platform, ({ signal }) =>
          collectDiscoverySnapshot(
            adapter,
            undefined,
            signal,
            Date.now,
            enabled,
            idle,
            undefined,
            settings,
          ),
        );
        await lane.requestAndWait();
        expect(lane.current().lastAttempt?.complete).toBe(true);
        const snapshot = lane.current().snapshot!;
        const result = await selectWatchTargetFromSnapshot({
          snapshot,
          previous: { platform, status: "idle", offlineChecks: 0 },
          previousCampaigns: [],
          settings,
        });

        expect(result.decision).toMatchObject({
          action: "watch",
          campaign: { id: strictAvailability ? other.id : source.id },
          channel: { username: expected, live: true, url: `${watchlistHost}/${expected}` },
        });
        const [first, second] = snapshot.campaigns;
        for (const username of [
          ...excluded,
          ...watchlist.filter((login) => login === "offline" || login === "wrong-category"),
          ...(wrongCategory || strictAvailability ? ["friend"] : []),
        ]) {
          expect(first?.candidates.some(({ candidate }) => candidate.username === username)).toBe(
            false,
          );
        }
        if (enabled) {
          expect(listFollowedChannels).toHaveBeenCalledOnce();
        } else {
          expect(listFollowedChannels).not.toHaveBeenCalled();
        }
        if (acl || !enabled) {
          expect(lookups).not.toContain("friend");
          expect(first?.candidates.map(({ candidate }) => candidate.username)).toEqual(["popular"]);
        }
        if (!acl) {
          expect(directoryReads).toHaveLength(2);
          expect(lookups.filter((username) => username === "friend")).toHaveLength(
            enabled && !excluded.includes("friend") ? 1 : 0,
          );
          if (watchlist.length) {
            expect(lookups.filter((username) => username === watchlist[0])).toHaveLength(1);
          }
          if (wrongCategory) {
            expect(second?.candidates).toContainEqual(
              expect.objectContaining({
                candidate: expect.objectContaining({ username: "friend" }),
                live: true,
                categoryMatches: true,
              }),
            );
          }
        }
        if (expected !== "popular" && !strictAvailability) {
          expect(first?.candidates.map(({ candidate }) => candidate.username)).toContain("popular");
        }
        if (watchlist.includes("watched")) {
          expect(snapshot.idleCandidates).toContainEqual(
            expect.objectContaining({
              candidate: expect.objectContaining({ username: "watched" }),
              live: true,
            }),
          );
        }
      },
    );
  });

  function twitchKnownChannels({
    follows = ["friend"],
    categoryFor = () => "13",
    directory = () => false,
    availability = () => [] as Array<{ id: string }>,
    streamFailure,
    availabilityFailure,
  }: {
    follows?: string[];
    categoryFor?: (login: string) => string;
    directory?: (slug: string) => boolean;
    availability?: () => Array<{ id: string }>;
    streamFailure?: () => unknown;
    availabilityFailure?: () => unknown;
  } = {}) {
    type Operation = {
      operationName: string;
      variables: { channel: string; channelID: string; slug: string };
    };
    const streamRequests: Array<{ batch: boolean; logins: string[] }> = [];
    const directorySlugs: string[] = [];
    const availabilityRequests: string[][] = [];
    const adapter = twitchAdapter(
      jsonFetcher((_url, init) => {
        const body = JSON.parse(String(init?.body)) as Operation | Operation[];
        const entries = Array.isArray(body) ? body : [body];
        if (entries[0]?.operationName === "StreamInfo") {
          streamRequests.push({
            batch: Array.isArray(body),
            logins: entries.map(({ variables }) => variables.channel),
          });
          if (Array.isArray(body) && streamFailure) return streamFailure();
        }
        if (entries[0]?.operationName === "DropsHighlightService_AvailableDrops") {
          availabilityRequests.push(entries.map(({ variables }) => variables.channelID));
          if (availabilityFailure) return availabilityFailure();
        }
        const respond = ({ operationName, variables }: Operation) => {
          switch (operationName) {
            case "FollowedLiveChannels":
              return {
                data: {
                  currentUser: {
                    followedLiveUsers: {
                      edges: follows.map((login) => ({ node: { login } })),
                    },
                  },
                },
              };
            case "StreamInfo":
              return {
                data: {
                  user: {
                    id: `${variables.channel}-id`,
                    stream: {
                      id: `${variables.channel}-stream`,
                      game: { id: categoryFor(variables.channel) },
                    },
                  },
                },
              };
            case "DropsHighlightService_AvailableDrops":
              return {
                data: { channel: { id: variables.channelID, viewerDropCampaigns: availability() } },
              };
            case "GameSlugs":
              return { data: { g0: { id: "13", slug: "allowed" } } };
            case "DirectoryPage_Game":
              directorySlugs.push(variables.slug);
              return {
                data: {
                  game: {
                    streams: {
                      edges: directory(variables.slug)
                        ? [
                            {
                              node: {
                                id: "directory-stream",
                                broadcaster: { id: "directory-id", login: "directory" },
                              },
                            },
                          ]
                        : [],
                    },
                  },
                },
              };
            default:
              throw new Error(`Unexpected Twitch operation ${operationName}`);
          }
        };
        return Array.isArray(body) ? entries.map(respond) : respond(body as Operation);
      }),
      undefined,
      { strictCampaignAvailability: false },
    );
    return { adapter, streamRequests, directorySlugs, availabilityRequests };
  }

  it.each([false, true])(
    "farms the lower Twitch campaign when the pinned one lacks Drops evidence (hours=%s)",
    async (overHours) => {
      const top = preferenceCampaign("twitch", "pinned", "13");
      const lower = preferenceCampaign("twitch", "lower", "99");
      lower.rewards[0]!.requiredMinutes = 300;
      const { adapter } = twitchKnownChannels({ directory: (slug) => slug === "lower" });
      const settings = mergeSettings(undefined);
      settings.platform.twitch.enabled = true;
      settings.tablessMode = false;
      settings.platform.twitch.campaignPins = [top.id];
      const initialTime = new Date("2026-01-01T12:00:00Z").getTime();
      vi.useFakeTimers({ toFake: ["Date"] });
      const open = vi.fn(async (channel: ChannelCandidate) => ({
        tabId: 1,
        managedByExtension: true,
        managedTab: {
          platform: channel.platform,
          tabId: 1,
          channelUrl: channel.url,
          ownedByExtension: true as const,
        },
      }));
      const stop = vi.fn();
      const tabRegistry = createTabRegistry();
      const health = { status: "healthy", checkedAt: new Date(initialTime).toISOString() } as const;
      let state: SchedulerState = {
        authHealth: { twitch: health, kick: health },
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      };
      let minutesFarmed = 0;
      const lane = new DiscoverySnapshotLane("twitch", ({ signal }) =>
        collectDiscoverySnapshot(
          adapter,
          state.sessions.twitch,
          signal,
          Date.now,
          true,
          [],
          undefined,
          settings,
        ),
      );
      vi.spyOn(adapter, "refreshCampaigns").mockImplementation(async () => [
        top,
        { ...lower, rewards: [{ ...lower.rewards[0]!, watchedMinutes: minutesFarmed }] },
      ]);
      try {
        for (let minute = 0; minute < (overHours ? 180 : 1); minute++) {
          vi.setSystemTime(initialTime + minute * 60_000);
          if (state.sessions.twitch.channel?.username === "directory") minutesFarmed++;
          if (state.sessions.twitch.channel) {
            state.sessions.twitch.playback = {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              playingVideoCount: 1,
              mutedVideoCount: 1,
              unmutedVideoCount: 0,
              blockedPlaybackCount: 0,
              documentHidden: true,
            };
          }
          await lane.requestAndWait();
          expect(lane.current().lastAttempt?.complete).toBe(true);
          const snapshot = lane.current().snapshot!;
          const selection = await selectWatchTargetFromSnapshot({
            snapshot,
            previous: state.sessions.twitch,
            previousCampaigns: state.campaigns.twitch,
            settings,
          });
          if (minute === 0 && !overHours)
            expect(selection.decision.channel?.username).toBe("directory");
          const twitch = Object.assign(
            adapterFromDiscoverySnapshot(adapter, snapshot, state.sessions.twitch),
            { prepareWatchTab: open, stopWatchTab: stop },
          );
          state = (
            await runSchedulerTick(
              state,
              settings,
              { twitch, kick: kickAdapter(jsonFetcher(() => null)) },
              {
                platforms: ["twitch"],
                tabRegistry,
                selections: { twitch: selection },
                discovery: {
                  twitch: {
                    campaigns: snapshot.campaigns.map(({ campaign }) => campaign),
                    complete: true,
                  },
                },
              },
            )
          ).state;
        }
        expect(state.sessions.twitch).toMatchObject({
          status: "watching",
          campaignId: "lower",
          channel: { username: "directory" },
        });
        expect(minutesFarmed).toBe(overHours ? 179 : 0);
        expect(open).toHaveBeenCalled();
        expect(open.mock.calls.map(([channel]) => channel.username)).not.toContain("friend");
        expect(stop).not.toHaveBeenCalled();
        expect(state.criticalHealth?.twitch?.managedTabOpens.length ?? 0).toBeLessThanOrEqual(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("checks followed channels only against allowed categories of a sitewide Twitch campaign", async () => {
    const { adapter, directorySlugs, availabilityRequests } = twitchKnownChannels({
      follows: ["allowed", "blocked"],
      categoryFor: (login) => (login === "allowed" ? "13" : "99"),
    });
    const campaign: DropCampaign = {
      ...preferenceCampaign("twitch", "sitewide", "13"),
      sitewide: true,
      categories: [
        { id: "13", name: "Allowed" },
        { id: "99", name: "Blocked" },
      ],
    };
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([campaign]);
    const settings = mergeSettings(undefined);
    settings.platform.twitch.blockedCategories = [{ id: "99", name: "Blocked" }];
    const result = await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      Date.now,
      true,
      [],
      undefined,
      settings,
    );
    expect(result.campaigns[0]?.candidates.map(({ candidate }) => candidate.username)).toEqual([
      "allowed",
    ]);
    expect(directorySlugs).toEqual(["allowed"]);
    expect(availabilityRequests).toEqual([]);
  });

  it.each([false, true])(
    "bounds Twitch known-channel checks and retries failed Watchlist probes as idle checks (429=%s)",
    async (rateLimited) => {
      const follows = Array.from({ length: 100 }, (_, i) => `follow-${i}`);
      const { adapter, streamRequests } = twitchKnownChannels({
        follows,
        directory: () => true,
        streamFailure: () => {
          if (rateLimited)
            return { __twitchGqlError: "Twitch GQL HTTP 429", __twitchGqlStatus: 429 };
          throw new Error("StreamInfo batch failed");
        },
      });
      vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([
        preferenceCampaign("twitch", "first", "13"),
      ]);
      const watchlist = [
        {
          platform: "twitch" as const,
          username: "watchlist",
          url: "https://www.twitch.tv/watchlist",
        },
      ];
      const result = await collectDiscoverySnapshot(
        adapter,
        undefined,
        new AbortController().signal,
        Date.now,
        true,
        watchlist,
      );
      const probeRequests = rateLimited ? 1 : 5;
      expect(streamRequests.slice(0, probeRequests).flatMap(({ logins }) => logins)).toEqual([
        "watchlist",
        ...follows.slice(0, rateLimited ? 19 : 99),
      ]);
      expect(streamRequests.slice(probeRequests)).toEqual([
        { batch: true, logins: ["watchlist"] },
        { batch: false, logins: ["watchlist"] },
      ]);
      expect(result.campaigns[0]?.candidates.map(({ candidate }) => candidate.username)).toEqual([
        "directory",
      ]);
      expect(result.idleCandidates).toMatchObject([
        { candidate: { username: "watchlist" }, live: true },
      ]);
      expect(result.metrics).toMatchObject({
        uniqueChannelChecks: rateLimited ? 21 : 101,
        candidates: 2,
        batchRequests: probeRequests + 1,
        singleFallbacks: 1,
      });
    },
  );

  it.each([false, true])(
    "drops Twitch candidates without availability evidence and keeps ordinary discovery (429=%s)",
    async (rateLimited) => {
      const { adapter, availabilityRequests } = twitchKnownChannels({
        directory: () => true,
        availabilityFailure: () => {
          if (rateLimited) throw new SafeFetchError({ kind: "http_error", status: 429 });
          return { data: { channel: { id: "other-id", viewerDropCampaigns: [{ id: "first" }] } } };
        },
        follows: ["friend", "secondfriend"],
        categoryFor: (login) => (login === "friend" ? "13" : "99"),
      });
      vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([
        preferenceCampaign("twitch", "first", "13"),
        preferenceCampaign("twitch", "second", "99"),
      ]);
      const result = await collectDiscoverySnapshot(
        adapter,
        undefined,
        new AbortController().signal,
      );
      expect(
        result.campaigns.map(({ candidates }) =>
          candidates.map(({ candidate }) => candidate.username),
        ),
      ).toEqual([["directory"], ["directory"]]);
      expect(availabilityRequests).toEqual(
        rateLimited ? [["friend-id"]] : [["friend-id"], ["secondfriend-id"]],
      );
      expect(result.metrics).toMatchObject({
        uniqueChannelChecks: 3,
        candidates: 2,
        batchRequests: rateLimited ? 2 : 3,
        singleFallbacks: 0,
      });
    },
  );

  it("retains a backed-off campaign observation without candidate provider calls", async () => {
    const campaign = {
      id: "backed-off",
      platform: "twitch" as const,
      name: "Backed off",
      status: "active" as const,
      rewards: [],
    };
    const candidate = {
      platform: "twitch" as const,
      username: "offline",
      url: "https://www.twitch.tv/offline",
    };
    const retained = [
      { candidate, live: true, categoryMatches: true, eligible: false as const, observedAt: 41 },
    ];
    const listCandidateChannels = vi.fn(async () => [candidate]);
    const result = await collectDiscoverySnapshot(
      {
        platform: "twitch",
        refreshCampaigns: vi.fn(async () => [campaign]),
        listCandidateChannels,
        checkChannel: vi.fn(),
        selectCandidateChannel: undefined,
      },
      undefined,
      new AbortController().signal,
      () => 42,
      false,
      [],
      (item) => (item.id === campaign.id ? retained : undefined),
    );

    expect(result.campaigns).toEqual([{ campaign, candidates: retained }]);
    expect(listCandidateChannels).not.toHaveBeenCalled();
    expect(result.metrics.candidates).toBe(0);
  });

  it("captures followed-channel preference evidence inside discovery", async () => {
    const listFollowedChannels = vi.fn(async () => ["friend"]);
    const adapter = {
      platform: "twitch" as const,
      refreshCampaigns: vi.fn(async () => []),
      listCandidateChannels: vi.fn(),
      checkChannel: vi.fn(),
      selectCandidateChannel: undefined,
      listFollowedChannels,
    };

    const result = await collectDiscoverySnapshot(adapter, undefined, new AbortController().signal);

    expect(result.followedChannels).toEqual(["friend"]);
    expect(listFollowedChannels).toHaveBeenCalledOnce();
  });

  it("skips followed-channel discovery when preference is disabled", async () => {
    const listFollowedChannels = vi.fn(async () => ["friend"]);
    const adapter = {
      platform: "twitch" as const,
      refreshCampaigns: vi.fn(async () => []),
      listCandidateChannels: vi.fn(),
      checkChannel: vi.fn(),
      selectCandidateChannel: undefined,
      listFollowedChannels,
    };

    const result = await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      Date.now,
      false,
    );

    expect(result.followedChannels).toEqual([]);
    expect(listFollowedChannels).not.toHaveBeenCalled();
  });

  describe("channels the no-progress rotation leaves", () => {
    // Kick's batch checks a campaign's ordinary candidates in order and stops
    // at the first live one. With the stalling current channel first, a third
    // channel was never observed, so the scheduler could only fall back to the
    // channel it was moving away from or to one on hold. The current channel
    // must still be observed, though: offline detection reads its liveness,
    // and an unobserved current channel reads as live.
    const campaign: DropCampaign = {
      id: "campaign",
      platform: "kick",
      name: "Campaign",
      status: "active",
      startsAt: new Date(0).toISOString(),
      endsAt: new Date(10_000_000).toISOString(),
      rewards: [],
    };
    const candidate = (username: string): ChannelCandidate => ({
      platform: "kick",
      username,
      displayName: username,
      url: `https://kick.com/${username}`,
    });
    const current = candidate("current");
    const held = candidate("held");
    const other = candidate("other");

    async function observed(
      session: SchedulerState["sessions"]["kick"] | undefined,
      offline: string[] = [],
      tried: string[] = [],
    ) {
      const checkChannels = vi.fn(async (requests: ChannelCheckRequest[]) => {
        const checks: Array<ChannelCheck | undefined> = [];
        let satisfied = false;
        for (const request of requests) {
          if (satisfied && !request.alwaysCheck) {
            checks.push(undefined);
            continue;
          }
          const live = !offline.includes(request.channel.username);
          checks.push({ live, categoryMatches: true, candidate: request.channel });
          if (live && !request.alwaysCheck) satisfied = true;
        }
        return { checks, uniqueChannelChecks: checks.filter(Boolean).length };
      });
      const adapter = {
        platform: "kick" as const,
        refreshCampaigns: vi.fn(async () => [campaign]),
        listCandidateChannels: vi.fn(async () => [held, current, other]),
        checkChannel: vi.fn(),
        checkChannels,
        selectCandidateChannel: undefined,
      };
      const result = await collectDiscoverySnapshot(
        adapter,
        session,
        new AbortController().signal,
        () => 1_000,
        false,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        () => new Map([[campaign.id, tried]]),
      );
      return result.campaigns[0]?.candidates.map(
        ({ candidate, live }) => `${candidate.username}${live ? "" : " (offline)"}`,
      );
    }

    const watchingCurrent = (
      extra: Partial<NonNullable<SchedulerState["sessions"]["kick"]>> = {},
    ): NonNullable<SchedulerState["sessions"]["kick"]> => ({
      platform: "kick",
      status: "watching",
      channel: current,
      campaignId: campaign.id,
      rewardId: "reward",
      offlineChecks: 0,
      playbackChecks: 0,
      ...extra,
    });

    it("checks the current channel first while it earns", async () => {
      expect(await observed(watchingCurrent())).toEqual(["current"]);
    });

    const stallingWithHeld = () =>
      watchingCurrent({
        noProgressChecks: 1,
        noProgressChannels: {
          campaignId: campaign.id,
          rewardId: "reward",
          channels: [{ login: "held", until: new Date(2_000).toISOString(), stalls: 1 }],
        },
      });

    it("reaches past the current channel once it stops earning, and leaves held ones last", async () => {
      expect(await observed(stallingWithHeld())).toEqual(["current", "other"]);
    });

    it("still observes the current channel going offline while it stops earning", async () => {
      expect(await observed(stallingWithHeld(), ["current"])).toEqual([
        "current (offline)",
        "other",
      ]);
    });

    it("reaches a held channel when nothing else is live", async () => {
      expect(await observed(stallingWithHeld(), ["other"])).toEqual([
        "current",
        "other (offline)",
        "held",
      ]);
    });

    it("reaches a channel the user left before one that stalled (#1456)", async () => {
      const session = watchingCurrent({
        noProgressChecks: 1,
        noProgressChannels: {
          campaignId: campaign.id,
          rewardId: "reward",
          channels: [
            { login: "held", until: new Date(2_000).toISOString(), stalls: 1 },
            { login: "other", until: new Date(2_000).toISOString(), stalls: 0 },
          ],
        },
      });
      expect(await observed(session)).toEqual(["current", "other"]);
      expect(await observed(session, ["other"])).toEqual(["current", "other (offline)", "held"]);
    });

    it("looks past the channel the user asked to leave (#1456)", async () => {
      const leaving = watchingCurrent({
        channelSwitch: {
          id: "press",
          from: "current",
          campaignId: campaign.id,
          rewardId: "reward",
        },
      });
      expect(await observed(leaving)).toEqual(["current", "held"]);
      expect(await observed(leaving, ["held", "other"])).toEqual([
        "current",
        "held (offline)",
        "other (offline)",
      ]);
    });

    // #1448: a campaign that was set aside goes on with the channels it has
    // not tried, so discovery has to reach them.
    it("checks channels tried without credit last, the one tried longest ago first", async () => {
      expect(await observed(undefined, [], [])).toEqual(["held"]);
      expect(await observed(undefined, [], ["held"])).toEqual(["current"]);
      expect(await observed(undefined, [], ["current", "other", "held"])).toEqual(["current"]);
    });

    it("still checks the current channel first when it was tried before", async () => {
      expect(await observed(watchingCurrent(), [], ["current"])).toEqual(["current"]);
      expect(await observed(watchingCurrent(), ["current"], ["current"])).toEqual([
        "current (offline)",
        "held",
      ]);
    });

    it("checks a channel whose hold has expired in its usual place", async () => {
      const session = watchingCurrent({
        noProgressChannels: {
          campaignId: campaign.id,
          rewardId: "reward",
          channels: [{ login: "held", until: new Date(500).toISOString(), stalls: 1 }],
        },
      });
      expect(await observed(session)).toEqual(["current"]);
    });
  });

  // Discovery stops at the first live channel, so only a snapshot that was asked
  // to look further can say that there is no other (#1456).
  describe("a request to leave the current channel", () => {
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    const drops: DropCampaign = {
      id: "campaign",
      platform: "twitch",
      name: "Campaign",
      status: "active",
      startsAt: "2026-11-01T00:00:00.000Z",
      endsAt: "2027-11-01T00:00:00.000Z",
      rewards: [
        {
          id: "reward",
          name: "Reward",
          requiredMinutes: 60,
          watchedMinutes: 10,
          status: "in_progress",
        },
      ],
    };
    const candidate = (username: string): ChannelCandidate => ({
      platform: "twitch",
      username,
      displayName: username,
      url: `https://www.twitch.tv/${username}`,
    });
    const session = {
      platform: "twitch" as const,
      status: "watching" as const,
      channel: candidate("one"),
      campaignId: "campaign",
      rewardId: "reward",
      offlineChecks: 0,
      playbackChecks: 0,
      watchMode: "tabless" as const,
    };
    const request = { id: "press", from: "one", campaignId: "campaign", rewardId: "reward" };
    const asked = { ...session, channelSwitch: request };

    async function select(
      collectedFor: SchedulerState["sessions"]["twitch"],
      previous: SchedulerState["sessions"]["twitch"],
    ) {
      const adapter = {
        platform: "twitch" as const,
        refreshCampaigns: vi.fn(async () => [drops]),
        listCandidateChannels: vi.fn(async () => [candidate("one"), candidate("two")]),
        checkChannel: vi.fn(async (channel: ChannelCandidate) => ({
          live: true,
          categoryMatches: true,
          candidate: channel,
        })),
        selectCandidateChannel: undefined,
      };
      const signal = new AbortController().signal;
      const result = await collectDiscoverySnapshot(adapter, collectedFor, signal, () => now);
      return selectWatchTargetFromSnapshot({
        snapshot: { ...result, platform: "twitch", revision: 1, observedAt: now, complete: true },
        previous,
        previousCampaigns: [],
        settings: mergeSettings({
          platform: { twitch: { enabled: true, watchlistChannels: [] } },
        } as never),
        signal,
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("is not answered by a snapshot collected before it", async () => {
      const result = await select(session, asked);
      expect(result.decision.channel?.username).toBe("one");
      // Not evaluated, so it stays for the tick of the press.
      expect(result.channelSwitch).toBeUndefined();

      const earlier = { ...asked, channelSwitch: { ...request, id: "earlier" } };
      expect((await select(earlier, asked)).channelSwitch).toBeUndefined();
    });

    it("moves the drop once a snapshot looked further", async () => {
      const result = await select(asked, asked);
      expect(result.decision).toMatchObject({
        channel: { username: "two" },
        campaign: { id: "campaign" },
        reward: { id: "reward" },
        reasonCode: "channel_switched",
      });
      expect(result.channelSwitch).toBe("moved");
    });

    it("leaves another drop than the one the user asked about alone", async () => {
      for (const other of [{ rewardId: "earlier" }, { campaignId: "earlier" }]) {
        const about = { ...asked, channelSwitch: { ...request, ...other } };
        const result = await select(about, about);
        expect(result.decision.channel?.username).toBe("one");
        expect(result.channelSwitch).toBe("answered");
      }
    });

    it("never hands out a channel on hold for the reward", async () => {
      const held = {
        ...asked,
        noProgressChannels: {
          campaignId: "campaign",
          rewardId: "reward",
          channels: [{ login: "two", until: "2026-12-01T12:20:00.000Z", stalls: 1 }],
        },
      };
      const result = await select(held, held);
      expect(result.decision.channel?.username).toBe("one");
      expect(result.channelSwitch).toBe("answered");

      // A hold belongs to one reward.
      const other = {
        ...held,
        noProgressChannels: { ...held.noProgressChannels, rewardId: "another" },
      };
      expect((await select(other, other)).decision.channel?.username).toBe("two");
    });

    it("lapses when the watch has already moved", async () => {
      const moved = { ...asked, channel: candidate("two") };
      const result = await select(moved, moved);
      expect(result.decision.channel?.username).toBe("two");
      expect(result.channelSwitch).toBe("answered");
    });
  });

  it("keeps Kick channel-specific eligibility unknown", async () => {
    const campaign = {
      id: "campaign",
      platform: "kick" as const,
      name: "Campaign",
      status: "active" as const,
      startsAt: new Date(0).toISOString(),
      endsAt: new Date(1_000).toISOString(),
      rewards: [],
    };
    const candidate = {
      platform: "kick" as const,
      username: "streamer",
      displayName: "Streamer",
      url: "https://kick.com/streamer",
    };
    const adapter = {
      platform: "kick" as const,
      refreshCampaigns: vi.fn(async () => [campaign]),
      listCandidateChannels: vi.fn(async () => [candidate]),
      checkChannel: vi.fn(async () => ({ live: true, categoryMatches: true, candidate })),
      selectCandidateChannel: undefined,
    };

    const result = await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      () => 42,
    );

    expect(result.complete).toBe(true);
    expect(result.campaigns[0]?.candidates[0]).toMatchObject({
      live: true,
      categoryMatches: true,
      eligible: "unknown",
      observedAt: 42,
    });
  });

  it("preserves all provider candidate observations and tri-state eligibility", async () => {
    const campaign = {
      id: "campaign",
      platform: "twitch" as const,
      name: "Campaign",
      status: "active" as const,
      startsAt: new Date(0).toISOString(),
      endsAt: new Date(1_000).toISOString(),
      rewards: [],
    };
    const candidates = ["eligible", "rejected", "unknown"].map((username) => ({
      platform: "twitch" as const,
      username,
      displayName: username,
      url: `https://twitch.tv/${username}`,
    }));
    const adapter = {
      platform: "twitch" as const,
      refreshCampaigns: vi.fn(async () => [campaign]),
      listCandidateChannels: vi.fn(async () => candidates),
      checkChannel: vi.fn(),
      selectCandidateChannel: vi.fn(async () => ({
        channel: candidates[0],
        checked: 3,
        observations: candidates.map((candidate, index) => ({
          live: true,
          categoryMatches: true,
          campaignMatches: index === 0 ? true : index === 1 ? false : undefined,
          candidate,
        })),
      })),
    };

    const result = await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      () => 42,
    );

    expect(
      result.campaigns[0]?.candidates.map(({ candidate, eligible }) => [
        candidate.username,
        eligible,
      ]),
    ).toEqual([
      ["eligible", true],
      ["rejected", false],
      ["unknown", "unknown"],
    ]);
  });
});

function preferenceCampaign(platform: Platform, id: string, categoryId: string): DropCampaign {
  return {
    id,
    platform,
    name: id,
    categoryId,
    gameName: id,
    slug: id,
    status: "active",
    rewards: [
      { id: "reward", name: "Reward", status: "locked", requiredMinutes: 60, watchedMinutes: 0 },
    ],
  };
}

describe("Twitch directory concurrency", () => {
  it("stops a multi-category search on a directory rate limit", async () => {
    const fetcher = jsonFetcher(() => ({
      __twitchGqlError: "Too many requests",
      __twitchGqlFailureKind: "network",
      __twitchGqlStatus: 429,
    }));
    const discoveryState = new TwitchDiscoveryState();
    discoveryState.rewardCampaigns.rememberSlug("13", "one");
    const adapter = twitchAdapter(fetcher, undefined, { discoveryState });
    await expect(
      adapter.listCandidateChannels({
        ...preferenceCampaign("twitch", "multi", "13"),
        categories: [
          { id: "13", name: "One" },
          { id: "14", name: "Two" },
        ],
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
  });

  it("ends at the campaign its choice asked for, also when that one has no channel", async () => {
    const adapter = twitchAdapter(jsonFetcher(() => ({ data: {} })));
    const campaigns = ["first", "second", "third"].map((id) =>
      preferenceCampaign("twitch", id, "13"),
    );
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
    vi.spyOn(adapter, "listCandidateChannels").mockImplementation(async ({ id }) => {
      if (id === "third") throw new Error("no answer for third");
      return id === "first"
        ? [{ platform: "twitch", username: "live", url: "https://www.twitch.tv/live" }]
        : [];
    });
    vi.spyOn(adapter, "selectCandidateChannel").mockImplementation(async (channels) => ({
      channel: channels[0],
      checked: channels.length,
    }));
    // As with a hold on the first: the second would come before it.
    const choose = vi.fn(async ({ campaigns: read }: DiscoverySnapshot) => ({
      decision: {
        platform: "twitch" as const,
        action: "watch" as const,
        reason: "",
        reasonCode: "eligible_campaign" as const,
      },
      ...(read[1].skipped ? { needs: "second" } : {}),
    }));
    const settings = mergeSettings(undefined);
    settings.platform.twitch.campaignPins = ["first", "second", "third"];
    const { campaigns: read } = await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      Date.now,
      false,
      [],
      undefined,
      settings,
      undefined,
      choose,
    );
    expect(choose).toHaveBeenCalledTimes(2);
    expect(read.map(({ skipped }) => skipped)).toEqual([undefined, undefined, true]);
  });

  it("looks up the top campaign alone, and the rest only without a choice", async () => {
    const adapter = twitchAdapter(jsonFetcher(() => ({ data: {} })));
    const campaigns = ["first", "second", "third", "fourth"].map((id) =>
      preferenceCampaign("twitch", id, "13"),
    );
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
    const list = vi
      .spyOn(adapter, "listCandidateChannels")
      .mockImplementation(async () => [
        { platform: "twitch", username: "live", url: "https://www.twitch.tv/live" },
      ]);
    vi.spyOn(adapter, "selectCandidateChannel").mockImplementation(async (channels) => ({
      channel: channels[0],
      checked: channels.length,
    }));
    const settings = mergeSettings(undefined);
    settings.platform.twitch.campaignPins = ["fourth"];
    const collect = (action: "watch" | "idle") => {
      const choose = vi.fn(async (read: DiscoverySnapshot) => {
        expect(read.complete).toBe(false);
        expect(read.campaigns.map((entry) => entry.campaign)).toEqual(campaigns);
        if (choose.mock.calls.length === 1) {
          expect(list.mock.calls.map(([{ id }]) => id)).toEqual(["fourth"]);
          expect(read.campaigns.map(({ skipped }) => skipped)).toEqual([
            true,
            true,
            true,
            undefined,
          ]);
        }
        return {
          decision: {
            platform: "twitch" as const,
            action,
            reason: "",
            reasonCode: "eligible_campaign" as const,
          },
        };
      });
      return collectDiscoverySnapshot(
        adapter,
        undefined,
        new AbortController().signal,
        Date.now,
        false,
        [],
        undefined,
        settings,
        undefined,
        choose,
      );
    };
    const stopped = await collect("watch");
    expect(list).toHaveBeenCalledOnce();
    expect(stopped.campaigns.map((entry) => entry.campaign)).toEqual(campaigns);
    expect(stopped.metrics).toMatchObject({ skipped: 3, withoutChannel: [] });

    list.mockClear();
    const read = await collect("idle");
    expect(list).toHaveBeenCalledTimes(4);
    expect(read.campaigns.map((entry) => entry.campaign)).toEqual(campaigns);
    expect(read.campaigns.some(({ skipped }) => skipped)).toBe(false);
    expect(read.metrics.skipped).toBeUndefined();
  });

  function fixture() {
    const adapter = twitchAdapter(jsonFetcher(() => ({ data: {} })));
    const campaigns = Array.from({ length: 7 }, (_, i) =>
      preferenceCampaign("twitch", String(i), "13"),
    );
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
    const pending = campaigns.map(() => deferred<ChannelCandidate[]>());
    const list = vi
      .spyOn(adapter, "listCandidateChannels")
      .mockImplementation(({ id }) => pending[Number(id)].promise);
    const abort = new AbortController();
    const run = collectDiscoverySnapshot(adapter, undefined, abort.signal, Date.now, false);
    return { run, pending, list, abort };
  }

  it("bounds directory reads, preserving campaign order after out-of-order replies", async () => {
    const { run, pending, list } = fixture();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    pending[2].resolve([]);
    pending[1].resolve([]);
    await Promise.resolve();
    expect(list).toHaveBeenCalledTimes(3);
    for (const item of pending) item.resolve([]);
    expect((await run).campaigns.map(({ campaign }) => campaign.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
  });

  it.each(["rate limit", "abort"])("drains the current group and stops on %s", async (cause) => {
    const { run, pending, list, abort } = fixture();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    let settled = false;
    const outcome = run
      .catch((error) => error)
      .finally(() => {
        settled = true;
      });
    if (cause === "abort") abort.abort();
    else pending[0].reject(new SafeFetchError({ kind: "http_error", status: 429 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    for (const item of pending) item.resolve([]);
    expect(await outcome).toBeInstanceOf(Error);
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe("adapterFromDiscoverySnapshot", () => {
  it("does not perform inline provider discovery when no snapshot exists", async () => {
    const candidate = {
      platform: "kick" as const,
      username: "streamer",
      displayName: "Streamer",
      url: "https://kick.com/streamer",
    };
    const campaign = {
      id: "campaign",
      platform: "kick" as const,
      name: "Campaign",
      status: "active" as const,
      startsAt: new Date(0).toISOString(),
      endsAt: new Date(1_000).toISOString(),
      rewards: [],
    };
    const checkChannel = vi.fn();
    const listCandidateChannels = vi.fn();
    const adapter = adapterFromDiscoverySnapshot(
      {
        platform: "kick",
        checkChannel,
        listCandidateChannels,
      } as never,
      undefined,
    );

    expect(await adapter.listCandidateChannels(campaign)).toEqual([]);
    expect(await adapter.checkChannel(candidate, { campaign })).toMatchObject({
      live: false,
      categoryMatches: false,
    });
    expect(listCandidateChannels).not.toHaveBeenCalled();
    expect(checkChannel).not.toHaveBeenCalled();
  });
});
