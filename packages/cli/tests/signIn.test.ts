import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PlatformCredentials,
  readAccounts,
  removeAccount,
  signInAccount,
} from "../src/accountRegistry";
import {
  createIdentifyUser,
  type IdentifyUser,
  saveSignIn,
  SignInRefusedError,
  type SignInTarget,
  type SignInUser,
} from "../src/auth/signIn";
import { TWITCH_WEB_CLIENT_ID } from "../src/twitch";
import { deferred } from "./helpers/deferred";

const beforeLock = vi.hoisted(() => vi.fn<() => void>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync(from: string, to: string) {
      if (String(to).endsWith("credentials.json.lock")) beforeLock();
      fs.renameSync(from, to);
    },
  };
});

const impersonated = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn(), create: vi.fn() }));
vi.mock("../src/transport/impersonation", () => ({
  createImpersonatingClient: impersonated.create,
}));
// Mints at once and rotates the cookie, as the real one can while it mints.
vi.mock("../src/auth/twitchWebIntegrity", () => ({
  TwitchWebIntegrityManager: class {
    constructor(private readonly options: { onSessionCookie?: (value: string) => void }) {}
    current() {
      return undefined;
    }
    async ensure() {
      this.options.onSessionCookie?.("rotated");
      return true;
    }
  },
}));

const OWL: SignInUser = { userId: "1001", login: "nightowl" };
const FOX: SignInUser = { userId: "1002", login: "redfox" };
const ADD: SignInTarget = { kind: "add" };
const MATCH: SignInTarget = { kind: "match" };
const account = (id: string): SignInTarget => ({ kind: "account", id });

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lurkloot-sign-in-"));
  path = join(dir, "credentials.json");
  impersonated.create.mockResolvedValue(impersonated);
  impersonated.close.mockResolvedValue(undefined);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const text = () => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const has = (id: string, user?: SignInUser) =>
  signInAccount(dir, id, "twitch", { twitch: { authToken: `${id}-old` } }, user, {});
const tokens = (): Record<string, string> =>
  Object.fromEntries(
    JSON.parse(text()!).accounts.map(
      ({ id, credentials }: { id: string; credentials: { authToken: string } }) => [
        id,
        credentials.authToken,
      ],
    ),
  );
const save = (
  target: SignInTarget,
  answer: SignInUser | undefined | IdentifyUser,
  options: Partial<Parameters<typeof saveSignIn>[0]> = {},
) =>
  saveSignIn({
    authDir: dir,
    platform: "twitch",
    credentials: { twitch: { authToken: "new" } },
    target,
    identify: typeof answer === "function" ? answer : async () => answer,
    env: {},
    ...options,
  });

// The sign-in is refused and changes nothing.
async function refuses(saving: () => Promise<unknown>, refusal: object): Promise<void> {
  const before = text();
  const error = await saving().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SignInRefusedError);
  expect(error).toMatchObject(refusal);
  expect((error as Error).message).not.toMatch(/new|100[12]/);
  expect(text()).toBe(before);
}

describe("a sign-in for one account", () => {
  it("refreshes it for the same user", async () => {
    has("twitch", OWL);
    has("twitch-2", FOX);
    expect(await save(account("twitch-2"), { ...FOX, login: "bluefox" })).toEqual({
      accountId: "twitch-2",
      outcome: "refreshed",
      login: "bluefox",
    });
    expect(tokens()).toEqual({ twitch: "twitch-old", "twitch-2": "new" });
    expect(readAccounts(dir, {}).accounts[1]).toMatchObject({ userId: "1002", login: "bluefox" });
  });

  it("refuses another user, also one who has an account, and says who it was", async () => {
    has("twitch", OWL);
    has("twitch-2", FOX);
    await refuses(() => save(account("twitch"), FOX), { reason: "other_user", login: "redfox" });
  });

  it("refuses when nobody says who signed in", async () => {
    has("twitch", OWL);
    await refuses(() => save(account("twitch"), undefined), { reason: "unknown_user" });
  });

  it.each([
    ["anyone", OWL],
    ["no answer", undefined],
  ])("accepts %s while its user is not known", async (_name, user) => {
    has("twitch");
    expect(await save(account("twitch"), user)).toMatchObject({
      accountId: "twitch",
      outcome: "refreshed",
    });
    expect(tokens()).toEqual({ twitch: "new" });
  });

  it("refuses an id that is gone, without asking who signed in", async () => {
    has("twitch");
    has("twitch-2");
    removeAccount(dir, "twitch-2");
    const identify = vi.fn(async () => OWL);
    for (const id of ["twitch-2", "twitch-9", "kick"])
      await refuses(() => save(account(id), identify), { reason: "unknown_account" });
    expect(identify).not.toHaveBeenCalled();
  });

  it("refuses when the account is removed while the platform is asked", async () => {
    has("twitch", OWL);
    let after: string | undefined;
    const saving = save(account("twitch"), async () => {
      removeAccount(dir, "twitch");
      after = text();
      return OWL;
    });
    await expect(saving).rejects.toMatchObject({ reason: "unknown_account" });
    expect(text()).toBe(after);
  });
});

describe("adding an account", () => {
  it("numbers the accounts and never uses the id of a removed one", async () => {
    expect(await save(ADD, OWL)).toEqual({
      accountId: "twitch",
      outcome: "added",
      login: "nightowl",
    });
    expect(await save(ADD, FOX)).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    removeAccount(dir, "twitch-2");
    expect(await save(ADD, FOX)).toMatchObject({ accountId: "twitch-3", outcome: "added" });
  });

  it("refreshes the account of a user who is already there", async () => {
    has("twitch");
    has("twitch-2", FOX);
    const prepare = vi.fn(async () => {});
    expect(await save(ADD, FOX, { prepare })).toEqual({
      accountId: "twitch-2",
      outcome: "refreshed",
      login: "redfox",
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(tokens()).toEqual({ twitch: "twitch-old", "twitch-2": "new" });
  });

  it("adds without a name when nobody says who signed in", async () => {
    has("twitch");
    expect(await save(ADD, undefined)).toEqual({ accountId: "twitch-2", outcome: "added" });
    expect(readAccounts(dir, {}).accounts[1]).toMatchObject({ id: "twitch-2", userId: undefined });
  });

  it("leaves the id twitch to the variable that supplies it", async () => {
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    expect(await save(ADD, OWL, { env })).toMatchObject({ accountId: "twitch-2" });
    expect(await save(ADD, undefined, { env })).toMatchObject({ accountId: "twitch-3" });
    // The stored name of `twitch` is not the user the variable signs in.
    has("twitch", FOX);
    expect(await save(ADD, FOX, { env })).toMatchObject({ accountId: "twitch-4" });
  });

  it("gives two at once two ids, and neither touches what the other prepared", async () => {
    has("twitch", { userId: "9" });
    const calls: string[] = [];
    const record = {
      prepare: async (id: string) => void calls.push(`prepare ${id}`),
      discard: async (id: string) => void calls.push(`discard ${id}`),
    };
    const results = await Promise.all([save(ADD, OWL, record), save(ADD, FOX, record)]);
    expect(results.map(({ accountId }) => accountId).sort()).toEqual(["twitch-2", "twitch-3"]);
    expect(calls.sort()).toEqual(["prepare twitch-2", "prepare twitch-3"]);
  });

  it("adds a user who signs in twice at once only once", async () => {
    const discard = vi.fn(async () => {});
    const record = { prepare: async () => {}, discard };
    const results = await Promise.all([save(ADD, OWL, record), save(ADD, OWL, record)]);
    expect(results.map(({ outcome }) => outcome).sort()).toEqual(["added", "refreshed"]);
    expect(new Set(results.map(({ accountId }) => accountId)).size).toBe(1);
    expect(Object.keys(tokens())).toHaveLength(1);
    expect(discard).toHaveBeenCalledOnce();
  });

  it("prepares another id when another process takes the one it prepared", async () => {
    const calls: string[] = [];
    const result = await save(ADD, OWL, {
      prepare: async (id) => {
        calls.push(`prepare ${id}`);
        if (id === "twitch") has("twitch", FOX);
      },
      discard: async (id) => void calls.push(`discard ${id}`),
    });
    expect(calls).toEqual(["prepare twitch", "discard twitch", "prepare twitch-2"]);
    expect(result).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    expect(tokens()).toEqual({ twitch: "twitch-old", "twitch-2": "new" });
  });

  it("prepares another id when the one it prepared was added and removed meanwhile", async () => {
    const result = await save(ADD, OWL, {
      prepare: async (id) => {
        if (id !== "twitch") return;
        has("twitch", FOX);
        removeAccount(dir, "twitch");
      },
    });
    expect(result).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    expect(tokens()).toEqual({ "twitch-2": "new" });
  });

  it("saves nothing when it cannot be prepared", async () => {
    const discard = vi.fn(async () => {});
    const prepare = async () => {
      throw new Error("disk full");
    };
    await expect(save(ADD, OWL, { prepare, discard })).rejects.toThrow("disk full");
    expect(text()).toBeUndefined();
    expect(discard).not.toHaveBeenCalled();
    // The id is free again.
    expect(await save(ADD, OWL)).toMatchObject({ accountId: "twitch" });
  });

  it("undoes the preparation when the file cannot be written, and reports that failure", async () => {
    const discard = vi.fn(async () => {
      throw new Error("not this one");
    });
    const prepare = async () => writeFileSync(path, "{broken");
    await expect(save(ADD, OWL, { prepare, discard })).rejects.toThrow(`${path} is not valid JSON`);
    expect(discard).toHaveBeenCalledExactlyOnceWith("twitch");
    expect(text()).toBe("{broken");
  });
});

describe("a sign-in that names no account", () => {
  it("goes to the account of its user", async () => {
    has("twitch");
    has("twitch-2", OWL);
    expect(await save(MATCH, OWL)).toMatchObject({ accountId: "twitch-2", outcome: "refreshed" });
  });

  it("else goes to the only account with no known user", async () => {
    has("twitch", FOX);
    has("twitch-2");
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "k" } }, undefined, {});
    expect(await save(MATCH, OWL)).toMatchObject({ accountId: "twitch-2", outcome: "refreshed" });
    expect(readAccounts(dir, {}).accounts[1]).toMatchObject({ id: "twitch-2", userId: "1001" });
  });

  it("else adds one, also when two have no known user", async () => {
    has("twitch");
    has("twitch-2");
    expect(await save(MATCH, OWL)).toMatchObject({ accountId: "twitch-3", outcome: "added" });
    removeAccount(dir, "twitch");
    removeAccount(dir, "twitch-2");
    expect(await save(MATCH, FOX)).toMatchObject({ accountId: "twitch-4", outcome: "added" });
  });

  it("is kept without a user only when the platform has no account", async () => {
    signInAccount(dir, "kick", "kick", { kick: { sessionToken: "k" } }, undefined, {});
    expect(await save(MATCH, undefined)).toEqual({ accountId: "twitch", outcome: "added" });
    await refuses(() => save(MATCH, undefined), { reason: "unknown_user" });
  });

  it("goes to the account an SA_* variable supplies, whose user is not known", async () => {
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    expect(await save(MATCH, OWL, { env })).toMatchObject({
      accountId: "twitch",
      outcome: "refreshed",
    });
  });

  it("never replaces another user's stored sign-in under an SA_* variable", async () => {
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    has("twitch", FOX);
    expect(await save(MATCH, OWL, { env })).toMatchObject({ accountId: "twitch-2" });
    expect(tokens().twitch).toBe("twitch-old");
    await refuses(() => save(account("twitch"), OWL, { env }), { reason: "other_user" });
  });

  it("rechecks the user under the lock after a competing write passes preflight", async () => {
    has("twitch");
    beforeLock.mockImplementationOnce(() => has("twitch", FOX));
    expect(await save(MATCH, OWL)).toMatchObject({ accountId: "twitch-2" });
    expect(tokens()).toEqual({ twitch: "twitch-old", "twitch-2": "new" });
    expect(readAccounts(dir, {}).accounts[0]?.userId).toBe(FOX.userId);
  });

  it("is decided again when the accounts change before it is saved", async () => {
    has("twitch");
    const lock = join(dir, "credentials.json.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "someone.json"), "");
    const saving = save(MATCH, OWL);
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Another process finds that `twitch` is someone else's.
    rmSync(lock, { recursive: true });
    has("twitch", FOX);
    expect(await saving).toMatchObject({ accountId: "twitch-2", outcome: "added" });
    expect(tokens()).toEqual({ twitch: "twitch-old", "twitch-2": "new" });
  });
});

describe("asking who signed in", () => {
  it("is skipped when the sign-in already knows", async () => {
    const identify = vi.fn(async () => FOX);
    expect(await save(ADD, identify, { user: OWL })).toMatchObject({ login: "nightowl" });
    expect(identify).not.toHaveBeenCalled();
  });

  it("is skipped when the accounts file cannot be used", async () => {
    writeFileSync(path, "{broken");
    const identify = vi.fn(async () => OWL);
    await expect(save(ADD, identify)).rejects.toThrow(`${path} is not valid JSON`);
    expect(identify).not.toHaveBeenCalled();
  });

  it.each([ADD, MATCH, account("twitch")])(
    "saves nothing the platform refused (%o)",
    async (to) => {
      has("twitch");
      const refused = async () => {
        throw new SignInRefusedError("rejected", "Twitch refused the sign-in");
      };
      await refuses(() => save(to, refused), { reason: "rejected" });
    },
  );

  it("saves the cookie Twitch rotated meanwhile", async () => {
    const credentials: PlatformCredentials = {
      twitch: { authToken: "new", kasadaSessionCookie: "old" },
    };
    const identify: IdentifyUser = async (_platform, asked) => {
      asked.twitch!.kasadaSessionCookie = "rotated";
      return OWL;
    };
    await save(ADD, identify, { credentials });
    expect(JSON.parse(text()!).accounts[0].credentials.kasadaSessionCookie).toBe("rotated");
  });

  it("gives up after 15 seconds, which counts as no answer", async () => {
    vi.useFakeTimers();
    let asked: AbortSignal | undefined;
    const saving = save(ADD, (_platform, _credentials, signal) => {
      asked = signal;
      return new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(asked?.aborted).toBe(false);
    expect(text()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await saving).toEqual({ accountId: "twitch", outcome: "added" });
    expect(asked?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a cancelled sign-in", () => {
  const cancelled = new Error("cancelled");

  it("asks nobody when it was cancelled before", async () => {
    const identify = vi.fn(async () => OWL);
    await expect(save(ADD, identify, { signal: AbortSignal.abort(cancelled) })).rejects.toBe(
      cancelled,
    );
    expect(identify).not.toHaveBeenCalled();
    expect(text()).toBeUndefined();
  });

  it("stops waiting for the platform and saves nothing", async () => {
    const abort = new AbortController();
    const saving = save(ADD, () => new Promise(() => {}), { signal: abort.signal });
    abort.abort(cancelled);
    await expect(saving).rejects.toBe(cancelled);
    expect(text()).toBeUndefined();
  });

  it("finishes what it is preparing, undoes it and saves nothing", async () => {
    const abort = new AbortController();
    const prepared = deferred<void>();
    const prepare = vi.fn(() => prepared.promise);
    const discard = vi.fn(async () => {});
    const saving = save(ADD, OWL, { signal: abort.signal, prepare, discard });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    abort.abort(cancelled);
    expect(discard).not.toHaveBeenCalled();
    prepared.resolve();
    await expect(saving).rejects.toBe(cancelled);
    expect(discard).toHaveBeenCalledExactlyOnceWith("twitch");
    expect(text()).toBeUndefined();
  });
});

describe("createIdentifyUser", () => {
  const answers = (...bodies: unknown[]) => {
    const fetchMock = vi.fn(async () =>
      Response.json(bodies.length > 1 ? bodies.shift() : bodies[0]),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const twitch = { twitch: { authToken: "token", clientId: "client" } };
  const kick = { kick: { sessionToken: "session" } };
  const kickAnswers = (status: number, body: unknown) =>
    impersonated.request.mockResolvedValue({ status, headers: {}, body: JSON.stringify(body) });

  it("asks Twitch with the new credentials, and needs no impersonating library", async () => {
    const fetchMock = answers({ data: { currentUser: { id: "42", login: "nightowl" } } });
    const identify = createIdentifyUser("impersonate");
    expect(await identify("twitch", twitch)).toEqual({ userId: "42", login: "nightowl" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("authorization")).toBe("OAuth token");
    expect(impersonated.create).not.toHaveBeenCalled();
  });

  it("asks Kick through an impersonating library on any transport, and closes it", async () => {
    kickAnswers(200, { id: 7, username: "redfox" });
    for (const [transport, backend] of [
      ["http", "impit"],
      ["impersonate", "impit"],
      ["cycletls", "cycletls"],
    ] as const) {
      impersonated.create.mockClear();
      impersonated.close.mockClear();
      expect(await createIdentifyUser(transport)("kick", kick)).toEqual({
        userId: "7",
        login: "redfox",
      });
      expect(impersonated.create).toHaveBeenCalledExactlyOnceWith(backend);
      expect(impersonated.close).toHaveBeenCalledOnce();
    }
  });

  it("throws when the platform refuses the credentials", async () => {
    answers({ data: { currentUser: null } });
    await expect(createIdentifyUser("http")("twitch", twitch)).rejects.toMatchObject({
      name: "SignInRefusedError",
      reason: "rejected",
    });
    kickAnswers(401, { message: "Unauthenticated." });
    await expect(createIdentifyUser("http")("kick", kick)).rejects.toMatchObject({
      reason: "rejected",
    });
    expect(impersonated.close).toHaveBeenCalledOnce();
  });

  it("keeps a refusal even when disposal crosses the identification deadline", async () => {
    vi.useFakeTimers();
    kickAnswers(401, { message: "Unauthenticated." });
    const closing = deferred<void>();
    impersonated.close.mockReturnValueOnce(closing.promise);
    const saving = save(ADD, createIdentifyUser("cycletls"), {
      platform: "kick",
      credentials: kick,
    });
    const answer = saving.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(impersonated.close).toHaveBeenCalledOnce();
    closing.resolve();
    expect(await answer).toMatchObject({ reason: "rejected" });
    expect(text()).toBeUndefined();
  });

  it("has no user when the platform did not say", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await createIdentifyUser("http")("twitch", twitch)).toBeUndefined();
    // Healthy, but with no id that could be compared.
    answers({ data: { currentUser: { login: "nightowl" } } });
    expect(await createIdentifyUser("http")("twitch", twitch)).toBeUndefined();
    kickAnswers(200, {});
    expect(await createIdentifyUser("http")("kick", kick)).toBeUndefined();
  });

  it("names a library that does not load, and nothing is saved", async () => {
    impersonated.create.mockRejectedValue(new Error("impit did not load"));
    const identify = createIdentifyUser("http");
    const saving = save(ADD, identify, { platform: "kick", credentials: kick });
    await expect(saving).rejects.toThrow("impit did not load");
    expect(text()).toBeUndefined();
  });

  it("keeps its answer when the library fails to close", async () => {
    kickAnswers(200, { id: 7, username: "redfox" });
    impersonated.close.mockRejectedValue(new Error("already gone"));
    expect(await createIdentifyUser("http")("kick", kick)).toMatchObject({ userId: "7" });
  });

  it("closes the library when it is stopped, though the request never answers", async () => {
    impersonated.request.mockReturnValue(new Promise(() => {}));
    const abort = new AbortController();
    const asking = createIdentifyUser("cycletls")("kick", kick, abort.signal);
    await vi.waitFor(() => expect(impersonated.request).toHaveBeenCalled());
    abort.abort(new Error("cancelled"));
    await expect(asking).rejects.toThrow("cancelled");
    expect(impersonated.close).toHaveBeenCalledOnce();
  });

  it("puts a cookie rotated meanwhile in the credentials it was given", async () => {
    answers(
      { errors: [{ message: "failed integrity check" }] },
      { data: { currentUser: { id: "42", login: "nightowl" } } },
    );
    const credentials = {
      twitch: {
        authToken: "token",
        clientId: TWITCH_WEB_CLIENT_ID,
        deviceId: "device",
        kasadaSessionCookie: "old",
      },
    };
    expect(await createIdentifyUser("http")("twitch", credentials)).toMatchObject({ userId: "42" });
    expect(credentials.twitch.kasadaSessionCookie).toBe("rotated");
  });
});
