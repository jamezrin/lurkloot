import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import type { TwitchIntegrityRequest } from "@lurkloot/core/twitchIntegrity";
import { TwitchDiscoveryState, type TwitchAdapterOptions } from "@lurkloot/core/twitch";
import {
  collectDiscoverySnapshot,
  type DiscoverySnapshot,
} from "../../core/src/core/discoverySnapshot";
import type { EngineEvent } from "@lurkloot/shared/events";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { jsonFetcher, twitchAdapter } from "./helpers/adapters";

// The channel lookups of a whole refresh, counted where they leave for Twitch.

interface Operation {
  operationName: string;
  query?: string;
  variables: { slug: string; channel: string; logins: string[] };
}

interface Request {
  // One entry per operation; `batch` is whether they were sent as a list.
  operations: Operation[];
  batch: boolean;
  headers: Record<string, string>;
  credentials?: string;
}

const refused = { errors: [{ message: 'Cannot query field "stream" on type "User".' }] };

function campaign(id: number, slug: string, allowedChannels?: string[]): DropCampaign {
  return {
    platform: "twitch",
    id: `campaign-${id}`,
    name: `Campaign ${id}`,
    slug,
    gameName: slug,
    categoryId: `id-${slug}`,
    status: "active",
    ...(allowedChannels ? { allowedChannels } : {}),
    rewards: [
      {
        id: `reward-${id}`,
        name: "Reward",
        requiredMinutes: 60,
        watchedMinutes: 0,
        status: "locked",
      },
    ],
  };
}

const logins = (prefix: string, count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${from + i}`);

// 90 campaigns on the directories of 60 games and 60 with allow lists, half of
// each list shared with the next one. The size of a large account.
const LARGE = [
  ...Array.from({ length: 90 }, (_, i) => campaign(i, `game-${i % 60}`)),
  ...Array.from({ length: 60 }, (_, i) =>
    campaign(90 + i, `game-${i}`, logins("partner", 40, i * 20)),
  ),
];
const LARGE_DIRECTORIES = 60;
const LARGE_ALLOWED = 60 * 20 + 20;

// Twitch as these lookups see it. A test replaces the answer to a request, by
// returning one, or lets it pass.
function twitch(options: Partial<TwitchAdapterOptions> = {}) {
  const requests: Request[] = [];
  const diagnostics: string[] = [];
  const discoveryState = new TwitchDiscoveryState();
  const missing = new Set<string>();
  // Games nobody streams with Drops right now.
  const quiet = new Set<string>();
  const live = (login: string) => Number(login.split("-").at(-1)) % 7 === 0;
  const user = (login: string) =>
    missing.has(login)
      ? null
      : {
          id: `id-${login}`,
          displayName: login.toUpperCase(),
          stream: live(login)
            ? { id: `stream-${login}`, viewersCount: 10, game: { id: "id-game-0", name: "Game" } }
            : null,
        };
  const answer = ({ operationName, variables }: Operation): unknown => {
    switch (operationName) {
      case "DirectoryPage_Game":
        return {
          data: {
            game: {
              streams: {
                edges: logins(`streamer-${variables.slug}`, quiet.has(variables.slug) ? 0 : 3).map(
                  (login) => ({
                    node: {
                      id: `stream-${login}`,
                      viewersCount: 100,
                      broadcaster: { id: `id-${login}`, login },
                    },
                  }),
                ),
              },
            },
          },
        };
      case "StreamInfoUsers":
        return {
          data: {
            users: variables.logins.map((login) => {
              const answered = user(login);
              return answered && { login, ...answered };
            }),
          },
        };
      case "StreamInfo":
        return { data: { user: user(variables.channel) } };
      default:
        throw new Error(`Unexpected Twitch operation ${operationName}`);
    }
  };
  const world = {
    requests,
    diagnostics,
    discoveryState,
    missing,
    quiet,
    answer,
    maxInFlight: 0,
    respond: undefined as ((request: Request) => unknown) | undefined,
    ensureIntegrity: undefined as
      | ((request?: TwitchIntegrityRequest) => Promise<boolean>)
      | undefined,
    count: (name: string) => {
      const sent = requests.filter(({ operations }) => operations[0].operationName === name);
      return {
        requests: sent.length,
        operations: sent.reduce((sum, { operations }) => sum + operations.length, 0),
      };
    },
    // The adapter lives for one refresh, the discovery state for all of them.
    adapter: () =>
      twitchAdapter(
        jsonFetcher(async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as Operation | Operation[];
          const batch = Array.isArray(body);
          const operations = batch ? body : [body];
          const request: Request = {
            operations,
            batch,
            headers: init?.headers as Record<string, string>,
            credentials: init?.credentials,
          };
          requests.push(request);
          inFlight += 1;
          world.maxInFlight = Math.max(world.maxInFlight, inFlight);
          try {
            await Promise.resolve();
            const replaced = await world.respond?.(request);
            if (replaced !== undefined) return replaced;
            return batch ? operations.map(answer) : answer(body as Operation);
          } finally {
            inFlight -= 1;
          }
        }),
        (request) => world.ensureIntegrity?.(request) ?? Promise.resolve(false),
        { strictCampaignAvailability: false, discoveryState, ...options },
        (event: EngineEvent) => {
          if (event.category === "diagnostic") diagnostics.push(event.message);
        },
      ),
  };
  let inFlight = 0;
  return world;
}

function refresh(
  adapter: PlatformAdapter,
  campaigns: DropCampaign[],
  {
    signal = new AbortController().signal,
    retained,
    choose,
    settings,
    session,
  }: {
    signal?: AbortSignal;
    session?: WatchSession;
    retained?: Parameters<typeof collectDiscoverySnapshot>[6];
    choose?: Parameters<typeof collectDiscoverySnapshot>[9];
    settings?: Parameters<typeof collectDiscoverySnapshot>[7];
  } = {},
) {
  vi.spyOn(
    adapter as unknown as { discoverDropCampaigns(): Promise<DropCampaign[]> },
    "discoverDropCampaigns",
  ).mockResolvedValue(campaigns);
  return collectDiscoverySnapshot(
    adapter,
    session,
    signal,
    Date.now,
    false,
    [],
    retained,
    settings,
    undefined,
    choose,
  );
}

const candidateLogins = (result: Awaited<ReturnType<typeof refresh>>) =>
  result.campaigns.map(({ candidates }) => candidates.map(({ candidate }) => candidate.username));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Twitch channel lookups of one refresh", () => {
  it("asks for 150 campaigns in 16 requests and 73 operations", async () => {
    const world = twitch();
    // The first refresh also compares one grouped answer with StreamInfo.
    await refresh(world.adapter(), LARGE);
    expect(world.requests).toHaveLength(17);
    expect(world.count("StreamInfo")).toEqual({ requests: 1, operations: 20 });
    world.requests.length = 0;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const result = await refresh(world.adapter(), LARGE);

    expect(result.complete).toBe(true);
    // Every directory once, 20 a request.
    expect(world.count("DirectoryPage_Game")).toEqual({
      requests: LARGE_DIRECTORIES / 20,
      operations: LARGE_DIRECTORIES,
    });
    // Every allow-listed channel once, 100 a request.
    expect(world.count("StreamInfoUsers")).toEqual({ requests: 13, operations: 13 });
    const asked = world.requests.flatMap(({ operations }) => operations[0].variables.logins ?? []);
    expect(asked).toHaveLength(LARGE_ALLOWED);
    expect(new Set(asked).size).toBe(LARGE_ALLOWED);
    expect(world.requests).toHaveLength(16);
    expect(result.metrics).toMatchObject({ batchRequests: 13, singleFallbacks: 0 });
    // No more at once than one campaign's stream checks.
    expect(world.maxInFlight).toBe(2);
  });

  it("finds the same channels in the same order as looking campaign by campaign", async () => {
    const together = twitch();
    const apart = twitch();
    const alone = apart.adapter();
    Object.assign(alone, { prepareCampaignChannels: undefined });

    const result = await refresh(together.adapter(), LARGE);
    const before = await refresh(alone, LARGE);

    expect(result.campaigns).toEqual(before.campaigns);
    expect(result.metrics.candidates).toBe(before.metrics.candidates);
    expect(result.metrics.uniqueChannelChecks).toBe(before.metrics.uniqueChannelChecks);
    expect(apart.requests.length).toBeGreaterThan(150);
  });

  it("does not look up campaigns it cannot farm or already has channels for", async () => {
    const world = twitch();
    const finished = campaign(0, "finished", ["finished-0"]);
    finished.rewards[0].status = "claimed";
    const held = campaign(1, "held");
    const result = await refresh(
      world.adapter(),
      [finished, held, campaign(2, "a"), campaign(3, "b")],
      {
        settings: mergeSettings(undefined),
        retained: ({ id }) => (id === held.id ? [] : undefined),
      },
    );
    expect(world.requests).toHaveLength(1);
    expect(world.requests[0].operations.map(({ variables }) => variables.slug)).toEqual(["a", "b"]);
    expect(candidateLogins(result).map((list) => list.length)).toEqual([0, 0, 3, 3]);
  });

  it("asks for no more campaigns than its choice takes", async () => {
    const world = twitch();
    const settings = mergeSettings(undefined);
    settings.platform.twitch.campaignPins = [0, 1, 2, 3, 4, 5].map((id) => `campaign-${id}`);
    for (const id of [0, 1, 2, 3, 4]) world.quiet.add(`game-${id}`);
    const watch = (session: WatchSession) =>
      refresh(world.adapter(), LARGE, {
        settings,
        session,
        choose: (snapshot) =>
          selectWatchTargetFromSnapshot({
            snapshot,
            previous: session,
            previousCampaigns: [],
            settings,
          }),
      });

    // Nothing is watched: the top campaign, the next four, and sixteen more, the
    // first of which has a live channel. The others have allow lists or games
    // already asked for.
    const first = await watch({ platform: "twitch", status: "idle", offlineChecks: 0 });
    expect(world.count("DirectoryPage_Game")).toEqual({ requests: 3, operations: 1 + 4 + 3 });
    expect(world.requests.length).toBeLessThanOrEqual(7);
    expect(first.metrics.skipped).toBe(LARGE.length - 6);
    const { campaign, candidates } = first.campaigns[5];
    const channel = candidates.find(({ live }) => live)!.candidate;
    expect(channel.username).toBe("streamer-game-5-0");

    // It is watched and goes well: the five campaigns above it and its own, in
    // one request, and the watched channel by itself.
    world.requests.length = 0;
    vi.setSystemTime(Date.now() + 60_000);
    const second = await watch({
      platform: "twitch",
      status: "watching",
      channel: { ...channel, campaignId: campaign.id },
      campaignId: campaign.id,
      rewardId: campaign.rewards[0].id,
      offlineChecks: 0,
    });
    expect(world.count("DirectoryPage_Game")).toEqual({ requests: 1, operations: 6 });
    expect(world.requests).toHaveLength(2);
    expect(second.metrics.skipped).toBe(LARGE.length - 6);
  });

  it("reads on in steps and asks for no directory twice", async () => {
    const world = twitch();
    const settings = mergeSettings(undefined);
    settings.platform.twitch.campaignPins = ["campaign-70"];
    const lookedUp: number[] = [];
    const choose = vi.fn(async ({ campaigns }: DiscoverySnapshot) => {
      lookedUp.push(campaigns.filter(({ skipped }) => !skipped).length);
      // The pinned campaign's directory alone, before anything else.
      if (lookedUp.length === 1)
        expect(
          world.requests.map(({ operations, batch }) => [operations[0].variables.slug, batch]),
        ).toEqual([["game-10", false]]);
      return {
        decision: {
          platform: "twitch" as const,
          action: "idle" as const,
          reason: "",
          reasonCode: "no_eligible_channel" as const,
        },
      };
    });
    const result = await refresh(world.adapter(), LARGE, { choose, settings });

    expect(lookedUp[0]).toBe(1);
    expect(result.campaigns.map(({ campaign: { id } }) => id)).toEqual(LARGE.map(({ id }) => id));
    expect(result.campaigns.some(({ skipped }) => skipped)).toBe(false);
    // Another campaign of the pinned game uses the directory already read.
    const slugs = world.requests.flatMap(({ operations }) =>
      operations.flatMap(({ operationName, variables }) =>
        operationName === "DirectoryPage_Game" ? [variables.slug] : [],
      ),
    );
    expect(slugs).toHaveLength(LARGE_DIRECTORIES);
    expect(new Set(slugs).size).toBe(LARGE_DIRECTORIES);
    // Steps of 1, 4, 16, 64 and the rest: a few requests more than all at once.
    expect(world.count("DirectoryPage_Game").requests).toBeLessThanOrEqual(8);
  });

  it("asks for the language only while one is preferred", async () => {
    for (const readStreamLanguages of [false, true]) {
      const world = twitch({ readStreamLanguages });
      await refresh(world.adapter(), LARGE.slice(90));
      const queries = world.requests.map(({ operations }) => operations[0].query);
      expect(queries.length).toBeGreaterThan(0);
      for (const query of queries)
        expect(query?.includes("broadcastSettings")).toBe(readStreamLanguages);
    }
  });
});

describe("Twitch directories read together", () => {
  const three = ["a", "b", "c"].map((slug, i) => campaign(i, slug));
  const directories = (world: ReturnType<typeof twitch>) =>
    world.requests.map(({ operations }) => operations.map(({ variables }) => variables.slug));

  it.each([
    ["refuses one", { errors: [{ message: "timeout" }] }],
    ["leaves one empty", null],
    ["leaves one without data", {}],
  ])("asks again only for the one when the batch %s", async (_name, answer) => {
    const world = twitch();
    world.respond = ({ batch, operations }) =>
      batch
        ? operations.map((operation, i) => (i === 1 ? answer : world.answer(operation)))
        : undefined;
    const result = await refresh(world.adapter(), [...three, campaign(3, "b")]);
    expect(result.complete).toBe(true);
    expect(candidateLogins(result).map((list) => list.length)).toEqual([3, 3, 3, 3]);
    // Once for both campaigns of that game.
    expect(directories(world)).toEqual([["a", "b", "c"], ["b"]]);
  });

  it("fails the refresh when that one still cannot be read, as before", async () => {
    const world = twitch();
    world.respond = ({ operations }) => {
      const answers = operations.map((operation) =>
        operation.variables.slug === "b" ? refused : world.answer(operation),
      );
      return answers.length > 1 ? answers : answers[0];
    };
    await expect(refresh(world.adapter(), three)).rejects.toThrow("Cannot query field");
  });

  it.each([
    ["is lost", () => Promise.reject(new Error("fetch failed"))],
    ["is not a list", () => ({ data: {} })],
    ["is short", (answers: unknown[]) => answers.slice(1)],
  ])("asks for each game on its own when the batch %s", async (_name, change) => {
    const world = twitch();
    world.respond = ({ batch, operations }) =>
      batch ? change(operations.map(world.answer)) : undefined;
    const result = await refresh(world.adapter(), [...three, ...three]);
    expect(result.complete).toBe(true);
    expect(directories(world)).toEqual([["a", "b", "c"], ["a"], ["b"], ["c"]]);
  });

  it("keeps the other games when one batch is rate limited", async () => {
    const world = twitch();
    const limited = () => Promise.reject(new SafeFetchError({ kind: "http_error", status: 429 }));
    let refusals = 1;
    world.respond = ({ batch }) => (batch && refusals-- > 0 ? limited() : undefined);
    const games = LARGE.slice(0, 60);
    const result = await refresh(world.adapter(), games);
    expect(result.complete).toBe(true);
    expect(candidateLogins(result).every((list) => list.length === 3)).toBe(true);
    // The two batches on their way, then one request for each game of the first.
    expect(world.count("DirectoryPage_Game")).toEqual({ requests: 42, operations: 80 });

    // Not sent again while Twitch may still refuse it, so nothing is paid twice.
    world.requests.length = 0;
    await refresh(world.adapter(), games);
    expect(world.requests.every(({ batch }) => !batch)).toBe(true);
    expect(world.requests).toHaveLength(60);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    world.requests.length = 0;
    await refresh(world.adapter(), games);
    expect(world.requests).toHaveLength(3);
  });

  it.each([
    ["a rate limit", new SafeFetchError({ kind: "http_error", status: 429 })],
    ["a rejected sign-in", new SafeFetchError({ kind: "authentication_rejected", status: 401 })],
  ])("fails on %s of every request no later than before", async (_name, error) => {
    const world = twitch();
    world.respond = () => Promise.reject(error);
    const before = twitch();
    before.respond = world.respond;
    const alone = before.adapter();
    Object.assign(alone, { prepareCampaignChannels: undefined });
    const games = LARGE.slice(0, 60);
    await expect(refresh(alone, games)).rejects.toThrow();
    await expect(refresh(world.adapter(), games)).rejects.toThrow();
    const sent = before.requests.length;
    // The two batches on their way.
    expect(world.requests).toHaveLength(sent + 2);
    // From then on it is what it was.
    await expect(refresh(world.adapter(), games)).rejects.toThrow();
    expect(world.requests).toHaveLength(2 * sent + 2);
  });

  it("leaves a rejected integrity token to each game's own request, which renews it", async () => {
    let integrity = { integrity: "old", expiresAt: Date.now() + 60_000 };
    const world = twitch({ currentIntegrity: () => integrity as never });
    const ensureIntegrity = vi.fn(async (request?: TwitchIntegrityRequest) => {
      integrity = { ...integrity, integrity: "new" };
      request?.onIntegrityCaptured?.(integrity as never);
      return true;
    });
    world.ensureIntegrity = ensureIntegrity;
    world.respond = ({ headers, operations }) =>
      headers["Client-Integrity"] === "old"
        ? operations.map(() => ({ errors: [{ message: "failed integrity check" }] }))
        : undefined;
    const result = await refresh(world.adapter(), three);
    expect(result.complete).toBe(true);
    for (const [request] of ensureIntegrity.mock.calls)
      expect(request).toMatchObject({ rejectedToken: "old" });
    expect(
      world.requests.map(({ headers, batch }) => [headers["Client-Integrity"], batch]),
    ).toEqual([["old", true], ...Array(3).fill(["old", false]), ...Array(3).fill(["new", false])]);
  });

  it("sends the query text when Twitch no longer holds the stored query", async () => {
    const world = twitch();
    world.respond = ({ operations }) =>
      operations[0].query
        ? undefined
        : operations.map(() => ({ errors: [{ message: "PersistedQueryNotFound" }] }));
    expect((await refresh(world.adapter(), three)).complete).toBe(true);
    expect(world.requests.map(({ batch }) => batch)).toEqual([true, true]);
  });
});

describe("Twitch stream checks for many channels at once", () => {
  const lists = LARGE.slice(90);
  const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);
  const isUsers = ({ operations }: Request) => operations[0].operationName === "StreamInfoUsers";

  it.each([
    ["the schema refuses it", () => refused],
    [
      "it is rate limited",
      () => Promise.reject(new SafeFetchError({ kind: "http_error", status: 429 })),
    ],
    [
      "the answer has errors beside the users",
      (users: unknown) => ({ ...(users as object), errors: [{ message: "partial" }] }),
    ],
    [
      "it answers something else than StreamInfo",
      (users: unknown) => {
        const { data } = users as { data: { users: object[] } };
        return {
          data: {
            users: data.users.map((user) => ({
              ...user,
              stream: { id: "other", viewersCount: 1, game: null },
            })),
          },
        };
      },
    ],
    ["the answer is empty", () => null],
    ["there is no list", () => ({ data: { users: null } })],
    [
      "the users have no stream field",
      () => ({ data: { users: [{ id: "1", login: "partner-0" }] } }),
    ],
  ])("goes back to StreamInfo batches for a while when %s", async (name, change) => {
    const world = twitch();
    world.respond = (request) =>
      isUsers(request) ? change(world.answer(request.operations[0])) : undefined;
    const before = twitch();
    const alone = before.adapter();
    Object.assign(alone, { prepareCampaignChannels: undefined });

    const result = await refresh(world.adapter(), lists);
    expect(result.campaigns).toEqual((await refresh(alone, lists)).campaigns);
    // The first request, and for a wrong answer what showed it to be wrong. Then
    // exactly what it cost before.
    expect(world.count("StreamInfoUsers").requests).toBe(1);
    const extra = world.count("StreamInfo").requests - before.count("StreamInfo").requests;
    expect(extra).toBe(name.startsWith("it answers something else") ? 1 : 0);
    expect(world.count("StreamInfo").requests).toBeGreaterThan(60);

    // Quiet until the pause ends, then one more try, and a longer pause.
    const paid = world.count("StreamInfo").requests;
    minutes(1);
    world.requests.length = 0;
    await refresh(world.adapter(), lists);
    expect(world.count("StreamInfoUsers").requests).toBe(0);
    expect(world.requests.length).toBeLessThanOrEqual(paid);
    const tries: number[] = [];
    for (let minute = 2; minute <= 45; minute += 1) {
      minutes(1);
      const sent = world.count("StreamInfoUsers").requests;
      expect((await refresh(world.adapter(), lists)).complete).toBe(true);
      if (world.count("StreamInfoUsers").requests > sent) tries.push(minute);
    }
    expect(tries).toEqual([10, 30]);
    const said = () =>
      world.diagnostics.filter((message) => message.includes("several channels at once"));
    expect(said()).toHaveLength(1);

    // It is used again once Twitch answers it.
    world.respond = undefined;
    minutes(45);
    const asked = world.count("StreamInfo").requests;
    await refresh(world.adapter(), lists);
    // One batch to compare the first answer with.
    expect(world.count("StreamInfo").requests).toBe(asked + 1);
    expect(said()).toHaveLength(1);
  });

  // Once the first answer was compared.
  const confirmed = async () => {
    const world = twitch();
    await refresh(world.adapter(), lists);
    expect(world.discoveryState.streamReads.confirmed).toBe(true);
    world.requests.length = 0;
    minutes(5);
    return world;
  };
  const askedAlone = (world: ReturnType<typeof twitch>) =>
    world.requests
      .filter((request) => !isUsers(request))
      .map(({ operations }) => operations.map(({ variables }) => variables.channel));

  it.each<[string, (user: Record<string, unknown>) => unknown[]]>([
    ["a channel", () => []],
    ["the channel's id", ({ id: _id, ...user }) => [user]],
    ["the stream", ({ stream: _stream, ...user }) => [user]],
    [
      "the viewer count",
      (user) => [{ ...user, stream: { id: "1", game: { id: "id-game-0", name: "Game" } } }],
    ],
    ["the category", (user) => [{ ...user, stream: { id: "1", viewersCount: 1 } }]],
  ])("asks StreamInfo only for the channels whose answer lacks %s", async (_name, change) => {
    const world = await confirmed();
    const names = logins("partner", 40);
    world.respond = (request) => {
      if (!isUsers(request)) return undefined;
      const { data } = world.answer(request.operations[0]) as {
        data: { users: Array<{ login: string }> };
      };
      const users = data.users.flatMap((user) =>
        names.indexOf(user.login) < 3 ? change(user as never) : [user],
      );
      return { data: { users } };
    };
    const result = await refresh(world.adapter(), [campaign(0, "game-0", names)]);
    expect(candidateLogins(result)).toEqual([names]);
    expect(result.campaigns[0].candidates[0].live).toBe(true);
    expect(askedAlone(world)).toEqual([names.slice(0, 3)]);
    expect(world.discoveryState.streamReads.paused).toBe(false);

    // Those three are not asked about twice while that lasts.
    world.requests.length = 0;
    minutes(5);
    await refresh(world.adapter(), [campaign(0, "game-0", names)]);
    expect(world.count("StreamInfoUsers").requests).toBe(1);
    expect(world.requests.filter(isUsers)[0].operations[0].variables.logins).toEqual(
      names.slice(3),
    );
    expect(askedAlone(world)).toEqual([names.slice(0, 3)]);
  });

  it.each([
    // The failed field reads as offline, which it is not known to be.
    ["its stream", ["stream"], { login: "partner-14", id: "id-partner-14", stream: null }],
    ["the whole user", [], null],
  ])("uses the rest of an answer that failed for %s of one channel", async (_name, field, left) => {
    const world = await confirmed();
    world.missing.add("partner-5");
    const failing = "partner-14";
    const error = (path: unknown[]) => ({ errors: [{ message: "service timeout", path }] });
    world.respond = (request) => {
      if (isUsers(request)) {
        const [operation] = request.operations;
        const { data } = world.answer(operation) as { data: { users: unknown[] } };
        const index = operation.variables.logins.indexOf(failing);
        if (index < 0) return { data };
        const users = data.users.map((user, at) => (at === index ? left : user));
        return { data: { users }, ...error(["users", index, ...field]) };
      }
      return request.batch
        ? request.operations.map((operation) =>
            operation.variables.channel === failing
              ? { data: { user: null }, ...error(["user", "stream"]) }
              : world.answer(operation),
          )
        : undefined;
    };
    const names = logins("partner", 40);
    for (let minute = 0; minute < 20; minute += 1) {
      const result = await refresh(world.adapter(), [campaign(0, "game-0", names)]);
      const checks = result.campaigns[0].candidates;
      expect(checks.map(({ candidate }) => candidate.username)).toEqual(names);
      expect(checks[14].live).toBe(true);
      expect(checks[5].live).toBe(false);
      minutes(1);
    }
    expect(world.discoveryState.streamReads.paused).toBe(false);
    expect(world.diagnostics.filter((text) => text.includes("at once"))).toEqual([]);
    // Only the failing one is asked about on its own, and the missing one while
    // the answer does not tell them apart.
    const asked = world.requests
      .filter((request) => !isUsers(request))
      .flatMap(({ operations }) => operations.map(({ variables }) => variables.channel));
    expect(new Set(asked)).toEqual(new Set(left ? [failing] : [failing, "partner-5"]));
  });

  it.each([
    ["the extension", () => Promise.reject(new Error("fetch failed"))],
    // The CLI answers a request that never got through with status 0.
    ["the CLI", () => ({ __twitchGqlError: "fetch failed", __twitchGqlStatus: 0 })],
    ["a server error", () => ({ __twitchGqlError: "HTTP 503", __twitchGqlStatus: 503 })],
  ])(
    "keeps using it after a lost request, and stops after three in a row (%s)",
    async (_name, loss) => {
      const world = await confirmed();
      let lost = 1;
      world.respond = (request) => (isUsers(request) && lost-- > 0 ? loss() : undefined);
      expect((await refresh(world.adapter(), lists)).complete).toBe(true);
      expect(world.discoveryState.streamReads.paused).toBe(false);
      // Only the campaigns with the lost channels ask for theirs.
      expect(world.count("StreamInfoUsers").requests).toBe(13);
      expect(world.count("StreamInfo").operations).toBe(100);

      lost = Number.POSITIVE_INFINITY;
      minutes(5);
      world.requests.length = 0;
      expect((await refresh(world.adapter(), lists)).complete).toBe(true);
      expect(world.count("StreamInfoUsers").requests).toBeLessThanOrEqual(4);
      expect(world.discoveryState.streamReads.paused).toBe(true);
    },
  );

  it("compares again after some hours, and at once after a pause", async () => {
    const world = await confirmed();
    let compared = 0;
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      world.requests.length = 0;
      minutes(5);
      await refresh(world.adapter(), lists);
      compared += world.count("StreamInfo").requests;
    }
    expect(compared).toBeLessThanOrEqual(4);
  }, 30_000);

  it("does not take the word of an answer in which every channel is offline", async () => {
    const world = twitch();
    const names = logins("partner", 100);
    world.respond = (request) =>
      isUsers(request)
        ? {
            data: {
              users: names.map((login) => ({ id: `id-${login}`, login, stream: null })),
            },
          }
        : undefined;
    const result = await refresh(world.adapter(), [campaign(0, "game-0", names)]);
    const live = result.campaigns[0].candidates.filter((check) => check.live);
    expect(live).toHaveLength(15);
    // Asked once, and again only later.
    for (let minute = 0; minute < 9; minute += 1) {
      minutes(1);
      await refresh(world.adapter(), [campaign(0, "game-0", names)]);
    }
    expect(world.count("StreamInfoUsers").requests).toBe(1);
    expect(world.diagnostics.filter((text) => text.includes("at once"))).toEqual([]);
  });

  it("is anonymous", async () => {
    const world = twitch({ currentIntegrity: () => ({ integrity: "token" }) as never });
    await refresh(world.adapter(), lists);
    for (const { headers, credentials } of world.requests) {
      expect(credentials).toBe("omit");
      expect(headers["Client-Integrity"]).toBeUndefined();
    }
  });

  it.each(["directories", "streams"])(
    "stops when it is aborted while reading %s",
    async (stage) => {
      const world = twitch();
      const abort = new AbortController();
      world.respond = (request) => {
        if (isUsers(request) !== (stage === "streams")) return undefined;
        abort.abort(new Error("stopped"));
        return Promise.reject(new Error("aborted fetch"));
      };
      await expect(refresh(world.adapter(), LARGE, { signal: abort.signal })).rejects.toThrow(
        "stopped",
      );
      expect(world.requests).toHaveLength(stage === "streams" ? 4 : 2);
      expect(world.discoveryState.streamReads.paused).toBe(false);
      expect(world.discoveryState.directoryReads.paused).toBe(false);
    },
  );

  // Whether Twitch takes the grouped check or not.
  describe.each([true, false])("a login that does not exist (grouped=%s)", (grouped) => {
    it("reads as offline, is asked about once a refresh, and is noticed by the next one", async () => {
      const world = twitch();
      const names = logins("partner", 40);
      const gone = "partner-0";
      world.missing.add(gone);
      const asked = () =>
        world.requests
          .flatMap(({ operations }) => operations)
          .filter(({ variables }) => variables.channel === gone || variables.logins?.includes(gone))
          .length;
      if (!grouped) world.respond = (request) => (isUsers(request) ? refused : undefined);
      const check = async () => {
        const result = await refresh(world.adapter(), [campaign(0, "game-0", names)]);
        return result.campaigns[0].candidates[0];
      };
      expect(await check()).toMatchObject({ candidate: { username: gone }, live: false });

      // Several campaigns that share it ask once. In a StreamInfo batch the null
      // is asked again on its own, as before.
      const shared = Array.from({ length: 3 }, (_, i) => campaign(i, "game-0", names));
      for (let minute = 0; minute < 5; minute += 1) {
        minutes(1);
        const first = asked();
        await refresh(world.adapter(), shared);
        expect(asked() - first).toBe(grouped ? 1 : 2);
      }

      world.missing.delete(gone);
      minutes(1);
      expect((await check()).live).toBe(true);
    });
  });

  it("asks once about a login that does not exist in a refresh slower than live answers last", async () => {
    const world = twitch();
    const gone = "partner-0";
    world.missing.add(gone);
    world.respond = () => void vi.setSystemTime(Date.now() + 20_000);
    await refresh(
      world.adapter(),
      Array.from({ length: 3 }, (_, i) => campaign(i, "game-0", logins("partner", 40))),
    );
    // The live channels ran out and were checked again, this one was not.
    expect(world.count("StreamInfo").requests).toBeGreaterThan(1);
    const operations = world.requests.flatMap(({ operations }) => operations);
    expect(operations.filter(({ variables }) => variables.channel === gone)).toEqual([]);
  });
});
