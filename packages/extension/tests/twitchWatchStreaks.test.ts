import { describe, expect, it, vi } from "vitest";
import { parseTwitchWatchStreaks } from "@lurkloot/core/twitch/watchStreaks";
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
