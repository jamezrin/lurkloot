import { describe, expect, it, vi } from "vitest";
import { SafeFetchError, type SafeFetchFailure } from "@lurkloot/core/fetchError";
import { KickWafBlockedError } from "@lurkloot/core/kick/transport";
import { jsonFetcher, kickAdapter, twitchAdapter } from "./helpers/adapters";

// Each adapter's channel points balance read (#1455): one plain request per
// channel, zero kept apart from "no points", and a refusal told apart from a
// read that merely failed.

const fails = (failure: SafeFetchFailure) =>
  jsonFetcher(() => {
    throw new SafeFetchError(failure);
  });

describe("Kick fetchChannelPointsBalance", () => {
  it("asks the channel's points endpoint once, past any cache", async () => {
    const fetcher = jsonFetcher(() => ({ data: { points: 12_345 } }));

    await expect(kickAdapter(fetcher).fetchChannelPointsBalance("some_one")).resolves.toEqual({
      outcome: "balance",
      points: 12_345,
    });

    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    expect(fetcher.fetchJson).toHaveBeenCalledWith(
      "https://kick.com/api/v2/channels/some_one/points",
      expect.objectContaining({ cache: "no-store" }),
      expect.anything(),
    );
  });

  it("keeps zero as a balance", async () => {
    const fetcher = jsonFetcher(() => ({ data: { points: 0 } }));
    await expect(kickAdapter(fetcher).fetchChannelPointsBalance("someone")).resolves.toEqual({
      outcome: "balance",
      points: 0,
    });
  });

  it("reads a 404 and an answer without points as a channel without points", async () => {
    await expect(
      kickAdapter(
        fails({ kind: "http_error", status: 404, reason: "Not Found" }),
      ).fetchChannelPointsBalance("nobody"),
    ).resolves.toEqual({ outcome: "none" });
    for (const answer of [{ data: {} }, { data: null }, { data: { points: null } }]) {
      await expect(
        kickAdapter(jsonFetcher(() => answer)).fetchChannelPointsBalance("someone"),
      ).resolves.toEqual({ outcome: "none" });
    }
  });

  it("rejects an answer it cannot read rather than calling it no points", async () => {
    for (const answer of [{}, [], "", { data: { points: "many" } }, { data: { points: -1 } }]) {
      await expect(
        kickAdapter(jsonFetcher(() => answer)).fetchChannelPointsBalance("someone"),
      ).rejects.toThrow(/unreadable/i);
    }
  });

  it("reports a security block, a challenge, a rejected sign-in and a rate limit as refused", async () => {
    const errors = [
      new KickWafBlockedError({ kind: "security_policy_blocked", status: 403 }),
      new KickWafBlockedError("service worker got a non-JSON API response"),
      new SafeFetchError({ kind: "authentication_rejected", status: 401 }),
      new SafeFetchError({ kind: "http_error", status: 429 }),
    ];
    for (const error of errors) {
      const fetcher = jsonFetcher(() => {
        throw error;
      });
      await expect(
        kickAdapter(fetcher).fetchChannelPointsBalance("someone"),
      ).resolves.toMatchObject({ outcome: "refused", reason: error.message });
      expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    }
  });

  it("takes a page served in place of the answer as refused", async () => {
    const fetcher = jsonFetcher(() => ({ html: "<html>Just a moment...</html>" }));
    await expect(kickAdapter(fetcher).fetchChannelPointsBalance("someone")).resolves.toMatchObject({
      outcome: "refused",
    });
  });

  it("leaves a dropped connection and a server error as ordinary failures", async () => {
    const errors = [
      new KickWafBlockedError({ kind: "network_error", reason: "network error" }),
      new SafeFetchError({ kind: "http_error", status: 502 }),
    ];
    for (const error of errors) {
      const fetcher = jsonFetcher(() => {
        throw error;
      });
      await expect(kickAdapter(fetcher).fetchChannelPointsBalance("someone")).rejects.toBe(error);
    }
  });

  it("reads through the host's balance fetcher when it gives one", async () => {
    const fetcher = jsonFetcher(() => ({}));
    const balanceFetcher = {
      ...jsonFetcher(() => ({ data: { points: 5 } })),
      flushRouteDiagnostics: vi.fn(),
    };
    const adapter = kickAdapter(fetcher, undefined, undefined, { balanceFetcher });

    await expect(adapter.fetchChannelPointsBalance("someone")).resolves.toMatchObject({
      points: 5,
    });
    expect(fetcher.fetchJson).not.toHaveBeenCalled();

    adapter.flushRouteDiagnostics(() => undefined);
    expect(balanceFetcher.flushRouteDiagnostics).toHaveBeenCalledOnce();
  });
});

function twitchAnswer(channel: unknown, viewer: unknown = { id: "42" }): unknown {
  return { data: { currentUser: viewer, user: channel } };
}

const twitchChannel = (balance: unknown, isEnabled = true) => ({
  id: "9001",
  channel: {
    self: { communityPoints: balance },
    communityPointsSettings: { isEnabled },
  },
});

describe("Twitch fetchChannelPointsBalance", () => {
  it("reads the balance, the channel id and whose balance it is in one request", async () => {
    const fetcher = jsonFetcher((_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        operationName: string;
        variables: { login: string };
      };
      expect(body.operationName).toBe("WatchlistPointsBalance");
      expect(body.variables).toEqual({ login: "someone" });
      return twitchAnswer(twitchChannel({ balance: 54_321 }));
    });

    await expect(twitchAdapter(fetcher).fetchChannelPointsBalance("someone")).resolves.toEqual({
      outcome: "balance",
      points: 54_321,
      channelId: "9001",
      accountId: "42",
    });
    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
  });

  it("keeps zero as a balance", async () => {
    const fetcher = jsonFetcher(() => twitchAnswer(twitchChannel({ balance: 0 })));
    await expect(
      twitchAdapter(fetcher).fetchChannelPointsBalance("someone"),
    ).resolves.toMatchObject({ outcome: "balance", points: 0 });
  });

  it("says a channel that is gone, or has points off or none, has no points", async () => {
    for (const channel of [null, twitchChannel(null), twitchChannel({ balance: 10 }, false)]) {
      await expect(
        twitchAdapter(jsonFetcher(() => twitchAnswer(channel))).fetchChannelPointsBalance(
          "someone",
        ),
      ).resolves.toMatchObject({ outcome: "none", accountId: "42" });
    }
  });

  it("rejects a signed-out or unreadable answer rather than calling it no points", async () => {
    const answers = [
      twitchAnswer(twitchChannel(null), null),
      twitchAnswer({ id: "9001", channel: { self: null } }),
      twitchAnswer(twitchChannel({ balance: "many" })),
      twitchAnswer(undefined),
      { data: null },
    ];
    for (const answer of answers) {
      await expect(
        twitchAdapter(jsonFetcher(() => answer)).fetchChannelPointsBalance("someone"),
      ).rejects.toThrow();
    }
  });

  it("reports an integrity, sign-in or rate-limit rejection as refused, asking for no token", async () => {
    const ensureIntegrity = vi.fn(async () => true);
    const integrity = jsonFetcher(() => ({ errors: [{ message: "failed integrity check" }] }));
    await expect(
      twitchAdapter(integrity, ensureIntegrity).fetchChannelPointsBalance("someone"),
    ).resolves.toMatchObject({ outcome: "refused" });
    expect(integrity.fetchJson).toHaveBeenCalledOnce();

    for (const failure of [
      { kind: "authentication_rejected", status: 401 },
      { kind: "http_error", status: 429 },
    ] as const) {
      await expect(
        twitchAdapter(fails(failure), ensureIntegrity).fetchChannelPointsBalance("someone"),
      ).resolves.toMatchObject({ outcome: "refused" });
    }
    expect(ensureIntegrity).not.toHaveBeenCalled();
  });

  it("leaves a server error as an ordinary failure", async () => {
    await expect(
      twitchAdapter(fails({ kind: "http_error", status: 503 })).fetchChannelPointsBalance(
        "someone",
      ),
    ).rejects.toThrow();
  });
});

describe("Twitch claim check balances", () => {
  const context = (claimId?: string, balance: unknown = 900) => ({
    data: {
      currentUser: { id: "42" },
      community: {
        channel: {
          id: "9001",
          self: {
            communityPoints: { balance, availableClaim: claimId ? { id: claimId } : null },
          },
        },
      },
    },
  });

  it("hands over the balance the claim check already carried", async () => {
    const onBalance = vi.fn();
    const fetcher = jsonFetcher(() => context());

    await expect(
      twitchAdapter(fetcher).claimChannelPoints(
        { platform: "twitch", username: "Someone", url: "" },
        {
          onBalance,
        },
      ),
    ).resolves.toBe(false);

    expect(fetcher.fetchJson).toHaveBeenCalledOnce();
    expect(onBalance).toHaveBeenCalledExactlyOnceWith({
      login: "someone",
      channelId: "9001",
      accountId: "42",
      points: 900,
    });
  });

  it("hands over nothing the answer does not say", async () => {
    const onBalance = vi.fn();
    for (const balance of [undefined, null, -5, "900"]) {
      await twitchAdapter(
        jsonFetcher(() => context(undefined, balance ?? null)),
      ).claimChannelPoints({ platform: "twitch", username: "someone", url: "" }, { onBalance });
    }
    expect(onBalance).not.toHaveBeenCalled();
  });

  it("still claims when the owner of the balance throws", async () => {
    const operations: string[] = [];
    const fetcher = jsonFetcher((_url, init) => {
      const { operationName } = JSON.parse(String(init?.body)) as { operationName: string };
      operations.push(operationName);
      return operationName === "ClaimCommunityPoints"
        ? { data: { claimCommunityPoints: { status: "OK" } } }
        : context("claim-1");
    });

    await expect(
      twitchAdapter(fetcher).claimChannelPoints(
        { platform: "twitch", username: "someone", url: "" },
        {
          onBalance: () => {
            throw new Error("storage is full");
          },
        },
      ),
    ).resolves.toBe(true);
    expect(operations).toEqual(["ChannelPointsContext", "ClaimCommunityPoints"]);
  });
});
