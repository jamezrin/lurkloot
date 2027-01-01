import { describe, expect, it, vi } from "vitest";
import { fetchTwitchInBackgroundWith } from "@lurkloot/core/twitch/transport";
import { PLATFORM_ORIGIN_RULE_IDS } from "../src/core/platformRequestOrigin";
import { keepTwitchAnswersOffDisk, twitchAnswerRule } from "../src/core/twitchAnswerStorage";

const HOST = "5c1f0c6e-0000-4000-8000-000000000000";

describe("the rule that keeps Twitch's answers off Firefox's disk", () => {
  const rule = twitchAnswerRule(HOST);

  it("changes the answer and nothing of the request", () => {
    expect(rule.action).toEqual({
      type: "modifyHeaders",
      responseHeaders: [{ header: "cache-control", operation: "set", value: "no-store" }],
    });
  });

  it("is for the extension's own GraphQL POSTs alone", () => {
    expect(rule.condition).toEqual({
      initiatorDomains: [HOST],
      requestDomains: ["gql.twitch.tv"],
      requestMethods: ["post"],
    });
  });

  it("is installed for the session, in place of an earlier one", async () => {
    const updateSessionRules = vi.fn(async () => undefined);
    await keepTwitchAnswersOffDisk({ updateSessionRules }, HOST);
    expect(updateSessionRules).toHaveBeenCalledExactlyOnceWith({
      removeRuleIds: [rule.id],
      addRules: [rule],
    });
    expect(PLATFORM_ORIGIN_RULE_IDS).not.toContain(rule.id);
  });

  it("stops nothing where it cannot be installed", async () => {
    const updateSessionRules = vi.fn(async () => {
      throw new Error("no rules here");
    });
    await expect(keepTwitchAnswersOffDisk({ updateSessionRules }, HOST)).resolves.toBeUndefined();
    await expect(keepTwitchAnswersOffDisk(undefined, HOST)).resolves.toBeUndefined();
  });

  // `cache: "no-store"` would do the same on the disk, but sends Twitch two more headers.
  it("leaves the request itself as it was", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ data: {} }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await fetchTwitchInBackgroundWith({}, "https://gql.twitch.tv/gql", {
      method: "POST",
      body: "{}",
    });
    vi.unstubAllGlobals();
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty("cache");
  });
});
