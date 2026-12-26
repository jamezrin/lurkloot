import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountsAnswer, DeviceLoginAnswer } from "@lurkloot/shared/controlPlane";
import type { EngineSettings, Platform } from "@lurkloot/shared/models";
import {
  accountCredentialHealth,
  readAccounts,
  removeAccount,
  signInAccount,
} from "../src/accountRegistry";
import type { Sleep } from "../src/auth/deviceLogin";
import { type IdentifyUser, SignInRefusedError } from "../src/auth/signIn";
import { startKickDeviceLogin, type TvLinkAuthenticator } from "../src/auth/kickDeviceFlow";
import type { ControlPlaneMessage } from "../src/runtime/controlPlane";
import { REMOVAL_WAIT_MS, startAccountControlPlane } from "../src/runtime/serve";
import { deleteConfigSettings } from "../src/accountRemoval";
import { loadConfig } from "../src/config";
import type { Logger } from "../src/logger";
import { createAccountsConfigStore, type AccountsConfigStore } from "../src/settingsStore";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { TWITCH_ANDROID_CLIENT_ID } from "../src/twitch";
import { signIn, storedCredentials } from "./helpers/accounts";
import { deferred } from "./helpers/deferred";
import { fakeSupervisor } from "./helpers/fakeFarming";

// Sentinels: none may appear in a response or log line, except where the
// caller must see it (the Kick link goes to the caller, never the log).
const TWITCH_TOKEN = "twitchtokensentinel0123456789";
const PASTED_ADDRESS = `https://www.twitch.tv/#access_token=${TWITCH_TOKEN}&scope=&token_type=bearer`;
const DEVICE_TOKEN = "devicetokensentinel9876543210";
const DEVICE_CODE = "devicecodesentinel-abc";
const KICK_TOKEN = "kick-session-sentinel-xyz";
const KICK_UUID = "KICK-UUID-SENTINEL";
const KICK_CODE = "424242";
const USER_ID = "useridsentinel31337";

let dir: string;
const lines: string[] = [];
const bodies: string[] = [];
const hosts: Array<{ close(): Promise<void> }> = [];

const logger: Logger = {
  level: "debug",
  log: (_level, message) => lines.push(message),
  debug: (message) => lines.push(message),
  info: (message) => lines.push(message),
  warn: (message) => lines.push(message),
  error: (message) => lines.push(message),
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-serve-auth-"));
});

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  json: unknown;
}

function send(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolveReply, rejectReply) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: {
          ...(body !== undefined || method === "POST"
            ? { "content-type": "application/json" }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          bodies.push(text);
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on("error", rejectReply);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function errorCode(reply: Reply): string | undefined {
  return (reply.json as { error?: { code?: string } } | undefined)?.error?.code;
}

// A sleep the test releases by hand; it rejects when its signal aborts.
function manualSleep() {
  const waiting: Array<() => void> = [];
  const sleep: Sleep = (_ms, signal) =>
    new Promise((resolveSleep, rejectSleep) => {
      if (signal?.aborted) {
        rejectSleep(signal.reason);
        return;
      }
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolveSleep();
      };
      const onAbort = () => {
        waiting.splice(waiting.indexOf(wake), 1);
        rejectSleep(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(wake);
    });
  return {
    sleep,
    get waiting() {
      return waiting.length;
    },
    release() {
      for (const wake of waiting.splice(0)) wake();
    },
  };
}

// Twitch's id.twitch.tv endpoints, mocked: validate answers for the pasted
// token, device hands out DEVICE_CODE, and token answers from a queue.
function twitchFetch(options: {
  validate?: { status: number; body: Record<string, unknown> } | "network";
  tokenAnswers?: Array<Record<string, unknown>>;
  // The validation answers once this does.
  validateWhen?: Promise<void>;
  // Laid over the answer with the device code.
  device?: Record<string, unknown>;
}) {
  const tokenAnswers = [...(options.tokenAnswers ?? [])];
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth2/validate")) {
      await options.validateWhen;
      if (options.validate === "network") throw new TypeError("fetch failed");
      const validate = options.validate ?? {
        status: 200,
        body: { client_id: TWITCH_ANDROID_CLIENT_ID, login: "someone", user_id: "1" },
      };
      return new Response(JSON.stringify(validate.body), { status: validate.status });
    }
    if (url.endsWith("/oauth2/device"))
      return new Response(
        JSON.stringify({
          device_code: DEVICE_CODE,
          user_code: "ABCDEFGH",
          verification_uri: "https://www.twitch.tv/activate",
          interval: 5,
          expires_in: 1800,
          ...options.device,
        }),
        { status: 200 },
      );
    if (url.endsWith("/oauth2/token"))
      return new Response(
        JSON.stringify(tokenAnswers.shift() ?? { message: "authorization_pending" }),
        { status: 400 },
      );
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function kickClient(answers: Array<{ token?: string } | Error>) {
  const queue = [...answers];
  const authenticate = vi.fn(async () => {
    const next = queue.shift() ?? {};
    if (next instanceof Error) throw next;
    return next;
  });
  const dispose = vi.fn(async () => {});
  // The client (cycletls in production) starts on the first poll.
  const createClient = vi.fn(async () => ({
    authenticate: authenticate as unknown as TvLinkAuthenticator,
    dispose,
  }));
  const start = () =>
    startKickDeviceLogin({
      link: {
        uuid: KICK_UUID,
        code: KICK_CODE,
        verificationUrl: `https://kick.com/tv/login?uuid=${KICK_UUID}&code=${KICK_CODE}`,
      },
      createClient,
    });
  return { authenticate, dispose, createClient, start };
}

async function start(
  options: {
    fetchImpl?: typeof fetch;
    kick?: () => ReturnType<typeof startKickDeviceLogin>;
    sleep?: Sleep;
    now?: () => number;
    env?: NodeJS.ProcessEnv;
    // Who a sign-in that does not say it belongs to.
    identify?: IdentifyUser;
    accounts?: Parameters<typeof fakeSupervisor>[1];
    // The config file whose settings the sign-ins change.
    store?: AccountsConfigStore;
  } = {},
) {
  const env = options.env ?? {};
  const handleMessage = vi.fn(async (message: ControlPlaneMessage) =>
    message.type === "getSnapshot"
      ? {
          settings: toEngineSettings(DEFAULT_CLI_SETTINGS) as EngineSettings,
          state: structuredClone(DEFAULT_STATE),
        }
      : undefined,
  );
  const supervisor = fakeSupervisor(handleMessage, options.accounts);
  const { store } = options;
  const host = await startAccountControlPlane(supervisor, {
    binding: { host: "127.0.0.1", port: 0 },
    logger,
    loadSettings: async () => toEngineSettings(DEFAULT_CLI_SETTINGS),
    describeCredentials: ({ id }) => accountCredentialHealth(dir, id, env),
    ...(store
      ? {
          updateSettings: store.update,
          deleteSettings: (id: string) =>
            deleteConfigSettings(loadConfig(store.configPath), id, store.update),
        }
      : {}),
    auth: {
      authDir: dir,
      identify: options.identify ?? (async () => ({ userId: USER_ID })),
      env,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.kick ? { startDeviceLogin: { kick: options.kick } } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.now ? { now: options.now } : {}),
    },
  });
  hosts.push(host);
  return { port: host.port, handleMessage, host, supervisor };
}

// Of a platform that gets an account, or of the routes below another path.
async function deviceLoginOf(port: number, target: Platform | `/${string}`) {
  const base = target.startsWith("/") ? target : `/sign-in/${target}`;
  const reply = await send(port, "GET", `/v1/accounts${base}/device-login`);
  return (reply.json as DeviceLoginAnswer).deviceLogin;
}

async function storedFile(): Promise<string> {
  return readFile(join(dir, "credentials.json"), "utf8").catch(() => "");
}

describe("serve: Twitch browser login", () => {
  it("returns the sign-in link", async () => {
    const { port } = await start();
    const reply = await send(port, "GET", "/v1/accounts/sign-in/twitch/browser-login");
    expect(reply.status).toBe(200);
    const body = reply.json as { authorizeUrl: string; redirectUri: string };
    const url = new URL(body.authorizeUrl);
    expect(url.searchParams.get("client_id")).toBe(TWITCH_ANDROID_CLIENT_ID);
    expect(url.searchParams.get("response_type")).toBe("token");
    expect(body.redirectUri).toBe("https://www.twitch.tv/");
  });

  it("validates and saves the pasted address, replacing the Twitch login whole", async () => {
    signIn(dir, {
      twitch: { authToken: "oldweb", clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko", deviceId: "d" },
      kick: { sessionToken: "keep-kick" },
    });
    const fetchImpl = twitchFetch({});
    const { port, handleMessage } = await start({ fetchImpl });

    const reply = await send(port, "POST", "/v1/accounts/twitch/sign-in/browser-login", {
      address: PASTED_ADDRESS,
    });

    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      platform: "twitch",
      environmentOverride: false,
      login: "someone",
      accountId: "twitch",
      outcome: "refreshed",
    });
    expect(storedCredentials(dir, {})).toEqual({
      twitch: { authToken: TWITCH_TOKEN, clientId: TWITCH_ANDROID_CLIENT_ID },
      kick: { sessionToken: "keep-kick" },
    });
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: `OAuth ${TWITCH_TOKEN}` },
    });
    expect(readAccounts(dir, {}).accounts[0]).toMatchObject({
      id: "twitch",
      userId: "1",
      login: "someone",
    });
    // The auth probe owns auth health; serve only asks for a tick.
    await vi.waitFor(() => expect(handleMessage).toHaveBeenCalledWith({ type: "tickNow" }));
  });

  it("reports an SA_* override that still wins", async () => {
    const { port } = await start({
      fetchImpl: twitchFetch({}),
      env: { SA_TWITCH_AUTH_TOKEN: "envtoken" },
    });
    const reply = await send(port, "POST", "/v1/accounts/twitch/sign-in/browser-login", {
      address: PASTED_ADDRESS,
    });
    expect((reply.json as { environmentOverride: boolean }).environmentOverride).toBe(true);
  });

  it.each([
    [
      "an address with no token",
      { address: "https://www.twitch.tv/" },
      {},
      400,
      "invalid_redirect",
    ],
    [
      "a refused sign-in",
      { address: "https://www.twitch.tv/#error=access_denied&error_description=denied" },
      {},
      400,
      "invalid_redirect",
    ],
    ["a body with no address", {}, {}, 400, "invalid_request"],
    [
      "a token Twitch rejects",
      { address: PASTED_ADDRESS },
      { validate: { status: 401, body: { status: 401, message: "invalid access token" } } },
      422,
      "login_rejected",
    ],
    [
      "a token from another client",
      { address: PASTED_ADDRESS },
      { validate: { status: 200, body: { client_id: "other" } } },
      422,
      "login_rejected",
    ],
    [
      "Twitch out of reach",
      { address: PASTED_ADDRESS },
      { validate: "network" as const },
      502,
      "upstream_unavailable",
    ],
  ])("leaves the store unchanged for %s", async (_name, body, fetchOptions, status, code) => {
    signIn(dir, { twitch: { authToken: "keepme", clientId: "c" } });
    const before = await storedFile();
    const { port, handleMessage } = await start({ fetchImpl: twitchFetch(fetchOptions) });
    const reply = await send(port, "POST", "/v1/accounts/sign-in/twitch/browser-login", body);
    expect(reply.status).toBe(status);
    expect(errorCode(reply)).toBe(code);
    expect(await storedFile()).toBe(before);
    expect(handleMessage).not.toHaveBeenCalledWith({ type: "tickNow" });
  });

  it("asks who signed in when Twitch's answer has no user id that is text", async () => {
    const body = { client_id: TWITCH_ANDROID_CLIENT_ID, login: "someone", user_id: 42 };
    const { port } = await start({
      fetchImpl: twitchFetch({ validate: { status: 200, body } }),
      identify: async () => ({ userId: USER_ID, login: "someone" }),
    });
    const reply = await send(port, "POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: PASTED_ADDRESS,
    });
    expect(reply.status).toBe(200);
    expect(readAccounts(dir, {})).toMatchObject({
      accounts: [{ id: "twitch", login: "someone", userId: USER_ID }],
      lookupFailed: false,
    });
  });

  it.each([
    ["a sign-out", "POST", "/v1/accounts/twitch/logout", 409, "login_cancelled"],
    ["a cancel", "DELETE", "/v1/accounts/twitch/sign-in/device-login", 409, "login_cancelled"],
    ["a later sign-in", "POST", "/v1/accounts/twitch/sign-in/device-login", 409, "login_cancelled"],
    ["the shutdown", "", "", undefined, undefined],
  ])("stores nothing when Twitch answers after %s", async (_name, method, path, status, code) => {
    signIn(dir, { twitch: { authToken: "earlier", clientId: "c" } });
    const answered = deferred<void>();
    const fetchImpl = twitchFetch({ validateWhen: answered.promise });
    const { port, host, handleMessage } = await start({ fetchImpl, sleep: manualSleep().sleep });
    const login = send(port, "POST", "/v1/accounts/twitch/sign-in/browser-login", {
      address: PASTED_ADDRESS,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    if (path) expect((await send(port, method, path)).status).toBe(200);
    // Without waiting for an answer that may never come.
    else await host.close();
    const after = await storedFile();
    answered.resolve();
    const reply = await login;
    expect(reply?.status).toBe(status);
    expect(reply && errorCode(reply)).toBe(code);
    await new Promise((resolveLater) => setTimeout(resolveLater, 10));
    expect(await storedFile()).toBe(after);
    expect(after).not.toContain(TWITCH_TOKEN);
    if (!path) expect(handleMessage).not.toHaveBeenCalledWith({ type: "tickNow" });
  });

  it("requires a JSON POST and allows only its methods", async () => {
    const { port } = await start({ fetchImpl: twitchFetch({}) });
    const plain = await send(port, "POST", "/v1/accounts/sign-in/twitch/browser-login", undefined, {
      "content-type": "text/plain",
    });
    expect(plain.status).toBe(415);
    const wrong = await send(port, "PUT", "/v1/accounts/sign-in/twitch/browser-login");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.allow).toBe("GET, POST");
    const foreign = await send(
      port,
      "POST",
      "/v1/accounts/kick/logout",
      {},
      {
        origin: "https://evil.example",
      },
    );
    expect(foreign.status).toBe(403);
    expect(errorCode(foreign)).toBe("forbidden_origin");
    // Kick has no browser sign-in.
    expect((await send(port, "GET", "/v1/accounts/sign-in/kick/browser-login")).status).toBe(404);
  });
});

describe("serve: device logins", () => {
  it("runs the Twitch device login to approval", async () => {
    const sleep = manualSleep();
    const fetchImpl = twitchFetch({
      tokenAnswers: [{ message: "authorization_pending" }, { access_token: DEVICE_TOKEN }],
    });
    const { port, handleMessage } = await start({ fetchImpl, sleep: sleep.sleep });

    const started = await send(port, "POST", "/v1/accounts/sign-in/twitch/device-login");
    expect(started.status).toBe(200);
    expect((started.json as { deviceLogin: unknown }).deviceLogin).toMatchObject({
      platform: "twitch",
      status: "pending",
      verificationUrl: "https://www.twitch.tv/activate",
      userCode: "ABCDEFGH",
      expiresAt: expect.any(String),
    });
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    sleep.release();
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    expect((await deviceLoginOf(port, "twitch"))?.status).toBe("pending");
    sleep.release();
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "twitch"))?.status).toBe("approved"),
    );
    expect(storedCredentials(dir, {}).twitch).toMatchObject({
      authToken: DEVICE_TOKEN,
      clientId: "ue6666qo983tsx6so1t0vnawi233wa",
    });
    await vi.waitFor(() => expect(handleMessage).toHaveBeenCalledWith({ type: "tickNow" }));
  });

  it("runs the Kick TV link to approval and releases its client", async () => {
    const sleep = manualSleep();
    const kick = kickClient([{}, { token: KICK_TOKEN }]);
    const { port } = await start({ kick: kick.start, sleep: sleep.sleep });

    const started = await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    expect((started.json as { deviceLogin: unknown }).deviceLogin).toMatchObject({
      status: "pending",
      verificationUrl: `https://kick.com/tv/login?uuid=${KICK_UUID}&code=${KICK_CODE}`,
      userCode: KICK_CODE,
    });
    for (let i = 0; i < 2; i += 1) {
      await vi.waitFor(() => expect(sleep.waiting).toBe(1));
      sleep.release();
    }
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "kick"))?.status).toBe("approved"),
    );
    expect(storedCredentials(dir, {}).kick).toEqual({ sessionToken: KICK_TOKEN });
    expect(kick.dispose).toHaveBeenCalledTimes(1);
  });

  it("saves under a new id when the account was removed meanwhile", async () => {
    signIn(dir, { kick: { sessionToken: "old" } });
    const sleep = manualSleep();
    const kick = kickClient([{ token: KICK_TOKEN }]);
    const { port } = await start({ kick: kick.start, sleep: sleep.sleep });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    removeAccount(dir, "kick");
    sleep.release();
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "kick"))?.status).toBe("approved"),
    );
    expect(readAccounts(dir, {}).accounts.map(({ id }) => id)).toEqual(["kick-2"]);
    expect(storedCredentials(dir, {}).kick).toEqual({ sessionToken: KICK_TOKEN });
  });

  it("expires without touching the store", async () => {
    signIn(dir, { kick: { sessionToken: "keep-kick" } });
    const before = await storedFile();
    let clock = Date.parse("2026-11-03T00:00:00.000Z");
    const kick = kickClient([]);
    const { port } = await start({
      kick: kick.start,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(async () =>
      expect(await deviceLoginOf(port, "kick")).toMatchObject({
        status: "expired",
        error: { message: "TV link code expired before approval" },
      }),
    );
    expect(await storedFile()).toBe(before);
    expect(kick.dispose).toHaveBeenCalledTimes(1);
  });

  it("fails on a hard error without touching the store", async () => {
    signIn(dir, { twitch: { authToken: "keepme", clientId: "c" } });
    const before = await storedFile();
    const fetchImpl = twitchFetch({ tokenAnswers: [{ message: "invalid device code" }] });
    const { port } = await start({ fetchImpl, sleep: async () => {} });
    await send(port, "POST", "/v1/accounts/sign-in/twitch/device-login");
    await vi.waitFor(async () =>
      expect(await deviceLoginOf(port, "twitch")).toMatchObject({
        status: "failed",
        error: { message: "Device authorization failed: invalid device code" },
      }),
    );
    expect(await storedFile()).toBe(before);
  });

  it("reports a flow that cannot start", async () => {
    const { port } = await start({
      kick: async () => {
        throw new Error("cycletls did not start");
      },
    });
    const reply = await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    expect(reply.status).toBe(502);
    expect(errorCode(reply)).toBe("upstream_unavailable");
    expect((await deviceLoginOf(port, "kick"))?.status).toBe("failed");
  });

  it.each([
    ["no expires_in", { expires_in: undefined }],
    ["an expires_in that is no number", { expires_in: "soon" }],
    ["an expiry no date can hold", { expires_in: 1e300 }],
    ["no device code", { device_code: undefined }],
    ["a user code that is not text", { user_code: 42 }],
    ["no address", { verification_uri: undefined }],
    ["an interval that is no number", { interval: "often" }],
  ])("fails a start whose answer has %s, and can start again", async (_name, device) => {
    const { port, host } = await start({ fetchImpl: twitchFetch({ device }) });
    const path = "/v1/accounts/sign-in/twitch/device-login";
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await send(port, "POST", path);
      expect(reply.status).toBe(502);
      expect(errorCode(reply)).toBe("upstream_unavailable");
      expect((await deviceLoginOf(port, "twitch"))?.status).toBe("failed");
    }
    expect((await send(port, "DELETE", path)).status).toBe(200);
    await host.close();
  });

  it("polls every five seconds when Twitch names no interval", async () => {
    const sleep = vi.fn(manualSleep().sleep);
    const fetchImpl = twitchFetch({ device: { interval: undefined } });
    const { port } = await start({ fetchImpl, sleep });
    await send(port, "POST", "/v1/accounts/sign-in/twitch/device-login");
    await vi.waitFor(() => expect(sleep.mock.calls[0]?.[0]).toBe(5_000));
  });

  it("stores no token that is not text", async () => {
    const sleep = manualSleep();
    const fetchImpl = twitchFetch({ tokenAnswers: [{ access_token: 42 }] });
    const { port } = await start({ fetchImpl, sleep: sleep.sleep });
    await send(port, "POST", "/v1/accounts/sign-in/twitch/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    sleep.release();
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "twitch"))?.status).toBe("failed"),
    );
    expect(await storedFile()).toBe("");
  });

  it("waits for another process that is writing the accounts, and holds up nothing", async () => {
    const lock = join(dir, "credentials.json.lock");
    await mkdir(lock);
    await writeFile(join(lock, "someone.json"), "");
    const { port } = await start({ fetchImpl: twitchFetch({}) });
    const login = send(port, "POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: PASTED_ADDRESS,
    });
    await new Promise((resolveLater) => setTimeout(resolveLater, 100));
    expect((await send(port, "GET", "/v1/accounts")).status).toBe(200);
    // Not the folder: the waiting change may take the lock before that is gone.
    await rm(join(lock, "someone.json"));
    expect((await login).status).toBe(200);
    expect(await storedFile()).toContain(TWITCH_TOKEN);
  });

  it("replaces an in-flight flow; the old one never polls or saves again", async () => {
    const sleep = manualSleep();
    const first = kickClient([{ token: "first-token" }]);
    const second = kickClient([{}]);
    let starts = 0;
    const { port } = await start({
      kick: () => (starts++ === 0 ? first.start() : second.start()),
      sleep: sleep.sleep,
    });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));

    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    // Replaced while sleeping, before its first poll: no client was started.
    expect(first.createClient).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    sleep.release();
    await vi.waitFor(() => expect(second.authenticate).toHaveBeenCalledTimes(1));

    expect(first.authenticate).not.toHaveBeenCalled();
    expect(storedCredentials(dir, {}).kick?.sessionToken).toBeUndefined();
    expect((await deviceLoginOf(port, "kick"))?.status).toBe("pending");
  });

  it("cancels and closes without waiting for a poll that never answers", async () => {
    const sleep = manualSleep();
    let approve: (value: { token?: string }) => void = () => {};
    // Like a hung cycletls request: it ignores the abort signal.
    const authenticate = vi.fn(
      () =>
        new Promise<{ token?: string }>((resolveAuth) => {
          approve = resolveAuth;
        }),
    );
    const dispose = vi.fn(async () => {});
    const { port, host } = await start({
      kick: () =>
        startKickDeviceLogin({
          link: { uuid: "U", code: "1", verificationUrl: "https://kick.com/tv/login" },
          createClient: async () => ({
            authenticate: authenticate as unknown as TvLinkAuthenticator,
            dispose,
          }),
        }),
      sleep: sleep.sleep,
    });
    const hang = async () => {
      await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
      await vi.waitFor(() => expect(sleep.waiting).toBe(1));
      sleep.release();
      await vi.waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
      authenticate.mockClear();
    };

    await hang();
    const cancelled = await send(port, "DELETE", "/v1/accounts/sign-in/kick/device-login");
    expect((cancelled.json as { deviceLogin: { status: string } }).deviceLogin.status).toBe(
      "cancelled",
    );
    expect(dispose).toHaveBeenCalledTimes(1);
    // The hung request answering later saves nothing.
    approve({ token: "late-token" });
    await new Promise((resolveLater) => setTimeout(resolveLater, 10));
    expect(storedCredentials(dir, {}).kick?.sessionToken).toBeUndefined();

    await hang();
    await host.close();
    expect(dispose).toHaveBeenCalledTimes(2);
    approve({ token: "late-token" });
    await new Promise((resolveLater) => setTimeout(resolveLater, 10));
    expect(storedCredentials(dir, {}).kick?.sessionToken).toBeUndefined();
  });

  it("keeps one flow when two starts race, and close() reaches it", async () => {
    const sleep = manualSleep();
    let releaseDispose: () => void = () => {};
    const clients = [kickClient([{}]), kickClient([{}]), kickClient([{}])];
    // The first flow is slow to release, so both restarts wait on it together.
    clients[0]!.dispose.mockImplementation(
      () =>
        new Promise<void>((resolveDispose) => {
          releaseDispose = resolveDispose;
        }),
    );
    let starts = 0;
    const { port, host } = await start({
      kick: () => clients[starts++]!.start(),
      sleep: sleep.sleep,
    });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    sleep.release();
    await vi.waitFor(() => expect(clients[0]!.authenticate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));

    const racing = [
      send(port, "POST", "/v1/accounts/sign-in/kick/device-login"),
      send(port, "POST", "/v1/accounts/sign-in/kick/device-login"),
    ];
    await vi.waitFor(() => expect(clients[0]!.dispose).toHaveBeenCalledTimes(1));
    releaseDispose();
    const replies = await Promise.all(racing);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    // Only the winner was started, and only it polls.
    expect(starts).toBe(2);
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    sleep.release();
    await vi.waitFor(() => expect(clients[1]!.authenticate).toHaveBeenCalledTimes(1));

    await host.close();
    expect(clients[1]!.dispose).toHaveBeenCalledTimes(1);
    expect(sleep.waiting).toBe(0);
    expect(clients[2]!.createClient).not.toHaveBeenCalled();
  });

  it("stops polling when serve closes", async () => {
    const sleep = manualSleep();
    const kick = kickClient([{}]);
    const { port, host } = await start({ kick: kick.start, sleep: sleep.sleep });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));

    await host.close();

    expect(kick.createClient).not.toHaveBeenCalled();
    expect(sleep.waiting).toBe(0);
    sleep.release();
    await new Promise((resolveLater) => setTimeout(resolveLater, 10));
    expect(kick.authenticate).not.toHaveBeenCalled();
  });

  it("uses abortable timers that close() clears", async () => {
    const kick = kickClient([]);
    const { port, host } = await start({ kick: kick.start });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await host.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("serve: importing the extension's credentials file", () => {
  const IMPORT_TOKEN = "importedsentinel5566778899";
  const COOKIE = "kasadasentinel112233";
  const twitch = { authToken: IMPORT_TOKEN, deviceId: "device", kasadaSessionCookie: COOKIE };
  const importTo = (port: number, platform: Platform, body: unknown) =>
    send(port, "POST", `/v1/accounts/sign-in/${platform}/import`, body);
  const importToAccount = (port: number, id: string, body: unknown) =>
    send(port, "POST", `/v1/accounts/${id}/sign-in/import`, body);

  it("signs in to the named platform only, though the file has both", async () => {
    signIn(dir, { twitch: { authToken: "keep", clientId: "c" }, kick: { sessionToken: "old" } });
    const { port, supervisor } = await start();
    const file = { version: 1, credentials: { twitch, kick: { sessionToken: KICK_TOKEN } } };

    const reply = await importToAccount(port, "kick", file);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      platform: "kick",
      accountId: "kick",
      outcome: "refreshed",
      environmentOverride: false,
    });
    expect(storedCredentials(dir, {})).toEqual({
      twitch: { authToken: "keep", clientId: "c" },
      kick: { sessionToken: KICK_TOKEN },
    });
    await vi.waitFor(() =>
      expect(supervisor.send).toHaveBeenCalledWith("kick", { type: "tickNow" }),
    );
    expect(supervisor.send).not.toHaveBeenCalledWith("twitch", { type: "tickNow" });

    expect((await importToAccount(port, "twitch", file)).status).toBe(200);
    // As `auth import` stores it: Twitch's web identity, with what it needs.
    expect(storedCredentials(dir, {}).twitch).toEqual({
      ...twitch,
      clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko",
    });
  });

  it.each<[string, Platform, unknown, number, string]>([
    ["no credentials", "kick", { version: 1 }, 400, "invalid_credentials_file"],
    ["a list", "kick", [1], 400, "invalid_credentials_file"],
    ["null", "kick", null, 400, "invalid_credentials_file"],
    ["no sign-in", "kick", { credentials: {} }, 400, "invalid_credentials_file"],
    [
      "a token that is not text",
      "kick",
      { credentials: { kick: { sessionToken: { [IMPORT_TOKEN]: 1 } } } },
      400,
      "invalid_credentials_file",
    ],
    ["only Twitch", "kick", { credentials: { twitch } }, 422, "credentials_file_lacks_platform"],
    [
      "only Kick",
      "twitch",
      { credentials: { kick: { sessionToken: KICK_TOKEN } } },
      422,
      "credentials_file_lacks_platform",
    ],
    [
      "Twitch without its Kasada cookie",
      "twitch",
      { credentials: { twitch: { ...twitch, kasadaSessionCookie: undefined } } },
      422,
      "credentials_file_incomplete",
    ],
  ])(
    "refuses a file with %s and keeps the sign-in",
    async (_name, platform, body, status, code) => {
      signIn(dir, { twitch: { authToken: "keep" }, kick: { sessionToken: "keep" } });
      const before = await storedFile();
      lines.length = 0;
      const sleep = manualSleep();
      const { port } = await start({
        fetchImpl: twitchFetch({}),
        kick: kickClient([]).start,
        sleep: sleep.sleep,
      });
      await send(port, "POST", `/v1/accounts/sign-in/${platform}/device-login`);

      const reply = await importTo(port, platform, body);
      expect(reply.status).toBe(status);
      expect(errorCode(reply)).toBe(code);
      expect(await storedFile()).toBe(before);
      // A refused file leaves a device login that still works.
      expect((await deviceLoginOf(port, platform))?.status).toBe("pending");
      for (const secret of [IMPORT_TOKEN, COOKIE, KICK_TOKEN]) {
        expect(JSON.stringify(reply.json)).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
    },
  );

  it("ends a device login in flight, which then saves nothing", async () => {
    const sleep = manualSleep();
    const kick = kickClient([{ token: "late-approval" }]);
    const { port } = await start({ kick: kick.start, sleep: sleep.sleep });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await importTo(port, "kick", { credentials: { kick: { sessionToken: KICK_TOKEN } } });
    sleep.release();
    expect((await deviceLoginOf(port, "kick"))?.status).toBe("cancelled");
    expect(storedCredentials(dir, {}).kick?.sessionToken).toBe(KICK_TOKEN);
  });

  it("is undone by a sign-out that comes while it waits for the accounts file", async () => {
    const lock = join(dir, "credentials.json.lock");
    signIn(dir, { kick: { sessionToken: "old" } });
    const { port } = await start();
    await mkdir(lock);
    await writeFile(join(lock, "someone.json"), "");
    const importing = importToAccount(port, "kick", {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    const logout = send(port, "POST", "/v1/accounts/kick/logout");
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    await rm(join(lock, "someone.json"));
    expect(errorCode(await importing)).toBe("login_cancelled");
    expect((await logout).json).toMatchObject({ forgotten: true });
    expect(storedCredentials(dir, {}).kick?.sessionToken).toBeUndefined();
  });

  it("reports an SA_* override that still wins", async () => {
    const { port } = await start({ env: { SA_KICK_SESSION_TOKEN: "env" } });
    const reply = await importToAccount(port, "kick", {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
    });
    expect(reply.json).toMatchObject({ accountId: "kick", environmentOverride: true });
  });

  it("never puts what it imported in a response or log", async () => {
    lines.length = 0;
    bodies.length = 0;
    const { port } = await start();
    const file = { credentials: { twitch, kick: { sessionToken: KICK_TOKEN } } };
    await importTo(port, "twitch", file);
    await importTo(port, "kick", file);
    await send(port, "GET", "/v1/accounts");
    expect(lines).toContain("Kick sign-in imported; token saved for kick");
    for (const secret of [IMPORT_TOKEN, COOKIE, KICK_TOKEN])
      expect([...bodies, ...lines].join("\n")).not.toContain(secret);
  });
});

describe("serve: who signed in", () => {
  const importKick = (port: number, base = "/v1/accounts/sign-in/kick") =>
    send(port, "POST", `${base}/import`, {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
    });
  const refusals: Array<[string, IdentifyUser, number, object]> = [
    [
      "the platform refuses it",
      async () => {
        throw new SignInRefusedError("rejected", "Kick rejected the sign-in");
      },
      422,
      { code: "login_rejected", message: "Kick rejected the sign-in" },
    ],
    [
      "nobody can tell",
      async () => undefined,
      409,
      { code: "unknown_user", message: expect.stringMatching(/did not say who signed in/) },
    ],
    [
      "somebody else did",
      async () => ({ userId: USER_ID, login: "nightowl" }),
      409,
      {
        code: "other_user",
        message: expect.stringMatching(/^nightowl signed in, who is not the user of kick\./),
        login: "nightowl",
      },
    ],
  ];

  it.each(refusals)(
    "saves nothing when %s, and says so",
    async (_name, identify, status, refusal) => {
      signInAccount(dir, "kick", "kick", { kick: { sessionToken: "keep" } }, { userId: "other" });
      const before = await storedFile();
      const kick = kickClient([{ token: KICK_TOKEN }]);
      const { port, handleMessage } = await start({
        identify,
        kick: kick.start,
        sleep: async () => {},
      });

      const imported = await importKick(port, "/v1/accounts/kick/sign-in");
      expect(imported.status).toBe(status);
      expect(imported.json).toEqual({ error: refusal });

      await send(port, "POST", "/v1/accounts/kick/sign-in/device-login");
      const { code, ...error } = refusal as { code: string };
      await vi.waitFor(async () =>
        expect(await deviceLoginOf(port, "/kick/sign-in")).toMatchObject({
          status: "failed",
          error,
          errorCode: code,
        }),
      );
      expect(kick.dispose).toHaveBeenCalledOnce();
      expect(await storedFile()).toBe(before);
      expect(handleMessage).not.toHaveBeenCalledWith({ type: "tickNow" });
    },
  );

  it("answers an account that is gone with unknown_account", async () => {
    // The list still has it.
    const { port } = await start({ accounts: [{ id: "kick-2" }] });
    const reply = await importKick(port, "/v1/accounts/kick-2/sign-in");
    expect([reply.status, errorCode(reply)]).toEqual([404, "unknown_account"]);
  });

  it("ticks the account of that user", async () => {
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "keep" } }, { userId: "other" });
    signInAccount(dir, "kick-2", "kick", { kick: { sessionToken: "old" } }, { userId: USER_ID });
    const { port, supervisor } = await start({
      accounts: [{ id: "twitch" }, { id: "kick" }, { id: "kick-2" }],
    });
    expect((await importKick(port)).status).toBe(200);
    await vi.waitFor(() =>
      expect(supervisor.send).toHaveBeenCalledWith("kick-2", { type: "tickNow" }),
    );
    expect(await storedFile()).toContain('"sessionToken": "keep"');
  });

  it("is not waited for once the sign-in is cancelled", async () => {
    const identify = vi.fn<IdentifyUser>(() => new Promise(() => {}));
    const kick = kickClient([{ token: KICK_TOKEN }]);
    const { port, host } = await start({ identify, kick: kick.start, sleep: async () => {} });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(identify).toHaveBeenCalledOnce());
    const importing = importKick(port);
    await vi.waitFor(() => expect(identify).toHaveBeenCalledTimes(2));
    await send(port, "DELETE", "/v1/accounts/sign-in/kick/device-login");
    expect((await deviceLoginOf(port, "kick"))?.status).toBe("cancelled");
    expect(errorCode(await importing)).toBe("login_cancelled");
    expect(await storedFile()).toBe("");
    await host.close();
  });
});

describe("serve: sign-ins side by side", () => {
  const THREE = [{ id: "twitch" }, { id: "twitch-2" }, { id: "kick" }];
  const TARGETS = ["/twitch/sign-in", "/twitch-2/sign-in", "/sign-in/twitch"] as const;
  const statuses = (port: number) =>
    Promise.all(TARGETS.map(async (base) => (await deviceLoginOf(port, base))?.status));

  async function threeRunning(fetchImpl = twitchFetch({})) {
    for (const id of ["twitch", "twitch-2"])
      signInAccount(dir, id, "twitch", { twitch: { authToken: id } }, { userId: `user-${id}` });
    const sleep = manualSleep();
    const running = await start({
      accounts: THREE,
      fetchImpl,
      sleep: sleep.sleep,
      identify: async () => ({ userId: "user-new" }),
    });
    const { port } = running;
    for (const base of TARGETS)
      expect((await send(port, "POST", `/v1/accounts${base}/device-login`)).status).toBe(200);
    await vi.waitFor(() => expect(sleep.waiting).toBe(3));
    expect(await statuses(port)).toEqual(["pending", "pending", "pending"]);
    return { ...running, sleep };
  }

  it("runs a device login per account and one that adds an account", async () => {
    const { port, sleep } = await threeRunning();
    const { accounts, deviceLogins } = (await send(port, "GET", "/v1/accounts"))
      .json as AccountsAnswer;
    expect(accounts.map(({ deviceLogin }) => deviceLogin?.status)).toEqual([
      "pending",
      "pending",
      undefined,
    ]);
    expect(deviceLogins).toMatchObject({ twitch: { status: "pending" }, kick: null });
    // Another of the same kind ends that one only, so as many wait as before.
    await send(port, "POST", "/v1/accounts/twitch-2/sign-in/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(3));
    expect(await statuses(port)).toEqual(["pending", "pending", "pending"]);
  });

  it.each([
    ["signing out", "POST", "/v1/accounts/twitch-2/logout", "cancelled"],
    ["removing", "DELETE", "/v1/accounts/twitch-2", undefined],
  ])("%s twitch-2 cancels its own only", async (_name, method, path, left) => {
    const { port, sleep } = await threeRunning();
    expect((await send(port, method, path)).status).toBe(200);
    expect(sleep.waiting).toBe(2);
    expect(await statuses(port)).toEqual(["pending", left, "pending"]);
  });

  it.each([
    ["/twitch/sign-in", ["cancelled", "pending", "pending"]],
    ["/twitch-2/sign-in", ["pending", "cancelled", "pending"]],
    ["/sign-in/twitch", ["pending", "pending", "cancelled"]],
  ])("a browser sign-in at %s cancels the device login there only", async (base, after) => {
    const { port } = await threeRunning();
    // The pasted token names its user, so it has to be that account's.
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } }, { userId: "1" });
    if (base === "/twitch-2/sign-in") {
      signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } }, { userId: "2" });
      signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "b" } }, { userId: "1" });
    }
    const reply = await send(port, "POST", `/v1/accounts${base}/browser-login`, {
      address: PASTED_ADDRESS,
    });
    expect(reply.status).toBe(200);
    expect(await statuses(port)).toEqual(after);
  });

  it("all end with the server", async () => {
    const fetchImpl = twitchFetch({});
    const { host, sleep } = await threeRunning(fetchImpl);
    const asked = fetchImpl.mock.calls.length;
    await host.close();
    expect(sleep.waiting).toBe(0);
    sleep.release();
    await new Promise((resolveLater) => setTimeout(resolveLater, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(asked);
  });

  it("says in the device login which account it made", async () => {
    const kick = kickClient([{ token: KICK_TOKEN }]);
    const { port } = await start({ kick: kick.start, sleep: async () => {} });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(async () =>
      expect(await deviceLoginOf(port, "kick")).toMatchObject({
        status: "approved",
        result: {
          platform: "kick",
          accountId: "kick",
          outcome: "added",
          environmentOverride: false,
        },
      }),
    );
  });

  it("has no sign-in of its own for a placeholder, nor a browser sign-in for Kick", async () => {
    const { port } = await start({
      accounts: [{ id: "twitch", placeholder: true }, { id: "kick" }],
    });
    for (const [method, path] of [
      ["POST", "/v1/accounts/twitch/sign-in/device-login"],
      ["GET", "/v1/accounts/twitch/sign-in/browser-login"],
      ["POST", "/v1/accounts/twitch-9/sign-in/device-login"],
    ] as const)
      expect(errorCode(await send(port, method, path))).toBe("unknown_account");
    const kick = await send(port, "GET", "/v1/accounts/kick/sign-in/browser-login");
    expect([kick.status, errorCode(kick)]).toEqual([404, "not_found"]);
  });
});

describe("serve: the settings of an added account", () => {
  let store: AccountsConfigStore;
  const configPath = () => join(dir, "config.json");
  const entries = () => loadConfig(configPath()).document.accounts;
  const write = (accounts: object) => writeFile(configPath(), JSON.stringify({ accounts }));
  const add = (port: number, options?: unknown, platform: Platform = "twitch") =>
    send(port, "POST", `/v1/accounts/sign-in/${platform}/browser-login`, {
      address: PASTED_ADDRESS,
      ...(options === undefined ? {} : { options }),
    });
  const ids = () => readAccounts(dir, {}).accounts.map(({ id }) => id);
  const OWN = { enabled: false, watchlistChannels: ["alpha"], autoClaim: false };

  beforeEach(async () => {
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "old" } }, { userId: "other" });
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "keep" } }, { userId: "other" });
    await write({ twitch: OWN });
    store = createAccountsConfigStore(configPath());
  });

  it("are a copy of another account's, and on", async () => {
    const { port } = await start({ store, fetchImpl: twitchFetch({}) });
    const reply = await add(port, { copySettingsFrom: "twitch" });
    expect(reply.json).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    const { twitch, "twitch-2": added } = entries();
    expect(twitch).toMatchObject(OWN);
    expect(added).toEqual({ ...twitch, enabled: true });
  });

  it("can be copied by a device login and an import too", async () => {
    await write({ kick: { watchlistChannels: ["beta"] } });
    let users = 0;
    const { port } = await start({
      store,
      kick: kickClient([{ token: KICK_TOKEN }]).start,
      sleep: async () => {},
      identify: async () => ({ userId: `new-${users++}` }),
    });
    const options = { copySettingsFrom: "kick" };
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login", { options });
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "kick"))?.result?.accountId).toBe("kick-2"),
    );
    const imported = await send(port, "POST", "/v1/accounts/sign-in/kick/import", {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
      options,
    });
    expect(imported.json).toMatchObject({ accountId: "kick-3" });
    for (const id of ["kick-2", "kick-3"])
      expect(entries()[id]).toMatchObject({ enabled: true, watchlistChannels: ["beta"] });
  });

  it.each([
    ["an account of the other platform", { copySettingsFrom: "kick" }],
    ["one that is gone", { copySettingsFrom: "twitch-9" }],
    ["an id that is no text", { copySettingsFrom: 2 }],
    ["options that are no object", "twitch"],
  ])("cannot be copied from %s, and no sign-in starts", async (_name, options) => {
    const fetchImpl = twitchFetch({});
    const identify = vi.fn<IdentifyUser>(async () => ({ userId: "new" }));
    const { port } = await start({ store, fetchImpl, identify });
    const before = await storedFile();
    for (const how of ["browser-login", "device-login", "import"]) {
      const reply = await send(port, "POST", `/v1/accounts/sign-in/twitch/${how}`, {
        address: PASTED_ADDRESS,
        credentials: { twitch: { authToken: "a", deviceId: "b", kasadaSessionCookie: "c" } },
        options,
      });
      expect([how, reply.status, errorCode(reply)]).toEqual([how, 400, "invalid_request"]);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(await deviceLoginOf(port, "twitch")).toBeNull();
    expect(await storedFile()).toBe(before);
  });

  it("cannot be copied where the config file is only read", async () => {
    const { port } = await start({ fetchImpl: twitchFetch({}) });
    const reply = await add(port, { copySettingsFrom: "twitch" });
    expect([reply.status, errorCode(reply)]).toEqual([409, "settings_read_only"]);
    expect((await add(port)).status).toBe(200);
  });

  it("stay as the file has them without a copy, and it is on", async () => {
    const own = { enabled: false, watchlistChannels: ["mine"] };
    await write({ twitch: OWN, "twitch-2": own });
    const { port } = await start({ store, fetchImpl: twitchFetch({}) });
    expect((await add(port)).json).toMatchObject({ accountId: "twitch-2" });
    expect(entries()["twitch-2"]).toMatchObject({ ...own, enabled: true });
  });

  it.each([
    ["that was off", false, false, true],
    ["that is on", true, false, false],
    ["that has no engine", false, true, false],
  ])("switch on a running engine %s", async (_name, enabled, failed, told) => {
    removeAccount(dir, "twitch");
    await write({ "twitch-2": { enabled } });
    const { port, supervisor } = await start({
      store,
      fetchImpl: twitchFetch({}),
      accounts: [{ id: "twitch-2", placeholder: true, failed }, { id: "kick" }],
    });
    expect((await add(port)).json).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    await vi.waitFor(() =>
      expect(supervisor.send).toHaveBeenCalledWith("twitch-2", { type: "tickNow" }),
    );
    const message = { type: "setPlatformEnabled", platform: "twitch", enabled: true };
    expect(supervisor.send.mock.calls.filter(([, sent]) => sent.type === message.type)).toEqual(
      told ? [["twitch-2", message]] : [],
    );
  });

  it("are not copied to a user who is here already", async () => {
    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "old" } }, { userId: "1" });
    const before = await readFile(configPath(), "utf8");
    const { port } = await start({ store, fetchImpl: twitchFetch({}) });
    const reply = await add(port, { copySettingsFrom: "twitch" });
    expect(reply.json).toMatchObject({ accountId: "twitch-2", outcome: "refreshed" });
    expect(await readFile(configPath(), "utf8")).toBe(before);
  });

  it("that cannot be saved add no account", async () => {
    await writeFile(configPath(), "{broken");
    const { port } = await start({
      store,
      fetchImpl: twitchFetch({}),
      kick: kickClient([{ token: KICK_TOKEN }]).start,
      sleep: async () => {},
      identify: async () => ({ userId: "new" }),
    });
    const before = await storedFile();
    const reply = await add(port);
    expect([reply.status, errorCode(reply)]).toEqual([500, "settings_not_saved"]);
    expect(JSON.stringify(reply.json)).not.toContain(dir);
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(async () =>
      expect(await deviceLoginOf(port, "kick")).toMatchObject({
        status: "failed",
        errorCode: "settings_not_saved",
      }),
    );
    expect(await storedFile()).toBe(before);
    expect(await readFile(configPath(), "utf8")).toBe("{broken");
  });

  it("are taken back when the sign-in is cancelled while they are saved", async () => {
    const saved = deferred<void>();
    const written = vi.fn();
    const { update } = store;
    store.update = async (change) => {
      const result = await update(change);
      written();
      await saved.promise;
      return result;
    };
    const { port } = await start({ store, fetchImpl: twitchFetch({}) });
    const adding = add(port, { copySettingsFrom: "twitch" });
    await vi.waitFor(() => expect(written).toHaveBeenCalled());
    expect(entries()).toHaveProperty("twitch-2");
    const cancelled = send(port, "DELETE", "/v1/accounts/sign-in/twitch/device-login");
    await new Promise((resolveLater) => setTimeout(resolveLater, 20));
    saved.resolve();
    await cancelled;
    expect(errorCode(await adding)).toBe("login_cancelled");
    expect(entries()).not.toHaveProperty("twitch-2");
    expect(ids()).toEqual(["twitch", "kick"]);
  });
});

describe("serve: removing an account", () => {
  const remove = (port: number, id: string) => send(port, "DELETE", `/v1/accounts/${id}`);
  const ids = () => readAccounts(dir, {}).accounts.map(({ id }) => id);

  beforeEach(() => {
    for (const id of ["twitch", "twitch-2"])
      signInAccount(dir, id, "twitch", { twitch: { authToken: TWITCH_TOKEN } }, { userId: "1" });
  });

  it.each([
    ["one that farms", {}],
    ["a repeated one", { repeats: "twitch", running: false }],
    ["one whose engine failed", { failed: true }],
  ])("deletes %s, its data and its settings", async (_name, state) => {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ accounts: { twitch: {}, "twitch-2": {} } }));
    const { port, supervisor } = await start({
      accounts: [{ id: "twitch" }, { id: "twitch-2", ...state }],
      store: createAccountsConfigStore(path),
    });
    supervisor.remove.mockImplementation(async () => {
      // Nothing signs it in again while its engine stops.
      expect(ids()).toEqual(["twitch"]);
    });
    const reply = await remove(port, "twitch-2");
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({ platform: "twitch", accountId: "twitch-2", incomplete: false });
    expect(supervisor.remove).toHaveBeenCalledExactlyOnceWith("twitch-2");
    expect(Object.keys(loadConfig(path).document.accounts)).toEqual(["twitch"]);
    expect(accountCredentialHealth(dir, "twitch", {}).present).toBe(true);
  });

  it("answers only once the data is gone", async () => {
    const { port, supervisor } = await start({ accounts: [{ id: "twitch" }, { id: "twitch-2" }] });
    const gone = deferred<void>();
    supervisor.remove.mockImplementation(() => gone.promise as Promise<undefined>);
    const answered = vi.fn();
    const removing = remove(port, "twitch-2").then(answered);
    await vi.waitFor(() => expect(supervisor.remove).toHaveBeenCalled());
    await new Promise((resolveLater) => setTimeout(resolveLater, 20));
    expect(answered).not.toHaveBeenCalled();
    gone.resolve();
    await removing;
    expect(answered).toHaveBeenCalled();
  });

  it("says when something is left, and why in the log only", async () => {
    lines.length = 0;
    const { port, supervisor } = await start({ accounts: [{ id: "twitch-2" }] });
    supervisor.remove.mockRejectedValue(new Error("disk says no"));
    const reply = await remove(port, "twitch-2");
    expect(reply.json).toEqual({ platform: "twitch", accountId: "twitch-2", incomplete: true });
    expect(lines.join("\n")).toContain(
      "Could not delete the stored data of twitch-2: disk says no",
    );
    expect(ids()).toEqual(["twitch"]);
  });

  it("is refused for one that a variable supplies, and one nobody has", async () => {
    const { port, supervisor } = await start({
      accounts: [{ id: "twitch" }, { id: "kick", placeholder: true }],
      env: { SA_TWITCH_AUTH_TOKEN: "envsecret" },
    });
    const supplied = await remove(port, "twitch");
    expect([supplied.status, errorCode(supplied)]).toEqual([
      409,
      "account_supplied_by_environment",
    ]);
    expect(JSON.stringify(supplied.json)).not.toContain("envsecret");
    for (const id of ["twitch-9", "kick", "sign-in"]) {
      const unknown = await remove(port, id);
      expect([unknown.status, errorCode(unknown)]).toEqual([404, "unknown_account"]);
    }
    expect(supervisor.remove).not.toHaveBeenCalled();
    expect(ids()).toEqual(["twitch", "twitch-2"]);
  });

  it("changes nothing while the accounts cannot be read", async () => {
    await writeFile(join(dir, "credentials.json"), "{broken");
    const { port, supervisor } = await start();
    const reply = await remove(port, "twitch");
    expect([reply.status, errorCode(reply)]).toEqual([500, "internal_error"]);
    expect(JSON.stringify(reply.json)).not.toContain(dir);
    expect(supervisor.remove).not.toHaveBeenCalled();
  });

  it("takes no sign-in to it meanwhile, so none outlives the server", async () => {
    const released = deferred<void>();
    const kicks = [kickClient([]), kickClient([])];
    // The first one is slow to go, which is when a second could slip in.
    kicks[0]!.dispose.mockImplementation(() => released.promise);
    let starts = 0;
    const sleep = manualSleep();
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "a" } }, { userId: "1" });
    const { port, host, supervisor } = await start({
      kick: () => kicks[starts++]!.start(),
      sleep: sleep.sleep,
    });
    const gone = deferred<undefined>();
    supervisor.remove.mockImplementation(() => gone.promise);
    const login = "/v1/accounts/kick/sign-in/device-login";
    await send(port, "POST", login);
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    // Its client exists from the first poll on.
    sleep.release();
    await vi.waitFor(() => expect(sleep.waiting).toBe(1));
    const removing = remove(port, "kick");
    await vi.waitFor(() => expect(kicks[0]!.dispose).toHaveBeenCalled());
    expect(errorCode(await send(port, "POST", login))).toBe("unknown_account");
    released.resolve();
    await vi.waitFor(() => expect(supervisor.remove).toHaveBeenCalled());
    const late = await send(port, "POST", "/v1/accounts/kick/sign-in/import", {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
    });
    expect(errorCode(late)).toBe("unknown_account");
    expect(errorCode(await remove(port, "kick"))).toBe("unknown_account");
    gone.resolve(undefined);
    expect((await removing).status).toBe(200);
    await host.close();
    expect(starts).toBe(1);
    expect(sleep.waiting).toBe(0);
  });

  it("takes sign-ins to it again when the removal was refused", async () => {
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "a" } }, { userId: USER_ID });
    const { port } = await start({ env: { SA_KICK_SESSION_TOKEN: "env" } });
    expect((await remove(port, "kick")).status).toBe(409);
    const reply = await send(port, "POST", "/v1/accounts/kick/sign-in/import", {
      credentials: { kick: { sessionToken: KICK_TOKEN } },
    });
    expect(reply.status).toBe(200);
  });

  it("forgets the device login that added it", async () => {
    const { port } = await start({
      kick: kickClient([{ token: KICK_TOKEN }]).start,
      sleep: async () => {},
    });
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(port, "kick"))?.result?.accountId).toBe("kick"),
    );
    // That of another account stays.
    await remove(port, "twitch");
    expect(await deviceLoginOf(port, "kick")).not.toBeNull();
    expect((await remove(port, "kick")).status).toBe(200);
    expect(await deviceLoginOf(port, "kick")).toBeNull();
  });

  it.each(["its time is up", "the server closes"])(
    "stops waiting for an engine that hangs once %s, and still deletes the settings",
    async (when) => {
      lines.length = 0;
      const path = join(dir, "config.json");
      await writeFile(path, JSON.stringify({ accounts: { twitch: {}, "twitch-2": {} } }));
      const { port, host, supervisor } = await start({
        accounts: [{ id: "twitch-2" }],
        store: createAccountsConfigStore(path),
      });
      supervisor.remove.mockReturnValue(new Promise<never>(() => {}));
      const timeout = vi.spyOn(globalThis, "setTimeout");
      const removing = remove(port, "twitch-2").catch(() => undefined);
      await vi.waitFor(() =>
        expect(timeout).toHaveBeenCalledWith(expect.any(Function), REMOVAL_WAIT_MS),
      );
      if (when === "the server closes") await host.close();
      else {
        (timeout.mock.calls.find(([, ms]) => ms === REMOVAL_WAIT_MS)![0] as () => void)();
        expect((await removing)?.json).toEqual({
          platform: "twitch",
          accountId: "twitch-2",
          incomplete: true,
        });
        expect(lines.join("\n")).toContain("its engine has not stopped after 30 s");
      }
      expect(Object.keys(loadConfig(path).document.accounts)).toEqual(["twitch"]);
    },
  );

  it("ends a sign-in to it that is being checked, which then saves nothing", async () => {
    const answered = deferred<void>();
    const fetchImpl = twitchFetch({ validateWhen: answered.promise });
    const { port } = await start({ accounts: [{ id: "twitch-2" }], fetchImpl });
    const login = send(port, "POST", "/v1/accounts/twitch-2/sign-in/browser-login", {
      address: PASTED_ADDRESS,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect((await remove(port, "twitch-2")).status).toBe(200);
    answered.resolve();
    expect(errorCode(await login)).toBe("login_cancelled");
    expect(ids()).toEqual(["twitch"]);
  });
});

describe("serve: logout and status", () => {
  it("forgets one platform, cancels its flow and reports an environment override", async () => {
    signIn(dir, {
      twitch: { authToken: "twitchstored", clientId: "c" },
      kick: { sessionToken: "kickstored" },
    });
    const sleep = manualSleep();
    const kick = kickClient([]);
    const { port, handleMessage } = await start({
      kick: kick.start,
      sleep: sleep.sleep,
      env: { SA_KICK_SESSION_TOKEN: "kickenv" },
    });
    await send(port, "POST", "/v1/accounts/kick/sign-in/device-login");

    const reply = await send(port, "POST", "/v1/accounts/kick/logout");
    expect(reply.json).toEqual({ platform: "kick", forgotten: true, environmentOverride: true });
    expect(storedCredentials(dir, {})).toMatchObject({
      twitch: { authToken: "twitchstored" },
      kick: { sessionToken: undefined },
    });
    expect((await deviceLoginOf(port, "/kick/sign-in"))?.status).toBe("cancelled");
    await vi.waitFor(() => expect(handleMessage).toHaveBeenCalledWith({ type: "tickNow" }));

    const again = await send(port, "POST", "/v1/accounts/kick/logout", {});
    expect(again.json).toMatchObject({ forgotten: false });
  });

  it("reports masked status per account", async () => {
    signIn(dir, { twitch: { authToken: "twitchstored", clientId: "c" } });
    const { port } = await start();
    const reply = await send(port, "GET", "/v1/accounts");
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({
      accounts: [
        {
          id: "twitch",
          auth: {
            status: expect.any(String),
            credential: { present: true, source: "stored", status: "checking" },
          },
        },
        {
          id: "kick",
          auth: {
            status: expect.any(String),
            credential: { present: false, source: "none", status: "missing_credentials" },
          },
        },
      ],
      deviceLogins: { twitch: null, kick: null },
    });
    expect(JSON.stringify(reply.json)).not.toContain("twitchstored");
  });
});

describe("serve: the accounts after a sign-in or sign-out", () => {
  const BROWSER_LOGIN = "/v1/accounts/sign-in/twitch/browser-login";
  const SAME_ACCOUNT = "/v1/accounts/twitch/sign-in/browser-login";

  it("stores the sign-in, then follows the list, then ticks that account", async () => {
    signIn(dir, { twitch: { authToken: "old" } });
    const order: string[] = [];
    const seen = () => storedCredentials(dir, {}).twitch?.authToken;
    const { port, supervisor } = await start({ fetchImpl: twitchFetch({}) });
    supervisor.reconcile.mockImplementation(async () => {
      order.push(`reconcile ${seen()}`);
    });
    supervisor.send.mockImplementation(async (id, message) => {
      order.push(`${message.type} ${id}`);
    });
    expect((await send(port, "POST", SAME_ACCOUNT, { address: PASTED_ADDRESS })).status).toBe(200);
    await vi.waitFor(() => expect(order).toEqual([`reconcile ${TWITCH_TOKEN}`, "tickNow twitch"]));
  });

  it("ticks the account a sign-in created", async () => {
    signIn(dir, { twitch: { authToken: "old" } });
    removeAccount(dir, "twitch");
    const { port, supervisor } = await start({
      fetchImpl: twitchFetch({}),
      accounts: [{ id: "twitch-2" }, { id: "kick" }],
    });
    expect((await send(port, "POST", BROWSER_LOGIN, { address: PASTED_ADDRESS })).status).toBe(200);
    await vi.waitFor(() =>
      expect(supervisor.send).toHaveBeenCalledWith("twitch-2", { type: "tickNow" }),
    );
  });

  it.each([
    ["the engine is not running", { failed: true }, undefined],
    ["following the list fails", {}, new Error("list failed")],
  ])("still succeeds when %s", async (_name, engine, failure) => {
    lines.length = 0;
    const { port, supervisor } = await start({
      fetchImpl: twitchFetch({}),
      accounts: [{ id: "twitch", ...engine }, { id: "kick" }],
    });
    if (failure) supervisor.reconcile.mockRejectedValue(failure);
    const reply = await send(port, "POST", BROWSER_LOGIN, { address: PASTED_ADDRESS });
    expect(reply.status).toBe(200);
    expect(storedCredentials(dir, {}).twitch?.authToken).toBe(TWITCH_TOKEN);
    if (failure) await vi.waitFor(() => expect(lines).toContain("list failed"));
    const logout = await send(port, "POST", "/v1/accounts/twitch/logout");
    expect(logout.json).toMatchObject({ platform: "twitch", forgotten: true });
  });

  it("does not hold the answer until the engine has started", async () => {
    const { port, supervisor } = await start({ fetchImpl: twitchFetch({}) });
    supervisor.reconcile.mockReturnValue(new Promise<never>(() => {}));
    const reply = await send(port, "POST", BROWSER_LOGIN, { address: PASTED_ADDRESS });
    expect(reply.status).toBe(200);
  });

  it("signs out the addressed account only", async () => {
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "first" } });
    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "second" } });
    const { port, supervisor } = await start({
      accounts: [{ id: "twitch" }, { id: "twitch-2" }, { id: "kick" }],
      env: { SA_TWITCH_AUTH_TOKEN: "envtoken" },
    });
    const reply = await send(port, "POST", "/v1/accounts/twitch-2/logout");
    // The SA_* variables belong to `twitch`, not to this one.
    expect(reply.json).toEqual({ platform: "twitch", forgotten: true, environmentOverride: false });
    expect(accountCredentialHealth(dir, "twitch", {}).present).toBe(true);
    expect(accountCredentialHealth(dir, "twitch-2", {}).present).toBe(false);
    await vi.waitFor(() =>
      expect(supervisor.send).toHaveBeenCalledWith("twitch-2", { type: "tickNow" }),
    );
  });

  it.each(["twitch-9", "sign-in", "youtube"])("does not sign out the unknown %s", async (id) => {
    const { port } = await start();
    const reply = await send(port, "POST", `/v1/accounts/${id}/logout`);
    expect(reply.status).toBe(404);
    expect(errorCode(reply)).toBe("unknown_account");
  });
});

describe("serve: a credentials file it cannot use", () => {
  it("refuses sign-ins and logout, keeps the file and names it in the log only", async () => {
    const path = join(dir, "credentials.json");
    await writeFile(path, "{broken");
    lines.length = 0;
    const kick = kickClient([{ token: KICK_TOKEN }]);
    const { port, handleMessage } = await start({
      fetchImpl: twitchFetch({}),
      kick: kick.start,
      sleep: async () => {},
    });
    const notSaved = "The sign-in could not be saved; the log says why";

    const browser = await send(port, "POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: PASTED_ADDRESS,
    });
    expect(browser.status).toBe(500);
    expect(browser.json).toEqual({ error: { code: "internal_error", message: notSaved } });

    const logout = await send(port, "POST", "/v1/accounts/kick/logout");
    expect(logout.status).toBe(500);
    expect(errorCode(logout)).toBe("internal_error");

    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(async () =>
      expect(await deviceLoginOf(port, "kick")).toMatchObject({
        status: "failed",
        error: { message: notSaved },
      }),
    );

    expect(await storedFile()).toBe("{broken");
    expect(handleMessage).not.toHaveBeenCalledWith({ type: "tickNow" });
    expect(lines.filter((line) => line === `${path} is not valid JSON`)).toHaveLength(3);
    expect(lines.join("\n")).not.toContain(TWITCH_TOKEN);
    expect(lines.join("\n")).not.toContain(KICK_TOKEN);
  });
});

describe("serve: no secrets out", () => {
  it("never puts a token, the pasted address or a device code in a response or log", async () => {
    lines.length = 0;
    bodies.length = 0;
    const sleep = manualSleep();
    const fetchImpl = twitchFetch({ tokenAnswers: [{ access_token: DEVICE_TOKEN }] });
    const kick = kickClient([{ token: KICK_TOKEN }]);
    const { port } = await start({ fetchImpl, kick: kick.start, sleep: sleep.sleep });

    await send(port, "GET", "/v1/accounts/sign-in/twitch/browser-login");
    // A client that puts the address in the query string still gets nothing logged.
    await send(
      port,
      "POST",
      `/v1/accounts/sign-in/twitch/browser-login?address=${encodeURIComponent(PASTED_ADDRESS)}`,
      { address: PASTED_ADDRESS },
    );
    await send(port, "POST", "/v1/accounts/sign-in/twitch/device-login");
    await send(port, "POST", "/v1/accounts/sign-in/kick/device-login");
    await vi.waitFor(() => expect(sleep.waiting).toBe(2));
    sleep.release();
    await vi.waitFor(async () => {
      expect((await deviceLoginOf(port, "twitch"))?.status).toBe("approved");
      expect((await deviceLoginOf(port, "kick"))?.status).toBe("approved");
    });
    await send(port, "GET", "/v1/accounts");
    await send(port, "POST", "/v1/accounts/twitch/logout");
    await send(port, "POST", "/v1/accounts/kick/logout");
    // A rejected paste carries the token too; its error must not echo it.
    const rejected = await start({
      fetchImpl: twitchFetch({ validate: { status: 401, body: { message: "invalid" } } }),
    });
    await send(rejected.port, "POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: PASTED_ADDRESS,
    });

    // An account's own routes, somebody else signing in there, and a removal.
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: KICK_TOKEN } }, { userId: "x" });
    const own = await start({
      kick: kickClient([{ token: KICK_TOKEN }]).start,
      sleep: async () => {},
      identify: async () => ({ userId: USER_ID, login: "nightowl" }),
    });
    await send(own.port, "POST", "/v1/accounts/kick/sign-in/device-login");
    await vi.waitFor(async () =>
      expect((await deviceLoginOf(own.port, "/kick/sign-in"))?.errorCode).toBe("other_user"),
    );
    expect(lines).toContain("Kick device login failed for kick: other_user");
    await send(own.port, "GET", "/v1/accounts");
    expect((await send(own.port, "DELETE", "/v1/accounts/kick")).status).toBe(200);

    const responses = bodies.join("\n");
    const log = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [
      TWITCH_TOKEN,
      DEVICE_TOKEN,
      KICK_TOKEN,
      DEVICE_CODE,
      "access_token",
      USER_ID,
    ])
      expect(responses).not.toContain(secret);
    for (const secret of [
      TWITCH_TOKEN,
      DEVICE_TOKEN,
      KICK_TOKEN,
      DEVICE_CODE,
      "access_token",
      KICK_UUID,
      KICK_CODE,
      "ABCDEFGH",
      USER_ID,
      "nightowl",
    ])
      expect(log).not.toContain(secret);
  });
});
