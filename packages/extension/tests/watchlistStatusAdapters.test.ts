import { describe, expect, it, vi } from "vitest";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// Each adapter's Watchlist status read (#1124): answered channels only, never a
// guessed "offline" for a channel the platform did not answer for.

function streamInfo(login: string, live: boolean): unknown {
  return {
    data: {
      user: {
        id: `${login}-id`,
        displayName: login.toUpperCase(),
        stream: live
          ? { id: "b1", type: "live", viewersCount: 42, game: { id: "1", name: "Rust" } }
          : null,
      },
    },
  };
}

describe("Twitch fetchWatchlistStatus", () => {
  it("reads every channel in one anonymous StreamInfo batch", async () => {
    const fetcher = jsonFetcher((_url, init) => {
      const body = JSON.parse(String(init?.body)) as Array<{ variables: { channel: string } }>;
      expect(init?.credentials).toBe("omit");
      return body.map(({ variables }) =>
        variables.channel === "broken"
          ? { errors: [{ message: "service error" }] }
          : streamInfo(variables.channel, variables.channel === "onair"),
      );
    });
    const adapter = twitchAdapter(fetcher);

    const status = await adapter.fetchWatchlistStatus(["onair", "offair", "broken"]);

    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    expect(status).toEqual({
      onair: {
        live: true,
        displayName: "ONAIR",
        categoryName: "Rust",
        viewerCount: 42,
        // What a watch event for the channel needs (#1458), from the same answer.
        channelId: "onair-id",
        stream: { broadcastId: "b1", gameId: "1", gameName: "Rust" },
      },
      offair: { live: false, displayName: "OFFAIR" },
    });
  });

  it("answers nothing when the batch is rate limited", async () => {
    const fetcher = jsonFetcher(() => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });

    await expect(twitchAdapter(fetcher).fetchWatchlistStatus(["onair"])).resolves.toEqual({});
  });

  it("brings each channel's profile picture, live or not, and only an https one", async () => {
    const pictures: Record<string, string> = {
      onair: "https://static-cdn.example/onair-70x70.png",
      offair: "https://static-cdn.example/offair-70x70.png",
      plain: "http://static-cdn.example/plain-70x70.png",
    };
    const fetcher = jsonFetcher((_url, init) => {
      const body = JSON.parse(String(init?.body)) as Array<{
        query: string;
        variables: { channel: string };
      }>;
      return body.map(({ query, variables }) => {
        expect(query).toContain("profileImageURL(width: 70)");
        const answer = streamInfo(variables.channel, variables.channel === "onair") as {
          data: { user: Record<string, unknown> };
        };
        answer.data.user.profileImageURL = pictures[variables.channel];
        return answer;
      });
    });

    const status = await twitchAdapter(fetcher).fetchWatchlistStatus([
      "onair",
      "offair",
      "plain",
      "none",
    ]);

    expect(status.onair?.imageUrl).toBe(pictures.onair);
    expect(status.offair?.imageUrl).toBe(pictures.offair);
    expect(status.plain).toEqual({ live: false, displayName: "PLAIN" });
    expect(status.none).toEqual({ live: false, displayName: "NONE" });
  });
});

describe("Kick fetchWatchlistStatus", () => {
  it("reads each channel and leaves out the ones Kick did not answer", async () => {
    const fetcher = jsonFetcher((url) => {
      if (url === "https://kick.com/api/v2/channels/dano/info") {
        return {
          id: 7,
          livestream: {
            id: 99,
            is_live: true,
            viewer_count: 1200,
            categories: [{ id: 15, name: "Just Chatting" }],
          },
        };
      }
      if (url === "https://kick.com/api/v2/channels/quiet/info") return { id: 8, livestream: null };
      throw new SafeFetchError({ kind: "network_error" });
    });

    const status = await kickAdapter(fetcher).fetchWatchlistStatus(["dano", "quiet", "broken"]);

    expect(status).toEqual({
      dano: { live: true, categoryName: "Just Chatting", viewerCount: 1200 },
      quiet: { live: false },
    });
  });

  it("brings the channel owner's profile picture, and none when Kick has none", async () => {
    const picture = "https://files.example/images/user/7/profile_image/fullsize.webp";
    const fetcher = jsonFetcher((url) => {
      if (url === "https://kick.com/api/v2/channels/dano/info") {
        return { id: 7, livestream: null, user: { profile_pic: picture } };
      }
      if (url === "https://kick.com/api/v2/channels/blank/info") {
        return { id: 8, livestream: null, user: { profile_pic: null } };
      }
      return { id: 9, livestream: null, user: { profile_pic: "javascript:alert(1)" } };
    });

    const status = await kickAdapter(fetcher).fetchWatchlistStatus(["dano", "blank", "odd"]);

    expect(status).toEqual({
      dano: { live: false, imageUrl: picture },
      blank: { live: false },
      odd: { live: false },
    });
  });

  it("stops asking once Kick rate limits", async () => {
    const asked: string[] = [];
    const fetcher = jsonFetcher((url) => {
      asked.push(url);
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });
    const logins = Array.from({ length: 30 }, (_, index) => `channel${index}`);

    const status = await kickAdapter(fetcher).fetchWatchlistStatus(logins);

    expect(status).toEqual({});
    // Only the requests already in flight on the three workers.
    expect(asked.length).toBeLessThanOrEqual(3);
  });
});

describe("Twitch fetchChannelPointsEnabled", () => {
  function pointsBody(init?: RequestInit) {
    return JSON.parse(String(init?.body)) as {
      operationName: string;
      query: string;
      variables: { logins: string[] };
    };
  }

  it("asks a hundred channels at a time and keeps only those that said either way", async () => {
    const logins = Array.from({ length: 130 }, (_, index) => `chan${index}`);
    const fetcher = jsonFetcher((_url, init) => {
      const { operationName, query, variables } = pointsBody(init);
      expect(operationName).toBe("WatchlistChannelPoints");
      expect(init?.credentials).toBe("omit");
      expect(query).toContain("communityPointsSettings { isEnabled }");
      return {
        data: {
          users: variables.logins.map((login) => {
            if (login === "chan1") return null;
            if (login === "chan2") return { login, channel: { communityPointsSettings: null } };
            return {
              login: login.toUpperCase(),
              channel: { communityPointsSettings: { isEnabled: login !== "chan0" } },
            };
          }),
        },
      };
    });

    const enabled = await twitchAdapter(fetcher).fetchChannelPointsEnabled(logins);

    const sizes = vi
      .mocked(fetcher.fetchJson)
      .mock.calls.map(([, init]) => pointsBody(init as RequestInit).variables.logins.length);
    expect(sizes).toEqual([100, 30]);
    expect(enabled.chan0).toBe(false);
    expect(enabled.chan3).toBe(true);
    expect("chan1" in enabled || "chan2" in enabled).toBe(false);
    expect(Object.keys(enabled)).toHaveLength(128);
  });

  it("leaves a failed batch unknown, and rejects only when every batch failed", async () => {
    const logins = Array.from({ length: 101 }, (_, index) => `chan${index}`);
    const partly = jsonFetcher((_url, init) => {
      const asked = pointsBody(init).variables.logins;
      if (asked.length === 100) throw new SafeFetchError({ kind: "http_error", status: 429 });
      return {
        data: {
          users: asked.map((login) => ({
            login,
            channel: { communityPointsSettings: { isEnabled: false } },
          })),
        },
      };
    });
    await expect(twitchAdapter(partly).fetchChannelPointsEnabled(logins)).resolves.toEqual({
      chan100: false,
    });

    const failing = jsonFetcher(() => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });
    await expect(twitchAdapter(failing).fetchChannelPointsEnabled(["chan0"])).rejects.toThrow();
  });
});
