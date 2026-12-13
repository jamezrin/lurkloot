import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  accountIdFor,
  hasKickAuth,
  hasTwitchAuth,
  retryWhileLocked,
  signInAccount,
  type PlatformCredentials,
} from "../accountRegistry";
import { TWITCH_WEB_CLIENT_ID } from "../twitch";
import { errorMessage } from "@lurkloot/shared/errors";
import { PLATFORMS } from "@lurkloot/shared/models";

interface CredentialBlob {
  // The canonical extension export: { version, credentials: { twitch, kick } }.
  version?: number;
  credentials?: PlatformCredentials;
}

// Parses an extension-exported credential blob from a file (or stdin when the
// source is "-"). Accepts only the canonical { version, credentials } shape.
export function readCredentialBlob(source: string): PlatformCredentials {
  const text =
    source === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(process.cwd(), source), "utf8");
  let parsed: CredentialBlob;
  try {
    parsed = JSON.parse(text) as CredentialBlob;
  } catch (error) {
    throw new Error(`Credential blob is not valid JSON: ${errorMessage(error)}`);
  }
  const creds = parsed.credentials;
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

export async function importCredentials(
  authDir: string,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ credentials: PlatformCredentials; ignoredTwitch: boolean }> {
  const creds = readCredentialBlob(source);
  // Extension exports use Twitch's web identity. They are importable once the
  // Kasada session cookie is present, because the CLI can now mint integrity.
  const browserTwitch = Boolean(creds.twitch?.authToken && !creds.twitch.clientId);
  const importableWeb = Boolean(
    browserTwitch && creds.twitch?.deviceId && creds.twitch?.kasadaSessionCookie,
  );
  const ignoredTwitch = browserTwitch && !importableWeb;
  if (ignoredTwitch && !creds.kick?.sessionToken) {
    throw new Error(
      "This Twitch export lacks a device ID or Kasada session cookie; export again from the updated extension and allow access to k.twitchcdn.net when asked, or run auth twitch browser-login",
    );
  }
  const credentials = {
    ...creds,
    twitch: ignoredTwitch
      ? undefined
      : importableWeb
        ? { ...creds.twitch, clientId: TWITCH_WEB_CLIENT_ID }
        : creds.twitch,
  };
  const signedIn = { twitch: hasTwitchAuth(credentials), kick: hasKickAuth(credentials) };
  for (const platform of PLATFORMS) {
    if (!signedIn[platform]) continue;
    await retryWhileLocked(() => {
      const id = accountIdFor(authDir, platform, env);
      signInAccount(authDir, id, platform, credentials, undefined, env);
    });
  }
  return { credentials, ignoredTwitch };
}
