import {
  existsSync,
  fsyncSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountsChangedError,
  accountCredentialHealth,
  assertAccountsReadable,
  createAvailabilityCheck,
  credentialAvailabilityOf,
  farmAccounts,
  loadAccountCredentials,
  newAccountId,
  readAccounts,
  recordIdentity,
  refreshAccountCredentials,
  removeAccount,
  removedAt,
  repeatedAccounts,
  signInAccount,
  signOutAccount,
  updateSessionCookie,
  type Account,
  type PlatformCredentials,
  type SignInExpectation,
} from "../src/accountRegistry";

// The real functions, recorded so a test can see the order of the calls.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: vi.fn(fs.fsyncSync),
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync),
  };
});

const OLD_FILE = { twitch: { authToken: "a" }, kick: { sessionToken: "b" } };
const CHECKED_LATER = "2999-01-01T00:00:00.000Z";

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-accounts-"));
  path = join(dir, "credentials.json");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function writeFileAs(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  writeFileSync(path, text);
  return text;
}

function stored() {
  return JSON.parse(readFileSync(path, "utf8"));
}

function ids(reading = readAccounts(dir, {})): string[] {
  return reading.accounts.map((account) => account.id);
}

describe("the file of the previous version", () => {
  it("reads as the accounts twitch and kick without being changed", () => {
    const text = writeFileAs(OLD_FILE);
    expect(readAccounts(dir, {})).toEqual({
      accounts: [
        { id: "twitch", platform: "twitch", recorded: true },
        { id: "kick", platform: "kick", recorded: true },
      ],
      lookupFailed: false,
    });
    expect(loadAccountCredentials(dir, "twitch", {})).toEqual({ twitch: { authToken: "a" } });
    expect(loadAccountCredentials(dir, "kick", {})).toEqual({ kick: { sessionToken: "b" } });
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("has no account for a platform with no credentials", () => {
    writeFileAs({ twitch: { authToken: "a" }, kick: {} });
    expect(ids()).toEqual(["twitch"]);
  });

  it("becomes version 2 with both accounts at the first write", () => {
    writeFileAs(OLD_FILE);
    updateSessionCookie(dir, "twitch", "cookie");
    expect(stored()).toEqual({
      version: 2,
      issued: { twitch: 1, kick: 1 },
      removed: {},
      accounts: [
        {
          id: "twitch",
          platform: "twitch",
          credentials: { authToken: "a", kasadaSessionCookie: "cookie" },
        },
        { id: "kick", platform: "kick", credentials: { sessionToken: "b" } },
      ],
    });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });
});

describe("account ids", () => {
  it("are never given out again after removal", () => {
    expect(newAccountId(dir, "twitch", {})).toBe("twitch");
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } });
    expect(newAccountId(dir, "twitch", {})).toBe("twitch-2");
    expect(removeAccount(dir, "twitch")).toBe(true);
    expect(newAccountId(dir, "twitch", {})).toBe("twitch-2");
    expect(newAccountId(dir, "kick", {})).toBe("kick");

    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "b" } });
    removeAccount(dir, "twitch-2");
    expect(newAccountId(dir, "twitch", {})).toBe("twitch-3");
    expect(() => signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "c" } })).toThrow(
      "twitch-2",
    );
  });

  it("are refused to a sign-in that finishes after a removal", () => {
    writeFileAs(OLD_FILE);
    removeAccount(dir, "twitch");
    const text = readFileSync(path, "utf8");
    const signIn = (env: NodeJS.ProcessEnv) =>
      signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "new" } }, undefined, env);
    for (const env of [{}, { SA_TWITCH_AUTH_TOKEN: "" }, { SA_KICK_SESSION_TOKEN: "env" }])
      expect(() => signIn(env)).toThrow("twitch was removed");
    expect(readFileSync(path, "utf8")).toBe(text);
    signIn({ SA_TWITCH_AUTH_TOKEN: "env" });
    expect(ids()).toEqual(["twitch", "kick"]);
  });

  it("stay refused to a numbered account whatever the environment", () => {
    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "a" } });
    removeAccount(dir, "twitch-2");
    expect(() =>
      signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "b" } }, undefined, {
        SA_TWITCH_AUTH_TOKEN: "env",
      }),
    ).toThrow("twitch-2 was removed");
  });

  it("leave out those taken, and the one an SA_* variable supplies", () => {
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    expect(newAccountId(dir, "twitch", env)).toBe("twitch-2");
    expect(newAccountId(dir, "kick", env)).toBe("kick");
    expect(newAccountId(dir, "twitch", env, new Set(["twitch-2", "twitch-3"]))).toBe("twitch-4");
    // Looking for one gives none out.
    expect(existsSync(path)).toBe(false);
  });

  it("are listed in number order", () => {
    for (const number of [10, 2, 3])
      signInAccount(dir, `twitch-${number}`, "twitch", { twitch: { authToken: "a" } });
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(ids()).toEqual(["twitch-2", "twitch-3", "twitch-10", "kick"]);
  });

  it("must match the platform", () => {
    expect(() => signInAccount(dir, "kick", "twitch", { twitch: { authToken: "a" } })).toThrow();
    expect(existsSync(path)).toBe(false);
  });
});

describe("a sign-in that expects", () => {
  const credentials = { twitch: { authToken: "new" } };
  const signIn = (id: string, expected: SignInExpectation, env: NodeJS.ProcessEnv = {}) =>
    signInAccount(dir, id, "twitch", credentials, undefined, env, expected);

  it("a new account is refused for one that is known", () => {
    const text = writeFileAs(OLD_FILE);
    const supplied = { SA_TWITCH_AUTH_TOKEN: "env" };
    expect(() => signIn("twitch", { expect: "new" })).toThrow(AccountsChangedError);
    expect(readFileSync(path, "utf8")).toBe(text);
    rmSync(path);
    expect(() => signIn("twitch", { expect: "new" }, supplied)).toThrow(AccountsChangedError);
    signIn("twitch-2", { expect: "new" }, supplied);
    expect(ids()).toEqual(["twitch-2"]);
  });

  it("a known account is refused for one that is gone", () => {
    writeFileAs(OLD_FILE);
    signIn("twitch", { expect: "existing" });
    removeAccount(dir, "twitch");
    const text = readFileSync(path, "utf8");
    expect(() => signIn("twitch", { expect: "existing" })).toThrow(AccountsChangedError);
    expect(readFileSync(path, "utf8")).toBe(text);
    // The variable keeps it known.
    signIn("twitch", { expect: "existing" }, { SA_TWITCH_AUTH_TOKEN: "env" });
    expect(ids()).toEqual(["twitch", "kick"]);
  });

  it("something of the other accounts is refused when that changed before the lock", () => {
    writeFileAs(OLD_FILE);
    const seen: string[][] = [];
    const confirm = (known: readonly Account[]) => {
      seen.push(known.map(({ id }) => id));
      // Another process signs in between the first look and the lock.
      if (seen.length === 1) signInAccount(dir, "twitch-5", "twitch", credentials);
      return known.length === 2;
    };
    expect(() => signIn("twitch", { expect: "existing", confirm })).toThrow(AccountsChangedError);
    expect(seen).toEqual([
      ["twitch", "kick"],
      ["twitch", "twitch-5", "kick"],
    ]);
    expect(loadAccountCredentials(dir, "twitch", {}).twitch?.authToken).toBe("a");
  });
});

describe("signing in and out", () => {
  it("replaces the credentials whole and clears the earlier identity", () => {
    signInAccount(
      dir,
      "twitch",
      "twitch",
      { twitch: { authToken: "a", kasadaSessionCookie: "cookie" } },
      { userId: "42", login: "nightowl" },
    );
    expect(readAccounts(dir, {}).accounts[0]).toMatchObject({ userId: "42", login: "nightowl" });

    signInAccount(dir, "twitch", "twitch", {
      twitch: { authToken: "b", clientId: undefined },
      kick: { sessionToken: "not this account's" },
    });
    expect(stored().accounts).toEqual([
      {
        id: "twitch",
        platform: "twitch",
        signedInAt: expect.any(String),
        credentials: { authToken: "b" },
      },
    ]);
  });

  it("creates the folder", () => {
    const missing = join(dir, "nested", "auth");
    signInAccount(missing, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(loadAccountCredentials(missing, "kick", {})).toEqual({ kick: { sessionToken: "b" } });
  });

  it("keeps the record and its name on sign-out", () => {
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } }, { login: "nightowl" });
    expect(signOutAccount(dir, "twitch")).toBe(true);
    expect(readAccounts(dir, {}).accounts).toMatchObject([{ id: "twitch", login: "nightowl" }]);
    expect(stored().accounts[0]).not.toHaveProperty("credentials");
    expect(accountCredentialHealth(dir, "twitch", {}).status).toBe("missing_credentials");
    expect(signOutAccount(dir, "twitch")).toBe(false);
    expect(signOutAccount(dir, "twitch-2")).toBe(false);
  });

  it("drops the record on removal and remembers when", () => {
    vi.useFakeTimers({ now: new Date("2026-12-13T10:00:00.000Z") });
    writeFileAs(OLD_FILE);
    expect(removedAt(dir, "twitch")).toBeUndefined();
    expect(removeAccount(dir, "twitch")).toBe(true);
    expect(ids()).toEqual(["kick"]);
    expect(removedAt(dir, "twitch")).toBe("2026-12-13T10:00:00.000Z");
    expect(removeAccount(dir, "twitch")).toBe(false);
  });

  it("does not answer that an id was never removed when the file cannot be read", () => {
    writeFileAs("{ broken");
    expect(() => removedAt(dir, "twitch")).toThrow(/credentials\.json/);
  });
});

describe("updates from a running engine", () => {
  it("do nothing for an unknown account", () => {
    const text = writeFileAs(OLD_FILE);
    updateSessionCookie(dir, "twitch-2", "cookie");
    recordIdentity(dir, "twitch-2", { userId: "42", checkedAt: CHECKED_LATER }, {});
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("do not bring a cookie back after sign-out", () => {
    writeFileAs(OLD_FILE);
    signOutAccount(dir, "twitch");
    updateSessionCookie(dir, "twitch", "cookie");
    expect(stored().accounts[0]).not.toHaveProperty("credentials");
  });

  it("record an identity once", () => {
    writeFileAs(OLD_FILE);
    const identity = { userId: "42", login: "nightowl", checkedAt: CHECKED_LATER };
    recordIdentity(dir, "twitch", identity, {});
    expect(readAccounts(dir, {}).accounts[0]).toMatchObject({ userId: "42", login: "nightowl" });
    const { ino } = statSync(path);
    recordIdentity(dir, "twitch", identity, {});
    expect(statSync(path).ino).toBe(ino);
    recordIdentity(dir, "twitch", { userId: "42", checkedAt: CHECKED_LATER }, {});
    expect(statSync(path).ino).toBe(ino);
    expect(readAccounts(dir, {}).accounts[0].login).toBe("nightowl");
  });

  it("keep the name stored at sign-in when only the user id was missing", () => {
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } }, { login: "nightowl" });
    recordIdentity(dir, "twitch", { userId: "42", checkedAt: CHECKED_LATER }, {});
    expect(readAccounts(dir, {}).accounts[0]).toMatchObject({ userId: "42", login: "nightowl" });
  });

  it("do not keep the name of another user", () => {
    writeFileAs(OLD_FILE);
    recordIdentity(
      dir,
      "twitch",
      { userId: "42", login: "nightowl", checkedAt: CHECKED_LATER },
      {},
    );
    recordIdentity(dir, "twitch", { userId: "43", checkedAt: CHECKED_LATER }, {});
    expect(readAccounts(dir, {}).accounts[0]).toEqual({
      id: "twitch",
      platform: "twitch",
      userId: "43",
      recorded: true,
    });
  });

  it("ignore an identity checked before the sign-in", () => {
    vi.useFakeTimers({ now: new Date("2026-12-13T10:00:00.000Z") });
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } });
    const text = readFileSync(path, "utf8");
    recordIdentity(dir, "twitch", { userId: "42", checkedAt: "2026-12-13T09:59:59.999Z" }, {});
    expect(readFileSync(path, "utf8")).toBe(text);
    recordIdentity(dir, "twitch", { userId: "42", checkedAt: "2026-12-13T10:00:00.000Z" }, {});
    expect(readAccounts(dir, {}).accounts[0].userId).toBe("42");
  });

  it("ignore an identity the environment's sign-in belongs to", () => {
    const text = writeFileAs({ twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
    const identity = { userId: "42", checkedAt: CHECKED_LATER };
    recordIdentity(dir, "twitch", identity, { SA_TWITCH_AUTH_TOKEN: "env" });
    recordIdentity(dir, "kick", identity, { SA_KICK_SESSION_TOKEN: "env" });
    expect(readFileSync(path, "utf8")).toBe(text);

    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "c" } });
    recordIdentity(dir, "twitch-2", identity, { SA_TWITCH_AUTH_TOKEN: "env" });
    recordIdentity(dir, "twitch", identity, { SA_TWITCH_DEVICE_ID: "device" });
    const { accounts } = readAccounts(dir, {});
    expect(accounts.map((account) => account.userId)).toEqual(["42", "42", undefined]);
  });
});

describe("environment variables", () => {
  const env = { SA_TWITCH_AUTH_TOKEN: "env", SA_TWITCH_DEVICE_ID: "device" };

  it("supply an account with no file", () => {
    expect(readAccounts(dir, env)).toEqual({
      accounts: [{ id: "twitch", platform: "twitch", recorded: false }],
      lookupFailed: false,
    });
    expect(loadAccountCredentials(dir, "twitch", env)).toEqual({
      twitch: { authToken: "env", deviceId: "device" },
    });
    expect(accountCredentialHealth(dir, "twitch", env)).toEqual({
      present: true,
      source: "environment",
      status: "checking",
    });
    expect(existsSync(path)).toBe(false);
  });

  it("bring back a removed bare id", () => {
    writeFileAs(OLD_FILE);
    removeAccount(dir, "twitch");
    expect(ids(readAccounts(dir, env))).toEqual(["twitch", "kick"]);
  });

  it("do not make an account when the token is empty", () => {
    const empty = { SA_TWITCH_AUTH_TOKEN: "" };
    expect(ids(readAccounts(dir, empty))).toEqual([]);
    // The empty value still wins over a stored token, so nothing is usable.
    writeFileAs(OLD_FILE);
    expect(accountCredentialHealth(dir, "twitch", empty)).toEqual({
      present: false,
      source: "none",
      status: "missing_credentials",
      reasonCode: "credentials_missing",
    });
  });

  it("layer over the stored credentials of the bare id, except the session cookie", () => {
    writeFileAs({ twitch: { authToken: "a", clientId: "client", kasadaSessionCookie: "cookie" } });
    expect(loadAccountCredentials(dir, "twitch", { SA_TWITCH_DEVICE_ID: "device" })).toEqual({
      twitch: {
        authToken: "a",
        clientId: "client",
        deviceId: "device",
        kasadaSessionCookie: "cookie",
      },
    });
  });

  it("do not affect a numbered account", () => {
    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "b" } });
    expect(loadAccountCredentials(dir, "twitch-2", env)).toEqual({ twitch: { authToken: "b" } });
    expect(accountCredentialHealth(dir, "twitch-2", env).source).toBe("stored");
    signOutAccount(dir, "twitch-2");
    expect(accountCredentialHealth(dir, "twitch-2", env).present).toBe(false);
  });
});

it("tells the engine whether an account can be probed", () => {
  const availability = () => credentialAvailabilityOf(accountCredentialHealth(dir, "twitch", {}));
  expect(availability()).toEqual({ status: "missing" });
  writeFileAs(OLD_FILE);
  expect(availability()).toEqual({ status: "available" });
  writeFileAs("{ broken");
  expect(availability()).toEqual({ status: "unavailable" });
});

describe("createAvailabilityCheck", () => {
  it("keeps the last answer while the file cannot be read", () => {
    writeFileAs(OLD_FILE);
    const check = createAvailabilityCheck(dir, {});
    expect(check("twitch")).toEqual({ status: "available" });
    writeFileAs("{ broken");
    expect(check("twitch")).toEqual({ status: "available" });
    // It never had one for this account.
    expect(check("kick")).toEqual({ status: "unavailable" });
    writeFileAs({ kick: { sessionToken: "b" } });
    expect(check("twitch")).toEqual({ status: "missing" });
    writeFileAs("{ broken");
    expect(check("twitch")).toEqual({ status: "missing" });
  });
});

describe("farmAccounts", () => {
  it("has every account of a platform, in order", () => {
    signInAccount(dir, "twitch-10", "twitch", { twitch: { authToken: "b" } });
    signInAccount(dir, "twitch-2", "twitch", { twitch: { authToken: "a" } });
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "c" } });
    expect(ids(farmAccounts(dir, {}))).toEqual(["twitch-2", "twitch-10", "kick"]);
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    expect(ids(farmAccounts(dir, env))).toEqual(["twitch", "twitch-2", "twitch-10", "kick"]);
  });

  it("says which accounts are signed out", () => {
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } });
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    const signedOut = (env: NodeJS.ProcessEnv) =>
      farmAccounts(dir, env).accounts.flatMap((each) => (each.signedOut ? [each.id] : []));
    expect(signedOut({})).toEqual([]);
    signOutAccount(dir, "twitch");
    expect(signedOut({})).toEqual(["twitch"]);
    expect(signedOut({ SA_TWITCH_AUTH_TOKEN: "env" })).toEqual([]);
  });

  it("leaves out whose sign-in is stored while an SA_* variable supplies another", () => {
    const identity = { userId: "1", login: "owl" };
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } }, identity);
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } }, identity);
    const [first, second] = farmAccounts(dir, { SA_TWITCH_AUTH_TOKEN: "env" }).accounts;
    expect(first).toMatchObject({ id: "twitch", signedInAt: expect.any(String) });
    expect(first?.login).toBeUndefined();
    expect(first?.userId).toBeUndefined();
    expect(second).toMatchObject({ id: "kick", ...identity });
  });

  it("stands in for a platform with no account", () => {
    const accounts: Account[] = [
      { id: "twitch", platform: "twitch", recorded: false, placeholder: true },
      { id: "kick", platform: "kick", recorded: false, placeholder: true },
    ];
    expect(farmAccounts(dir, {})).toEqual({ accounts, lookupFailed: false });
  });

  it("uses the next id after a removal, and no stand-in beside an account", () => {
    writeFileAs(OLD_FILE);
    removeAccount(dir, "twitch");
    expect(farmAccounts(dir, {}).accounts).toEqual([
      { id: "twitch-2", platform: "twitch", recorded: false, placeholder: true },
      { id: "kick", platform: "kick", recorded: true },
    ]);
  });
});

describe("repeatedAccounts", () => {
  const known = (id: string, userId?: string, extra: Partial<Account> = {}): Account => ({
    id,
    platform: id.startsWith("kick") ? "kick" : "twitch",
    recorded: true,
    userId,
    ...extra,
  });
  const repeated = (accounts: Account[], lost: string[] = []) =>
    Object.fromEntries(repeatedAccounts(accounts, new Set(lost)));

  it("names the oldest account of the same user on the platform", () => {
    const three = [known("twitch", "1"), known("twitch-2", "1"), known("twitch-3", "1")];
    expect(repeated([...three, known("kick", "1")])).toEqual({
      "twitch-2": "twitch",
      "twitch-3": "twitch",
    });
    expect(repeated(three, ["twitch"])).toEqual({ "twitch-3": "twitch-2" });
  });

  it("leaves out accounts that are signed out or whose user is not known", () => {
    const out = { signedOut: true } as const;
    expect(repeated([known("twitch"), known("twitch-2")])).toEqual({});
    expect(repeated([known("twitch", "1", out), known("twitch-2", "1")])).toEqual({});
    expect(repeated([known("twitch", "1"), known("twitch-2", "1", out)])).toEqual({});
  });
});

describe("refreshAccountCredentials", () => {
  it("updates the credentials in place, and keeps them when the file cannot be read", () => {
    writeFileAs(OLD_FILE);
    const target: PlatformCredentials = loadAccountCredentials(dir, "twitch", {});
    signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "new" } });
    refreshAccountCredentials(target, dir, "twitch", {});
    expect(target).toEqual({ twitch: { authToken: "new" } });
    writeFileAs("{ broken");
    refreshAccountCredentials(target, dir, "twitch", {});
    expect(target).toEqual({ twitch: { authToken: "new" } });
    writeFileAs({});
    refreshAccountCredentials(target, dir, "twitch", {});
    expect(target.twitch?.authToken).toBeUndefined();
  });
});

// The previous version wrote the file in place, so a crash could leave it blank.
it.each(["", " \n"])("a blank file (%j) is one with no accounts", (text) => {
  writeFileAs(text);
  expect(readAccounts(dir, {})).toEqual({ accounts: [], lookupFailed: false });
  expect(farmAccounts(dir, {}).accounts.map(({ id }) => id)).toEqual(["twitch", "kick"]);
  expect(() => assertAccountsReadable(dir)).not.toThrow();
  signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "a" } });
  expect(ids()).toEqual(["twitch"]);
});

it("is never written in a form that could not be read again", () => {
  const text = writeFileAs(OLD_FILE);
  // What a platform answered, where the types say it is text.
  const userId = 42 as unknown as string;
  const credentials = { twitch: { authToken: "new" } };
  for (const write of [
    () => signInAccount(dir, "twitch", "twitch", credentials, { userId }),
    () => recordIdentity(dir, "twitch", { userId, checkedAt: CHECKED_LATER }, {}),
  ])
    expect(write).toThrow(path);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(readdirSync(dir)).toEqual(["credentials.json"]);
});

describe("a file that cannot be used", () => {
  const account = { id: "twitch", platform: "twitch", credentials: { authToken: "secret" } };
  it.each([
    ["is not JSON", 'secret { "twitch"'],
    ["is not an object", "[]"],
    ["is the old form with a broken platform", { twitch: "secret" }],
    ["lost its version", { issued: { twitch: 1 }, removed: {}, accounts: [account] }],
    ["is the old form with an unknown entry", { twitch: { authToken: "secret" }, other: {} }],
    ["is from a newer version", { version: 3, accounts: [account] }],
    ["has no accounts", { version: 2, issued: {}, removed: {} }],
    ["has a broken account", { version: 2, accounts: [account, { id: "kick-x" }] }],
    ["has an account twice", { version: 2, accounts: [account, account] }],
    ["has a broken number", { version: 2, issued: { twitch: "3" }, accounts: [account] }],
    ["has a broken removal", { version: 2, removed: { twitch: 1 }, accounts: [account] }],
  ])("%s: fails the lookup and refuses every write", (_name, value) => {
    const text = writeFileAs(value);
    const failed = { accounts: [], lookupFailed: true, failure: expect.stringContaining(path) };
    expect(readAccounts(dir, {})).toEqual(failed);
    expect(farmAccounts(dir, {})).toEqual(failed);
    expect(readAccounts(dir, {}).failure).not.toContain("secret");
    expect(accountCredentialHealth(dir, "twitch", {})).toEqual({
      present: false,
      source: "none",
      status: "unavailable",
      reasonCode: "credential_lookup_failed",
    });
    const refused = [
      () => assertAccountsReadable(dir),
      () => newAccountId(dir, "twitch", {}),
      () => signInAccount(dir, "twitch", "twitch", { twitch: { authToken: "new" } }),
      () => updateSessionCookie(dir, "twitch", "cookie"),
      () => recordIdentity(dir, "twitch", { userId: "42", checkedAt: CHECKED_LATER }, {}),
      () => signOutAccount(dir, "twitch"),
      () => removeAccount(dir, "twitch"),
    ];
    for (const call of refused) {
      let error: unknown;
      try {
        call();
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(path);
      expect((error as Error).message).not.toContain("secret");
      expect((error as Error).cause).toBeUndefined();
    }
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  it("still lets the environment supply an account", () => {
    writeFileAs("{ broken");
    const env = { SA_KICK_SESSION_TOKEN: "env" };
    expect(readAccounts(dir, env)).toEqual({
      accounts: [{ id: "kick", platform: "kick", recorded: false }],
      lookupFailed: true,
      failure: expect.stringContaining(path),
    });
    expect(loadAccountCredentials(dir, "kick", env)).toEqual({ kick: { sessionToken: "env" } });
    expect(() => newAccountId(dir, "twitch", env)).toThrow(path);
  });

  it("gives no id out twice when the numbers given out are missing", () => {
    writeFileAs({ version: 2, removed: { "twitch-3": CHECKED_LATER }, accounts: [] });
    expect(newAccountId(dir, "twitch", {})).toBe("twitch-4");
  });
});

it("is the only module that names the credentials file", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const modules = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) =>
    name.endsWith(".ts"),
  );
  const naming = modules.filter((name) =>
    /["'`/]credentials\.json["'`]/.test(readFileSync(join(src, name), "utf8")),
  );
  expect(naming).toEqual(["accountRegistry.ts"]);
});

describe("writing", () => {
  const temporaryName = (digit: string) =>
    `.credentials.json.${digit.repeat(8)}-0000-4000-8000-000000000000.tmp`;
  const age = (file: string, seconds: number) => {
    const time = Date.now() / 1000 - seconds;
    utimesSync(file, time, time);
  };

  it("puts the new file on disk before it takes the old one's place", () => {
    vi.mocked(fsyncSync).mockClear();
    vi.mocked(renameSync).mockClear();
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(fsyncSync).toHaveBeenCalledOnce();
    const { calls, invocationCallOrder } = vi.mocked(renameSync).mock;
    const replacing = calls.findIndex(([, to]) => to === path);
    expect(calls.filter(([, to]) => to === path)).toHaveLength(1);
    expect(vi.mocked(fsyncSync).mock.invocationCallOrder[0]).toBeLessThan(
      invocationCallOrder[replacing]!,
    );
  });

  it("leaves the file and no temporary file when it fails", () => {
    const text = writeFileAs(OLD_FILE);
    const rename = vi.mocked(renameSync).getMockImplementation()!;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === path) throw new Error("disk trouble");
      rename(from, to);
    });
    expect(() => signOutAccount(dir, "twitch")).toThrow("disk trouble");
    vi.mocked(renameSync).mockImplementation(rename);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  it("removes temporary files an interrupted write left behind", () => {
    const [stale, recent] = [temporaryName("a"), temporaryName("b")];
    const unrelated = ".credentials.json.mine.tmp";
    for (const name of [stale, recent, unrelated]) writeFileSync(join(dir, name), "secret");
    age(join(dir, stale), 61);
    age(join(dir, unrelated), 61);
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(readdirSync(dir).sort()).toEqual([recent, unrelated, "credentials.json"].sort());
  });

  it("succeeds when a stale temporary file cannot be removed", () => {
    const [stuck, stale] = [temporaryName("a"), temporaryName("b")];
    mkdirSync(join(dir, stuck));
    for (const name of [join(stuck, "x"), stale]) writeFileSync(join(dir, name), "secret");
    const remove = vi.mocked(rmSync).getMockImplementation()!;
    vi.mocked(rmSync).mockImplementation((target, options) => {
      if (target === join(dir, stuck)) throw new Error("EPERM");
      remove(target, options);
    });
    age(join(dir, stuck), 61);
    age(join(dir, stale), 61);
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(readdirSync(dir).sort()).toEqual([stuck, "credentials.json"].sort());
    vi.mocked(rmSync).mockImplementation(remove);
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "b" } });
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });
});
