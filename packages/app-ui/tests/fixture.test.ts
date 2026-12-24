import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountsAnswer,
  AccountView,
  ControlPlaneErrorBody,
  DeviceLoginAnswer,
  MessageAnswer,
  PauseAllAnswer,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import {
  handleFixtureRequest,
  replaceFixtureAccount,
  resetFixture,
  setFixtureDeviceToken,
  stopFixtureAccount,
} from "../fixture/controlPlane";

beforeEach(() => resetFixture());

const post = (id: string, body: unknown) =>
  handleFixtureRequest("POST", `/v1/accounts/${id}/messages`, body);
const list = async () =>
  (await handleFixtureRequest("GET", "/v1/accounts", undefined)).body as AccountsAnswer;
const view = async (id: string): Promise<AccountView | undefined> =>
  (await list()).accounts.find((account) => account.id === id);
const ids = async () => (await list()).accounts.map(({ id }) => id);
const send = (method: string, path: string, body?: unknown) =>
  handleFixtureRequest(method, `/v1/accounts/${path}`, body);
// Pastes the address of somebody's sign-in. `to` is an account, or adds one.
const signIn = (token: string, to?: string, options?: object) =>
  send("POST", to ? `${to}/sign-in/browser-login` : "sign-in/twitch/browser-login", {
    address: `https://www.twitch.tv/#access_token=${token}`,
    ...(options ? { options } : {}),
  });
const refusal = async (answer: ReturnType<typeof handleFixtureRequest>) => {
  const { status, body } = await answer;
  return [status, (body as { error?: { code?: string } }).error?.code];
};

// The app is developed and tested against this stand-in, so it has to refuse
// what serve refuses (packages/cli/tests/serve.test.ts).
describe("fixture control plane", () => {
  it("offers no sign-in of the page's own", async () => {
    expect(await handleFixtureRequest("GET", "/v1/login", undefined)).toEqual({
      status: 200,
      body: { available: false, method: null, signedIn: false },
    });
  });

  it("lists two Twitch accounts, one to sign in again, and one of Kick", async () => {
    const answer = await list();
    expect(answer.accounts).toMatchObject([
      {
        id: "twitch",
        platform: "twitch",
        login: "fixture_viewer",
        enabled: true,
        running: true,
        auth: { status: "healthy" },
        farming: { session: { status: "watching" }, watching: { title: expect.any(String) } },
      },
      {
        id: "twitch-2",
        platform: "twitch",
        login: "fixture_alt",
        enabled: true,
        running: true,
        auth: { status: "invalid_credentials", credential: { present: true } },
        farming: { session: { status: "paused", reasonCode: "authentication_unhealthy" } },
      },
      { id: "kick", platform: "kick", login: "fixture_viewer", auth: { status: "healthy" } },
    ]);
    expect(answer.deviceLogins).toEqual({ twitch: null, kick: null });
    expect(JSON.stringify(answer)).not.toContain("accountId");
  });

  it("starts with the stand-ins alone on request", async () => {
    vi.stubEnv("LURKLOOT_FIXTURE_ACCOUNTS", "none");
    resetFixture();
    vi.unstubAllEnvs();
    const { accounts } = await list();
    for (const account of accounts) expect(account).not.toHaveProperty("login");
    expect(accounts).toMatchObject([
      { id: "twitch", placeholder: true, auth: { status: "missing_credentials" } },
      { id: "kick", placeholder: true, auth: { status: "missing_credentials" } },
    ]);
  });

  it("answers an account's snapshot with the other platform off and empty", async () => {
    const { body } = await post("twitch", { type: "getSnapshot" });
    const { settings, state } = (body as MessageAnswer<RuntimeSnapshot>).result;
    expect(settings.platform.twitch.enabled).toBe(true);
    expect(settings.platform.kick.enabled).toBe(false);
    expect(state.campaigns.twitch.length).toBeGreaterThan(0);
    expect(state.campaigns.kick).toEqual([]);
  });

  it("has a channel points balance for each Watchlist channel, one of them old", async () => {
    for (const id of ["twitch", "kick"] as const) {
      const { body } = await post(id, { type: "getSnapshot" });
      const { settings, state } = (body as MessageAnswer<RuntimeSnapshot>).result;
      const channels = state.channelPointsBalances?.[id]?.channels ?? {};
      expect(Object.keys(channels)).toEqual(settings.platform[id].watchlistChannels);
      const old = Object.values(channels).filter((entry) => entry.fetchedAt !== entry.checkedAt);
      expect(old).toHaveLength(id === "twitch" ? 1 : 0);
    }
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

  it("refuses Twitch Extensions through Kick", async () => {
    const { status, body } = await post("kick", {
      type: "saveSettings",
      settingsPatch: { twitchExtensions: { nopixel: { enabled: true } } },
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({
      error: { code: "settings_unrepresentable", paths: ["twitchExtensions"] },
    });
  });

  it("gives each account its own settings, and both the shared ones", async () => {
    const settingsOf = async (id: string) => {
      const { body } = await post(id, { type: "getSnapshot" });
      return (body as MessageAnswer<RuntimeSnapshot>).result.settings;
    };
    const before = { twitch: await settingsOf("twitch"), kick: await settingsOf("kick") };
    expect(before.twitch.autoClaim).not.toBe(before.kick.autoClaim);
    expect(before.twitch.priorityMode).not.toBe(before.kick.priorityMode);
    await post("kick", {
      type: "saveSettings",
      settingsPatch: { preferKnownChannels: false, pollIntervalMinutes: 7 },
    });
    expect(await settingsOf("twitch")).toMatchObject({
      preferKnownChannels: true,
      pollIntervalMinutes: 7,
    });
    expect(await settingsOf("kick")).toMatchObject({
      preferKnownChannels: false,
      pollIntervalMinutes: 7,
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
    resetFixture();
    stopFixtureAccount("kick");
    expect(await refusal(post("kick", { type: "getSnapshot" }))).toEqual([
      503,
      "account_unavailable",
    ]);
    const kick = await view("kick");
    expect(kick).toMatchObject({ running: false, auth: { status: "unavailable" } });
    expect(kick).not.toHaveProperty("farming");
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

describe("the fixture's sign-ins", () => {
  it("adds whoever is new, and refreshes a user who is here", async () => {
    expect((await signIn("abc")).body).toEqual({
      platform: "twitch",
      accountId: "twitch-3",
      outcome: "added",
      environmentOverride: false,
      login: "fixture_viewer_2",
    } satisfies SignInAnswer);
    expect((await signIn("as_fixture_alt")).body).toMatchObject({
      accountId: "twitch-2",
      outcome: "refreshed",
      login: "fixture_alt",
    });
    expect(await ids()).toEqual(["twitch", "twitch-2", "twitch-3", "kick"]);
    // It farms now, and something else than the first account.
    const [first, second] = (await list()).accounts;
    expect(second!.auth.status).toBe("healthy");
    expect(second!.farming?.watching?.channel).not.toBe(first!.farming?.watching?.channel);
  });

  it("has yet to check an account that was just added", async () => {
    await signIn("as_owl");
    const added = async () => (await view("twitch-3"))!.auth.status;
    expect(await added()).toBe("checking");
    expect(await added()).toBe("healthy");
  });

  it("gives the first account of a platform the stand-in's id", async () => {
    resetFixture("none");
    const file = { credentials: { kick: { sessionToken: "as_owl" } } };
    expect((await send("POST", "sign-in/kick/import", file)).body).toMatchObject({
      accountId: "kick",
      outcome: "added",
      login: "owl",
    });
    expect(await view("kick")).not.toHaveProperty("placeholder");
    expect(await ids()).toEqual(["twitch", "kick"]);
  });

  describe("importing a file", () => {
    const twitch = { authToken: "as_owl", deviceId: "d", kasadaSessionCookie: "k" };
    const kick = { sessionToken: "as_owl" };

    it.each([
      ["twitch", { twitch }],
      ["twitch", { twitch: { authToken: "as_owl", clientId: "c" }, kick: {} }],
      ["kick", { twitch: { authToken: "as_owl" }, kick }],
    ])("signs in to %s with what serve accepts", async (platform, credentials) => {
      expect(
        (await send("POST", `sign-in/${platform}/import`, { version: 1, credentials })).body,
      ).toMatchObject({ platform, outcome: "added", login: "owl" });
    });

    it.each<[string, string, unknown, number, string]>([
      ["no object", "kick", null, 400, "invalid_credentials_file"],
      ["no credentials", "kick", { kick }, 400, "invalid_credentials_file"],
      ["an empty part", "kick", { credentials: { kick: {} } }, 400, "invalid_credentials_file"],
      [
        "a token that is not text",
        "kick",
        { credentials: { kick: { sessionToken: 7 } } },
        400,
        "invalid_credentials_file",
      ],
      [
        "something else that is not text",
        "kick",
        { credentials: { twitch: { ...twitch, deviceId: 7 }, kick } },
        400,
        "invalid_credentials_file",
      ],
      [
        "the other platform only",
        "kick",
        { credentials: { twitch, kick: {} } },
        422,
        "credentials_file_lacks_platform",
      ],
      [
        "a Twitch token alone",
        "twitch",
        { credentials: { twitch: { authToken: "as_owl" } } },
        422,
        "credentials_file_incomplete",
      ],
      [
        "a Twitch export without the Kasada cookie",
        "twitch",
        { credentials: { twitch: { ...twitch, kasadaSessionCookie: undefined } } },
        422,
        "credentials_file_incomplete",
      ],
    ])("refuses a file with %s, and changes no account", async (_name, platform, file, ...why) => {
      const known = async () =>
        (await list()).accounts.map(({ auth, farming: _farming, ...account }) => ({
          ...account,
          auth: { ...auth, checkedAt: undefined },
        }));
      const before = await known();
      const existing = platform === "twitch" ? "twitch-2" : "kick";
      for (const path of [`sign-in/${platform}`, `${existing}/sign-in`])
        expect(await refusal(send("POST", `${path}/import`, file))).toEqual(why);
      expect(await known()).toEqual(before);
    });
  });

  it("reads the pasted address as serve does", async () => {
    const paste = (address: string) => send("POST", "sign-in/twitch/browser-login", { address });
    for (const address of [
      "https://www.twitch.tv/#scope=&access_token=as_owl&token_type=bearer",
      " access_token=as_owl&scope= ",
    ])
      expect((await paste(address)).body).toMatchObject({ login: "owl" });
    const before = await ids();
    for (const address of [
      "",
      "https://www.twitch.tv/",
      "https://www.twitch.tv/?access_token=abc",
      "https://www.twitch.tv/#access_token=",
      "https://www.twitch.tv/#access_token=abc-def",
      "https://www.twitch.tv/#error=access_denied&access_token=abc",
    ])
      expect(await refusal(paste(address))).toEqual([400, "invalid_redirect"]);
    expect(await ids()).toEqual(before);
  });

  it("saves nothing for somebody else on an account, and says who it was", async () => {
    const { status, body } = await signIn("as_owl", "twitch-2");
    expect(status).toBe(409);
    expect((body as ControlPlaneErrorBody).error).toMatchObject({
      code: "other_user",
      login: "owl",
    });
    expect(await refusal(signIn("late_owl", "twitch-2"))).toEqual([409, "unknown_user"]);
    expect(await refusal(signIn("rejected", "twitch-2"))).toEqual([422, "login_rejected"]);
    expect((await view("twitch-2"))!.auth.status).toBe("invalid_credentials");
    expect((await signIn("abc", "twitch-2")).body).toMatchObject({ outcome: "refreshed" });
    expect((await view("twitch-2"))!.auth.status).toBe("healthy");
  });

  it("starts a new account with a copy of another's settings, once", async () => {
    await post("twitch", {
      type: "saveSettings",
      settingsPatch: { autoClaim: false, platform: { twitch: { enabled: false } } },
    });
    const copySettingsFrom = "twitch";
    expect(await refusal(signIn("abc", undefined, { copySettingsFrom: "kick" }))).toEqual([
      400,
      "invalid_request",
    ]);
    await signIn("abc", undefined, { copySettingsFrom });
    const autoClaim = async (id: string) =>
      ((await post(id, { type: "getSnapshot" })).body as MessageAnswer<RuntimeSnapshot>).result
        .settings.autoClaim;
    expect((await view("twitch-3"))!.enabled).toBe(true);
    expect(await autoClaim("twitch-3")).toBe(false);
    await post("twitch", { type: "saveSettings", settingsPatch: { autoClaim: true } });
    expect(await autoClaim("twitch-3")).toBe(false);
  });

  it("sets an account aside that turns out to have an older one's user", async () => {
    expect((await signIn("late_fixture_viewer")).body).not.toHaveProperty("login");
    expect(await view("twitch-3")).not.toHaveProperty("login");
    const repeating = await view("twitch-3");
    expect(repeating).toMatchObject({
      login: "fixture_viewer",
      repeats: "twitch",
      running: false,
      auth: { status: "checking" },
    });
    expect(repeating).not.toHaveProperty("farming");
    expect(await refusal(post("twitch-3", { type: "getSnapshot" }))).toEqual([
      503,
      "account_unavailable",
    ]);
    // Pausing the older one does not start it, signing out of it does.
    await post("twitch", { type: "setAutomation", platform: "twitch", enabled: false });
    expect((await view("twitch-3"))!.repeats).toBe("twitch");
    await send("POST", "twitch/logout", {});
    expect(await view("twitch-3")).toMatchObject({ running: true });
    expect(await view("twitch-3")).not.toHaveProperty("repeats");
  });

  it("ends a device login as serve does", async () => {
    const poll = async (path: string) => {
      let answer: DeviceLoginAnswer | undefined;
      for (let count = 0; count < 15; count += 1)
        answer = (await send("GET", `${path}/device-login`)).body as DeviceLoginAnswer;
      return answer!.deviceLogin;
    };
    const started = await send("POST", "sign-in/kick/device-login", {});
    expect((started.body as DeviceLoginAnswer).deviceLogin).not.toHaveProperty("target");
    expect(await poll("sign-in/kick")).toMatchObject({
      status: "approved",
      finishedAt: expect.any(String),
      result: { accountId: "kick-2", outcome: "added" },
    });
    expect((await list()).deviceLogins.kick?.result?.accountId).toBe("kick-2");

    setFixtureDeviceToken("as_owl");
    await send("POST", "kick/sign-in/device-login", {});
    expect(await poll("kick/sign-in")).toMatchObject({
      status: "failed",
      errorCode: "other_user",
      error: { login: "owl" },
    });
    expect((await view("kick"))!.deviceLogin?.errorCode).toBe("other_user");
  });
});

describe("removing the fixture's accounts", () => {
  it("never gives an id twice, and leaves a stand-in for the last one", async () => {
    await signIn("as_owl");
    expect((await send("DELETE", "twitch-3")).body).toEqual({
      platform: "twitch",
      accountId: "twitch-3",
      incomplete: false,
    });
    expect((await signIn("as_owl")).body).toMatchObject({ accountId: "twitch-4" });
    await send("DELETE", "kick");
    expect(await view("kick-2")).toMatchObject({ placeholder: true, enabled: true });
    for (const id of ["kick", "kick-2", "sign-in"])
      expect(await refusal(send("DELETE", id))).toEqual([404, "unknown_account"]);
    expect(await refusal(send("GET", "twitch"))).toEqual([405, "method_not_allowed"]);
  });

  it("forgets the device login that added the account", async () => {
    await send("POST", "sign-in/kick/device-login", {});
    for (let count = 0; count < 15; count += 1) await send("GET", "sign-in/kick/device-login");
    expect((await list()).deviceLogins.kick).not.toBeNull();
    await send("DELETE", "kick-2");
    expect((await list()).deviceLogins.kick).toBeNull();
  });
});

describe("the fixture's Pause all", () => {
  const all = async (what: "pause" | "resume") =>
    (await send("POST", `${what}-all`, {})).body as PauseAllAnswer;
  const turn = (id: string, enabled: boolean) =>
    post(id, { type: "setAutomation", platform: id.split("-")[0], enabled });
  const on = async () => {
    const { accounts } = await list();
    return accounts.filter(({ enabled }) => enabled).map(({ id }) => id);
  };

  it("resumes the accounts it paused, and not one the user paused since", async () => {
    await turn("kick", false);
    expect(await all("pause")).toEqual({ changed: ["twitch", "twitch-2"], failed: [] });
    expect(await on()).toEqual([]);
    expect((await view("twitch"))!.farming).toEqual({
      session: { status: "paused", reasonCode: "platform_disabled" },
    });
    await turn("twitch-2", true);
    await turn("twitch-2", false);
    expect(await all("resume")).toEqual({ changed: ["twitch"], failed: [] });
    expect(await on()).toEqual(["twitch"]);
  });

  it("resumes every signed-in account when it paused none", async () => {
    for (const id of ["twitch", "twitch-2", "kick"]) await turn(id, false);
    await send("POST", "twitch-2/logout", {});
    expect(await all("resume")).toEqual({ changed: ["twitch", "kick"], failed: [] });
  });

  it("leaves stand-ins and repeated accounts alone, and reports one not running", async () => {
    await signIn("late_fixture_viewer");
    await list();
    await send("DELETE", "kick");
    stopFixtureAccount("twitch-2");
    expect(await all("pause")).toEqual({ changed: ["twitch"], failed: ["twitch-2"] });
    expect(await on()).toEqual(["twitch-2", "twitch-3", "kick-2"]);
    expect(await all("resume")).toEqual({ changed: ["twitch"], failed: [] });
  });
});
