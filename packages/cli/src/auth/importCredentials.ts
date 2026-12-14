import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasKickAuth, hasTwitchAuth, type PlatformCredentials } from "../accountRegistry";
import { TWITCH_WEB_CLIENT_ID } from "../twitch";
import { type IdentifyUser, saveSignIn } from "./signIn";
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
  } catch (error) {
    throw new Error(`Credential blob is not valid JSON: ${errorMessage(error)}`);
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

export async function importCredentials(
  authDir: string,
  source: string,
  identify: IdentifyUser,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ credentials: PlatformCredentials; ignoredTwitch: boolean }> {
  const creds = readCredentialBlob(source);
  const twitch = importableTwitch(creds.twitch);
  const ignoredTwitch = creds.twitch !== undefined && twitch === undefined;
  if (ignoredTwitch && !creds.kick?.sessionToken) {
    throw new Error(
      "This Twitch export lacks a device ID or Kasada session cookie; export again from the updated extension and allow access to k.twitchcdn.net when asked, or run auth twitch browser-login",
    );
  }
  const credentials = { ...creds, twitch };
  const signedIn = { twitch: hasTwitchAuth(credentials), kick: hasKickAuth(credentials) };
  for (const platform of PLATFORMS) {
    if (!signedIn[platform]) continue;
    await saveSignIn({
      authDir,
      platform,
      credentials: { [platform]: credentials[platform] },
      target: { kind: "match" },
      identify,
      env,
    });
  }
  return { credentials, ignoredTwitch };
}
