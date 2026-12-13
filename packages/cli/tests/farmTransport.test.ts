import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeAccount } from "../src/accountRegistry";
import type { TwitchWebIntegrityOptions } from "../src/auth/twitchWebIntegrity";
import { createFarmTransport, loadFarmCredentials } from "../src/farmTransport";
import type { Logger } from "../src/logger";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { TWITCH_ANDROID_CLIENT_ID, TWITCH_WEB_CLIENT_ID } from "../src/twitch";
import { signIn } from "./helpers/accounts";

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

async function startWeb() {
  signIn(dir, WEB);
  const enabled = { twitch: true, kick: false };
  const { handle } = await createFarmTransport("http", dir, enabled, logger, {});
  const { onSessionCookie } = integrity.options as TwitchWebIntegrityOptions;
  return { handle, rotate: (value: string) => onSessionCookie?.(value) };
}

describe("the rotated session cookie", () => {
  it("is stored beside the rest of the sign-in", async () => {
    const { rotate } = await startWeb();
    rotate("rotated");
    expect(loadFarmCredentials(dir, {}).twitch).toEqual({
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
    expect(loadFarmCredentials(dir, {}).twitch).toEqual(android);
  });

  it("is not stored in an account added after the first was removed", async () => {
    const { rotate } = await startWeb();
    removeAccount(dir, "twitch");
    signIn(dir, WEB);
    rotate("rotated");
    expect(loadFarmCredentials(dir, {}).twitch?.kasadaSessionCookie).toBe("seed");
  });

  it("only warns when it cannot be saved, without showing it", async () => {
    const { rotate } = await startWeb();
    const path = join(dir, "credentials.json");
    await writeFile(path, "{broken");
    expect(() => rotate("rotated-secret")).not.toThrow();
    expect(warnings).toEqual([
      `Could not save Twitch's renewed session cookie: ${path} is not valid JSON`,
    ]);
    expect(await readFile(path, "utf8")).toBe("{broken");
  });
});
