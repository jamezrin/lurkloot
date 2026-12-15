import { withAbortSignal } from "@lurkloot/core/abort";
import type { Platform } from "@lurkloot/shared/models";
import {
  type Account,
  AccountsChangedError,
  newAccountId,
  type PlatformCredentials,
  readAccounts,
  retryWhileLocked,
  signInAccount,
  withoutSuppliedUsers,
} from "../accountRegistry";
import type { Transport } from "../config";
import { createTransport, signInBackendOf } from "../transport";

// Every way to sign in ends here: it finds out who signed in, decides which
// account that is, and stores it. A refused or cancelled sign-in stores nothing.

const PLATFORM_LABEL: Record<Platform, string> = { twitch: "Twitch", kick: "Kick" };
// Longer counts as no answer.
const IDENTIFY_TIMEOUT_MS = 15_000;

export interface SignInUser {
  userId: string;
  login?: string;
}

// Undefined when the platform did not answer. Throws SignInRefusedError
// "rejected" when it refused the credentials. `credentials` gets a Kasada cookie
// rotated meanwhile. Always disposes its transport. A transport whose library
// does not load is a fault of this machine, so that error is thrown as it is.
export type IdentifyUser = (
  platform: Platform,
  credentials: PlatformCredentials,
  signal?: AbortSignal,
  answered?: () => void,
) => Promise<SignInUser | undefined>;

export type SignInTarget =
  // Only that account's user.
  | { kind: "account"; id: string }
  // The app's Add account.
  | { kind: "add" }
  // A command that names no account.
  | { kind: "match" };

export type SignInRefusal = "rejected" | "other_user" | "unknown_user" | "unknown_account";

// Nothing was saved. The message may name the user, but never their platform id.
export class SignInRefusedError extends Error {
  constructor(
    readonly reason: SignInRefusal,
    message: string,
    // Who signed in, for "other_user".
    readonly login?: string,
  ) {
    super(message);
    this.name = "SignInRefusedError";
  }
}

export interface SignInResult {
  accountId: string;
  outcome: "added" | "refreshed";
  login?: string;
}

// What a command says about it.
export function describeSignIn({ accountId, outcome, login }: SignInResult): string {
  const said =
    outcome === "added"
      ? `Added the account ${accountId}`
      : `Refreshed the sign-in of ${accountId}`;
  return login ? `${said} (${login})` : said;
}

interface SignInOptions {
  authDir: string;
  platform: Platform;
  credentials: PlatformCredentials;
  target: SignInTarget;
  // Who signed in, when the sign-in itself said so. `identify` is not asked then.
  user?: SignInUser;
  identify: IdentifyUser;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  // Runs before an added account is saved, with the id it will get. Rejecting
  // stops the sign-in.
  prepare?: (id: string) => Promise<void>;
  // Undoes `prepare` when that id was not used after all.
  discard?: (id: string) => Promise<void>;
}

// How to ask each platform who signed in. Twitch takes plain requests, so it
// needs no native library that may be missing. Kick blocks them, so even under
// the http transport it is asked as its own TV-link sign-in is sent.
const SIGN_IN_TRANSPORT: Record<Platform, (transport: Transport) => Transport> = {
  twitch: () => "http",
  kick: signInBackendOf,
};

// Asks through the health check the engines use, on a transport of its own.
export function createIdentifyUser(transport: Transport): IdentifyUser {
  return async (platform, credentials, signal, answered) => {
    const handle = await createTransport(
      SIGN_IN_TRANSPORT[platform](transport),
      credentials,
      { twitch: platform === "twitch", kick: platform === "kick" },
      {
        saveSessionCookie: (value) => {
          if (credentials.twitch) credentials.twitch.kasadaSessionCookie = value;
        },
      },
    );
    try {
      signal?.throwIfAborted();
      // A request on cycletls ignores the signal.
      const health = await withAbortSignal(
        handle.adapters[platform].checkAuthHealth(signal),
        signal,
      );
      if (health.status === "invalid_credentials")
        throw new SignInRefusedError(
          "rejected",
          `${PLATFORM_LABEL[platform]} rejected the sign-in, so it was not saved`,
        );
      if (health.status !== "healthy" || !health.accountId) return undefined;
      return { userId: health.accountId, ...(health.login ? { login: health.login } : {}) };
    } finally {
      // Disposal may wait for a child process. The health check has already settled.
      answered?.();
      await handle.dispose().catch(() => undefined);
    }
  };
}

// Ids being added by this process. Two sign-ins at once would otherwise prepare
// the same one, and the later would undo what the earlier prepared.
const beingAdded = new Set<string>();

export async function saveSignIn(options: SignInOptions): Promise<SignInResult> {
  const { authDir, platform, credentials, target, signal } = options;
  const env = options.env ?? process.env;
  signal?.throwIfAborted();
  // Nobody needs to be asked when it could not be stored.
  const before = readKnown(authDir, env);
  if (target.kind === "account") findAccount(before, platform, target.id);

  const user = options.user ?? (await askWhoSignedIn(options));
  // An SA_* variable may sign in somebody else than the stored user, so adding
  // that user gives them an account of their own. Anything else may replace the
  // stored sign-in, so it goes by whose that is.
  const choose = (known: readonly Account[]) =>
    chooseAccount(
      target.kind === "add" ? withoutSuppliedUsers(known, env) : known,
      platform,
      target,
      user,
    );
  for (;;) {
    // Read again, also under the lock: another process may have changed the
    // accounts since.
    const existing = choose(readKnown(authDir, env));
    const store = (id: string) =>
      retryWhileLocked(() => {
        signal?.throwIfAborted();
        signInAccount(authDir, id, platform, credentials, user, env, {
          expect: existing ? "existing" : "new",
          confirm: (known) => choose(known)?.id === existing?.id,
        });
        return id;
      });
    try {
      const accountId = existing ? await store(existing.id) : await addAccount(options, env, store);
      return {
        accountId,
        outcome: existing ? "refreshed" : "added",
        ...(user?.login ? { login: user.login } : {}),
      };
    } catch (error) {
      if (!(error instanceof AccountsChangedError)) throw error;
    }
  }
}

// Stores the sign-in under a new id, and returns it.
async function addAccount(
  { authDir, platform, signal, prepare, discard }: SignInOptions,
  env: NodeJS.ProcessEnv,
  store: (id: string) => Promise<string>,
): Promise<string> {
  const id = newAccountId(authDir, platform, env, beingAdded);
  beingAdded.add(id);
  try {
    // Never left half done, so a cancel waits for it.
    await prepare?.(id);
    try {
      signal?.throwIfAborted();
      return await store(id);
    } catch (error) {
      // Why it was not stored matters more than a failure to undo.
      await discard?.(id).catch(() => undefined);
      throw error;
    }
  } finally {
    beingAdded.delete(id);
  }
}

// Throws when the file cannot be used. Its accounts would be missing, and the
// sign-in would go to the wrong one.
function readKnown(authDir: string, env: NodeJS.ProcessEnv): Account[] {
  const { accounts, failure } = readAccounts(authDir, env);
  if (failure !== undefined) throw new Error(failure);
  return accounts;
}

async function askWhoSignedIn({
  platform,
  credentials,
  identify,
  signal,
}: SignInOptions): Promise<SignInUser | undefined> {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), IDENTIFY_TIMEOUT_MS);
  const either = signal ? AbortSignal.any([signal, giveUp.signal]) : giveUp.signal;
  try {
    return await withAbortSignal(
      identify(platform, credentials, either, () => clearTimeout(timer)),
      either,
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (giveUp.signal.aborted) return undefined;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// The account the sign-in is for, or undefined for a new one. Throws
// SignInRefusedError when it must not be saved.
function chooseAccount(
  accounts: readonly Account[],
  platform: Platform,
  target: SignInTarget,
  user: SignInUser | undefined,
): Account | undefined {
  if (target.kind === "account") {
    const account = findAccount(accounts, platform, target.id);
    if (account.userId === undefined) return account;
    if (!user) throw unknownUser(platform);
    if (account.userId !== user.userId)
      throw new SignInRefusedError(
        "other_user",
        `${user.login ?? "Someone else"} signed in, who is not the user of ${account.id}. The sign-in was not saved`,
        user.login,
      );
    return account;
  }
  const own = accounts.filter((account) => account.platform === platform);
  if (user) {
    const known = own.find((account) => account.userId === user.userId);
    if (known || target.kind === "add") return known;
    const unknown = own.filter((account) => account.userId === undefined);
    return unknown.length === 1 ? unknown[0] : undefined;
  }
  // It could go to the wrong account.
  if (target.kind === "match" && own.length > 0) throw unknownUser(platform);
  return undefined;
}

function findAccount(accounts: readonly Account[], platform: Platform, id: string): Account {
  const account = accounts.find(
    (candidate) => candidate.id === id && candidate.platform === platform,
  );
  if (!account)
    throw new SignInRefusedError(
      "unknown_account",
      `There is no ${PLATFORM_LABEL[platform]} account ${id}. The sign-in was not saved`,
    );
  return account;
}

function unknownUser(platform: Platform): SignInRefusedError {
  return new SignInRefusedError(
    "unknown_user",
    `${PLATFORM_LABEL[platform]} did not say who signed in, so the sign-in was not saved. Try again in a moment`,
  );
}
