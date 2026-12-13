import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { EngineSettings } from "@lurkloot/shared/models";
import { describeCredentialHealth } from "../src/authStore";
import type { ControlPlaneMessage } from "../src/runtime/controlPlane";
import { startControllerControlPlane } from "../src/runtime/serve";
import { createWebLogin, WEB_LOGIN_FILE } from "../src/runtime/webLogin";
import type { Logger } from "../src/logger";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";

// The app's own sign-in: a password the access token sets, then a session
// cookie that passes the access check as the token does.

const TOKEN = "serve-token-sentinel-0123456789";
const PASSWORD = "correct horse battery";

let dir: string;
const lines: string[] = [];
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
  dir = await mkdtemp(join(tmpdir(), "lurkloot-web-login-"));
  lines.length = 0;
});

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await rm(dir, { recursive: true, force: true });
  vi.useRealTimers();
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
  options: { body?: unknown; token?: string; cookie?: string; origin?: string } = {},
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
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on("error", rejectReply);
    if (method === "POST") req.write(JSON.stringify(options.body ?? {}));
    req.end();
  });
}

const errorCode = (reply: Reply) =>
  (reply.json as { error?: { code?: string } } | undefined)?.error?.code;

// The cookie a reply set, as a browser would send it back.
function cookieOf(reply: Reply): string {
  const header = reply.headers["set-cookie"];
  const value = (Array.isArray(header) ? header[0] : header) ?? "";
  return value.split(";")[0]!;
}

async function start(token: string | null = TOKEN) {
  const handleMessage = vi.fn(async (message: ControlPlaneMessage) =>
    message.type === "getSnapshot"
      ? {
          settings: toEngineSettings(DEFAULT_CLI_SETTINGS) as EngineSettings,
          state: structuredClone(DEFAULT_STATE),
        }
      : undefined,
  );
  const host = await startControllerControlPlane(
    { handleMessage: handleMessage as never },
    {
      binding: { host: "127.0.0.1", port: 0, ...(token ? { token } : {}) },
      logger,
      describeCredentials: () => describeCredentialHealth(dir, {}),
      auth: { authDir: dir, env: {} },
      appRoot: null,
    },
  );
  hosts.push(host);
  return host.port;
}

async function setUp(port: number): Promise<string> {
  const reply = await send(port, "POST", "/v1/login/setup", {
    token: TOKEN,
    body: { password: PASSWORD },
  });
  expect(reply.status).toBe(200);
  return cookieOf(reply);
}

describe("serve: the app's sign-in", () => {
  it("has no password until the token holder sets one", async () => {
    const port = await start();
    const status = await send(port, "GET", "/v1/login");
    expect(status.json).toEqual({ available: true, passwordSet: false, signedIn: false });

    const signIn = await send(port, "POST", "/v1/login", { body: { password: PASSWORD } });
    expect(signIn.status).toBe(409);
    expect(errorCode(signIn)).toBe("password_not_set");

    const noToken = await send(port, "POST", "/v1/login/setup", { body: { password: PASSWORD } });
    expect(noToken.status).toBe(401);
    const wrongToken = await send(port, "POST", "/v1/login/setup", {
      token: "not-the-token-0123456789",
      body: { password: PASSWORD },
    });
    expect(wrongToken.status).toBe(401);
    expect((await send(port, "GET", "/v1/login")).json).toMatchObject({ passwordSet: false });
  });

  it("sets the first password with the token, and lets that browser in", async () => {
    const port = await start();
    const cookie = await setUp(port);
    expect(cookie).toMatch(/^lurkloot_session_\d+=\d+\..+/);
    expect((await send(port, "GET", "/v1/login", { cookie })).json).toEqual({
      available: true,
      passwordSet: true,
      signedIn: true,
    });
    expect((await send(port, "GET", "/v1/session", { cookie })).status).toBe(200);

    const again = await send(port, "POST", "/v1/login/setup", {
      token: TOKEN,
      body: { password: "another password" },
    });
    expect(again.status).toBe(409);
    expect(errorCode(again)).toBe("password_already_set");
  });

  it("keeps a hash of the password and never the password", async () => {
    const port = await start();
    await setUp(port);
    const stored = await readFile(join(dir, WEB_LOGIN_FILE), "utf8");
    expect(stored).not.toContain(PASSWORD);
    expect(JSON.parse(stored)).toMatchObject({ version: 1, scrypt: { N: 16384, r: 8, p: 1 } });
    expect(lines.join("\n")).not.toContain(PASSWORD);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("refuses a password that is too short or too long", async () => {
    const port = await start();
    for (const password of ["short", "x".repeat(257), 12345678]) {
      const reply = await send(port, "POST", "/v1/login/setup", {
        token: TOKEN,
        body: { password },
      });
      expect(reply.status).toBe(400);
      expect(errorCode(reply)).toBe("invalid_password");
    }
  });

  it("signs in with the password, and the cookie works like the token", async () => {
    const port = await start();
    await setUp(port);
    expect((await send(port, "GET", "/v1/session")).status).toBe(401);

    const wrong = await send(port, "POST", "/v1/login", { body: { password: "wrong password" } });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("wrong_password");
    expect(wrong.headers["set-cookie"]).toBeUndefined();

    const right = await send(port, "POST", "/v1/login", { body: { password: PASSWORD } });
    expect(right.status).toBe(200);
    const header = String(right.headers["set-cookie"]);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Strict");
    expect(header).toContain("Max-Age=34560000");
    const cookie = cookieOf(right);
    expect((await send(port, "GET", "/v1/session", { cookie })).status).toBe(200);
    // The token keeps working beside it, for scripts and the desktop app.
    expect((await send(port, "GET", "/v1/session", { token: TOKEN })).status).toBe(200);
  });

  it("refuses a cookie that was tampered with or made up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    const port = await start();
    const cookie = await setUp(port);
    const [name, value] = cookie.split("=") as [string, string];
    const [issued, signature] = value.split(".") as [string, string];
    for (const forged of [
      `${name}=${Number(issued) - 1000}.${signature}`,
      `${name}=${issued}.${signature.slice(1)}x`,
      `${name}=${issued}`,
      `${name}=garbage`,
    ])
      expect((await send(port, "GET", "/v1/session", { cookie: forged })).status).toBe(401);
  });

  it("keeps a browser signed in with no idle timeout, renewing its cookie as it is used", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    const port = await start();
    const cookie = await setUp(port);
    // Used within the week: nothing to renew.
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    const recent = await send(port, "GET", "/v1/session", { cookie });
    expect(recent.status).toBe(200);
    expect(recent.headers["set-cookie"]).toBeUndefined();
    // Left alone for a year: still signed in, and the cookie is sent again.
    vi.setSystemTime(new Date("2027-12-13T10:00:00Z"));
    const later = await send(port, "GET", "/v1/session", { cookie });
    expect(later.status).toBe(200);
    const renewed = cookieOf(later);
    expect(renewed).not.toBe(cookie);
    expect(String(later.headers["set-cookie"])).toContain("Max-Age=34560000");
    expect((await send(port, "GET", "/v1/session", { cookie: renewed })).status).toBe(200);
  });

  it("makes an address wait after five wrong passwords, and a right one waits too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    const port = await start();
    await setUp(port);
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect(
        (await send(port, "POST", "/v1/login", { body: { password: "nope nope" } })).status,
      ).toBe(401);

    const locked = await send(port, "POST", "/v1/login", { body: { password: PASSWORD } });
    expect(locked.status).toBe(429);
    expect(errorCode(locked)).toBe("too_many_attempts");
    expect(locked.headers["retry-after"]).toBe("30");

    vi.setSystemTime(new Date("2026-12-13T10:00:31Z"));
    expect((await send(port, "POST", "/v1/login", { body: { password: PASSWORD } })).status).toBe(
      200,
    );
    // The success cleared the address.
    expect(
      (await send(port, "POST", "/v1/login", { body: { password: "nope nope" } })).status,
    ).toBe(401);
  });

  it("signs a browser out with a cookie that ends its session", async () => {
    const port = await start();
    await setUp(port);
    const reply = await send(port, "POST", "/v1/logout");
    expect(reply.status).toBe(200);
    expect(String(reply.headers["set-cookie"])).toMatch(/^lurkloot_session_\d+=; .*Max-Age=0/);
  });

  it("changes the password and signs every other browser out", async () => {
    const port = await start();
    const first = await setUp(port);
    const second = cookieOf(
      await send(port, "POST", "/v1/login", { body: { password: PASSWORD } }),
    );

    const noCurrent = await send(port, "POST", "/v1/login/password", {
      cookie: first,
      body: { password: "a new password" },
    });
    expect(noCurrent.status).toBe(401);
    expect(errorCode(noCurrent)).toBe("wrong_password");

    const changed = await send(port, "POST", "/v1/login/password", {
      cookie: first,
      body: { current: PASSWORD, password: "a new password" },
    });
    expect(changed.status).toBe(200);
    const fresh = cookieOf(changed);
    expect((await send(port, "GET", "/v1/session", { cookie: fresh })).status).toBe(200);
    expect((await send(port, "GET", "/v1/session", { cookie: first })).status).toBe(401);
    expect((await send(port, "GET", "/v1/session", { cookie: second })).status).toBe(401);
    expect(
      (await send(port, "POST", "/v1/login", { body: { password: "a new password" } })).status,
    ).toBe(200);
  });

  it("replaces a forgotten password with the token alone", async () => {
    const port = await start();
    await setUp(port);
    const reply = await send(port, "POST", "/v1/login/password", {
      token: TOKEN,
      body: { password: "remembered now" },
    });
    expect(reply.status).toBe(200);
    expect(
      (await send(port, "POST", "/v1/login", { body: { password: "remembered now" } })).status,
    ).toBe(200);
  });

  it("does not change the password for a browser that is not let in", async () => {
    const port = await start();
    await setUp(port);
    const reply = await send(port, "POST", "/v1/login/password", {
      body: { current: PASSWORD, password: "taken over" },
    });
    expect(reply.status).toBe(401);
    expect((await send(port, "POST", "/v1/login", { body: { password: PASSWORD } })).status).toBe(
      200,
    );
  });

  it("refuses sign-in requests from another site's page", async () => {
    const port = await start();
    await setUp(port);
    const reply = await send(port, "POST", "/v1/login", {
      origin: "http://evil.example",
      body: { password: PASSWORD },
    });
    expect(reply.status).toBe(403);
    expect(errorCode(reply)).toBe("forbidden_origin");
  });

  it("treats a file that is not its own as no password, so the token can set one", async () => {
    const port = await start();
    await writeFile(join(dir, WEB_LOGIN_FILE), "not json");
    expect((await send(port, "GET", "/v1/login")).json).toMatchObject({ passwordSet: false });
    await setUp(port);
  });

  it("offers no sign-in on a server without a token", async () => {
    const port = await start(null);
    expect((await send(port, "GET", "/v1/login")).json).toEqual({
      available: false,
      passwordSet: false,
      signedIn: false,
    });
    const reply = await send(port, "POST", "/v1/login", { body: { password: PASSWORD } });
    expect(reply.status).toBe(404);
  });
});

describe("createWebLogin", () => {
  it("keeps two servers' cookies apart by port", async () => {
    const one = createWebLogin({ authDir: dir, port: 8420 });
    const other = createWebLogin({ authDir: dir, port: 8421 });
    const cookie = (await one.setUp(PASSWORD)).split(";")[0]!;
    expect((await one.session(cookie)).valid).toBe(true);
    expect((await other.session(cookie)).valid).toBe(false);
  });
});
