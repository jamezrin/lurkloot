import { describe, expect, it, vi } from "vitest";
import { resolveCompatibility } from "@lurkloot/core";
import type { CompletedReward, PageFetcher } from "@lurkloot/core/adapter";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { TwitchAdapter } from "@lurkloot/core/twitch";
import type { EngineEvent } from "@lurkloot/shared/events";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";

// How Twitch lists the rewards an account earned and answers for their codes
// (#1454, #1543). The answers here follow the queries of Twitch's own drops
// inventory page; none was read with a real account.

const CODE = "SECRET-CODE-12345";
const reward: CompletedReward = { campaignId: "camp", rewardId: "rew", rewardName: "Mount" };

function twitch(answer: (body: { operationName: string; variables: object }) => unknown) {
  const events: EngineEvent[] = [];
  const ensureIntegrity = vi.fn(async () => true);
  const fetchJson = vi.fn(async (_url: string, init?: RequestInit) =>
    answer(JSON.parse(String(init?.body))),
  );
  const adapter = new TwitchAdapter(
    { fetchJson } as unknown as PageFetcher,
    ensureIntegrity,
    {
      compatibility: resolveCompatibility(DEFAULT_SETTINGS.compatibility, {
        host: "extension",
        twitchIdentity: "web",
      }).compatibility.twitch,
    },
    (event) => events.push(event),
  );
  return { codes: adapter.rewardCodes, events, ensureIntegrity, fetchJson };
}

const value = (rewardValue: unknown) => ({
  data: { currentUser: { inventory: { rewardValue } } },
});
const code = (id: string, over: { item?: object; campaign?: object } & object = {}) => ({
  node: {
    status: "CLAIMED",
    ...over,
    item: { id, name: `Reward ${id}`, distributionType: "CODE", ...over.item },
    campaign: { id: "camp", brandName: "Minecraft", ...over.campaign },
  },
});
const listing = (edges: unknown, endCursor?: string) => ({
  data: {
    currentUser: {
      id: "42",
      inventory: {
        earnedDropRewards: { edges, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } },
      },
    },
  },
});

describe("Twitch reward codes", () => {
  it("lists the codes the account earned, with a link only when it is https", async () => {
    const { codes, fetchJson } = twitch(() =>
      listing([
        code("a", {
          // The entry's own id is not what Twitch wants for the code.
          ...{ id: "entry", expiresAt: "2027-01-05T10:00:00Z" },
          item: { redemptionURL: "https://www.minecraft.net/redeem" },
        }),
        code("b", { item: { redemptionURL: "javascript:alert(1)" } }),
        code("c", { item: { name: " " }, campaign: { id: "other", brandName: null } }),
      ]),
    );
    await expect(codes.list()).resolves.toEqual({
      accountId: "42",
      rewards: [
        {
          campaignId: "camp",
          rewardId: "a",
          rewardName: "Reward a",
          gameName: "Minecraft",
          redeemUrl: "https://www.minecraft.net/redeem",
          hasCode: true,
          expiresAt: "2027-01-05T10:00:00.000Z",
        },
        {
          campaignId: "camp",
          rewardId: "b",
          rewardName: "Reward b",
          gameName: "Minecraft",
          hasCode: true,
        },
        { campaignId: "other", rewardId: "c", rewardName: "c", hasCode: true },
      ],
    });
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchJson.mock.calls[0]?.[1]?.body))).toEqual({
      operationName: "EarnedRewardCodes",
      variables: {},
      query: expect.stringContaining("earnedDropRewards(first: 100, after: $after)"),
    });
  });

  it("leaves out every earned reward that has no code to show", async () => {
    const { codes } = twitch(() =>
      listing([
        ...["BADGE", "EMOTE", "DIRECT_ENTITLEMENT", "POOL", undefined].map((distributionType) =>
          code("other", { item: { distributionType } }),
        ),
        // Still to claim, gone, or a status nobody knows.
        ...["CLAIMABLE", "EXPIRED", "SOMETHING_NEW", undefined].map((status) =>
          code("status", { status } as object),
        ),
        code("no-campaign", { campaign: { id: undefined } }),
        { node: { status: "CLAIMED", item: null, campaign: null } },
        { node: null },
        null,
        code("fulfilled", { status: "FULFILLED" } as object),
      ]),
    );
    expect((await codes.list())?.rewards.map(({ rewardId }) => rewardId)).toEqual(["fulfilled"]);
  });

  it("reads page after page, and lists an item earned twice once", async () => {
    const pages: Record<string, unknown> = {
      first: listing([code("a"), code("b")], "second"),
      second: listing([code("a"), code("a", { campaign: { id: "other" } })], "third"),
      third: listing([code("c")]),
    };
    const { codes, fetchJson } = twitch(
      ({ variables }) => pages[(variables as { after?: string }).after ?? "first"],
    );
    expect(
      (await codes.list())?.rewards.map(({ campaignId, rewardId }) => `${campaignId}/${rewardId}`),
    ).toEqual(["camp/a", "camp/b", "other/a", "camp/c"]);
    expect(fetchJson).toHaveBeenCalledTimes(3);
  });

  it("stops after five pages", async () => {
    let page = 0;
    const { codes, fetchJson } = twitch(() => listing([code(`r${page}`)], `cursor-${(page += 1)}`));
    expect((await codes.list())?.rewards).toHaveLength(5);
    expect(fetchJson).toHaveBeenCalledTimes(5);
  });

  it("gives no list when the next page cannot be reached, so no code looks gone", async () => {
    const stuck = twitch(() => listing([code("a")], "same"));
    await expect(stuck.codes.list()).resolves.toBeUndefined();
    expect(stuck.fetchJson).toHaveBeenCalledTimes(2);
    for (const endCursor of [undefined, null, ""]) {
      const answer = listing([code("a")]);
      Object.assign(answer.data.currentUser.inventory.earnedDropRewards.pageInfo, {
        hasNextPage: true,
        endCursor,
      });
      const lost = twitch(() => answer);
      await expect(lost.codes.list()).resolves.toBeUndefined();
      expect(lost.fetchJson).toHaveBeenCalledTimes(1);
    }
  });

  it("gives no list when a later page is refused, so no code looks gone", async () => {
    const { codes } = twitch(({ variables }) =>
      (variables as { after?: string }).after
        ? { errors: [{ message: "service timeout" }] }
        : listing([code("a")], "second"),
    );
    await expect(codes.list()).resolves.toBeUndefined();
  });

  it("drops a redeem link too long to keep", async () => {
    const redemptionURL = `https://game.example/${"a".repeat(100_000)}`;
    const { codes } = twitch(() => listing([code("a", { item: { redemptionURL } })]));
    expect((await codes.list())?.rewards[0]).not.toHaveProperty("redeemUrl");
  });

  it("tells a list Twitch left out from an empty one", async () => {
    await expect(twitch(() => listing(undefined)).codes.list()).resolves.toBeUndefined();
    await expect(twitch(() => listing([])).codes.list()).resolves.toEqual({
      accountId: "42",
      rewards: [],
    });
  });

  it("takes the inventory's expiry date when the code comes without one", async () => {
    const listed = { ...reward, expiresAt: "2027-01-05T10:00:00.000Z" };
    await expect(twitch(() => value({ value: CODE })).codes.check(listed)).resolves.toEqual({
      kind: "code",
      expiresAt: "2027-01-05T10:00:00.000Z",
    });
    const own = twitch(() => value({ value: CODE, expiresAt: "2027-02-01T00:00:00Z" }));
    await expect(own.codes.check(listed)).resolves.toEqual({
      kind: "code",
      expiresAt: "2027-02-01T00:00:00.000Z",
    });
  });

  it("checks a reward without giving the code away, and reveals it only when asked", async () => {
    const { codes, fetchJson } = twitch(() =>
      value({ value: ` ${CODE} `, expiresAt: "2027-01-05T10:00:00Z" }),
    );
    const checked = await codes.check({ ...reward, redeemUrl: "https://game.example/redeem" });
    expect(checked).toEqual({
      kind: "code",
      expiresAt: "2027-01-05T10:00:00.000Z",
      redeemUrl: "https://game.example/redeem",
    });
    await expect(codes.reveal(reward)).resolves.toBe(CODE);
    expect(JSON.parse(String(fetchJson.mock.calls[0]?.[1]?.body))).toEqual({
      operationName: "RewardCodeModal",
      variables: { rewardCampaignID: "camp", rewardID: "rew" },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: "b48d2bd6e80366684092d14c97ced7a86497246c4dab0f3d877c7a308eefdd7f",
        },
      },
    });
  });

  it("drops a redeem link that holds the code", async () => {
    const { codes } = twitch(() => value({ value: "AB CD+1" }));
    for (const redeemUrl of [
      "https://game.example/?code=ab%20cd%2B1",
      "https://game.example/?code=%41B%20CD%2B1",
      "https://game.example/?code=AB+CD%2B1",
      "https://game.example/?next=%2Fredeem%3Fcode%3DAB%2BCD%252B1",
      "https://game.example/redeem#code=AB+CD%2B1",
      "https://game.example/ab-cd-1",
      // Cannot be read, so nobody knows what it holds.
      "https://game.example/?code=%E0%A4%A",
    ])
      expect(await codes.check({ ...reward, redeemUrl }), redeemUrl).toEqual({ kind: "code" });
    const redeemUrl = "https://game.example/redeem?lang=en&from=twitch%20drops#code";
    expect(await codes.check({ ...reward, redeemUrl })).toEqual({ kind: "code", redeemUrl });
  });

  it("takes only an empty value for a reward without a code", async () => {
    for (const empty of [null, { value: null }, { value: "" }, { value: " " }])
      expect(await twitch(() => value(empty)).codes.check(reward)).toEqual({ kind: "none" });
    for (const odd of [undefined, {}, { value: 7 }, { value: { code: CODE } }, "text"])
      expect(await twitch(() => value(odd)).codes.check(reward)).toEqual({
        kind: "unavailable",
      });
  });

  it("takes a server error for a reward without a code", async () => {
    const { codes, events, fetchJson } = twitch(() => ({
      errors: [{ message: "server error" }],
      data: { currentUser: { inventory: { rewardValue: null } } },
    }));
    await expect(codes.check(reward)).resolves.toEqual({ kind: "none" });
    await expect(codes.reveal(reward)).resolves.toBeUndefined();
    // Once each, and nothing reported.
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(events).toEqual([]);
  });

  it.each([
    ["an integrity rejection", () => ({ errors: [{ message: "failed integrity check" }] })],
    ["a query Twitch dropped", () => ({ errors: [{ message: "PersistedQueryNotFound" }] })],
    ["a lost session", () => ({ error: "Unauthorized", message: "OAuth token is invalid" })],
    ["a signed-out answer", () => ({ data: { currentUser: null } })],
    ["a partial answer", () => ({ data: { currentUser: { inventory: null } } })],
    [
      "an outage",
      () => {
        throw new SafeFetchError({
          kind: "http",
          status: 500,
          reason: `HTTP 500 Internal Server Error near "${CODE}"`,
        } as never);
      },
    ],
  ])("answers unavailable for %s, without an integrity refresh or a report", async (_, answer) => {
    const { codes, events, ensureIntegrity } = twitch(answer);
    await expect(codes.check(reward)).resolves.toEqual({ kind: "unavailable" });
    await expect(codes.reveal(reward)).resolves.toBeUndefined();
    await expect(codes.list()).resolves.toBeUndefined();
    expect(ensureIntegrity).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
