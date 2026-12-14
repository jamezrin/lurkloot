import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_WEB_PASSWORD_LENGTH as MAX_PASSWORD_LENGTH,
  MIN_WEB_PASSWORD_LENGTH as MIN_PASSWORD_LENGTH,
} from "@lurkloot/shared/webLogin";
import type { WebLoginMethod } from "@lurkloot/shared/controlPlane";
import { isRecord } from "@lurkloot/shared/records";
import { writeJsonAtomically } from "../storage";

// The app's own sign-in (password, then a session cookie), so a browser does
// not have to be handed serve's access token on every visit. The token stays
// the key: it sets the first password, it still works as a bearer token for
// scripts and the desktop app, and it is how a forgotten password is replaced.
//
// The install chooses how the page lets a browser in: the password, or the
// access token alone, pasted into each tab as before the password existed.
// The file keeps that choice and, for a password, a scrypt hash of it and the
// key that signs session cookies, never the password. Changing the password
// draws a new key, which signs every browser out. No file: nothing chosen yet.

export const WEB_LOGIN_FILE = "web-login.json";
// A session has no idle timeout and no expiry: a browser stays signed in until
// it signs out or the password changes. The cookie still needs a lifetime, and
// browsers cap it (Chrome at 400 days), so it is set for that long and sent
// again once it is a week old, whenever the browser next calls.
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const RENEW_AFTER_SECONDS = 7 * 24 * 60 * 60;

// scrypt at N=2^14 uses 16 MiB and tens of milliseconds: cheap for one
// sign-in, costly for a guesser, and inside Node's default memory cap.
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const HASH_BYTES = 32;
const VERSION = 1;
const COOKIE_PREFIX = "lurkloot_session_";
const COOKIE_ID = /^[0-9a-f]{16}$/;

// Failed sign-ins: the first few are free, then each address waits, doubling
// from LOCK_BASE_MS up to LOCK_MAX_MS. A success clears the address.
const FREE_FAILURES = 5;
const LOCK_BASE_MS = 30_000;
const LOCK_MAX_MS = 15 * 60_000;
// An address that has not failed for this long starts over.
const FAILURE_MEMORY_MS = 60 * 60_000;
const MAX_TRACKED_ADDRESSES = 10_000;

interface StoredLogin {
  version: typeof VERSION;
  method: "password";
  scrypt: { N: number; r: number; p: number; salt: string; hash: string };
  sessionKey: string;
  // Names this install's cookie. Random, so two installs on one host (one
  // container per account) keep apart; kept through password changes.
  cookieId: string;
  changedAt: string;
}

// The access token alone, chosen on purpose: there is no password to keep.
interface StoredTokenChoice {
  version: typeof VERSION;
  method: "token";
  changedAt: string;
}

type Stored = StoredLogin | StoredTokenChoice;

export type WebLoginRefusal =
  | { kind: "wrong_password" }
  | { kind: "too_many_attempts"; retryAfterSeconds: number }
  | { kind: "password_not_set" }
  | { kind: "password_already_set" }
  | { kind: "invalid_password"; message: string };

export class WebLoginError extends Error {
  constructor(readonly refusal: WebLoginRefusal) {
    super(refusal.kind);
  }
}

export interface WebLogin {
  // How the page lets a browser in, or null before anyone chose.
  method(): Promise<WebLoginMethod | null>;
  // Whether a Cookie header carries a session of this server, and when it is
  // due for renewal, the Set-Cookie value that renews it.
  session(cookieHeader: string | undefined): Promise<{ valid: boolean; renew?: string }>;
  // A Set-Cookie value for a new session, once the password matched.
  signIn(password: unknown, address: string | undefined): Promise<string>;
  // A password, where there is none (nothing chosen, or the token). Callers
  // check access first.
  setUp(password: unknown): Promise<string>;
  // The access token alone from now on: removes a password, which signs every
  // browser out, and returns the Set-Cookie value that ends this browser's
  // session, if it had one. `firstChoice` refuses where a password is set, so
  // a browser's first-visit choice never removes one another browser just made.
  useToken(options: { firstChoice: boolean }): Promise<string | undefined>;
  // Replaces the password and signs every browser out; returns a new session
  // for the caller. Unless the caller holds the token, `current` must be the
  // password now, and wrong ones count against `address` as at sign-in.
  changePassword(
    next: unknown,
    check:
      | { tokenHolder: true }
      | { tokenHolder: false; current: unknown; address: string | undefined },
  ): Promise<string>;
  // A Set-Cookie value that ends the session in this browser; none while no
  // password is set, since there is no session to end.
  signOutCookie(): Promise<string | undefined>;
}

export interface WebLoginOptions {
  authDir: string;
  now?: () => number;
}

function scryptHash(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number } = SCRYPT,
): Promise<Buffer> {
  return new Promise((resolveHash, rejectHash) => {
    scrypt(password, salt, HASH_BYTES, params, (error, key) =>
      error ? rejectHash(error) : resolveHash(key),
    );
  });
}

function checkPassword(value: unknown): string {
  if (typeof value !== "string")
    throw new WebLoginError({ kind: "invalid_password", message: "Send { password }" });
  if (value.length < MIN_PASSWORD_LENGTH)
    throw new WebLoginError({
      kind: "invalid_password",
      message: `The password needs at least ${MIN_PASSWORD_LENGTH} characters`,
    });
  if (value.length > MAX_PASSWORD_LENGTH)
    throw new WebLoginError({
      kind: "invalid_password",
      message: `The password can have at most ${MAX_PASSWORD_LENGTH} characters`,
    });
  return value;
}

function parseStored(value: unknown): Stored | undefined {
  if (!isRecord(value) || value.version !== VERSION) return undefined;
  if (value.method === "token")
    return typeof value.changedAt === "string"
      ? { version: VERSION, method: "token", changedAt: value.changedAt }
      : undefined;
  if (value.method !== "password" || !isRecord(value.scrypt)) return undefined;
  const { N, r, p, salt, hash } = value.scrypt;
  if (
    typeof N !== "number"
    || typeof r !== "number"
    || typeof p !== "number"
    || typeof salt !== "string"
    || typeof hash !== "string"
    || typeof value.sessionKey !== "string"
    || typeof value.cookieId !== "string"
    || !COOKIE_ID.test(value.cookieId)
    || typeof value.changedAt !== "string"
  )
    return undefined;
  return {
    version: VERSION,
    method: "password",
    scrypt: { N, r, p, salt, hash },
    sessionKey: value.sessionKey,
    cookieId: value.cookieId,
    changedAt: value.changedAt,
  };
}

export function createWebLogin(options: WebLoginOptions): WebLogin {
  const file = join(options.authDir, WEB_LOGIN_FILE);
  const now = options.now ?? Date.now;
  const failures = new Map<string, { count: number; lockedUntil: number; lastAt: number }>();
  // Writes go one at a time, so a change and a setup never interleave.
  let writing = Promise.resolve();

  async function read(): Promise<Stored | undefined> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // A file that is not one of ours is treated as nothing chosen, so the
    // access token can choose again rather than leaving the app locked.
    try {
      return parseStored(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  async function readPassword(): Promise<StoredLogin | undefined> {
    const stored = await read();
    return stored?.method === "password" ? stored : undefined;
  }

  async function write(password: string, previous?: StoredLogin): Promise<StoredLogin> {
    const salt = randomBytes(16);
    const stored: StoredLogin = {
      version: VERSION,
      method: "password",
      scrypt: {
        ...SCRYPT,
        salt: salt.toString("base64"),
        hash: (await scryptHash(password, salt)).toString("base64"),
      },
      sessionKey: randomBytes(32).toString("base64"),
      cookieId: previous?.cookieId ?? randomBytes(8).toString("hex"),
      changedAt: new Date(now()).toISOString(),
    };
    await writeJsonAtomically(file, stored, 0o600);
    return stored;
  }

  async function matches(stored: StoredLogin, password: string): Promise<boolean> {
    const { N, r, p, salt, hash } = stored.scrypt;
    const expected = Buffer.from(hash, "base64");
    const actual = await scryptHash(password, Buffer.from(salt, "base64"), { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  function sign(stored: StoredLogin, payload: string): string {
    return createHmac("sha256", Buffer.from(stored.sessionKey, "base64"))
      .update(payload)
      .digest("base64url");
  }

  // The payload is when the cookie was issued, which decides only renewal.
  function sessionCookie(stored: StoredLogin): string {
    const payload = String(Math.floor(now() / 1000));
    // HttpOnly: the page's scripts never see it. SameSite=Strict: another
    // site's page cannot make the browser send it. Not Secure: serve is plain
    // HTTP on a network the user trusts, as with the token.
    return `${COOKIE_PREFIX}${stored.cookieId}=${payload}.${sign(stored, payload)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`;
  }

  const clearCookie = (stored: StoredLogin): string =>
    `${COOKIE_PREFIX}${stored.cookieId}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;

  function cookieValue(header: string, stored: StoredLogin): string | undefined {
    const cookieName = `${COOKIE_PREFIX}${stored.cookieId}`;
    for (const part of header.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === cookieName) return rest.join("=");
    }
    return undefined;
  }

  function forget(address: string): void {
    failures.delete(address);
  }

  function lockedFor(address: string): number {
    const entry = failures.get(address);
    if (!entry) return 0;
    if (now() - entry.lastAt > FAILURE_MEMORY_MS) {
      failures.delete(address);
      return 0;
    }
    return Math.max(0, entry.lockedUntil - now());
  }

  function recordFailure(address: string): void {
    const previous = failures.get(address);
    const count = (previous?.count ?? 0) + 1;
    const lock =
      count < FREE_FAILURES
        ? 0
        : Math.min(LOCK_BASE_MS * 2 ** (count - FREE_FAILURES), LOCK_MAX_MS);
    failures.delete(address);
    failures.set(address, { count, lockedUntil: now() + lock, lastAt: now() });
    // The oldest go first: a Map keeps insertion order.
    while (failures.size > MAX_TRACKED_ADDRESSES) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  }

  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = writing.then(task);
    writing = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    method: async () => (await read())?.method ?? null,

    async session(cookieHeader) {
      const refused = { valid: false };
      // No file read for a request that carries no session at all.
      if (!cookieHeader?.includes(COOKIE_PREFIX)) return refused;
      const stored = await readPassword();
      if (!stored) return refused;
      const value = cookieValue(cookieHeader, stored);
      if (!value) return refused;
      const dot = value.indexOf(".");
      if (dot <= 0) return refused;
      const payload = value.slice(0, dot);
      if (!/^\d+$/.test(payload)) return refused;
      const expected = Buffer.from(sign(stored, payload));
      const actual = Buffer.from(value.slice(dot + 1));
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return refused;
      const age = Math.floor(now() / 1000) - Number(payload);
      return age > RENEW_AFTER_SECONDS
        ? { valid: true, renew: sessionCookie(stored) }
        : { valid: true };
    },

    async signIn(password, address) {
      const key = address ?? "unknown";
      const wait = lockedFor(key);
      if (wait > 0)
        throw new WebLoginError({
          kind: "too_many_attempts",
          retryAfterSeconds: Math.ceil(wait / 1000),
        });
      const stored = await readPassword();
      if (!stored) throw new WebLoginError({ kind: "password_not_set" });
      if (typeof password !== "string" || !(await matches(stored, password))) {
        recordFailure(key);
        throw new WebLoginError({ kind: "wrong_password" });
      }
      forget(key);
      return sessionCookie(stored);
    },

    setUp: (password) =>
      serialized(async () => {
        const checked = checkPassword(password);
        if (await readPassword()) throw new WebLoginError({ kind: "password_already_set" });
        return sessionCookie(await write(checked));
      }),

    useToken: ({ firstChoice }) =>
      serialized(async () => {
        const previous = await readPassword();
        if (previous && firstChoice) throw new WebLoginError({ kind: "password_already_set" });
        const choice: StoredTokenChoice = {
          version: VERSION,
          method: "token",
          changedAt: new Date(now()).toISOString(),
        };
        await writeJsonAtomically(file, choice, 0o600);
        return previous ? clearCookie(previous) : undefined;
      }),

    changePassword: (next, check) =>
      serialized(async () => {
        const checked = checkPassword(next);
        const stored = await readPassword();
        if (!stored) throw new WebLoginError({ kind: "password_not_set" });
        if (!check.tokenHolder) {
          const key = check.address ?? "unknown";
          const wait = lockedFor(key);
          if (wait > 0)
            throw new WebLoginError({
              kind: "too_many_attempts",
              retryAfterSeconds: Math.ceil(wait / 1000),
            });
          if (typeof check.current !== "string" || !(await matches(stored, check.current))) {
            recordFailure(key);
            throw new WebLoginError({ kind: "wrong_password" });
          }
          forget(key);
        }
        return sessionCookie(await write(checked, stored));
      }),

    async signOutCookie() {
      const stored = await readPassword();
      return stored ? clearCookie(stored) : undefined;
    },
  };
}
