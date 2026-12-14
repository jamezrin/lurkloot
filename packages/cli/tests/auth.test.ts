import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importCredentials, readCredentialBlob } from "../src/auth/importCredentials";
import { readAccounts, removeAccount, signInAccount } from "../src/accountRegistry";
import type { IdentifyUser } from "../src/auth/signIn";
import { signIn, storedCredentials } from "./helpers/accounts";
import {
  parseTwitchRedirect,
  twitchAndroidAuthorizeUrl,
  twitchBrowserLogin,
  validateTwitchAndroidToken,
} from "../src/auth/twitchBrowserLogin";
import {
  requestDeviceCode,
  startTwitchDeviceLogin,
  twitchDeviceLogin,
} from "../src/auth/twitchDeviceFlow";
import {
  abortableSleep,
  DeviceLoginExpiredError,
  waitForDeviceApproval,
} from "../src/auth/deviceLogin";
import type { Logger } from "../src/logger";
import {
  kickDeviceLogin,
  requestTvLink,
  startKickDeviceLogin,
  type TvLinkAuthenticator,
} from "../src/auth/kickDeviceFlow";

const impersonatedFetch = vi.hoisted(() => vi.fn());
vi.mock("../src/transport/impersonation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/transport/impersonation")>()),
  createImpersonatingClient: async () => ({ request: impersonatedFetch, close: async () => {} }),
}));

const quiet = () => {};
const silentLogger: Logger = {
  level: "info",
  log: quiet,
  debug: quiet,
  info: quiet,
  warn: quiet,
  error: quiet,
};

// Whoever signs in is this user.
const identify: IdentifyUser = async () => ({ userId: "1", login: "someone" });
const someone = { userId: "1", login: "someone" };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-login-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// What the file holds, by account id, without the sign-in times.
async function storedAccounts() {
  const { accounts } = JSON.parse(await readFile(join(dir, "credentials.json"), "utf8"));
  return (accounts as Array<Record<string, unknown>>).map(
    ({ signedInAt: _signedInAt, ...account }) => account,
  );
}

describe("importCredentials", () => {
  const importing = (
    source: string,
    options: { identify?: IdentifyUser; accountId?: string } = {},
  ) => importCredentials({ authDir: dir, source, identify, env: {}, ...options });
  const writeExport = async (credentials: unknown) => {
    const blob = join(dir, "export.json");
    await writeFile(blob, JSON.stringify({ version: 1, credentials }));
    return blob;
  };

  it("writes one account per platform and replaces the earlier sign-ins whole", async () => {
    signIn(dir, { twitch: { authToken: "old", deviceId: "old-device" } });
    const twitch = { authToken: "android", clientId: "client" };
    const source = await writeExport({ twitch, kick: { sessionToken: "kk" } });
    await importing(source);
    expect(await storedAccounts()).toEqual([
      { id: "twitch", platform: "twitch", ...someone, credentials: twitch },
      { id: "kick", platform: "kick", ...someone, credentials: { sessionToken: "kk" } },
    ]);
  });

  it("leaves a platform the export has no sign-in for as it was", async () => {
    signIn(dir, { twitch: { authToken: "keep" } });
    const blob = await writeExport({ twitch: { deviceId: "d" }, kick: { sessionToken: "kk" } });
    await importing(blob);
    expect(storedCredentials(dir, {})).toMatchObject({
      twitch: { authToken: "keep" },
      kick: { sessionToken: "kk" },
    });
    expect(storedCredentials(dir, {}).twitch?.deviceId).toBeUndefined();
  });

  it("asks about each platform with that platform's credentials only", async () => {
    const asked = vi.fn(identify);
    const twitch = { authToken: "android", clientId: "client" };
    const kick = { sessionToken: "kk" };
    await importing(await writeExport({ twitch, kick }), { identify: asked });
    expect(asked.mock.calls.map(([platform, credentials]) => [platform, credentials])).toEqual([
      ["twitch", { twitch }],
      ["kick", { kick }],
    ]);
  });

  it("handles each platform on its own, whatever stops one", async () => {
    const source = await writeExport({
      twitch: { authToken: "android", clientId: "client" },
      kick: { sessionToken: "kk" },
    });
    const { outcomes } = await importing(source, {
      identify: async (platform) => {
        if (platform === "twitch") throw new Error("The library is missing");
        return someone;
      },
    });
    expect(outcomes).toEqual([
      { platform: "twitch", failure: "The library is missing" },
      { platform: "kick", signIn: { accountId: "kick", outcome: "added", login: "someone" } },
    ]);
    expect((await storedAccounts()).map(({ id }) => id)).toEqual(["kick"]);
  });

  it("refuses an incomplete Twitch export for a Twitch account, even with a Kick part", async () => {
    signIn(dir, { twitch: { authToken: "keep" } });
    const source = await writeExport({ twitch: { authToken: "tw" }, kick: { sessionToken: "kk" } });
    await expect(importing(source, { accountId: "twitch" })).rejects.toThrow(
      /auth twitch browser-login/,
    );
    expect((await storedAccounts()).map(({ id }) => id)).toEqual(["twitch"]);
  });

  it("refuses a credential that is not text, which would spoil the file", async () => {
    const blob = await writeExport({ kick: { sessionToken: 123 } });
    await expect(importing(blob)).rejects.toThrow(/not text/);
    expect(readAccounts(dir, {})).toEqual({ accounts: [], lookupFailed: false });
  });

  it("does not write over a credentials file it cannot use", async () => {
    const path = join(dir, "credentials.json");
    await writeFile(path, "{broken");
    const blob = await writeExport({ kick: { sessionToken: "kk" } });
    expect((await importing(blob)).outcomes).toEqual([
      { platform: "kick", failure: expect.stringContaining(path) },
    ]);
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("loads a rotated Kasada cookie even when an old environment seed is present", () => {
    signIn(dir, { twitch: { kasadaSessionCookie: "rotated-seed" } });
    expect(
      storedCredentials(dir, { SA_TWITCH_KASADA_SESSION_COOKIE: "stale-seed" }).twitch
        ?.kasadaSessionCookie,
    ).toBe("rotated-seed");
  });

  it("imports a Twitch web session when the export includes Kasada clearance state", async () => {
    const blob = join(dir, "export.json");
    await writeFile(
      blob,
      JSON.stringify({
        version: 1,
        credentials: {
          twitch: {
            authToken: "web-token",
            deviceId: "device-id",
            kasadaSessionCookie: "kasada-seed",
          },
        },
      }),
    );
    const result = await importing(blob);
    const creds = storedCredentials(dir, {});
    expect(result.ignoredTwitch).toBe(false);
    expect(creds.twitch).toEqual({
      authToken: "web-token",
      deviceId: "device-id",
      clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko",
      kasadaSessionCookie: "kasada-seed",
    });
  });

  it("imports Kick but rejects a browser Twitch token without its client identity", async () => {
    const blob = join(dir, "export.json");
    await writeFile(
      blob,
      JSON.stringify({
        version: 1,
        credentials: { twitch: { authToken: "tw" }, kick: { sessionToken: "kk" } },
      }),
    );
    const result = await importing(blob);
    const creds = storedCredentials(dir, {});
    expect(creds.twitch?.authToken).toBeUndefined();
    expect(creds.kick?.sessionToken).toBe("kk");
    expect(result.ignoredTwitch).toBe(true);
  });

  it("directs Twitch-only browser exports to Smart TV device login", async () => {
    const blob = join(dir, "export.json");
    await writeFile(
      blob,
      JSON.stringify({ version: 1, credentials: { twitch: { authToken: "tw" } } }),
    );
    await expect(importing(blob)).rejects.toThrow(/auth twitch browser-login/);
  });

  it("rejects a bare { twitch, kick } blob (must be wrapped in credentials)", async () => {
    const blob = join(dir, "bare.json");
    await writeFile(blob, JSON.stringify({ twitch: { authToken: "bare-tw" } }));
    expect(() => readCredentialBlob(blob)).toThrow(/missing a "credentials" object/);
  });

  it("does not quote a blob that is not JSON", async () => {
    const blob = join(dir, "broken.json");
    await writeFile(blob, '{"authToken":secret-value}');
    expect(() => readCredentialBlob(blob)).toThrow(/^Credential blob is not valid JSON$/);
  });

  it("rejects a blob with no usable credential", async () => {
    const blob = join(dir, "empty.json");
    await writeFile(blob, JSON.stringify({ credentials: {} }));
    expect(() => readCredentialBlob(blob)).toThrow(/no Twitch auth token or Kick session token/);
  });
});

describe("kick device-flow", () => {
  it("builds a TV link with an uppercase uuid, 6-digit code, and login URL", () => {
    const link = requestTvLink();
    expect(link.uuid).toMatch(/^[0-9A-F-]{36}$/);
    expect(link.code).toMatch(/^\d{6}$/);
    expect(link.verificationUrl).toBe(
      `https://kick.com/tv/login?uuid=${link.uuid}&code=${link.code}`,
    );
  });

  const kickFlow = (authenticate: ReturnType<typeof vi.fn>, dispose = vi.fn(async () => {})) =>
    startKickDeviceLogin({
      link: { uuid: "UUID", code: "123456", verificationUrl: "https://kick.com/tv/login" },
      createClient: async () => ({ authenticate: authenticate as TvLinkAuthenticator, dispose }),
    });

  it("returns the session token once the user approves", async () => {
    const authenticate = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ token: "kick-session" });
    const flow = await kickFlow(authenticate);
    const token = await waitForDeviceApproval(flow, { sleep: async () => {} });
    expect(token).toBe("kick-session");
    expect(flow.credentials(token)).toEqual({ kick: { sessionToken: "kick-session" } });
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(authenticate).toHaveBeenCalledWith("UUID", "123456");
  });

  it("throws when the code expires before approval", async () => {
    const authenticate = vi.fn().mockResolvedValue({});
    const flow = await kickFlow(authenticate);
    let clock = 0;
    await expect(
      waitForDeviceApproval(flow, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow(/TV link code expired before approval/);
    // Five-second polls over five minutes.
    expect(authenticate).toHaveBeenCalledTimes(60);
  });
});

describe("device login polling", () => {
  it("clears its timer when aborted", async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const sleeping = abortableSleep(60_000, abort.signal);
      expect(vi.getTimerCount()).toBe(1);
      abort.abort(new Error("cancelled"));
      await expect(sleeping).rejects.toThrow("cancelled");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("raises DeviceLoginExpiredError with the flow's own message", async () => {
    const flow = {
      platform: "twitch" as const,
      verificationUrl: "https://example.test",
      userCode: "CODE",
      intervalMs: 1000,
      expiresInMs: 0,
      expiredMessage: "gone",
      poll: vi.fn(),
      credentials: () => ({}),
      dispose: async () => {},
    };
    const failure = waitForDeviceApproval(flow, { sleep: async () => {} });
    await expect(failure).rejects.toBeInstanceOf(DeviceLoginExpiredError);
    await expect(failure).rejects.toThrow("gone");
    expect(flow.poll).not.toHaveBeenCalled();
  });
});

describe("twitch device-flow polling", () => {
  const deviceCode = () =>
    new Response(
      JSON.stringify({
        device_code: "device",
        user_code: "user",
        verification_uri: "https://www.twitch.tv/activate",
        interval: 5,
        expires_in: 300,
      }),
      { status: 200 },
    );

  it("requests a code with the Smart TV client accepted by Twitch", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => deviceCode());
    vi.stubGlobal("fetch", fetchMock);

    await requestDeviceCode();

    const body = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("client_id")).toBe("ue6666qo983tsx6so1t0vnawi233wa");
  });

  it("returns the access token once the user authorizes, backing off on slow_down", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deviceCode())
      .mockResolvedValueOnce({ json: async () => ({ message: "authorization_pending" }) })
      .mockResolvedValueOnce({ json: async () => ({ message: "slow_down" }) })
      .mockResolvedValueOnce({ json: async () => ({ access_token: "device-token" }) });
    const flow = await startTwitchDeviceLogin({
      clientId: "client",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(flow).toMatchObject({
      verificationUrl: "https://www.twitch.tv/activate",
      userCode: "user",
      intervalMs: 5000,
      expiresInMs: 300_000,
    });
    const sleeps: number[] = [];
    const token = await waitForDeviceApproval(flow, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(token).toBe("device-token");
    expect(sleeps).toEqual([5000, 5000, 10_000]);
    expect(flow.credentials(token)).toEqual({
      twitch: { authToken: "device-token", clientId: "client" },
    });
    const pollBody = fetchMock.mock.calls[1]?.[1]?.body as URLSearchParams;
    expect(pollBody.get("device_code")).toBe("device");
  });

  it("throws on a hard authorization error", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deviceCode())
      .mockResolvedValue({ json: async () => ({ message: "invalid device code" }) });
    const flow = await startTwitchDeviceLogin({ fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(waitForDeviceApproval(flow, { sleep: async () => {} })).rejects.toThrow(
      /Device authorization failed: invalid device code/,
    );
  });
});

describe("the device login commands", () => {
  it("store the Twitch token in place of the whole earlier sign-in", async () => {
    signIn(dir, {
      twitch: { authToken: "old", deviceId: "old-device", kasadaSessionCookie: "old-cookie" },
    });
    const device = { device_code: "d", user_code: "u", verification_uri: "v" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.endsWith("/device")
            ? { ...device, interval: 0, expires_in: 300 }
            : { access_token: "device-token" },
        ),
      ),
    );
    await twitchDeviceLogin(dir, silentLogger, identify, { kind: "match" }, "client");
    expect(await storedAccounts()).toEqual([
      {
        id: "twitch",
        platform: "twitch",
        ...someone,
        credentials: { authToken: "device-token", clientId: "client" },
      },
    ]);
  });

  it("store the Kick token under the id free when it arrives", async () => {
    signIn(dir, { kick: { sessionToken: "old" } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    impersonatedFetch.mockImplementation(async () => {
      // The account is removed while the user approves the link.
      removeAccount(dir, "kick");
      return { status: 200, body: JSON.stringify({ token: "kick-token" }) };
    });
    const login = kickDeviceLogin(dir, silentLogger, identify, { kind: "match" });
    await vi.advanceTimersByTimeAsync(5_000);
    await login;
    expect(await storedAccounts()).toEqual([
      { id: "kick-2", platform: "kick", ...someone, credentials: { sessionToken: "kick-token" } },
    ]);
  });
});

describe("kickDeviceLogin for one account", () => {
  it("refuses another user and stores nothing", async () => {
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "old" } }, { userId: "2" });
    const before = await storedAccounts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    impersonatedFetch.mockResolvedValue({ status: 200, body: JSON.stringify({ token: "new" }) });
    const login = kickDeviceLogin(dir, silentLogger, identify, { kind: "account", id: "kick" });
    const refusal = expect(login).rejects.toThrow("someone signed in, who is not the user of kick");
    await vi.advanceTimersByTimeAsync(5_000);
    await refusal;
    expect(await storedAccounts()).toEqual(before);
  });
});

describe("twitch browser login", () => {
  const ANDROID = "kd1unb4b3q4t58fwlpcbzcbnm76a8fp";
  const lines: string[] = [];
  const logger: Logger = {
    level: "info",
    log: (_level, message) => lines.push(message),
    debug: (message) => lines.push(message),
    info: (message) => lines.push(message),
    warn: (message) => lines.push(message),
    error: (message) => lines.push(message),
  };
  const validateWith = (status: number, body: Record<string, unknown>) =>
    vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify(body), { status }),
    ) as unknown as typeof fetch;

  beforeEach(() => {
    lines.length = 0;
  });

  it("builds the Android implicit-grant link with twitch.tv as the redirect", () => {
    const url = new URL(twitchAndroidAuthorizeUrl());
    expect(url.origin + url.pathname).toBe("https://id.twitch.tv/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe(ANDROID);
    expect(url.searchParams.get("response_type")).toBe("token");
    expect(url.searchParams.get("redirect_uri")).toBe("https://www.twitch.tv/");
  });

  it("reads the token from the full redirect address or its fragment", () => {
    expect(
      parseTwitchRedirect(
        "  https://www.twitch.tv/#access_token=abc123xyz&scope=user_read&token_type=bearer\n",
      ),
    ).toBe("abc123xyz");
    expect(parseTwitchRedirect("access_token=abc123xyz&token_type=bearer")).toBe("abc123xyz");
  });

  it("rejects an address without a token, an empty paste, and a refused sign-in", () => {
    expect(() => parseTwitchRedirect("https://www.twitch.tv/")).toThrow(/no access_token/);
    expect(() => parseTwitchRedirect("   ")).toThrow(/Nothing was pasted/);
    expect(() =>
      parseTwitchRedirect(
        "https://www.twitch.tv/#error=access_denied&error_description=The+user+denied+you+access",
      ),
    ).toThrow(/The user denied you access/);
  });

  it("refuses a token issued to another client", async () => {
    await expect(
      validateTwitchAndroidToken("tok", validateWith(200, { client_id: "other-client" })),
    ).rejects.toThrow(/not issued by the sign-in link/);
    await expect(
      validateTwitchAndroidToken(
        "tok",
        validateWith(401, { status: 401, message: "invalid access token" }),
      ),
    ).rejects.toThrow(/HTTP 401 invalid access token/);
  });

  it("saves the token with the Android client and drops leftovers of a web import", async () => {
    signIn(dir, {
      twitch: {
        authToken: "old-web",
        clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko",
        deviceId: "web-device",
        kasadaSessionCookie: "kasada",
      },
      kick: { sessionToken: "kick-token" },
    });
    const fetchImpl = validateWith(200, { client_id: ANDROID, login: "someone", user_id: "1" });

    await twitchBrowserLogin(
      dir,
      logger,
      identify,
      { kind: "match" },
      async () => "https://www.twitch.tv/#access_token=newtoken123&token_type=bearer",
      fetchImpl,
    );

    const stored = storedCredentials(dir, {});
    expect(stored.twitch).toEqual({ authToken: "newtoken123", clientId: ANDROID });
    expect(stored.kick).toEqual({ sessionToken: "kick-token" });
    expect(readAccounts(dir, {}).accounts[0]).toMatchObject({
      id: "twitch",
      userId: "1",
      login: "someone",
    });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: "OAuth newtoken123" },
    });
    // The token itself is never written to the log.
    expect(lines.join("\n")).not.toContain("newtoken123");
    expect(lines.join("\n")).toContain("https://id.twitch.tv/oauth2/authorize?");
  });

  it("keeps the stored login when validation fails", async () => {
    signIn(dir, {
      twitch: { authToken: "keep-me", clientId: "ue6666qo983tsx6so1t0vnawi233wa" },
    });

    await expect(
      twitchBrowserLogin(
        dir,
        logger,
        identify,
        { kind: "match" },
        async () => "https://www.twitch.tv/#access_token=bad&token_type=bearer",
        validateWith(401, { status: 401, message: "invalid access token" }),
      ),
    ).rejects.toThrow(/HTTP 401/);

    expect(storedCredentials(dir, {}).twitch?.authToken).toBe("keep-me");
  });
});
