import { beforeEach, describe, expect, it } from "vitest";
import type { AccountsAnswer, MessageAnswer } from "@lurkloot/shared/controlPlane";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import {
  handleFixtureRequest,
  replaceFixtureAccount,
  resetFixture,
  stopFixtureAccount,
} from "../fixture/controlPlane";

beforeEach(resetFixture);

const post = (id: string, body: unknown) =>
  handleFixtureRequest("POST", `/v1/accounts/${id}/messages`, body);
const refusal = async (answer: ReturnType<typeof handleFixtureRequest>) => {
  const { status, body } = await answer;
  return [status, (body as { error?: { code?: string } }).error?.code];
};

// The app is developed and tested against this stand-in, so it has to refuse
// what serve refuses (packages/cli/tests/serve.test.ts).
describe("fixture control plane", () => {
  it("lists both accounts without a user id", async () => {
    const { body } = await handleFixtureRequest("GET", "/v1/accounts", undefined);
    const { accounts, deviceLogins } = body as AccountsAnswer;
    expect(accounts).toMatchObject([
      { id: "twitch", platform: "twitch", login: "fixture_viewer", enabled: true, running: true },
      { id: "kick", platform: "kick", enabled: true, running: true },
    ]);
    expect(accounts[1]).not.toHaveProperty("login");
    expect(deviceLogins).toEqual({ twitch: null, kick: null });
    expect(JSON.stringify(body)).not.toContain("accountId");
  });

  it("answers an account's snapshot with the other platform off and empty", async () => {
    const { body } = await post("twitch", { type: "getSnapshot" });
    const { settings, state } = (body as MessageAnswer<RuntimeSnapshot>).result;
    expect(settings.platform.twitch.enabled).toBe(true);
    expect(settings.platform.kick.enabled).toBe(false);
    expect(state.campaigns.twitch.length).toBeGreaterThan(0);
    expect(state.campaigns.kick).toEqual([]);
  });

  it("refuses the other platform's messages and settings", async () => {
    expect(
      await refusal(post("twitch", { type: "setAutomation", platform: "kick", enabled: true })),
    ).toEqual([400, "invalid_message"]);
    expect(
      await refusal(
        post("kick", { type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true }),
      ),
    ).toEqual([400, "invalid_message"]);
    expect(
      await refusal(
        post("twitch", {
          type: "saveSettings",
          settingsPatch: {},
          tickAfterSave: true,
          tickAfterSavePlatforms: ["twitch", "kick"],
        }),
      ),
    ).toEqual([400, "invalid_message"]);
    const { status, body } = await post("twitch", {
      type: "saveSettings",
      settingsPatch: { platform: { kick: { enabled: false } } },
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({
      error: { code: "settings_unrepresentable", paths: ["platform.kick"] },
    });
  });

  it("refuses messages serve does not take", async () => {
    expect(await refusal(post("twitch", { type: "exportCliCredentials" }))).toEqual([
      422,
      "unsupported_message",
    ]);
    expect(await refusal(post("twitch", {}))).toEqual([400, "invalid_message"]);
    expect(await refusal(post("twitch", { type: "claimReward" }))).toEqual([
      400,
      "invalid_message",
    ]);
  });

  it("answers for an account that is gone, and one that is not running", async () => {
    replaceFixtureAccount("twitch", "twitch-2");
    expect(await refusal(post("twitch", { type: "getSnapshot" }))).toEqual([
      404,
      "unknown_account",
    ]);
    expect(await refusal(handleFixtureRequest("POST", "/v1/accounts/twitch/logout", {}))).toEqual([
      404,
      "unknown_account",
    ]);
    expect((await post("twitch-2", { type: "getSnapshot" })).status).toBe(200);
    stopFixtureAccount("kick");
    expect(await refusal(post("kick", { type: "getSnapshot" }))).toEqual([
      503,
      "account_unavailable",
    ]);
    const { body } = await handleFixtureRequest("GET", "/v1/accounts", undefined);
    expect((body as AccountsAnswer).accounts[1]).toMatchObject({
      id: "kick",
      running: false,
      auth: { status: "unavailable" },
    });
  });

  it("has no session routes left", async () => {
    expect(await refusal(handleFixtureRequest("GET", "/v1/session", undefined))).toEqual([
      404,
      "not_found",
    ]);
    expect(
      await refusal(handleFixtureRequest("GET", "/v1/accounts/twitch/messages", undefined)),
    ).toEqual([405, "method_not_allowed"]);
  });
});
