import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_WEB_PASSWORD_LENGTH as MAX_PASSWORD_LENGTH,
  MIN_WEB_PASSWORD_LENGTH as MIN_PASSWORD_LENGTH,
} from "@lurkloot/shared/webLogin";
import { isRecord } from "@lurkloot/shared/records";
import { writeJsonAtomically } from "../storage";

// The app's own sign-in (password, then a session cookie), so a browser does
// not have to be handed serve's access token on every visit. The token stays
// the key: it sets the first password, it still works as a bearer token for
// scripts and the desktop app, and it is how a forgotten password is replaced.
//
// The file keeps a scrypt hash of the password and the key that signs session
// cookies, never the password. Changing the password draws a new key, which
// signs every browser out.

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
  scrypt: { N: number; r: number; p: number; salt: string; hash: string };
  sessionKey: string;
  changedAt: string;
}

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
  passwordSet(): Promise<boolean>;
  // Whether a Cookie header carries a session of this server, and when it is
  // due for renewal, the Set-Cookie value that renews it.
  session(cookieHeader: string | undefined): Promise<{ valid: boolean; renew?: string }>;
  // A Set-Cookie value for a new session, once the password matched.
  signIn(password: unknown, address: string | undefined): Promise<string>;
  // The first password. Callers check the access token first.
  setUp(password: unknown): Promise<string>;
  // Replaces the password and signs every browser out; returns a new session
  // for the caller. Unless the caller holds the token, `current` must be the
  // password now.
  changePassword(
    next: unknown,
    check: { tokenHolder: true } | { tokenHolder: false; current: unknown },
  ): Promise<string>;
  // A Set-Cookie value that ends the session in this browser.
  signOutCookie(): string;
}

export interface WebLoginOptions {
  authDir: string;
  // Part of the cookie's name, so two servers on one host keep apart.
  port: number;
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

function parseStored(value: unknown): StoredLogin | undefined {
  if (!isRecord(value) || value.version !== VERSION || !isRecord(value.scrypt)) return undefined;
  const { N, r, p, salt, hash } = value.scrypt;
  if (
    typeof N !== "number"
    || typeof r !== "number"
    || typeof p !== "number"
    || typeof salt !== "string"
    || typeof hash !== "string"
    || typeof value.sessionKey !== "string"
    || typeof value.changedAt !== "string"
  )
    return undefined;
  return {
    version: VERSION,
    scrypt: { N, r, p, salt, hash },
    sessionKey: value.sessionKey,
    changedAt: value.changedAt,
  };
}

export function createWebLogin(options: WebLoginOptions): WebLogin {
  const file = join(options.authDir, WEB_LOGIN_FILE);
  const now = options.now ?? Date.now;
  const cookieName = `lurkloot_session_${options.port}`;
  const failures = new Map<string, { count: number; lockedUntil: number; lastAt: number }>();
  // Writes go one at a time, so a change and a setup never interleave.
  let writing = Promise.resolve();

  async function read(): Promise<StoredLogin | undefined> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // A file that is not one of ours is treated as no password, so the access
    // token can set a new one rather than leaving the app locked.
    try {
      return parseStored(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  async function write(password: string): Promise<StoredLogin> {
    const salt = randomBytes(16);
    const stored: StoredLogin = {
      version: VERSION,
      scrypt: {
        ...SCRYPT,
        salt: salt.toString("base64"),
        hash: (await scryptHash(password, salt)).toString("base64"),
      },
      sessionKey: randomBytes(32).toString("base64"),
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
    return `${cookieName}=${payload}.${sign(stored, payload)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`;
  }

  function cookieValue(header: string | undefined): string | undefined {
    if (!header) return undefined;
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
    passwordSet: async () => (await read()) !== undefined,

    async session(cookieHeader) {
      const refused = { valid: false };
      const value = cookieValue(cookieHeader);
      if (!value) return refused;
      const dot = value.indexOf(".");
      if (dot <= 0) return refused;
      const payload = value.slice(0, dot);
      if (!/^\d+$/.test(payload)) return refused;
      const stored = await read();
      if (!stored) return refused;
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
      const stored = await read();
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
        if (await read()) throw new WebLoginError({ kind: "password_already_set" });
        return sessionCookie(await write(checked));
      }),

    changePassword: (next, check) =>
      serialized(async () => {
        const checked = checkPassword(next);
        const stored = await read();
        if (!check.tokenHolder) {
          if (!stored) throw new WebLoginError({ kind: "password_not_set" });
          if (typeof check.current !== "string" || !(await matches(stored, check.current)))
            throw new WebLoginError({ kind: "wrong_password" });
        }
        return sessionCookie(await write(checked));
      }),

    signOutCookie: () => `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`,
  };
}
