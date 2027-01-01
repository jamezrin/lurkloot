import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adapterFromDiscoverySnapshot,
  collectDiscoverySnapshot,
  type DiscoverySnapshot,
  DiscoverySnapshotLane,
} from "@lurkloot/core/discoverySnapshot";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import type { CandidateSelectionOptions } from "@lurkloot/core/adapter";
import {
  selectWatchTargetFromSnapshot,
  type SnapshotSelectionResult,
} from "@lurkloot/core/scheduler";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { TwitchDiscoveryState, type TwitchAdapterOptions } from "@lurkloot/core/twitch";
import type { TwitchHeartbeatContext } from "@lurkloot/core/twitch/heartbeat";
import type { EngineEvent } from "@lurkloot/shared/events";
import type { ChannelCandidate, DropCampaign, SchedulerState } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { runSchedulerTick } from "./helpers/schedulerTick";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// What Twitch does with a StreamInfo batch. `undefined` answers it.
type BatchFailure = (logins: string[], query: string) => unknown;
type Operation = { operationName: string; query?: string; variables: Record<string, string> };
type StreamAnswer = { data: { user: unknown } };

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
    answerSingle: undefined as (() => unknown) | undefined,
    // Runs once, while the next single check or page is on its way.
    meanwhile: undefined as (() => void) | undefined,
    // The campaigns a channel offers, for strict availability.
    offers: (_login: string): string[] => [],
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
  const offered = ({ variables: { channelID } }: Operation) => ({
    data: {
      channel: {
        id: channelID,
        viewerDropCampaigns: fake.offers(channelID!.replace("-id", "")).map((id) => ({ id })),
      },
    },
  });
  const passes = () => {
    const { meanwhile } = fake;
    fake.meanwhile = undefined;
    meanwhile?.();
  };
  function respond(url: string, init?: RequestInit): unknown {
    if (!url.includes("gql.twitch.tv")) {
      const login = url.split("/").pop()!;
      fake.pages.push(login);
      passes();
      if (fake.refusePages) return REFUSED();
      return { html: live.has(login) ? '{"isLiveBroadcast":true,"game":{"id":"13"}}' : "" };
    }
    const body = JSON.parse(String(init?.body)) as Operation | Operation[];
    const available = "DropsHighlightService_AvailableDrops";
    if (Array.isArray(body) && body[0]?.operationName === available) return body.map(offered);
    if (Array.isArray(body)) {
      const logins = body.map(({ variables }) => variables.channel);
      expect(body.every(({ operationName }) => operationName === "StreamInfo")).toBe(true);
      fake.batches.push(logins);
      return fake.failBatch?.(logins, body[0]!.query ?? "") ?? logins.map(user);
    }
    if (body.operationName === "FollowedLiveChannels")
      return { data: { currentUser: { followedLiveUsers: { edges: [] } } } };
    if (body.operationName === available) return offered(body);
    expect(body.operationName).toBe("StreamInfo");
    fake.singles.push(body.variables.channel!);
    const answer = user(body.variables.channel!);
    passes();
    if (fake.refuseSingles) return REFUSED();
    return fake.answerSingle ? fake.answerSingle() : answer;
  }
  return fake;
}

const offline = (login: string): StreamAnswer => ({
  data: { user: { id: `${login}-id`, stream: null } },
});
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
  it("costs a fixed few requests when it is rate limited, and stops the refresh's other batches", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    const adapter = twitch.adapter();

    const twenty = await adapter.selectCandidateChannel(
      candidates(logins("a", 20)),
      campaign("a", []),
    );
    // Four channels asked about alone, and only the first by the refused query.
    expect([twitch.batches.length, twitch.singles, twitch.pages]).toEqual([
      1,
      ["a-0"],
      ["a-0", "a-1", "a-2", "a-3"],
    ]);
    expect(twenty).toMatchObject({ checked: 20, unread: 16 });

    // Later campaigns of the same refresh, and the optional known channels.
    for (const id of ["b", "c", "d", "e"])
      await adapter.selectCandidateChannel(candidates(logins(id, 100)), campaign(id, []));
    const known = await adapter.prepareKnownChannelChecks(candidates(logins("k", 40)));
    expect(known.streams).toMatchObject({ checked: 0, observations: [] });
    expect(twitch.batches).toHaveLength(1);
    expect(twitch.singles).toHaveLength(1);
    expect(twitch.pages).toHaveLength(10);
    // The Watchlist comes last and has its own share.
    await adapter.selectCandidateChannel(candidates(logins("w", 30)));
    expect(twitch.pages.slice(10)).toEqual(["w-0", "w-1", "w-2", "w-3"]);
    expect(twitch.requests()).toBe(16);
    expect(
      twitch.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("not answering"),
      ),
    ).toHaveLength(1);

    // The next refresh asks again, even on the same adapter.
    twitch.failBatch = undefined;
    twitch.refuseSingles = false;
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
  });

  it("does not repeat a batch that fails after a rate limit has stopped the others", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = (names) =>
      names.includes("a-0")
        ? new Promise((_, reject) => setTimeout(() => reject(new TypeError("terminated")), 20))
        : REFUSED();
    await twitch.adapter().selectCandidateChannel(candidates(logins("a", 200)), campaign("a", []));
    expect(twitch.batches.map(([first]) => first)).toEqual(["a-0", "a-20"]);
  });

  it("asks about no more channels alone once the channel pages fail too", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.refusePages = true;
    const adapter = twitch.adapter();
    for (const id of ["a", "b", "c"])
      await adapter.selectCandidateChannel(candidates(logins(id, 20)), campaign(id, []));
    expect(twitch.requests()).toBe(3);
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
    expect(twitch.requests()).toBe(2);

    // Down for good: the batches in flight and their repeats, nothing else.
    twitch.forget();
    twitch.failBatch = failure;
    const down = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("b", 200)), campaign("b", []));
    expect(down.unread).toBe(196);
    expect(twitch.batches.length).toBeLessThanOrEqual(6);
    expect(twitch.requests()).toBe(twitch.batches.length + 4);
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
    expect(result.unread).toBe(16);
    expect(twitch.requests()).toBe(4 + 4);
  });

  // A campaign's first 20 channels read, then Twitch refusing `minutes` later.
  const refusedAfter = async (minutes: number, live: string[]) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    for (const login of live) twitch.live.add(login);
    const list = candidates(logins("a", 20));
    await twitch.adapter().selectCandidateChannel(list, campaign("a", []));
    vi.setSystemTime(Date.now() + minutes * 60_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.forget();
    const select = async (options?: CandidateSelectionOptions, channels = list) => {
      const result = await twitch
        .adapter()
        .selectCandidateChannel(channels, campaign("a", []), options);
      const seen = new Map(result.observations?.map((c) => [c.candidate.username, c.live]));
      return { ...result, seen };
    };
    return { twitch, select };
  };

  it("asks first about a channel last seen live, and keeps the last answers for ten minutes", async () => {
    const { twitch, select } = await refusedAfter(9, ["a-7", "a-9"]);
    // The first of them ended meanwhile: its page says so, and the next is asked.
    twitch.live.delete("a-7");
    const recent = await select(undefined, [
      ...candidates(["new"]),
      ...candidates(logins("a", 20)),
    ]);
    expect(twitch.pages).toEqual(["a-7", "a-9"]);
    expect(recent.channel).toMatchObject({ username: "a-9", broadcastId: "a-9-stream" });
    expect(recent.unread).toBe(19);
    expect(recent.seen.get("a-7")).toBe(false);
    expect(recent.seen.get("a-3")).toBe(false);
    expect(recent.seen.has("new")).toBe(false);
    twitch.forget();
    vi.setSystemTime(Date.now() + 60_000);
    const old = await select();
    // Its page answered a minute ago. The others have no answer that still stands.
    expect(twitch.pages).toEqual(["a-9"]);
    expect([...old.seen]).toEqual([
      ["a-7", false],
      ["a-9", true],
    ]);
  });

  it("goes through a campaign's channels a few a refresh until one is live", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.live.add("a-9");
    const picks: Array<string | undefined> = [];
    for (let minute = 0; minute < 5; minute += 1) {
      const result = await twitch
        .adapter()
        .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
      picks.push(result.channel?.username);
      vi.setSystemTime(Date.now() + 60_000);
    }
    expect(picks).toEqual([undefined, undefined, "a-9", "a-9", "a-9"]);
    // Ten to find it, then one a refresh to confirm it.
    expect(twitch.singles).toEqual([...logins("a", 10), "a-9", "a-9"]);
  });

  it.each([
    ["stands while its minutes rise", true, true, 60],
    ["counts as offline once they stop", false, false, 1],
  ])(
    "the watched channel's last answer %s, with its page failing too",
    async (_name, earning, live, minutes) => {
      const { twitch, select } = await refusedAfter(minutes, ["a-1"]);
      twitch.refusePages = true;
      const result = await select({ watched: { username: "a-1", earning } });
      expect(twitch.requests()).toBe(3);
      expect(result.seen.get("a-1")).toBe(live);
      if (live) expect(result.channel).toMatchObject({ broadcastId: "a-1-stream" });
    },
  );

  it("looks for another channel when the watched one does not earn", async () => {
    const { twitch, select } = await refusedAfter(1, ["a-1", "a-5"]);
    await select({ watched: { username: "a-1", earning: true } });
    expect(twitch.pages).toEqual(["a-1"]);
    twitch.forget();
    vi.setSystemTime(Date.now() + 60_000);
    await select({ watched: { username: "a-1", earning: false } });
    expect(twitch.pages).toEqual(["a-1", "a-5"]);
  });

  it("looks for another channel when the watched one is set aside, and still keeps it", async () => {
    const { twitch, select } = await refusedAfter(1, ["a-1", "a-5"]);
    const options = {
      watched: { username: "a-1", earning: true },
      setAside: new Set(["a-1"]),
    };
    await select(options);
    expect(twitch.pages).toEqual(["a-1", "a-5"]);
    // Set aside is not offline: with nothing answered, it is still taken as live.
    twitch.refusePages = true;
    vi.setSystemTime(Date.now() + 60_000);
    expect((await select(options)).seen.get("a-1")).toBe(true);
  });

  it("asks about a channel on hold last, and goes on past it", async () => {
    const { twitch, select } = await refusedAfter(1, ["a-1"]);
    twitch.live.add("new-2");
    const channels = [...candidates(["a-1"]), ...candidates(logins("new", 3))];
    const { seen } = await select({ setAside: new Set(["a-1"]) }, channels);
    expect(twitch.pages).toEqual(["new-0", "new-1", "new-2"]);
    // It is still there to fall back on.
    expect(seen.get("a-1")).toBe(true);
    twitch.forget();
    twitch.live.delete("new-2");
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await select({ setAside: new Set(["a-1"]) }, channels.slice(0, 3));
    expect(twitch.pages).toEqual(["new-0", "new-1", "a-1"]);
  });
});

describe("a campaign whose channels are checked for it, while Twitch refuses batches", () => {
  const strict = (live: string[]) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    for (const login of live) twitch.live.add(login);
    const select = async (options?: CandidateSelectionOptions) => {
      const { channel } = await twitch
        .adapter({ strictCampaignAvailability: true })
        .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []), options);
      vi.setSystemTime(Date.now() + 60_000);
      return channel?.username;
    };
    return { twitch, select };
  };

  it("goes on past a live channel that does not offer it", async () => {
    const { twitch, select } = strict(["a-0", "a-2", "a-3"]);
    twitch.failBatch = REFUSED;
    twitch.offers = (login) => (login === "a-2" ? ["a"] : []);
    expect(await select()).toBe("a-2");
    expect(twitch.singles).toEqual(["a-0", "a-1", "a-2"]);
  });

  it("goes on in the next refreshes when all it asked about do not offer it", async () => {
    const { twitch, select } = strict([...logins("a", 5), "a-9"]);
    twitch.failBatch = REFUSED;
    twitch.offers = (login) => (login === "a-9" ? ["a"] : []);
    expect([await select(), await select(), await select()]).toEqual([undefined, undefined, "a-9"]);
    expect(twitch.singles).toEqual(logins("a", 10));
  });

  it("goes on when only the pages answer, and the check comes after them", async () => {
    const { twitch, select } = strict(["a-0", "a-2"]);
    await select();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.offers = (login) => (login === "a-2" ? ["a"] : []);
    twitch.forget();
    expect(await select()).toBe("a-2");
    expect(twitch.pages).toEqual(logins("a", 4));
  });

  // A flat reading or two still count as earning, which says nothing about the campaign.
  it.each([
    ["the single checks answer", false],
    ["only the pages answer", true],
  ])("goes on past a watched channel that does not offer it when %s", async (_name, pagesOnly) => {
    const { twitch, select } = strict(["a-0", "a-2"]);
    await select();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = pagesOnly;
    twitch.offers = (login) => (login === "a-2" ? ["a"] : []);
    expect(await select({ watched: { username: "a-0", earning: true } })).toBe("a-2");
  });

  it("asks about no other channel while the watched one's minutes confirm it", async () => {
    const { twitch, select } = strict(["a-0", "a-2"]);
    await select();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    const { state } = twitch;
    state.rememberProgressConfirmedAvailability("a-0-id", "a", state.availabilityRequestIdentity());
    twitch.forget();
    expect(await select({ watched: { username: "a-0", earning: true } })).toBe("a-0");
    expect([twitch.singles, twitch.pages]).toEqual([["a-0"], ["a-0"]]);
  });
});

describe("a StreamInfo batch Twitch answers in part", () => {
  it("checks only the channel whose entry failed", async () => {
    const twitch = fakeTwitch();
    twitch.live.add("a-5");
    twitch.failBatch = (names) =>
      names.map((login) => (login === "a-5" ? refusedEntry : offline(login)));
    const result = await twitch
      .adapter()
      .selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
    expect(twitch.batches).toHaveLength(1);
    expect(twitch.singles).toEqual(["a-5"]);
    expect(twitch.pages).toEqual([]);
    expect(result.channel?.username).toBe("a-5");
    expect(result.unread).toBeUndefined();
  });

  // Its check and its page both fail: it is asked about once, and what it said last stands.
  it("keeps the last answer of a channel whose entry, check and page all fail", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.live.add("a-5");
    const select = () =>
      twitch.adapter().selectCandidateChannel(candidates(logins("a", 20)), campaign("a", []));
    await select();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    twitch.failBatch = (names) =>
      names.map((login) => (login === "a-5" ? refusedEntry : offline(login)));
    twitch.refuseSingles = true;
    twitch.refusePages = true;
    twitch.forget();
    const result = await select();
    expect([twitch.singles, twitch.pages]).toEqual([["a-5"], ["a-5"]]);
    expect(result.unread).toBe(1);
    expect(result.channel).toMatchObject({ username: "a-5", broadcastId: "a-5-stream" });
  });

  it("bounds the single checks of a refresh, whatever the number of campaigns", async () => {
    const twitch = fakeTwitch();
    // One entry in ten answers, so the request itself worked.
    twitch.failBatch = (names) =>
      names.map((login, index) => (index % 10 ? refusedEntry : offline(login)));
    const adapter = twitch.adapter();
    let unread = 0;
    for (const id of ["a", "b", "c", "d"]) {
      const result = await adapter.selectCandidateChannel(
        candidates(logins(id, 20)),
        campaign(id, []),
      );
      unread += result.unread ?? 0;
    }
    expect(twitch.batches).toHaveLength(4);
    expect(twitch.singles).toHaveLength(10);
    expect(unread).toBe(4 * 18 - 10);
  });

  it("takes batches in which every entry fails for refused ones", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = (names) => names.map(() => refusedEntry);
    const adapter = twitch.adapter();
    const select = (id: string, count: number) =>
      adapter.selectCandidateChannel(candidates(logins(id, count)), campaign(id, []));
    // A batch of one says nothing about the others.
    for (const id of ["one", "two", "three"]) await select(id, 1);
    expect(twitch.batches).toHaveLength(3);
    for (const id of ["a", "b", "c", "d"]) await select(id, 20);
    // Each is repeated once, and the second one left unanswered is the last.
    expect(twitch.batches).toHaveLength(3 + 2 * 2);
    expect(twitch.singles).toHaveLength(10);
  });

  it("does not count an optional read in which every entry fails", async () => {
    const twitch = fakeTwitch();
    twitch.live.add("c-0");
    const adapter = twitch.adapter();
    twitch.failBatch = (names) => names.map(() => refusedEntry);
    // The Watchlist and followed channels: two batches in a row.
    const known = await adapter.prepareKnownChannelChecks(candidates(logins("k", 40)));
    expect(known.streams.observations).toEqual([]);
    twitch.forget();
    twitch.failBatch = undefined;

    const names = logins("c", 3);
    const { channel } = await adapter.selectCandidateChannel(
      candidates(names),
      campaign("c", names),
    );

    expect(channel?.username).toBe("c-0");
    expect(twitch.batches).toEqual([names]);
    expect(twitch.events.filter(({ level }) => level === "warn")).toEqual([]);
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
    [
      "a campaign's watch that earns",
      { ...watching("own"), rewardId: "own-1", lastWatchedMinutes: -1 },
      ["w-4"],
    ],
    [
      "a campaign's watch that does not",
      { ...watching("own"), rewardId: "own-1", lastWatchedMinutes: 0 },
      ["w-4", "own-1"],
    ],
    ["an idle watch", watching(), ["w-4"]],
  ])("asks about the watched channel first: %s", async (_name, session, campaigns) => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.live.add("w-4");
    const result = await refresh(twitch, session);
    expect(result.complete).toBe(true);
    expect(twitch.batches).toHaveLength(1);
    // The other campaign shares it. The Watchlist asks for the ones before it.
    expect(twitch.singles).toEqual([...campaigns, "w-0", "w-1", "w-2", "w-3"]);
  });

  // Tabless watching needs the broadcast's id, and a channel page does not say it.
  it("uses a channel only its page calls live when no other campaign has one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const live = async (others: string[], session?: ReturnType<typeof watching>) => {
      const twitch = fakeTwitch();
      for (const login of others) twitch.live.add(login);
      await refresh(twitch, undefined);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      twitch.live.add("own-1");
      twitch.failBatch = REFUSED;
      twitch.refuseSingles = true;
      const { campaigns } = await refresh(twitch, session);
      return campaigns.map(({ campaign: { id }, candidates: found, unread }) => [
        id,
        found.filter((check) => check.live).map((check) => check.candidate.username),
        unread === true,
      ]);
    };
    expect(await live([])).toEqual([
      ["own", ["own-1"], false],
      ["other", [], false],
    ]);
    expect(await live(["other-1"])).toEqual([
      ["own", [], true],
      ["other", ["other-1"], false],
    ]);
    const watched = watching("own");
    const session = { ...watched, channel: { ...watched.channel, username: "own-1" } };
    expect((await live(["other-1"], session))[0]).toEqual(["own", ["own-1"], false]);
  });

  // A refresh ends at its choice, which goes by the campaigns read so far.
  it("does not choose such a channel before it has read on either", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.live.add("a-1").add("b-1");
    const campaigns = ["a", "b", "c"].map((id) => campaign(id, [`${id}-1`]));
    const collect = async (session?: ReturnType<typeof watching>) => {
      const adapter = twitch.adapter();
      vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
      const offered: unknown[] = [];
      await collectDiscoverySnapshot(
        adapter,
        session,
        signal(),
        Date.now,
        false,
        [],
        undefined,
        mergeSettings(undefined),
        undefined,
        (snapshot: DiscoverySnapshot) => {
          offered.push(
            snapshot.campaigns.map(({ candidates: found, unread }) => [
              found.filter((check) => check.live).map((check) => check.candidate.username),
              unread === true,
            ]),
          );
          return selectWatchTargetFromSnapshot({
            snapshot,
            previous: session ?? { platform: "twitch", status: "idle", offlineChecks: 0 },
            previousCampaigns: [],
            settings: mergeSettings(undefined),
          });
        },
      );
      return offered;
    };
    await twitch.adapter().selectCandidateChannel(candidates(["b-1"]), campaign("b", []));
    vi.setSystemTime(Date.now() + 11 * 60_000);
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    const [b, c] = [
      [["b-1"], false],
      [[], false],
    ];
    expect(await collect()).toEqual([[[[], true], b, c]]);
    const watched = watching("a");
    const session = { ...watched, channel: { ...watched.channel, username: "a-1" } };
    expect(await collect(session)).toEqual([[[["a-1"], false], b, c]]);
  });

  it("finds a live Watchlist channel wherever it is in the list", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.live.add("w-5");
    const seen: boolean[] = [];
    for (let minute = 0; minute < 2; minute += 1) {
      const { idleCandidates } = await refresh(twitch, undefined);
      seen.push(idleCandidates.some(({ live }) => live));
      vi.setSystemTime(Date.now() + 60_000);
    }
    expect(seen).toEqual([false, true]);
  });

  const leaving = {
    ...watching("own"),
    rewardId: "own-1",
    lastWatchedMinutes: -1,
    channelSwitch: { id: "ask", from: "w-4", campaignId: "own", rewardId: "own-1" },
  };

  it("looks past the channel the user asked to leave", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.live.add("w-4").add("own-1");
    const { campaigns, metrics } = await refresh(twitch, leaving);
    expect(twitch.singles.slice(0, 2)).toEqual(["w-4", "own-1"]);
    expect(
      campaigns[0]!.candidates.map(({ candidate, live }) => [candidate.username, live]),
    ).toEqual([
      ["w-4", true],
      ["own-1", true],
    ]);
    expect(metrics.uncheckedAlternatives).toBeUndefined();
  });

  it("looks past a channel on hold for the campaign", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.live.add("w-4");
    await refresh(twitch, {
      ...watching("own"),
      rewardId: "own-1",
      lastWatchedMinutes: -1,
      noProgressChannels: {
        campaignId: "own",
        rewardId: "own-1",
        channels: [
          { login: "w-4", until: new Date(Date.now() + 3_600_000).toISOString(), stalls: 1 },
        ],
      },
    });
    expect(twitch.singles.slice(0, 2)).toEqual(["w-4", "own-1"]);
  });

  // It is left out, because it may not start, so nobody can say there is no other.
  it("tells a channel switch of an alternative only its page calls live", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.live.add("w-4");
    await refresh(twitch, undefined);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    twitch.live.add("own-1");
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    const { campaigns, metrics } = await refresh(twitch, leaving);
    expect(campaigns[0]!.candidates.map(({ candidate }) => candidate.username)).toEqual(["w-4"]);
    expect(metrics.uncheckedAlternatives).toBe(1);
  });

  it("tells a channel switch that alternatives were not checked", async () => {
    const twitch = fakeTwitch();
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    twitch.refusePages = true;
    const result = await refresh(twitch, {
      ...watching("own"),
      channelSwitch: { id: "ask", from: "w-4", campaignId: "own", askedAt: Date.now() },
    } as never);
    expect(result.metrics.uncheckedAlternatives).toBe(1);
  });
});

describe("the watcher while Twitch leaves its stream check unanswered", () => {
  const listed = (login: string): ChannelCandidate => ({
    ...candidates([login])[0]!,
    isAclMatch: false,
    live: true,
    channelId: `${login}-id`,
    broadcastId: `${login}-listed`,
    categoryId: "13",
    categoryName: "Game",
  });
  const setup = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    const beats: TwitchHeartbeatContext[] = [];
    const adapter = twitch.adapter({
      heartbeatStrategy: {
        id: "hls",
        tick: async (context) => {
          beats.push(context);
          return { ok: true, live: true };
        },
      },
    });
    return { twitch, beats, adapter, watcher: adapter.createTablessWatcher!() };
  };
  const context = { userId: "viewer" };

  it("earns on a channel switched to meanwhile, and follows the answers again afterwards", async () => {
    const { twitch, beats, adapter, watcher } = setup();
    twitch.live.add("acl-1");
    await adapter.selectCandidateChannel(candidates(["acl-1", "acl-2"]), campaign("a", []));
    await watcher.start(candidates(["old"])[0]!, context);

    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    // One the directory listed, then one a stream batch had answered for.
    await adapter.selectCandidateChannel([listed("dir-1")], campaign("b", []));
    await watcher.start(listed("dir-1"), context);
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: true });
    await watcher.start(candidates(["acl-1"])[0]!, context);
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: true });
    expect(beats).toMatchObject([
      { channelId: "dir-1-id", broadcastId: "dir-1-listed", gameId: "13", gameName: "Game" },
      { channelId: "acl-1-id", broadcastId: "acl-1-stream", gameId: "13" },
    ]);

    await watcher.start(listed("dir-1"), context);
    twitch.refuseSingles = false;
    twitch.live.add("dir-1");
    await watcher.tick(context);
    expect(beats.at(-1)).toMatchObject({ broadcastId: "dir-1-stream" });
    // An answer that says offline ends it, for the refusals after it as well.
    twitch.live.delete("dir-1");
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: false, live: false });
    twitch.refuseSingles = true;
    await expect(watcher.tick(context)).rejects.toThrow("429");
    expect(beats).toHaveLength(3);
  });

  it.each<[string, () => unknown, boolean]>([
    ["HTTP 429", REFUSED, true],
    [
      "HTTP 503",
      () => {
        throw new SafeFetchError({ kind: "http_error", status: 503 });
      },
      true,
    ],
    [
      "a lost connection",
      () => {
        throw new TypeError("fetch failed");
      },
      true,
    ],
    [
      "HTTP 403",
      () => {
        throw new SafeFetchError({ kind: "http_error", status: 403 });
      },
      false,
    ],
    [
      "a sign-in rejection",
      () => {
        throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
      },
      false,
    ],
    [
      "an integrity rejection",
      () => {
        throw new Error("failed integrity check");
      },
      false,
    ],
    ["an error Twitch answered with", () => ({ errors: [{ message: "bad field" }] }), false],
  ])("after %s", async (_name, answer, goesOn) => {
    const { twitch, beats, adapter, watcher } = setup();
    await adapter.selectCandidateChannel([listed("dir-1")], campaign("b", []));
    await watcher.start(listed("dir-1"), context);
    twitch.answerSingle = answer;
    const tick = watcher.tick(context);
    if (goesOn) await expect(tick).resolves.toMatchObject({ ok: true });
    else await expect(tick).rejects.toThrow();
    expect(beats).toHaveLength(goesOn ? 1 : 0);
  });

  it("does not go on with a broadcast read over two hours ago, or one Twitch said ended", async () => {
    const { twitch, watcher, adapter } = setup();
    const start = Date.now();
    twitch.refuseSingles = true;
    await adapter.selectCandidateChannel([listed("dir-1")], campaign("b", []));
    await watcher.start(listed("dir-1"), context);
    vi.setSystemTime(start + 2 * 3_600_000 - 1);
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: true });
    vi.setSystemTime(start + 2 * 3_600_000);
    await expect(watcher.tick(context)).rejects.toThrow("429");

    // An answer that the channel is gone ends it too.
    await adapter.selectCandidateChannel([listed("dir-1")], campaign("b", []));
    twitch.refuseSingles = false;
    twitch.answerSingle = () => ({ data: { user: null } });
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: false, live: false });
    twitch.refuseSingles = true;
    await expect(watcher.tick(context)).rejects.toThrow("429");

    await adapter.selectCandidateChannel([listed("dir-1")], campaign("b", []));
    await expect(watcher.tick(context)).resolves.toMatchObject({ ok: true });
    twitch.state.recordPlaybackNotice({ type: "stream-down", channelId: "dir-1-id" } as never);
    await expect(watcher.tick(context)).rejects.toThrow("429");
  });
});

describe("the broadcast a watcher goes on with while Twitch refuses its check", () => {
  // A channel read live, and then a watcher on it.
  const setup = async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const twitch = fakeTwitch();
    twitch.live.add("a-1");
    const adapter = twitch.adapter({
      heartbeatStrategy: { id: "hls", tick: async () => ({ ok: true, live: true }) },
    });
    const list = candidates(logins("a", 3));
    await adapter.selectCandidateChannel(list, campaign("a", []));
    const watcher = adapter.createTablessWatcher!();
    await watcher.start(list[1]!, { userId: "viewer" });
    const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
    return {
      twitch,
      later,
      tick: () => watcher.tick({ userId: "viewer" }),
      select: () => {
        const watched = { username: "a-1", earning: true };
        return adapter.selectCandidateChannel(list, campaign("a", []), { watched });
      },
    };
  };
  const streamDown = (twitch: ReturnType<typeof fakeTwitch>) => () =>
    twitch.state.recordPlaybackNotice({ type: "stream-down", channelId: "a-1-id" } as never);

  it.each<[string, (twitch: ReturnType<typeof fakeTwitch>) => void]>([
    ["a check alone that says it is offline", (twitch) => twitch.live.delete("a-1")],
    [
      "a check alone that says it is gone",
      (twitch) => {
        twitch.answerSingle = () => ({ data: { user: null } });
      },
    ],
    [
      "a page that says it is offline",
      (twitch) => {
        twitch.live.delete("a-1");
        twitch.refuseSingles = true;
      },
    ],
  ])("is dropped after %s", async (_name, answer) => {
    const { twitch, later, select, tick } = await setup();
    later(1);
    twitch.failBatch = (names) =>
      names.map((login) => (login === "a-1" ? refusedEntry : offline(login)));
    answer(twitch);
    await select();
    twitch.refuseSingles = true;
    await expect(tick()).rejects.toThrow("429");
  });

  it.each([
    ["the check alone", false],
    ["the page", true],
  ])("is dropped by a stream-down push while %s is on its way", async (_name, page) => {
    const { twitch, later, select, tick } = await setup();
    later(1);
    twitch.failBatch = REFUSED;
    if (page) {
      // Only the page is left to ask.
      twitch.refuseSingles = true;
      twitch.meanwhile = () => {
        twitch.meanwhile = streamDown(twitch);
      };
    } else twitch.meanwhile = streamDown(twitch);
    await select();
    expect(twitch.meanwhile).toBeUndefined();
    twitch.refuseSingles = true;
    await expect(tick()).rejects.toThrow("429");
  });

  it("is dropped by such a push when the account changes before the answer arrives", async () => {
    const { twitch, later, select, tick } = await setup();
    later(1);
    twitch.failBatch = REFUSED;
    twitch.meanwhile = () => {
      streamDown(twitch)();
      twitch.state.setAuthenticatedUser("another-viewer");
    };
    await select();
    twitch.refuseSingles = true;
    await expect(tick()).rejects.toThrow("429");
  });

  it("is dropped by a stream-down push while the watcher's own check is on its way", async () => {
    const { twitch, tick } = await setup();
    twitch.meanwhile = streamDown(twitch);
    await expect(tick()).resolves.toMatchObject({ ok: true });
    twitch.refuseSingles = true;
    await expect(tick()).rejects.toThrow("429");
  });

  it("gets no newer by a page, which does not name it", async () => {
    const { twitch, later, select, tick } = await setup();
    twitch.failBatch = REFUSED;
    twitch.refuseSingles = true;
    later(119);
    expect((await select()).channel).toMatchObject({ broadcastId: "a-1-stream" });
    await expect(tick()).resolves.toMatchObject({ ok: true });
    later(1);
    await expect(tick()).rejects.toThrow("429");
    // Its page still says live, and it counts as one whose broadcast is not known.
    const { observations } = await select();
    const check = observations?.find(({ candidate }) => candidate.username === "a-1");
    expect(check).toMatchObject({ live: true, broadcastUnknown: true });
  });
});

describe("hours of ticks with every StreamInfo batch refused", () => {
  it.each([
    ["channel pages answer", false, false],
    ["channel pages fail too", true, false],
    // Its campaign first, where a channel that stopped earning is left at once.
    ["the watched stream ends unseen", true, true],
  ])(
    "stays on a channel that earns, stays quiet and recovers on the first tick after: %s",
    async (_name, refusePages, ends) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const started = new Date("2026-01-01T12:00:00Z").getTime();
      const [from, to, end] = [15, 15 + 180, 15 + 180 + 5];
      const twitch = fakeTwitch();
      twitch.live.add("own-3");
      twitch.live.add("own-7");
      const settings = mergeSettings(undefined);
      settings.platform.twitch.enabled = true;
      settings.tablessMode = false;
      settings.platform.twitch.campaignPins = [ends ? "own" : "top"];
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
        if (ends && minute === from + 5) twitch.live.delete("own-3");
        // A better campaign's channel goes live in the last minutes of it.
        if (minute === to - 3) twitch.live.add("top-30");
        if (minute === to) {
          // The two batches in flight when the refusal arrives, the watched
          // channel's own check and its page, and four pages for "top".
          expect(twitch.requests()).toBeLessThanOrEqual((to - from) * 8);
          twitch.failBatch = undefined;
          twitch.refuseSingles = false;
          twitch.refusePages = false;
        }
        const session = state.sessions.twitch;
        if (session.channel) {
          // One reading on the way does not rise.
          if (twitch.live.has(session.channel.username) && minute !== from + 60) minutes += 1;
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

      expect(mostInATick).toBeLessThanOrEqual(8);
      const left = from + 5 + settings.offlineRetryLimit - 1;
      const expected = Array.from({ length: end }, (_, minute) =>
        ends ? (minute < left ? "own-3" : "own-7") : minute < to ? "own-3" : "top-30",
      );
      expect(watched).toEqual(expected);
      expect(state.criticalHealth?.twitch?.status ?? "ok").toBe("ok");
    },
  );
});
