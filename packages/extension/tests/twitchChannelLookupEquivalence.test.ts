import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import { TwitchDiscoveryState } from "@lurkloot/core/twitch";
import { collectDiscoverySnapshot } from "../../core/src/core/discoverySnapshot";
import type { DropCampaign } from "@lurkloot/shared/models";
import { jsonFetcher, twitchAdapter } from "./helpers/adapters";

// Reading ahead for all campaigns may only change how Twitch is asked. Random
// accounts are refreshed with it and without it, which is how it was done
// before, and must see the same channels and choose the same one.

const WORLDS = 60;
const REFRESHES = 4;

function random(seed: number) {
  let state = seed + 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  const shuffled = <T>(list: readonly T[]) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = below(i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { chance: (share: number) => next() < share, below, shuffled };
}

// How Twitch treats the grouped requests in one world. Some would only show up
// live: they are why each answer can be left out, refused or compared.
const BEHAVIOURS = [
  "answers",
  "answers",
  "answers",
  "answers in another order",
  "leaves missing logins out",
  "fails for some",
  "leaves a field out for some",
  "refuses",
  "reads every channel as offline",
  "names another broadcast",
] as const;

interface Channel {
  id: string;
  live: boolean;
  broadcast: number;
  viewers: number;
  // Renamed or banned: Twitch knows no such login.
  gone: boolean;
  game: string | null;
}

type Operation = { operationName: string; variables: Record<string, never> };

function createWorld(seed: number) {
  const { chance, below, shuffled } = random(seed);
  const behaviour = BEHAVIOURS[seed % BEHAVIOURS.length];
  const games = Array.from({ length: 2 + below(25) }, (_, i) => `game-${i}`);
  const channels = new Map<string, Channel>();
  const names = Array.from({ length: 10 + below(400) }, (_, i) => `Partner_${i}`);
  const liveShare = [0, 0.02, 0.15, 0.6][below(4)];
  for (const [i, name] of names.entries())
    channels.set(name.toLowerCase(), {
      id: `id-${i}`,
      live: chance(liveShare),
      broadcast: i,
      viewers: below(5),
      gone: chance(0.05),
      game: chance(0.05) ? null : games[below(games.length)],
    });
  const campaigns = Array.from({ length: 1 + below(40) }, (_, i): DropCampaign => {
    const game = games[below(games.length)];
    // Shared lists, with the same login twice and in another case.
    const from = below(names.length);
    const list = names.slice(from, from + 1 + below(chance(0.1) ? 250 : 30));
    const allowed = shuffled([
      ...list,
      ...list.slice(0, below(3)).map((name) => name.toUpperCase()),
    ]);
    return {
      platform: "twitch",
      id: `campaign-${i}`,
      name: `Campaign ${i}`,
      slug: game,
      gameName: game,
      categoryId: `id-${game}`,
      status: "active",
      ...(chance(0.6) ? { allowedChannels: allowed } : {}),
      rewards: [
        {
          id: `reward-${i}`,
          name: "Reward",
          requiredMinutes: 60,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    };
  });

  const user = (login: string) => {
    const channel = channels.get(login.toLowerCase());
    if (!channel || channel.gone) return null;
    return {
      id: channel.id,
      displayName: `Channel ${channel.id}`,
      stream: channel.live
        ? {
            id: `broadcast-${channel.broadcast}`,
            type: "live",
            viewersCount: channel.viewers,
            game: channel.game && { id: `id-${channel.game}`, name: channel.game },
          }
        : null,
    };
  };
  const unlucky = (login: string) => login.length % 2 === 0 && login.endsWith("7");
  const grouped = (logins: string[]) => {
    const users = logins.map((login) => {
      const answer = user(login);
      return answer && { login: login.toLowerCase(), ...answer };
    });
    switch (behaviour) {
      case "answers in another order":
        return { data: { users: [...users].reverse() } };
      case "leaves missing logins out":
        return { data: { users: users.filter(Boolean) } };
      case "fails for some": {
        const errors = logins.flatMap((login, index) =>
          unlucky(login) ? [{ message: "failed", path: ["users", index, "stream"] }] : [],
        );
        return {
          data: {
            users: users.map((u, i) => (u && unlucky(logins[i]) ? { ...u, stream: null } : u)),
          },
          ...(errors.length > 0 ? { errors } : {}),
        };
      }
      case "leaves a field out for some":
        return {
          data: {
            users: users.map((u, i) => {
              if (!u || !unlucky(logins[i])) return u;
              const { stream: _stream, ...rest } = u;
              return rest;
            }),
          },
        };
      case "refuses":
        return { errors: [{ message: "Cannot query field" }] };
      case "reads every channel as offline":
        return { data: { users: users.map((u) => u && { ...u, stream: null }) } };
      case "names another broadcast":
        return {
          data: {
            users: users.map(
              (u) => u && { ...u, stream: u.stream && { ...u.stream, id: "other" } },
            ),
          },
        };
      default:
        return { data: { users } };
    }
  };
  const directory = (slug: string) => ({
    data: {
      game: {
        streams: {
          edges: Array.from({ length: slug.length % 3 === 0 ? 0 : 4 }, (_, i) => ({
            node: {
              id: `broadcast-${slug}-${i}`,
              viewersCount: 10 - i,
              broadcaster: { id: `id-${slug}-${i}`, login: `streamer-${slug}-${i}` },
            },
          })),
        },
      },
    },
  });

  // One of the two ways to look the campaigns up, kept over all refreshes.
  const engine = (readAhead: boolean) => {
    const discoveryState = new TwitchDiscoveryState();
    let requests = 0;
    return {
      get requests() {
        return requests;
      },
      async refresh() {
        const adapter: PlatformAdapter = twitchAdapter(
          jsonFetcher(async (_url, init) => {
            requests += 1;
            const body = JSON.parse(String(init?.body)) as Operation | Operation[];
            const answer = ({ operationName, variables }: Operation): unknown => {
              if (operationName === "DirectoryPage_Game") return directory(variables.slug);
              if (operationName === "StreamInfoUsers") return grouped(variables.logins);
              if (operationName === "StreamInfo")
                return { data: { user: user(variables.channel) } };
              throw new Error(`Unexpected ${operationName}`);
            };
            if (!Array.isArray(body)) return answer(body);
            if (behaviour === "refuses" && body[0].operationName === "DirectoryPage_Game")
              return { error: "Bad Request" };
            return body.map((operation) =>
              behaviour === "fails for some" && operation.variables.slug === "game-1"
                ? { errors: [{ message: "failed" }] }
                : answer(operation),
            );
          }),
          () => Promise.resolve(false),
          { strictCampaignAvailability: false, discoveryState },
          () => undefined,
        );
        if (!readAhead) Object.assign(adapter, { prepareCampaignChannels: undefined });
        vi.spyOn(
          adapter as unknown as { discoverDropCampaigns(): Promise<DropCampaign[]> },
          "discoverDropCampaigns",
        ).mockResolvedValue(structuredClone(campaigns));
        const { campaigns: found, complete } = await collectDiscoverySnapshot(
          adapter,
          undefined,
          new AbortController().signal,
          Date.now,
          false,
          [],
        );
        // A login that does not exist is offline either way. Its single check only
        // leaves the candidate's own copy of that out.
        for (const { candidates } of found)
          for (const check of candidates) check.candidate.live ??= check.live;
        // The channel each campaign would watch, asked of the adapter itself.
        const chosen = [];
        for (const campaign of campaigns) {
          const candidates = await adapter.listCandidateChannels(campaign);
          const { channel } = await adapter.selectCandidateChannel!(candidates, campaign);
          chosen.push(channel?.username);
        }
        return { found, complete, chosen };
      },
    };
  };
  return {
    behaviour,
    channels,
    campaigns,
    engine,
    // A few minutes later: streams started, ended and restarted.
    later() {
      vi.setSystemTime(Date.now() + (1 + below(4)) * 60_000);
      for (const channel of channels.values()) {
        if (!chance(0.1)) continue;
        channel.live = !channel.live;
        channel.broadcast += 1000;
        if (chance(0.2)) channel.gone = !channel.gone;
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

it("finds and chooses the same channels in random accounts as looking campaign by campaign", async () => {
  const seen = { live: 0, chosen: 0, requests: 0, before: 0 };
  const chosenIn = new Set<string>();
  for (let seed = 0; seed < WORLDS; seed += 1) {
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    const world = createWorld(seed);
    const together = world.engine(true);
    const apart = world.engine(false);
    for (let refresh = 0; refresh < REFRESHES; refresh += 1) {
      const after = await together.refresh();
      const before = await apart.refresh();
      expect(after, `world ${seed}, refresh ${refresh}, Twitch ${world.behaviour}`).toEqual(before);
      expect(after.complete).toBe(true);
      const live = after.found.flatMap(({ candidates }) => candidates.filter((c) => c.live));
      seen.live += live.length;
      if (after.chosen.some(Boolean)) chosenIn.add(world.behaviour);
      seen.chosen += after.chosen.filter(Boolean).length;
      world.later();
    }
    seen.requests += together.requests;
    seen.before += apart.requests;
  }
  // The comparison is worth something only if there was something to find.
  expect(seen.live).toBeGreaterThan(2_000);
  expect(seen.chosen).toBeGreaterThan(500);
  expect(chosenIn.size).toBe(new Set(BEHAVIOURS).size);
  expect(seen.requests).toBeLessThan(seen.before);
}, 30_000);
