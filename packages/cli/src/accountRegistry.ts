import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CredentialAvailability } from "@lurkloot/core/controller";
import type { CredentialSource, LocalCredentialStatus } from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import { PLATFORMS, type Platform, type PlatformAuthReasonCode } from "@lurkloot/shared/models";

interface TwitchCredentials {
  authToken?: string;
  deviceId?: string;
  clientId?: string;
  kasadaSessionCookie?: string;
}

interface KickCredentials {
  sessionToken?: string;
}

export interface PlatformCredentials {
  twitch?: TwitchCredentials;
  kick?: KickCredentials;
}

export interface Account {
  id: string;
  platform: Platform;
  login?: string;
  userId?: string;
  signedInAt?: string;
  // False for an account that has no record in the file: one supplied by an
  // SA_* variable, or a placeholder.
  recorded: boolean;
  // Nothing signs the account in: no stored credential and no SA_* variable.
  signedOut?: true;
  // The signed-out stand-in of a platform with no account (see farmAccounts).
  placeholder?: true;
}

export interface AccountsReading {
  accounts: Account[];
  // The file exists but is unreadable, corrupt or from a newer version. A
  // missing file is an empty registry, not a failed lookup.
  lookupFailed: boolean;
  // Why the lookup failed. Names the file, and quotes nothing of it.
  failure?: string;
}

export interface CheckedIdentity {
  userId: string;
  login?: string;
  checkedAt: string;
}

// The fields of one account in the file. Only those of its platform are set.
type StoredCredentials = TwitchCredentials & KickCredentials;

interface AccountRecord extends Omit<Account, "recorded" | "signedOut" | "placeholder"> {
  // Absent while the account is signed out.
  credentials?: StoredCredentials;
}

interface Registry {
  // The highest number given out per platform; the bare id is number 1.
  issued: Record<Platform, number>;
  removed: Record<string, string>;
  accounts: AccountRecord[];
}

const CREDENTIALS_FILE = "credentials.json";
const VERSION = 2;
const TEMPORARY_FILE = /^\.credentials\.json\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
// A write takes far less, so an older temporary file was left by a crash.
const STALE_TEMPORARY_MS = 60_000;
// See takeLock.
const ABANDONED_LOCK_MS = 10_000;
// Longer than it takes for a lock to count as abandoned.
export const LOCK_WAIT_MS = 12_000;
const LOCK_RETRY_MS = 25;
const CREDENTIAL_FIELDS: Record<Platform, readonly (keyof StoredCredentials)[]> = {
  twitch: ["authToken", "deviceId", "clientId", "kasadaSessionCookie"],
  kick: ["sessionToken"],
};
const PRIMARY_ENV_KEY: Record<Platform, string> = {
  twitch: "SA_TWITCH_AUTH_TOKEN",
  kick: "SA_KICK_SESSION_TOKEN",
};

// The known accounts: those in the file, plus `twitch` or `kick` when only an
// SA_* variable supplies it.
export function readAccounts(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): AccountsReading {
  const { registry, ...lookup } = lookUp(authDir);
  return { accounts: knownAccounts(registry, env), ...lookup };
}

// The known accounts, plus a signed-out placeholder for a platform with none. It
// has the id a sign-in would get. A failed lookup adds no placeholder, because
// it does not say that the platform has no account. An account signed in by an
// SA_* variable comes without the stored user, who may be somebody else.
export function farmAccounts(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): AccountsReading {
  const { registry, ...lookup } = lookUp(authDir);
  const accounts = withoutSuppliedUsers(knownAccounts(registry, env), env);
  if (lookup.lookupFailed) return { accounts, ...lookup };
  for (const platform of PLATFORMS) {
    if (accounts.some((account) => account.platform === platform)) continue;
    accounts.push({
      id: nextId(registry, platform),
      platform,
      recorded: false,
      placeholder: true,
    });
  }
  return { accounts: accounts.sort(byPlatformAndNumber), ...lookup };
}

// The accounts, without the stored user of one an SA_* variable signs in: the
// variable may sign in somebody else.
export function withoutSuppliedUsers(
  accounts: readonly Account[],
  env: NodeJS.ProcessEnv = process.env,
): Account[] {
  return accounts.map((account) =>
    supplyingVariable(account.id, env) === undefined
      ? account
      : { ...account, login: undefined, userId: undefined },
  );
}

// The accounts that sign in the same user as an older one, each with the id of
// the one it repeats. Only the oldest farms. An account that is signed out, or
// whose user is not known, repeats none. Nobody repeats an account in `lost`,
// whose sign-in does not work. Takes the accounts in their order.
export function repeatedAccounts(
  accounts: readonly Account[],
  lost: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const repeated = new Map<string, string>();
  const farming: Account[] = [];
  for (const account of accounts) {
    const { id, platform, userId } = account;
    if (account.signedOut || userId === undefined) continue;
    const older = farming.find((other) => other.platform === platform && other.userId === userId);
    if (older) repeated.set(id, older.id);
    else if (!lost.has(id)) farming.push(account);
  }
  return repeated;
}

// Whether a check can be about the account's current sign-in.
export function isOfSignIn(
  { signedInAt }: Account,
  { checkedAt }: Pick<CheckedIdentity, "checkedAt">,
): boolean {
  return !signedInAt || !(Date.parse(checkedAt) < Date.parse(signedInAt));
}

// Why a command that was given this id stops.
export function unknownAccountMessage(id: string, accounts: ReadonlyArray<{ id: string }>): string {
  return accounts.length > 0
    ? `There is no account ${id}. The accounts are: ${accounts.map((account) => account.id).join(", ")}`
    : `There is no account ${id}: there are no accounts`;
}

// The log line for an account that is left out.
export function describeRepeated(id: string, older: string): string {
  return `The account ${id} is not farmed, because it is the same user as ${older}. Its sign-in and data are kept`;
}

// The SA_* variable that signs the account in, if one does.
export function supplyingVariable(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const name = PRIMARY_ENV_KEY[platformOf(id)];
  return accountEnvironment(id, env)[name] ? name : undefined;
}

// Throws when the file cannot be used, with a message that names it and says
// why. For commands that must stop instead of reporting a failed lookup.
export function assertAccountsReadable(authDir: string): void {
  readRegistry(authDir);
}

// The id for an account that is added now: one no account ever had, that is not
// in `taken`, and that no SA_* variable supplies. Throws when the file cannot be
// used, because any id would be a guess.
export function newAccountId(
  authDir: string,
  platform: Platform,
  env: NodeJS.ProcessEnv = process.env,
  taken: ReadonlySet<string> = new Set(),
): string {
  const registry = readRegistry(authDir);
  for (;;) {
    const id = nextId(registry, platform);
    if (!taken.has(id) && supplyingVariable(id, env) === undefined) return id;
    markIssued(registry, id);
  }
}

// Holds only the account's own platform. Every field is optional: a transport
// runs anonymously where a credential is missing.
export function loadAccountCredentials(
  authDir: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): PlatformCredentials {
  return loadSignIn(authDir, id, env).credentials;
}

// The credentials with the time of the stored sign-in, from one lookup, so the
// time is never that of another sign-in.
export function loadSignIn(
  authDir: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): { credentials: PlatformCredentials; signedInAt?: string } {
  const { registry } = lookUp(authDir);
  return {
    credentials: effectiveCredentials(registry, id, env),
    signedInAt: registry.accounts.find((account) => account.id === id)?.signedInAt,
  };
}

// Reloads an account into an existing credentials object, in place. The
// transports read their credentials through that object at request time, so a
// sign-in or sign-out made elsewhere reaches the next adapter built. A failed
// lookup leaves the last good credentials alone rather than wiping them; the
// availability check reports that failure on its own.
export function refreshAccountCredentials(
  target: PlatformCredentials,
  authDir: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { registry, lookupFailed } = lookUp(authDir);
  if (lookupFailed) return;
  Object.assign(target, effectiveCredentials(registry, id, env));
}

// The accounts are not what a sign-in was decided on any more.
export class AccountsChangedError extends Error {
  constructor(id: string) {
    super(`The accounts changed while signing in to ${id}`);
    this.name = "AccountsChangedError";
  }
}

// What has to hold for a sign-in to be stored.
export interface SignInExpectation {
  // Whether the account is one that is added now, or a known one.
  expect: "new" | "existing";
  // Asked with the known accounts as they are when the sign-in is stored.
  confirm?(known: readonly Account[]): boolean;
}

// Stores a new sign-in, creating the account if needed. Nothing of the earlier
// sign-in is kept: its cookies and name may belong to another user. Throws
// AccountsChangedError when `expected` does not hold, which is checked under the
// lock. Only auth/signIn.ts calls this, as it checks who signed in.
export function signInAccount(
  authDir: string,
  id: string,
  platform: Platform,
  credentials: PlatformCredentials,
  identity?: { userId?: string; login?: string },
  env: NodeJS.ProcessEnv = process.env,
  expected?: SignInExpectation,
): void {
  const parsed = parseId(id);
  if (parsed?.platform !== platform) throw new Error(`"${id}" is not a ${platform} account id`);
  update(authDir, (registry) => {
    if (expected) {
      const known = knownAccounts(registry, env);
      const found = known.some((account) => account.id === id) ? "existing" : "new";
      if (found !== expected.expect || expected.confirm?.(known) === false)
        throw new AccountsChangedError(id);
    }
    const existing = registry.accounts.find((account) => account.id === id);
    // A login can finish after its account was removed. Only an SA_* variable
    // brings a removed id back, and only a bare one.
    const suppliedByEnvironment = Boolean(accountEnvironment(id, env)[PRIMARY_ENV_KEY[platform]]);
    if (!existing && Object.hasOwn(registry.removed, id) && !suppliedByEnvironment) {
      // Added and removed again by another process since the id was chosen.
      if (expected) throw new AccountsChangedError(id);
      throw new Error(`The account ${id} was removed and its id cannot be used again`);
    }
    registry.accounts = registry.accounts.filter((account) => account !== existing);
    registry.accounts.push({
      id,
      platform,
      login: identity?.login,
      userId: identity?.userId,
      signedInAt: new Date().toISOString(),
      credentials: ownFields(platform, credentials[platform] ?? {}),
    });
    markIssued(registry, id);
    return true;
  });
}

// Stores Twitch's rotated Kasada cookie, unless the account signed in again
// since `signedInAt`: the cookie belongs to the earlier sign-in. A signed-out
// account takes none, so a late rotation cannot bring part of it back.
export function updateSessionCookie(
  authDir: string,
  id: string,
  value: string,
  signedInAt?: string,
): void {
  update(authDir, (registry) => {
    const account = registry.accounts.find((candidate) => candidate.id === id);
    if (account?.platform !== "twitch" || !account.credentials) return false;
    if (account.signedInAt !== signedInAt) return false;
    if (account.credentials.kasadaSessionCookie === value) return false;
    account.credentials.kasadaSessionCookie = value;
    return true;
  });
}

// Stores who a sign-in check found. A check older than the stored sign-in, or
// one of a sign-in the environment supplies, describes other credentials than
// those in the record and is ignored.
export function recordIdentity(
  authDir: string,
  id: string,
  identity: CheckedIdentity,
  env: NodeJS.ProcessEnv = process.env,
): void {
  update(authDir, (registry) => {
    const account = registry.accounts.find((candidate) => candidate.id === id);
    if (!account) return false;
    if (accountEnvironment(id, env)[PRIMARY_ENV_KEY[account.platform]] != null) return false;
    if (account.signedInAt && Date.parse(identity.checkedAt) < Date.parse(account.signedInAt))
      return false;
    // A check that could not tell the name keeps the known one, unless that
    // belongs to another user. A record with no user id got its name at sign-in.
    const sameUser = account.userId === undefined || account.userId === identity.userId;
    const login = identity.login ?? (sameUser ? account.login : undefined);
    if (account.userId === identity.userId && account.login === login) return false;
    account.userId = identity.userId;
    account.login = login;
    return true;
  });
}

// Forgets the stored sign-in and keeps the account. Returns whether there was
// one. An SA_* variable still signs the account in, so a caller may want to say
// so.
export function signOutAccount(authDir: string, id: string): boolean {
  return update(authDir, (registry) => {
    const account = registry.accounts.find((candidate) => candidate.id === id);
    if (!account?.credentials) return false;
    account.credentials = undefined;
    return true;
  });
}

// Drops the account's record. Returns whether there was one.
export function removeAccount(authDir: string, id: string): boolean {
  return update(authDir, (registry) => {
    const remaining = registry.accounts.filter((account) => account.id !== id);
    if (remaining.length === registry.accounts.length) return false;
    registry.accounts = remaining;
    registry.removed[id] = new Date().toISOString();
    return true;
  });
}

// The ISO time the id was last removed, or undefined if it never was. Throws when
// the file cannot be read: taken as "never removed", a failure that passes would
// open a removed user's data to whoever has the id now.
export function removedAt(authDir: string, id: string): string | undefined {
  const { removed } = readRegistry(authDir);
  return Object.hasOwn(removed, id) ? removed[id] : undefined;
}

export function accountCredentialHealth(
  authDir: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalCredentialHealth {
  const { registry, lookupFailed } = lookUp(authDir);
  const platform = platformOf(id);
  const stored = storedCredentials(registry, id, platform);
  return credentialHealth(platform, stored, lookupFailed, accountEnvironment(id, env));
}

export function hasTwitchAuth(creds: PlatformCredentials): boolean {
  return Boolean(creds.twitch?.authToken);
}

export function hasKickAuth(creds: PlatformCredentials): boolean {
  return Boolean(creds.kick?.sessionToken);
}

// A CLI-local, network-free reading of a platform's credential state, expressed
// in the shared safe auth-health vocabulary. It never inspects browser cookies
// and never carries a credential value — only whether one is present, where it
// came from, and the resulting safe status/reason code.
export interface LocalCredentialHealth {
  present: boolean;
  source: CredentialSource;
  status: LocalCredentialStatus;
  reasonCode?: Extract<PlatformAuthReasonCode, "credentials_missing" | "credential_lookup_failed">;
}

// Describes a credential state without touching the network or a browser
// session: absent credentials map to missing_credentials, an unreadable store
// maps to the transient credential_lookup_failed, and a present credential
// stays "checking" until a live probe (adapter.checkAuthHealth) confirms it.
function credentialHealth(
  platform: Platform,
  stored: PlatformCredentials,
  lookupFailed: boolean,
  env: NodeJS.ProcessEnv,
): LocalCredentialHealth {
  const { present, source } = credentialPresence(platform, stored, env);
  if (present) return { present: true, source, status: "checking" };
  if (lookupFailed)
    return {
      present: false,
      source,
      status: "unavailable",
      reasonCode: "credential_lookup_failed",
    };
  return {
    present: false,
    source,
    status: "missing_credentials",
    reasonCode: "credentials_missing",
  };
}

// Bridges the CLI-local credential reading to the engine's pre-probe gate: an
// unreadable store is transiently unavailable, an absent credential is missing,
// and a present credential is available (the live probe still validates it).
export function credentialAvailabilityOf(health: LocalCredentialHealth): CredentialAvailability {
  if (health.status === "unavailable") return { status: "unavailable" };
  if (!health.present) return { status: "missing" };
  return { status: "available" };
}

// Answers credentialAvailabilityOf for the accounts of a process that keeps
// running. While the file cannot be read it repeats what the last readable one
// said, because the transports keep the credentials they loaded from that one
// (refreshAccountCredentials) and an engine can go on with them.
export function createAvailabilityCheck(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): (id: string) => CredentialAvailability {
  const last = new Map<string, CredentialAvailability>();
  return (id) => {
    const availability = credentialAvailabilityOf(accountCredentialHealth(authDir, id, env));
    if (availability.status === "unavailable") return last.get(id) ?? availability;
    last.set(id, availability);
    return availability;
  };
}

// Layers the SA_* variables over stored credentials, so Docker secrets and CI
// win over the file.
function withEnvironment(stored: PlatformCredentials, env: NodeJS.ProcessEnv): PlatformCredentials {
  return {
    twitch: {
      authToken: env.SA_TWITCH_AUTH_TOKEN ?? stored.twitch?.authToken,
      deviceId: env.SA_TWITCH_DEVICE_ID ?? stored.twitch?.deviceId,
      clientId: env.SA_TWITCH_CLIENT_ID ?? stored.twitch?.clientId,
      // The server rotates this cookie. An environment override would shadow
      // the updated value on every restart.
      kasadaSessionCookie: stored.twitch?.kasadaSessionCookie,
    },
    kick: {
      sessionToken: env.SA_KICK_SESSION_TOKEN ?? stored.kick?.sessionToken,
    },
  };
}

// Mirrors withEnvironment's nullish merge so the reported source matches the
// credential a transport would actually use.
function credentialPresence(
  platform: Platform,
  stored: PlatformCredentials,
  env: NodeJS.ProcessEnv,
): { present: boolean; source: CredentialSource } {
  const envValue = env[PRIMARY_ENV_KEY[platform]];
  const storedValue = platform === "twitch" ? stored.twitch?.authToken : stored.kick?.sessionToken;
  if (!(envValue ?? storedValue)) return { present: false, source: "none" };
  return { present: true, source: envValue != null ? "environment" : "stored" };
}

// The SA_* variables belong to the accounts `twitch` and `kick` only.
function accountEnvironment(id: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return id === platformOf(id) ? env : {};
}

function storedCredentials(
  registry: Registry,
  id: string,
  platform: Platform,
): PlatformCredentials {
  return { [platform]: registry.accounts.find((account) => account.id === id)?.credentials };
}

function effectiveCredentials(
  registry: Registry,
  id: string,
  env: NodeJS.ProcessEnv,
): PlatformCredentials {
  const platform = platformOf(id);
  const stored = storedCredentials(registry, id, platform);
  return { [platform]: withEnvironment(stored, accountEnvironment(id, env))[platform] };
}

function knownAccounts(registry: Registry, env: NodeJS.ProcessEnv): Account[] {
  const accounts = registry.accounts.map(({ credentials, ...account }): Account => {
    const { id, platform } = account;
    const { present } = credentialPresence(
      platform,
      { [platform]: credentials },
      accountEnvironment(id, env),
    );
    return { ...account, recorded: true, ...(present ? {} : { signedOut: true }) };
  });
  for (const platform of PLATFORMS) {
    if (!env[PRIMARY_ENV_KEY[platform]]) continue;
    if (accounts.some((account) => account.id === platform)) continue;
    accounts.push({ id: platform, platform, recorded: false });
  }
  return accounts.sort(byPlatformAndNumber);
}

export function isAccountId(id: string): boolean {
  return parseId(id) !== undefined;
}

function parseId(id: unknown): { platform: Platform; number: number } | undefined {
  const match = typeof id === "string" ? /^(twitch|kick)(?:-([1-9]\d*))?$/.exec(id) : null;
  if (!match) return undefined;
  const number = match[2] === undefined ? 1 : Number(match[2]);
  // The first account is `twitch`, never `twitch-1`.
  if (match[2] === "1" || !Number.isSafeInteger(number)) return undefined;
  return { platform: match[1] as Platform, number };
}

export function platformOf(id: string): Platform {
  const parsed = parseId(id);
  if (!parsed) throw new Error(`"${id}" is not an account id`);
  return parsed.platform;
}

function nextId(registry: Registry, platform: Platform): string {
  const number = registry.issued[platform] + 1;
  return number === 1 ? platform : `${platform}-${number}`;
}

export function byPlatformAndNumber(a: { id: string }, b: { id: string }): number {
  const [left, right] = [parseId(a.id), parseId(b.id)];
  if (!left || !right) return 0;
  return (
    PLATFORMS.indexOf(left.platform) - PLATFORMS.indexOf(right.platform)
    || left.number - right.number
  );
}

function emptyRegistry(): Registry {
  return { issued: { twitch: 0, kick: 0 }, removed: {}, accounts: [] };
}

function lookUp(
  authDir: string,
): { registry: Registry } & Pick<AccountsReading, "lookupFailed" | "failure"> {
  try {
    return { registry: readRegistry(authDir), lookupFailed: false };
  } catch (error) {
    return { registry: emptyRegistry(), lookupFailed: true, failure: errorMessage(error) };
  }
}

// Throws unless the whole file was understood, because the caller writes back
// what it read: a guess here would lose every account. No error carries any of
// the file's text, which a JSON parse error would quote.
function readRegistry(authDir: string): Registry {
  const path = join(authDir, CREDENTIALS_FILE);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return emptyRegistry();
    throw new Error(`Could not read ${path}${code ? ` (${code})` : ""}`);
  }
  // Nothing in it to protect. The previous version wrote the file in place, so a
  // crash could leave it blank.
  if (raw.trim() === "") return emptyRegistry();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (isObject(value) && typeof value.version === "number" && value.version > VERSION)
    throw new Error(`${path} was written by a newer version of Lurkloot`);
  const registry = parseRegistry(value);
  if (!registry) throw new Error(`${path} is not a valid credentials file`);
  return registry;
}

function parseRegistry(value: unknown): Registry | undefined {
  if (!isObject(value)) return undefined;
  if (value.version === undefined) return parseOldFile(value);
  if (value.version !== VERSION || !Array.isArray(value.accounts)) return undefined;
  const registry = emptyRegistry();
  const { issued = {}, removed = {} } = value;
  if (!isObject(issued) || !isObject(removed)) return undefined;
  for (const platform of PLATFORMS) {
    const number = issued[platform] ?? 0;
    if (!Number.isSafeInteger(number) || (number as number) < 0) return undefined;
    registry.issued[platform] = number as number;
  }
  for (const [id, time] of Object.entries(removed)) {
    if (typeof time !== "string" || !markIssued(registry, id)) return undefined;
    registry.removed[id] = time;
  }
  for (const entry of value.accounts) {
    const account = parseAccount(entry);
    if (!account || registry.accounts.some(({ id }) => id === account.id)) return undefined;
    markIssued(registry, account.id);
    registry.accounts.push(account);
  }
  return registry;
}

// The previous version's file: one optional entry per platform. An entry with
// no credential in it is what a sign-in on the other platform left behind. Any
// other key means another form, such as version 2 without its version line, and
// reading that as empty would erase its accounts at the next write.
function parseOldFile(value: Record<string, unknown>): Registry | undefined {
  if (Object.keys(value).some((key) => !(PLATFORMS as readonly string[]).includes(key)))
    return undefined;
  const registry = emptyRegistry();
  for (const platform of PLATFORMS) {
    const credentials = parseCredentials(platform, value[platform] ?? {});
    if (!credentials) return undefined;
    if (!Object.values(credentials).some(Boolean)) continue;
    markIssued(registry, platform);
    registry.accounts.push({ id: platform, platform, credentials });
  }
  return registry;
}

function parseAccount(value: unknown): AccountRecord | undefined {
  if (!isObject(value)) return undefined;
  const { id, platform, login, userId, signedInAt } = value;
  const parsed = parseId(id);
  if (!parsed || parsed.platform !== platform) return undefined;
  if (![login, userId, signedInAt].every(isOptionalString)) return undefined;
  const credentials =
    value.credentials === undefined
      ? undefined
      : parseCredentials(parsed.platform, value.credentials);
  if (value.credentials !== undefined && !credentials) return undefined;
  return { id, platform, login, userId, signedInAt, credentials } as AccountRecord;
}

function parseCredentials(platform: Platform, value: unknown): StoredCredentials | undefined {
  if (!isObject(value)) return undefined;
  const fields = ownFields(platform, value);
  return Object.values(fields).every(isOptionalString) ? fields : undefined;
}

// The platform's credential fields that have a value.
function ownFields(platform: Platform, value: object): StoredCredentials {
  const entries = Object.entries(value).filter(
    ([field, content]) =>
      (CREDENTIAL_FIELDS[platform] as readonly string[]).includes(field) && content != null,
  );
  return Object.fromEntries(entries);
}

// Keeps `issued` at or above every id the file mentions, so a file edited by
// hand cannot make an id be given out twice.
function markIssued(registry: Registry, id: string): boolean {
  const parsed = parseId(id);
  if (!parsed) return false;
  const { platform, number } = parsed;
  registry.issued[platform] = Math.max(registry.issued[platform], number);
  return true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

// Another process is writing the registry, or stopped in the middle of it.
export class RegistryLockedError extends Error {
  constructor(lock: string) {
    super(
      `Another Lurkloot process is changing the accounts: ${lock} is in the way. Try again, and delete it if no other Lurkloot is running`,
    );
    this.name = "RegistryLockedError";
  }
}

// Runs a change of the registry, and again while another process is writing it,
// for LOCK_WAIT_MS at most. It waits between the tries instead of blocking, as
// engines may run in this process. A change that can be skipped, because it is
// made again later, needs none of this.
export async function retryWhileLocked<T>(change: () => T): Promise<T> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return change();
    } catch (error) {
      if (!(error instanceof RegistryLockedError) || performance.now() >= deadline) throw error;
    }
    await delay(LOCK_RETRY_MS);
  }
}

// The only way the file is written. `change` says whether it changed the
// registry, and so does this. The lock covers the reading too, or a process
// could write back what another one has changed since. A change that turns out
// to be none takes no lock, so it also works in a folder that is read-only.
function update(authDir: string, change: (registry: Registry) => boolean): boolean {
  if (!change(readRegistry(authDir))) return false;
  mkdirSync(authDir, { recursive: true });
  removeStaleTemporaries(authDir);
  const lock = takeLock(authDir);
  try {
    const registry = readRegistry(authDir);
    if (!change(registry)) return false;
    lock.replaceFile(serialize(registry, join(authDir, CREDENTIALS_FILE)));
    return true;
  } finally {
    lock.release();
  }
}

// Refuses a registry that could not be read back, such as one with a number
// where a platform usually answers text. It would make every account unusable.
function serialize({ issued, removed, accounts }: Registry, path: string): string {
  const value = { version: VERSION, issued, removed, accounts: accounts.sort(byPlatformAndNumber) };
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!parseRegistry(JSON.parse(text)))
    throw new Error(`Did not write ${path}, because the result would not be a valid file`);
  return text;
}

interface RegistryLock {
  // Replaces the file in one step, so a crash or a concurrent reader never sees
  // half of it. Throws RegistryLockedError if this is no longer the holder.
  replaceFile(text: string): void;
  release(): void;
}

// Throws RegistryLockedError when another process has the lock.
//
// The lock is the folder credentials.json.lock with one file in it, named for
// its holder. It is made under another name and renamed into place, which fails
// while the folder has a file in it, so only one process can have it. The
// holder writes the new registry into its file and renames that onto
// credentials.json: what replaces the registry is what holds the lock.
//
// A crash can leave it behind. A process id would not tell, since a container
// and its host do not share them. A change takes milliseconds, so a holder's
// file not touched for ABANDONED_LOCK_MS is taken as left by a crash, and
// whoever wants the lock deletes it. That is safe even if its process was only
// stopped for that long: without its file it can replace nothing, and it has to
// take the lock and read the registry again. The names are never used twice, so
// deleting an abandoned file cannot hit the lock someone else took meanwhile.
// Both times compared come from the file system, so clocks of different
// machines do not matter. A file from the future means that the clock was set
// back, and counts as abandoned too.
function takeLock(authDir: string): RegistryLock {
  const lock = join(authDir, `${CREDENTIALS_FILE}.lock`);
  const name = `${randomUUID()}.json`;
  const file = join(lock, name);
  const prepared = join(authDir, `.${CREDENTIALS_FILE}.${randomUUID()}.tmp`);
  mkdirSync(prepared, { mode: 0o700 });
  try {
    closeSync(openSync(join(prepared, name), "wx", 0o600));
    removeAbandonedLock(lock, statSync(join(prepared, name)).mtimeMs);
    try {
      renameSync(prepared, lock);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code && LOCK_TAKEN_CODES.has(code)) throw new RegistryLockedError(lock);
      throw error;
    }
  } catch (error) {
    rmSync(prepared, { recursive: true, force: true });
    throw error;
  }
  return {
    replaceFile(text) {
      try {
        const opened = openSync(file, "r+");
        try {
          writeFileSync(opened, text);
          // Or a power cut could leave an empty file in place of every sign-in.
          fsyncSync(opened);
        } finally {
          closeSync(opened);
        }
        renameSync(file, join(authDir, CREDENTIALS_FILE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RegistryLockedError(lock);
        throw error;
      }
    },
    release() {
      // What is left here is taken as abandoned later.
      try {
        rmSync(file, { force: true });
        rmdirSync(lock);
      } catch {
        // Usually the next holder's, whose file keeps the folder.
      }
    },
  };
}

// How the systems say that the folder is there and not empty. The last three
// are Windows', where a missing permission would have shown before.
const LOCK_TAKEN_CODES = new Set(["ENOTEMPTY", "EEXIST", "ENOTDIR", "EPERM", "EACCES", "EBUSY"]);

function removeAbandonedLock(lock: string, now: number): void {
  try {
    for (const name of readdirSync(lock)) {
      const file = join(lock, name);
      if (Math.abs(now - statSync(file).mtimeMs) > ABANDONED_LOCK_MS) rmSync(file, { force: true });
    }
    // Fails while there is a holder's file in it.
    rmdirSync(lock);
  } catch {
    // There is none, or it is someone's.
  }
}

// Temporary files may hold credentials, so one left by a crash must not stay.
// One that cannot be removed is left for the next write.
function removeStaleTemporaries(authDir: string): void {
  let names: string[];
  try {
    names = readdirSync(authDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!TEMPORARY_FILE.test(name)) continue;
    const path = join(authDir, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > STALE_TEMPORARY_MS)
        rmSync(path, { recursive: true, force: true });
    } catch {
      // Another process may have removed it first.
    }
  }
}
