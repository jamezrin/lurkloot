import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Platform } from "@lurkloot/shared/models";
import {
  CREDENTIALS_FILE,
  credentialHealth,
  withEnvironment,
  type LocalCredentialHealth,
  type PlatformCredentials,
} from "./accountRegistry";

export {
  credentialAvailabilityOf,
  hasKickAuth,
  hasTwitchAuth,
  type LocalCredentialHealth,
  type PlatformCredentials,
} from "./accountRegistry";

// Loads credentials from <authDir>/credentials.json, then layers SA_* env
// overrides on top so Docker secrets / CI win over the on-disk store. Every
// field is optional — a transport simply runs anonymously where a credential is
// missing. The `auth` commands and `serve` sign-in routes write the store.
export function loadCredentials(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PlatformCredentials {
  return withEnvironment(readStore(join(authDir, CREDENTIALS_FILE)), env);
}

// Reloads the store into an existing credentials object, in place. The
// transports read their credentials through that object at request time, so a
// login or logout written while `run` or `serve` is running reaches the next
// adapter built (see createCredentialRefreshingTransport). An unreadable store
// leaves the last good credentials alone rather than wiping them; the
// availability check reports that failure on its own.
export function refreshCredentials(
  target: PlatformCredentials,
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { store, lookupFailed } = readStoreDetailed(join(authDir, CREDENTIALS_FILE));
  if (lookupFailed) return;
  const fresh = withEnvironment(store, env);
  target.twitch = fresh.twitch;
  target.kick = fresh.kick;
}

// Merges new credentials into <authDir>/credentials.json, preserving any
// existing fields a partial login did not set (e.g. a Twitch-only login keeps
// the stored Kick token). The login flows write the store; loadCredentials reads
// it back (with SA_* overrides).
export function saveCredentials(authDir: string, creds: PlatformCredentials): void {
  mkdirSync(authDir, { recursive: true });
  const path = join(authDir, CREDENTIALS_FILE);
  const existing = readStore(path);
  const merged: PlatformCredentials = {
    twitch: pruneUndefined({ ...existing.twitch, ...creds.twitch }),
    kick: pruneUndefined({ ...existing.kick, ...creds.kick }),
  };
  writePrivateStore(path, merged);
}

// Removes a platform's stored credentials from <authDir>/credentials.json,
// leaving the other platform untouched. Returns true if something was removed.
// Only the on-disk store is affected — an SA_* env override still wins in
// loadCredentials, so a caller may want to warn that the platform is still
// authenticated from the environment.
export function forgetCredentials(authDir: string, platform: keyof PlatformCredentials): boolean {
  const path = join(authDir, CREDENTIALS_FILE);
  const existing = readStore(path);
  if (!existing[platform]) return false;
  delete existing[platform];
  writePrivateStore(path, existing);
  return true;
}

function writePrivateStore(path: string, credentials: PlatformCredentials): void {
  writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function pruneUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function readStore(path: string): PlatformCredentials {
  return readStoreDetailed(path).store;
}

// Reads the store while distinguishing "there is no store yet" (a normal state —
// env overrides may still supply credentials) from "the store exists but could
// not be read/parsed" (a transient lookup failure worth surfacing as such). The
// callers that only care about the resulting credentials use readStore above.
function readStoreDetailed(path: string): { store: PlatformCredentials; lookupFailed: boolean } {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    // A missing file is expected; anything else (permissions, I/O) is a failure.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { store: {}, lookupFailed: false };
    return { store: {}, lookupFailed: true };
  }
  try {
    const parsed = JSON.parse(raw) as PlatformCredentials;
    return { store: parsed && typeof parsed === "object" ? parsed : {}, lookupFailed: false };
  } catch {
    // The file is present but corrupt — the login flow can rewrite it, but for
    // now the credential lookup has failed rather than come back empty.
    return { store: {}, lookupFailed: true };
  }
}

// Each platform's credential state, as accountRegistry's credentialHealth
// describes it.
export function describeCredentialHealth(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<Platform, LocalCredentialHealth> {
  const { store, lookupFailed } = readStoreDetailed(join(authDir, CREDENTIALS_FILE));
  return {
    twitch: credentialHealth("twitch", store, lookupFailed, env),
    kick: credentialHealth("kick", store, lookupFailed, env),
  };
}
