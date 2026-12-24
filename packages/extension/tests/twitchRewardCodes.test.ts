import { describe, expect, it, vi } from "vitest";
import { resolveCompatibility } from "@lurkloot/core";
import type { CompletedReward, PageFetcher } from "@lurkloot/core/adapter";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { TwitchAdapter } from "@lurkloot/core/twitch";
import type { EngineEvent } from "@lurkloot/shared/events";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";

// How Twitch lists the rewards an account completed and answers for their codes
// (#1454). The answers here follow Twitch's own web client; none was read with a
// real account.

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
const listing = (campaigns: unknown) => ({
  data: { currentUser: { id: "42", inventory: { completedRewardCampaigns: campaigns } } },
});

describe("Twitch reward codes", () => {
  it("lists the rewards of completed campaigns, with a link only when it is https", async () => {
    const { codes, fetchJson } = twitch(() =>
      listing([
        {
          id: "camp",
          name: "Campaign",
          externalURL: "https://game.example/info",
          game: { displayName: "Game" },
          rewards: [
            { id: "a", name: "Mount", redemptionURL: "https://game.example/redeem" },
            { id: "b", name: "Hat", redemptionURL: "javascript:alert(1)" },
            { name: "no id" },
            null,
          ],
        },
        {
          id: "plain",
          name: "No game",
          externalURL: "http://game.example",
          rewards: [{ id: "c" }],
        },
        null,
      ]),
    );
    await expect(codes.list()).resolves.toEqual({
      accountId: "42",
      rewards: [
        {
          campaignId: "camp",
          rewardId: "a",
          rewardName: "Mount",
          gameName: "Game",
          redeemUrl: "https://game.example/redeem",
        },
        {
          campaignId: "camp",
          rewardId: "b",
          rewardName: "Hat",
          gameName: "Game",
          redeemUrl: "https://game.example/info",
        },
        { campaignId: "plain", rewardId: "c", rewardName: "No game" },
      ],
    });
    expect(JSON.parse(String(fetchJson.mock.calls[0]?.[1]?.body))).toMatchObject({
      operationName: "Inventory",
      variables: { fetchRewardCampaigns: true },
    });
  });

  it("drops a redeem link too long to keep", async () => {
    const redemptionURL = `https://game.example/${"a".repeat(100_000)}`;
    const { codes } = twitch(() =>
      listing([{ id: "camp", rewards: [{ id: "a", redemptionURL }] }]),
    );
    expect((await codes.list())?.rewards).toEqual([
      { campaignId: "camp", rewardId: "a", rewardName: "a" },
    ]);
  });

  it("tells a list Twitch left out from an empty one", async () => {
    await expect(twitch(() => listing(undefined)).codes.list()).resolves.toBeUndefined();
    await expect(twitch(() => listing([])).codes.list()).resolves.toEqual({
      accountId: "42",
      rewards: [],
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
