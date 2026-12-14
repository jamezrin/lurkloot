import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  hasKickAuth,
  hasTwitchAuth,
  type PlatformCredentials,
  platformOf,
} from "../accountRegistry";
import { PLATFORM_LABELS } from "../settingsDocument";
import { TWITCH_WEB_CLIENT_ID } from "../twitch";
import { type IdentifyUser, saveSignIn, type SignInResult } from "./signIn";
import { errorMessage } from "@lurkloot/shared/errors";
import { PLATFORMS, type Platform } from "@lurkloot/shared/models";

interface CredentialBlob {
  // The canonical extension export: { version, credentials: { twitch, kick } }.
  version?: number;
  credentials?: PlatformCredentials;
}

// Twitch's web sign-in lacks what the CLI needs to use it.
export class TwitchExportIncompleteError extends Error {}

// Parses an extension-exported credential blob from a file (or stdin when the
// source is "-").
export function readCredentialBlob(source: string): PlatformCredentials {
  const text =
    source === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(process.cwd(), source), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Node's own error quotes the text, which has credentials in it.
    throw new Error("Credential blob is not valid JSON");
  }
  return parseCredentialBlob(parsed);
}

// Accepts only the canonical { version, credentials } shape. Its errors quote
// nothing of the blob.
export function parseCredentialBlob(parsed: unknown): PlatformCredentials {
  const creds = (parsed as CredentialBlob | null)?.credentials;
  if (!creds || typeof creds !== "object") {
    throw new Error(
      'Credential blob is missing a "credentials" object (expected an extension export)',
    );
  }
  if (!creds.twitch?.authToken && !creds.kick?.sessionToken) {
    throw new Error("Credential blob has no Twitch auth token or Kick session token");
  }
  // The registry accepts only text, so anything else would make the whole file
  // unreadable.
  const values = [...Object.values(creds.twitch ?? {}), ...Object.values(creds.kick ?? {})];
  if (values.some((value) => value != null && typeof value !== "string")) {
    throw new Error("Credential blob has a credential that is not text");
  }
  return {
    twitch: creds.twitch ? { ...creds.twitch } : undefined,
    kick: creds.kick ? { ...creds.kick } : undefined,
  };
}

// Extension exports use Twitch's web identity. They are importable once the
// Kasada session cookie is present, because the CLI can now mint integrity.
// Returns the Twitch part as it is stored, or undefined when it cannot be used.
function importableTwitch(twitch: PlatformCredentials["twitch"]): PlatformCredentials["twitch"] {
  if (!twitch?.authToken || twitch.clientId) return twitch;
  if (!twitch.deviceId || !twitch.kasadaSessionCookie) return undefined;
  return { ...twitch, clientId: TWITCH_WEB_CLIENT_ID };
}

// One platform's sign-in out of a parsed blob, or undefined when it has none.
// Throws TwitchExportIncompleteError for a Twitch part that cannot be used.
export function platformImport(
  creds: PlatformCredentials,
  platform: Platform,
): PlatformCredentials | undefined {
  if (platform === "kick") return hasKickAuth(creds) ? { kick: creds.kick } : undefined;
  if (!hasTwitchAuth(creds)) return undefined;
  const twitch = importableTwitch(creds.twitch);
  if (!twitch)
    throw new TwitchExportIncompleteError(
      "This Twitch export lacks a device ID or Kasada session cookie",
    );
  return { twitch };
}

// How one platform's part of a file went.
export type ImportOutcome =
  | { platform: Platform; signIn: SignInResult }
  // Why it was not saved.
  | { platform: Platform; failure: string };

// Signs in to each platform the file has, or to the named account's only. Each
// goes its own way: one that fails does not stop the other, and may come after
// one that was saved. Throws when there is nothing to sign in with.
export async function importCredentials({
  authDir,
  source,
  identify,
  accountId,
  env = process.env,
}: {
  authDir: string;
  source: string;
  identify: IdentifyUser;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ outcomes: ImportOutcome[]; ignoredTwitch: boolean }> {
  const creds = readCredentialBlob(source);
  const platforms = accountId === undefined ? PLATFORMS : [platformOf(accountId)];
  const parts: Array<[Platform, PlatformCredentials]> = [];
  let ignoredTwitch = false;
  for (const platform of platforms) {
    try {
      const part = platformImport(creds, platform);
      if (part) parts.push([platform, part]);
    } catch (error) {
      if (!(error instanceof TwitchExportIncompleteError)) throw error;
      ignoredTwitch = true;
    }
  }
  if (parts.length === 0) {
    throw new Error(
      ignoredTwitch
        ? "This Twitch export lacks a device ID or Kasada session cookie; export again from the updated extension and allow access to k.twitchcdn.net when asked, or run auth twitch browser-login"
        : `The file has no ${platforms.map((platform) => PLATFORM_LABELS[platform]).join(" or ")} sign-in`,
    );
  }
  const outcomes: ImportOutcome[] = [];
  for (const [platform, credentials] of parts) {
    try {
      const signIn = await saveSignIn({
        authDir,
        platform,
        credentials,
        target: accountId === undefined ? { kind: "match" } : { kind: "account", id: accountId },
        identify,
        env,
      });
      outcomes.push({ platform, signIn });
    } catch (error) {
      outcomes.push({ platform, failure: errorMessage(error) });
    }
  }
  return { outcomes, ignoredTwitch };
}
