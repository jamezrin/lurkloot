import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  parseTwitchWatchStreakFollows,
  parseTwitchWatchStreaks,
} from "@lurkloot/core/twitch/watchStreaks";
import { jsonFetcher, twitchAdapter } from "./helpers/adapters";

// Twitch's own watch-streak list (#1272): batchGetWatchStreaks, read once for
// every streak and once for those that still need a watch.

function row(login: string, value: unknown, live?: { id: string; gameId?: string }) {
  return {
    channel: {
      id: `${login}-id`,
      displayName: login.toUpperCase(),
      owner: { id: `${login}-id`, login, profileImageURL: `https://static/${login}.png` },
      stream: live
        ? {
            id: live.id,
            createdAt: "2026-12-12T10:00:00Z",
            game: live.gameId ? { id: live.gameId, name: "Rust" } : null,
          }
        : null,
    },
    value,
    achievedAt: "2026-12-11T10:00:00Z",
  };
}

function body(init?: RequestInit) {
  return JSON.parse(String(init?.body)) as {
    operationName: string;
    query: string;
    variables: { filter: string };
  };
}

function streakFetcher(lists: Record<string, unknown>, currentUser: unknown = { id: "42" }) {
  return jsonFetcher((_url, init) => ({
    data: { currentUser, batchGetWatchStreaks: lists[body(init).variables.filter] },
  }));
}

describe("parseTwitchWatchStreaks", () => {
  it("marks only NEEDS_PROGRESS channels as due and keeps the count", () => {
    const a = row("A", "4", { id: "900", gameId: "5" });
    const entries = parseTwitchWatchStreaks([a, row("b", "1")], [a]);

    expect(entries.find((entry) => entry.login === "a")).toEqual({
      channelId: "A-id",
      login: "a",
      displayName: "A",
      imageUrl: "https://static/A.png",
      count: 4,
      countedAt: "2026-12-11T10:00:00Z",
      due: true,
      stream: {
        broadcastId: "900",
        startedAt: "2026-12-12T10:00:00Z",
        gameId: "5",
        gameName: "Rust",
      },
    });
    const b = entries.find((entry) => entry.login === "b");
    expect(b).toMatchObject({ count: 1, due: false });
    expect(b).not.toHaveProperty("stream");
  });

  it("skips a row with no channel, no owner or an unreadable count", () => {
    const entries = parseTwitchWatchStreaks(
      [
        row("a", "4"),
        null,
        { channel: null, value: "2" },
        { ...row("b", "2"), channel: { ...row("b", "2").channel, owner: null } },
        row("c", null),
        row("d", "many"),
        row("e", "-1"),
      ],
      [],
    );

    expect(entries.map((entry) => entry.login)).toEqual(["a"]);
  });

  it("keeps a due channel that ALL leaves out", () => {
    const entries = parseTwitchWatchStreaks([row("a", "4")], [row("b", "2", { id: "901" })]);

    expect(entries.find((entry) => entry.login === "b")).toMatchObject({ count: 2, due: true });
  });
});

describe("Twitch watchStreaks.read", () => {
  it("returns the account the list belongs to", async () => {
    const a = row("a", "4", { id: "900" });
    const adapter = twitchAdapter(streakFetcher({ ALL: [a, row("b", "1")], NEEDS_PROGRESS: [a] }));

    const read = await adapter.watchStreaks!.read();

    expect(read.accountId).toBe("42");
    expect(read.entries.map(({ login, due }) => [login, due])).toEqual([
      ["a", true],
      ["b", false],
    ]);
  });

  it("accepts an account with no streaks", async () => {
    const adapter = twitchAdapter(streakFetcher({ ALL: [], NEEDS_PROGRESS: [] }));

    await expect(adapter.watchStreaks!.read()).resolves.toEqual({ accountId: "42", entries: [] });
  });

  it("rejects when Twitch returns a null list or no current user", async () => {
    const failures = [
      streakFetcher({ ALL: null, NEEDS_PROGRESS: null }),
      streakFetcher({ ALL: [], NEEDS_PROGRESS: null }),
      streakFetcher({ ALL: [], NEEDS_PROGRESS: [] }, null),
    ];
    for (const fetcher of failures) {
      await expect(twitchAdapter(fetcher).watchStreaks!.read()).rejects.toThrow(
        "Twitch returned no watch streaks",
      );
    }
  });

  it("sends the request authenticated and asks for ALL and NEEDS_PROGRESS", async () => {
    const fetcher = streakFetcher({ ALL: [], NEEDS_PROGRESS: [] });

    await twitchAdapter(fetcher).watchStreaks!.read();

    const requests = vi.mocked(fetcher.fetchJson).mock.calls.map(([, init]) => init as RequestInit);
    expect(requests.map((init) => body(init).variables.filter).sort()).toEqual([
      "ALL",
      "NEEDS_PROGRESS",
    ]);
    for (const init of requests) {
      expect(init.credentials).not.toBe("omit");
      expect(body(init).query).toContain("batchGetWatchStreaks");
    }
  });

  it("never asks for a new integrity token when the read is rejected", async () => {
    const ensureIntegrity = vi.fn(async () => true);
    const fetcher = jsonFetcher(() => ({ errors: [{ message: "failed integrity check" }] }));

    await expect(twitchAdapter(fetcher, ensureIntegrity).watchStreaks!.read()).rejects.toThrow();

    expect(ensureIntegrity).not.toHaveBeenCalled();
  });
});

describe("Twitch watchStreaks.findFollows", () => {
  const user = (id: string, self: unknown) => ({ id, self });
  const follows = (answer: (ids: string[]) => unknown) =>
    jsonFetcher((_url, init) => ({
      data: {
        users: answer(
          (JSON.parse(String(init?.body)) as { variables: { ids: string[] } }).variables.ids,
        ),
      },
    }));

  it("reads a follower edge as followed and a null one as not", () => {
    const followed = parseTwitchWatchStreakFollows([
      user("1", { follower: { followedAt: "2026-01-01T00:00:00Z" } }),
      user("2", { follower: null }),
      user("3", null),
      user("4", {}),
      user("5", { follower: false }),
      user("6", { follower: [] }),
      null,
      { self: { follower: {} } },
    ]);

    expect([...followed]).toEqual([
      ["1", true],
      ["2", false],
    ]);
    expect(parseTwitchWatchStreakFollows(null).size).toBe(0);
  });

  it("asks in a request of its own, signed in, a hundred channels at a time", async () => {
    const ids = Array.from({ length: 230 }, (_, index) => String(index + 1));
    const fetcher = follows((asked) =>
      asked.map((id) => user(id, { follower: Number(id) % 2 ? { followedAt: "x" } : null })),
    );

    const followed = await twitchAdapter(fetcher).watchStreaks!.findFollows!(ids);

    const requests = vi.mocked(fetcher.fetchJson).mock.calls.map(([, init]) => init as RequestInit);
    expect(requests.map((init) => JSON.parse(String(init.body)).variables.ids.length)).toEqual([
      100, 100, 30,
    ]);
    for (const init of requests) {
      expect(init.credentials).not.toBe("omit");
      expect(JSON.parse(String(init.body)).query).not.toContain("batchGetWatchStreaks");
    }
    expect(followed.size).toBe(230);
    expect([followed.get("1"), followed.get("2")]).toEqual([true, false]);
  });

  it("asks about at most 500 channels", async () => {
    const fetcher = follows((asked) => asked.map((id) => user(id, { follower: null })));
    const ids = Array.from({ length: 640 }, (_, index) => String(index));

    const followed = await twitchAdapter(fetcher).watchStreaks!.findFollows!(ids);

    expect(fetcher.fetchJson).toHaveBeenCalledTimes(5);
    expect(followed.size).toBe(500);
  });

  it("rejects when Twitch answers with an error, which the list read never sees", async () => {
    const fetcher = jsonFetcher(() => ({ errors: [{ message: "service timeout" }] }));

    await expect(twitchAdapter(fetcher).watchStreaks!.findFollows!(["1"])).rejects.toThrow();
  });
});

describe("Twitch watchStreaks.sendEvent", () => {
  const entry = {
    channelId: "900",
    login: "creator",
    count: 4,
    due: true,
    stream: { broadcastId: "b1", gameId: "7", gameName: "Rust" },
  };
  const answer = (statusCode?: number) =>
    jsonFetcher(() => ({ data: { sendSpadeEvents: { statusCode } } }));

  it("sends one signed-in web player's minute for the streak's own account", async () => {
    const fetcher = answer(204);
    await twitchAdapter(fetcher).watchStreaks!.sendEvent(entry, "42");

    const [, init] = vi.mocked(fetcher.fetchJson).mock.calls[0]! as [string, RequestInit];
    expect(init.credentials).not.toBe("omit");
    const { variables } = JSON.parse(String(init.body)) as {
      variables: { input: { data: string; repository: string } };
    };
    expect(variables.input.repository).toBe("twilight");
    expect(
      JSON.parse(gunzipSync(Buffer.from(variables.input.data, "base64")).toString("utf8")),
    ).toEqual([
      {
        event: "minute-watched",
        properties: expect.objectContaining({
          broadcast_id: "b1",
          channel_id: "900",
          channel: "creator",
          game_id: "7",
          player: "site",
          user_id: "42",
        }),
      },
    ]);
  });

  it("rejects an answer other than 204, and a channel that is not live", async () => {
    for (const status of [500, undefined])
      await expect(
        twitchAdapter(answer(status)).watchStreaks!.sendEvent(entry, "42"),
      ).rejects.toThrow("Twitch answered the watch event");
    const fetcher = answer(204);
    await expect(
      twitchAdapter(fetcher).watchStreaks!.sendEvent({ ...entry, stream: undefined }, "42"),
    ).rejects.toThrow("not live");
    expect(fetcher.fetchJson).not.toHaveBeenCalled();
  });

  it("never asks for a new integrity token", async () => {
    const ensureIntegrity = vi.fn(async () => true);
    const fetcher = jsonFetcher(() => ({ errors: [{ message: "failed integrity check" }] }));
    const source = twitchAdapter(fetcher, ensureIntegrity).watchStreaks!;
    await expect(source.sendEvent(entry, "42")).rejects.toThrow();
    expect(ensureIntegrity).not.toHaveBeenCalled();
  });
});

describe("Twitch watchStreaks.findStreams", () => {
  it("returns the live channels with their broadcast, and asks nothing for none", async () => {
    const fetcher = jsonFetcher((_url, init) => {
      const asked = JSON.parse(String(init?.body)) as unknown;
      const operations = (Array.isArray(asked) ? asked : [asked]) as Array<{
        variables: { channel: string };
      }>;
      const answers = operations.map(({ variables: { channel } }) => ({
        data: {
          user: {
            id: `${channel}-id`,
            stream: channel === "live" ? { id: "b1", game: { id: "7", name: "Rust" } } : null,
          },
        },
      }));
      return Array.isArray(asked) ? answers : answers[0];
    });
    const source = twitchAdapter(fetcher).watchStreaks!;

    await expect(source.findStreams([])).resolves.toEqual([]);
    expect(fetcher.fetchJson).not.toHaveBeenCalled();
    await expect(source.findStreams(["live", "offline"])).resolves.toEqual([
      expect.objectContaining({
        login: "live",
        channelId: "live-id",
        stream: { broadcastId: "b1", gameId: "7", gameName: "Rust" },
      }),
    ]);
  });
});
