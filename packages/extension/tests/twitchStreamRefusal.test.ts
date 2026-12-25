import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adapterFromDiscoverySnapshot,
  collectDiscoverySnapshot,
  DiscoverySnapshotLane,
} from "@lurkloot/core/discoverySnapshot";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import {
  selectWatchTargetFromSnapshot,
  type SnapshotSelectionResult,
} from "@lurkloot/core/scheduler";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { TwitchDiscoveryState, type TwitchAdapterOptions } from "@lurkloot/core/twitch";
import type { EngineEvent } from "@lurkloot/shared/events";
import type { ChannelCandidate, DropCampaign, SchedulerState } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { runSchedulerTick } from "./helpers/schedulerTick";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// What Twitch does with a StreamInfo batch. `undefined` answers it.
type BatchFailure = (logins: string[], query: string) => unknown;
type Operation = { operationName: string; query?: string; variables: Record<string, string> };

const REFUSED = () => {
  throw new SafeFetchError({ kind: "http_error", status: 429 });
};
const refusedEntry = { errors: [{ message: "service error" }] };

function fakeTwitch() {
  const live = new Set<string>();
  const fake = {
    live,
    batches: [] as string[][],
    singles: [] as string[],
    pages: [] as string[],
    failBatch: undefined as BatchFailure | undefined,
    refuseSingles: false,
    refusePages: false,
    events: [] as EngineEvent[],
    state: new TwitchDiscoveryState(),
    requests: () => fake.batches.length + fake.singles.length + fake.pages.length,
    forget: () => {
      fake.batches.length = 0;
      fake.singles.length = 0;
      fake.pages.length = 0;
    },
    // Like the extension and the CLI: one adapter a tick, one state for all.
    adapter: (options: Partial<TwitchAdapterOptions> = {}) =>
      twitchAdapter(
        jsonFetcher(respond),
        undefined,
        { strictCampaignAvailability: false, discoveryState: fake.state, ...options },
        (event) => fake.events.push(event),
      ),
  };
  const user = (login: string) => ({
    data: {
      user: {
        id: `${login}-id`,
        stream: live.has(login) ? { id: `${login}-stream`, game: { id: "13" } } : null,
      },
    },
  });
  function respond(url: string, init?: RequestInit): unknown {
    if (!url.includes("gql.twitch.tv")) {
      const login = url.split("/").pop()!;
      fake.pages.push(login);
      if (fake.refusePages) return REFUSED();
      return { html: live.has(login) ? '{"isLiveBroadcast":true,"game":{"id":"13"}}' : "" };
    }
    const body = JSON.parse(String(init?.body)) as Operation | Operation[];
    if (Array.isArray(body)) {
      const logins = body.map(({ variables }) => variables.channel);
      expect(body.every(({ operationName }) => operationName === "StreamInfo")).toBe(true);
      fake.batches.push(logins);
      return fake.failBatch?.(logins, body[0]!.query ?? "") ?? logins.map(user);
    }
    if (body.operationName === "FollowedLiveChannels")
      return { data: { currentUser: { followedLiveUsers: { edges: [] } } } };
    expect(body.operationName).toBe("StreamInfo");
    fake.singles.push(body.variables.channel);
    if (fake.refuseSingles) return REFUSED();
    return user(body.variables.channel);
  }
  return fake;
}

const logins = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const candidates = (names: string[]): ChannelCandidate[] =>
  names.map((username) => ({
    platform: "twitch",
    username,
    url: `https://www.twitch.tv/${username}`,
    isAclMatch: true,
  }));
const campaign = (id: string, allowedChannels: string[]): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  categoryId: "13",
  gameName: id,
  slug: id,
  status: "active",
  allowedChannels,
  rewards: [
    { id: `${id}-1`, name: id, status: "locked", requiredMinutes: 9000, watchedMinutes: 0 },
  ],
});

afterEach(() => vi.useRealTimers());

describe("a StreamInfo batch Twitch refuses", () => {
  it("costs one request when it is rate limited, and stops the refresh's other batches", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    const adapter = twitch.adapter();

    const twenty = await adapter.selectCandidateChannel(
      candidates(logins("a", 20)),
      campaign("a", []),
    );
    expect(twitch.requests()).toBe(1);
    expect(twenty).toMatchObject({ checked: 20, observations: [], unread: 20 });

    // A later campaign of the same refresh, and the optional known channels.
    await adapter.selectCandidateChannel(candidates(logins("b", 100)), campaign("b", []));
    const known = await adapter.prepareKnownChannelChecks(candidates(logins("c", 40)));
    expect(known.streams).toMatchObject({ checked: 0, observations: [] });
    expect(twitch.requests()).toBe(1);
    expect(
      twitch.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("not answering"),
      ),
    ).toHaveLength(1);

    // The next refresh asks again, even on the same adapter.
    twitch.failBatch = undefined;
    twitch.live.add("b-3");
    await adapter.refreshCampaigns().catch(() => undefined);
    twitch.forget();
    const after = await adapter.selectCandidateChannel(
      candidates(logins("b", 20)),
      campaign("b", []),
    );
    expect(after.channel?.username).toBe("b-3");
    expect(after.unread).toBeUndefined();
    expect(twitch.requests()).toBe(1);
  });

  it("sends at most the batches already in flight once a rate limit arrives", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    await twitch.adapter().selectCandidateChannel(candidates(logins("a", 200)), campaign("a", []));
    expect(twitch.batches.length).toBeLessThanOrEqual(2);
    expect(twitch.requests()).toBe(twitch.batches.length);
  });

  it.each<[string, () => unknown]>([
    ["a thrown 503", () => Promise.reject(new SafeFetchError({ kind: "http_error", status: 503 }))],
    ["a returned 503", () => ({ __twitchGqlError: "HTTP 503", __twitchGqlStatus: 503 })],
    ["a lost connection", () => Promise.reject(new TypeError("terminated"))],
    ["an answer that is no batch", () => ({ error: "Service Unavailable" })],
  ])("repeats the batch once after %s", async (_name, failure) => {
    const twitch = fakeTwitch();
    twitch.live.add("a-7");
    let failures = 1;
    twitch.failBatch = () => (failures-- > 0 ? failure() : undefined);
    const once = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
    expect(once.channel?.username).toBe("a-7");
    expect(once.metrics?.batchRequests).toBe(2);
    expect(twitch.requests()).toBe(2);

    // Down for good: the batches in flight and their repeats, nothing else.
    twitch.forget();
    twitch.failBatch = failure;
    const down = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("b", 200)), campaign("b", []));
    expect(down.unread).toBe(200);
    expect(twitch.batches.length).toBeLessThanOrEqual(6);
    expect(twitch.requests()).toBe(twitch.batches.length);
  });

  it("does not let one lost batch stop the others", async () => {
    const twitch = fakeTwitch();
    twitch.live.add("a-45");
    twitch.failBatch = (names) => {
      if (names.includes("a-0")) throw new TypeError("terminated");
    };
    const result = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("a", 60)), campaign("a", []));
    expect(result.channel?.username).toBe("a-45");
    expect(result.unread).toBe(20);
    expect(twitch.requests()).toBe(4);
  });

  it("still confirms a channel the watch depends on, and keeps the last answer of the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    for (const login of ["a-1", "a-2"]) twitch.live.add(login);
    const list = candidates(logins("a", 20));
    await twitch.adapter().selectCandidateChannel(list, campaign("a", []));

    // Long after any held answer ran out, and with the watched stream over.
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    twitch.live.delete("a-1");
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.forget();
    const refused = await twitch
      .adapter()
      .selectCandidateChannel([...list, ...candidates(["never-read"])], campaign("a", []), {
        required: ["a-1"],
      });

    expect(twitch.singles).toEqual(["a-1"]);
    expect(twitch.pages).toEqual(["a-1"]);
    expect(refused.unread).toBe(20);
    const observed = new Map(
      refused.observations?.map((check) => [check.candidate.username, check.live]),
    );
    expect(observed.get("a-1")).toBe(false);
    expect(observed.get("a-2")).toBe(true);
    expect(observed.get("a-3")).toBe(false);
    expect(observed.has("never-read")).toBe(false);
    expect(refused.channel?.username).toBe("a-2");
  });

  it("keeps the last answer of the watched channel when its page fails too", async () => {
    const twitch = fakeTwitch();
    for (const login of ["a-1", "a-2"]) twitch.live.add(login);
    const list = candidates(logins("a", 20));
    vi.useFakeTimers({ toFake: ["Date"] });
    await twitch.adapter().selectCandidateChannel(list, campaign("a", []));
    vi.setSystemTime(Date.now() + 3_600_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.refusePages = true;
    twitch.forget();
    const refused = await twitch
      .adapter()
      .selectCandidateChannel(list, campaign("a", []), { required: ["a-1"] });
    expect(twitch.requests()).toBe(3);
    expect(refused.unread).toBe(20);
    expect(refused.channel).toMatchObject({ username: "a-1", broadcastId: "a-1-stream" });
  });
});

describe("a StreamInfo batch Twitch answers in part", () => {
  it("checks only the channel whose entry failed", async () => {
    const twitch = fakeTwitch();
    twitch.live.add("a-5");
    twitch.failBatch = (names) =>
      names.map((login) =>
        login === "a-5" ? refusedEntry : { data: { user: { id: `${login}-id`, stream: null } } },
      );
    const result = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
    expect(twitch.batches).toHaveLength(1);
    expect(twitch.singles).toEqual(["a-5"]);
    expect(twitch.pages).toEqual([]);
    expect(result.channel?.username).toBe("a-5");
    expect(result.unread).toBeUndefined();
  });

  it("bounds the single checks of a refresh, whatever the number of campaigns", async () => {
    const twitch = fakeTwitch();
    // One entry in ten answers, so the request itself worked.
    twitch.failBatch = (names) =>
      names.map((login, index) =>
        index % 10 ? refusedEntry : { data: { user: { id: `${login}-id`, stream: null } } },
      );
    const adapter = twitch.adapter();
    let unread = 0;
    for (const id of ["a", "b", "c"]) {
      const result = await adapter.selectCandidateChannel(
        candidates(logins(id, 20)),
        campaign(id, []),
      );
      unread += result.unread ?? 0;
    }
    expect(twitch.batches).toHaveLength(3);
    expect(twitch.singles).toHaveLength(20);
    expect(unread).toBe(3 * 18 - 20);
  });

  it("asks once more without the language when that field fails every entry", async () => {
    const twitch = fakeTwitch();
    twitch.live.add("a-9");
    twitch.failBatch = (names, query) =>
      query.includes("broadcastSettings") ? names.map(() => refusedEntry) : undefined;
    const result = await twitch
      .adapter({ readStreamLanguages: true })
      .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
    expect(result.channel?.username).toBe("a-9");
    expect(twitch.requests()).toBe(2);
  });

  it("takes a login that does not exist as an answer, not a failure", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = (names) => names.map(() => ({ data: { user: null } }));
    const result = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("gone", 40)), campaign("a", []));
    expect(twitch.batches).toHaveLength(2);
    expect(twitch.singles).toHaveLength(40);
    expect(result.unread).toBeUndefined();
  });
});

describe("a refresh while Twitch refuses stream batches", () => {
  const signal = () => new AbortController().signal;
  const watching = (campaignId?: string) =>
    ({
      platform: "twitch",
      status: "watching",
      offlineChecks: 0,
      channel: { ...candidates(["w-4"])[0]!, isAclMatch: undefined },
      ...(campaignId ? { campaignId } : {}),
    }) as const;
  const refresh = (
    twitch: ReturnType<typeof fakeTwitch>,
    session: Parameters<typeof collectDiscoverySnapshot>[1],
  ) => {
    const adapter = twitch.adapter();
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([
      campaign("own", ["w-4", "own-1"]),
      campaign("other", ["w-4", "other-1"]),
    ]);
    return collectDiscoverySnapshot(
      adapter,
      session,
      signal(),
      Date.now,
      false,
      candidates(logins("w", 6)).map(({ isAclMatch: _, ...candidate }) => candidate),
    );
  };

  it.each<[string, Parameters<typeof collectDiscoverySnapshot>[1], string[]]>([
    ["a campaign's watch: its channel, once", watching("own"), ["w-4"]],
    ["an idle watch: its channel", watching(), ["w-4"]],
    ["no watch: the first Watchlist channels", undefined, ["w-0", "w-1", "w-2"]],
  ])("reads for %s", async (_name, session, singles) => {
    const twitch = fakeTwitch();
    twitch.live.add("w-4");
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    const result = await refresh(twitch, session);
    expect(result.complete).toBe(true);
    expect(twitch.batches).toHaveLength(1);
    expect(twitch.singles).toEqual(singles);
    expect(twitch.pages).toEqual(singles);
    expect(result.campaigns.map(({ unread }) => unread)).toEqual([true, true]);
  });

  it("tells a channel switch that alternatives were not checked", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    const result = await refresh(twitch, {
      ...watching("own"),
      channelSwitch: { id: "ask", from: "w-4", campaignId: "own", askedAt: Date.now() },
    } as never);
    expect(result.metrics.uncheckedAlternatives).toBe(1);
  });
});

describe("hours of ticks with every StreamInfo batch refused", () => {
  it.each([
    ["channel pages answer", false],
    ["channel pages fail too", true],
  ])(
    "keeps the watch, stays quiet and recovers on the first tick after: %s",
    async (_name, refusePages) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const started = new Date("2026-01-01T12:00:00Z").getTime();
      const [from, to, end] = [15, 15 + 180, 15 + 180 + 5];
      const twitch = fakeTwitch();
      twitch.live.add("own-3");
      twitch.live.add("own-7");
      const settings = mergeSettings(undefined);
      settings.platform.twitch.enabled = true;
      settings.tablessMode = false;
      settings.platform.twitch.campaignPins = ["top"];
      const health = { status: "healthy", checkedAt: new Date(started).toISOString() } as const;
      let state: SchedulerState = {
        authHealth: { twitch: health, kick: health },
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      };
      const tabRegistry = createTabRegistry();
      const stop = vi.fn();
      let minutes = 0;
      let backoff: SnapshotSelectionResult["backoff"];
      const watched: Array<string | undefined> = [];
      let adapter = twitch.adapter();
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
      let mostInATick = 0;

      for (let minute = 0; minute < end; minute += 1) {
        vi.setSystemTime(started + minute * 60_000);
        if (minute === from) {
          twitch.failBatch = REFUSED;
          twitch.refuseSingles = true;
          twitch.refusePages = refusePages;
          twitch.forget();
        }
        // A better campaign's channel goes live in the last minutes of it.
        if (minute === to - 3) twitch.live.add("top-30");
        if (minute === to) {
          // The two batches in flight when the refusal arrives, then the watched
          // channel's own check and its page.
          expect(twitch.requests()).toBeLessThanOrEqual((to - from) * 4);
          expect(twitch.pages).toHaveLength(to - from);
          twitch.failBatch = undefined;
          twitch.refuseSingles = false;
          twitch.refusePages = false;
        }
        const session = state.sessions.twitch;
        if (session.channel) {
          minutes += 1;
          session.playback = {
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
        adapter = twitch.adapter();
        const own = campaign("own", logins("own", 40));
        vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([
          campaign("top", logins("top", 40)),
          { ...own, rewards: [{ ...own.rewards[0]!, watchedMinutes: minutes }] },
        ]);
        const before = twitch.requests();
        await lane.requestAndWait();
        if (minute >= from && minute < to)
          mostInATick = Math.max(mostInATick, twitch.requests() - before);
        // A refresh that failed would count as a failing tick, and three quarters
        // of an hour of those tells the user that Twitch is not working.
        expect(lane.current().lastAttempt).toMatchObject({ complete: true });
        expect(lane.current().lastAttempt?.error).toBeUndefined();
        const snapshot = lane.current().snapshot!;
        const selection = await selectWatchTargetFromSnapshot({
          snapshot,
          previous: state.sessions.twitch,
          previousCampaigns: state.campaigns.twitch,
          settings,
          previousBackoff:
            backoff && Date.parse(backoff.retryAt) > Date.now() ? backoff : undefined,
        });
        backoff = selection.backoff;
        const host = Object.assign(
          adapterFromDiscoverySnapshot(adapter, snapshot, state.sessions.twitch),
          {
            prepareWatchTab: async (channel: ChannelCandidate) => ({
              tabId: 1,
              managedByExtension: true,
              managedTab: {
                platform: channel.platform,
                tabId: 1,
                channelUrl: channel.url,
                ownedByExtension: true as const,
              },
            }),
            stopWatchTab: stop,
          },
        );
        state = (
          await runSchedulerTick(
            state,
            settings,
            { twitch: host, kick: kickAdapter(jsonFetcher(() => null)) },
            {
              platforms: ["twitch"],
              tabRegistry,
              selections: { twitch: selection },
              discovery: {
                twitch: {
                  campaigns: snapshot.campaigns.map((entry) => entry.campaign),
                  complete: true,
                },
              },
            },
          )
        ).state;
        watched.push(state.sessions.twitch.channel?.username);
      }

      expect(mostInATick).toBe(4);
      expect(new Set(watched.slice(0, to))).toEqual(new Set(["own-3"]));
      expect(watched[to]).toBe("top-30");
      expect(state.criticalHealth?.twitch?.status ?? "ok").toBe("ok");
    },
  );
});
