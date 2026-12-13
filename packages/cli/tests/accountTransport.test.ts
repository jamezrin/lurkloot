import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAccounts, removeAccount, signInAccount, signOutAccount } from "../src/accountRegistry";
import type { TwitchWebIntegrityOptions } from "../src/auth/twitchWebIntegrity";
import type { Logger } from "../src/logger";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { createAccountTransport } from "../src/transport";
import { TWITCH_ANDROID_CLIENT_ID, TWITCH_WEB_CLIENT_ID } from "../src/twitch";
import { signIn, storedCredentials } from "./helpers/accounts";
import { testAccount } from "./helpers/fakeFarming";

const integrity = vi.hoisted(() => ({ options: undefined as unknown }));
vi.mock("../src/auth/twitchWebIntegrity", () => ({
  TwitchWebIntegrityManager: class {
    constructor(options: unknown) {
      integrity.options = options;
    }
  },
}));

const WEB = {
  twitch: {
    authToken: "web-token",
    clientId: TWITCH_WEB_CLIENT_ID,
    deviceId: "device",
    kasadaSessionCookie: "seed",
  },
};
const warnings: string[] = [];
const ignore = () => {};
const logger: Logger = {
  level: "warn",
  log: ignore,
  debug: ignore,
  info: ignore,
  warn: (message) => warnings.push(message),
  error: ignore,
};

let dir: string;
beforeEach(async () => {
  warnings.length = 0;
  dir = await mkdtemp(join(tmpdir(), "lurkloot-farm-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function open(env: NodeJS.ProcessEnv = {}) {
  const account = readAccounts(dir, env).accounts[0]!;
  return createAccountTransport("http", dir, account, logger, env);
}

async function startWeb(env?: NodeJS.ProcessEnv) {
  signIn(dir, WEB);
  const { handle } = await open(env);
  const { onSessionCookie } = integrity.options as TwitchWebIntegrityOptions;
  // A sign-in from here on gets a later time.
  await delay(2);
  return { handle, rotate: (value: string) => onSessionCookie?.(value) };
}

describe("the transport of one account", () => {
  it("has that account's credentials and no other's", async () => {
    signIn(dir, { ...WEB, kick: { sessionToken: "kick" } });
    const second = { twitch: { authToken: "second" } };
    signInAccount(dir, "twitch-2", "twitch", second);
    const credentialsOf = async (id: string) =>
      (await createAccountTransport("http", dir, testAccount(id), logger, {})).credentials;
    expect(await credentialsOf("twitch")).toEqual(WEB);
    expect(await credentialsOf("twitch-2")).toMatchObject(second);
    expect(await credentialsOf("kick")).toEqual({ kick: { sessionToken: "kick" } });
  });

  it("makes no web integrity for a Kick account", async () => {
    integrity.options = undefined;
    signIn(dir, { ...WEB, kick: { sessionToken: "kick" } });
    await createAccountTransport("http", dir, testAccount("kick"), logger, {});
    expect(integrity.options).toBeUndefined();
  });

  it("follows its own account only", async () => {
    signIn(dir, { twitch: { authToken: "old" } });
    const { handle, credentials } = await open();
    const build = () =>
      handle.createAdapter("twitch", () => {}, toEngineSettings(DEFAULT_CLI_SETTINGS));
    signIn(dir, { twitch: { authToken: "renewed" } });
    build();
    expect(credentials.twitch?.authToken).toBe("renewed");
    removeAccount(dir, "twitch");
    signIn(dir, { twitch: { authToken: "someone else" } });
    build();
    expect(credentials.twitch?.authToken).toBeUndefined();
  });
});

describe("the rotated session cookie", () => {
  it("is stored beside the rest of the sign-in", async () => {
    const { rotate } = await startWeb();
    rotate("rotated");
    expect(storedCredentials(dir).twitch).toEqual({
      ...WEB.twitch,
      kasadaSessionCookie: "rotated",
    });
  });

  it("is not stored in a later sign-in with another client", async () => {
    const { handle, rotate } = await startWeb();
    const android = { authToken: "android", clientId: TWITCH_ANDROID_CLIENT_ID };
    signIn(dir, { twitch: android });
    handle.createAdapter("twitch", () => {}, toEngineSettings(DEFAULT_CLI_SETTINGS));
    rotate("rotated");
    expect(storedCredentials(dir).twitch).toEqual(android);
  });

  it("is not stored in an account added after the first was removed", async () => {
    const { rotate } = await startWeb();
    removeAccount(dir, "twitch");
    signIn(dir, WEB);
    rotate("rotated");
    expect(storedCredentials(dir).twitch?.kasadaSessionCookie).toBe("seed");
  });

  it("is stored for a sign-in made after the account list was read", async () => {
    signIn(dir, WEB);
    const account = readAccounts(dir, {}).accounts[0]!;
    await delay(2);
    const renewed = { ...WEB.twitch, authToken: "renewed" };
    signIn(dir, { twitch: renewed });
    await createAccountTransport("http", dir, account, logger, {});
    (integrity.options as TwitchWebIntegrityOptions).onSessionCookie?.("rotated");
    expect(storedCredentials(dir).twitch).toEqual({ ...renewed, kasadaSessionCookie: "rotated" });
  });

  // The same client and even the same user: only the sign-in differs.
  it.each([
    ["with the same client", { ...WEB.twitch, authToken: "other", kasadaSessionCookie: "other" }],
    ["that repeats the old one", WEB.twitch],
  ])("is not stored in a later sign-in %s", async (_name, twitch) => {
    const { rotate } = await startWeb();
    signIn(dir, { twitch });
    rotate("rotated");
    expect(storedCredentials(dir).twitch).toEqual(twitch);
  });

  it("is not stored in a sign-in that replaced one of the previous version", async () => {
    await writeFile(join(dir, "credentials.json"), JSON.stringify(WEB));
    await open();
    const { onSessionCookie } = integrity.options as TwitchWebIntegrityOptions;
    onSessionCookie?.("first");
    expect(storedCredentials(dir).twitch?.kasadaSessionCookie).toBe("first");
    signIn(dir, WEB);
    onSessionCookie?.("second");
    expect(storedCredentials(dir).twitch?.kasadaSessionCookie).toBe("seed");
  });

  it("is not stored after a sign-out", async () => {
    const { rotate } = await startWeb();
    signOutAccount(dir, "twitch");
    rotate("rotated");
    expect(storedCredentials(dir).twitch?.kasadaSessionCookie).toBeUndefined();
  });

  it("is stored again and again while the sign-in stays, its token in a variable or not", async () => {
    const { rotate } = await startWeb({ SA_TWITCH_AUTH_TOKEN: "env-token" });
    rotate("first");
    rotate("second");
    expect(storedCredentials(dir).twitch?.kasadaSessionCookie).toBe("second");
  });

  it("only warns when it cannot be saved, without showing it", async () => {
    const { rotate } = await startWeb();
    const path = join(dir, "credentials.json");
    await writeFile(path, "{broken");
    expect(() => rotate("rotated-secret")).not.toThrow();
    await vi.waitFor(() =>
      expect(warnings).toEqual([
        `Could not save Twitch's renewed session cookie: ${path} is not valid JSON`,
      ]),
    );
    expect(await readFile(path, "utf8")).toBe("{broken");
  });
});
