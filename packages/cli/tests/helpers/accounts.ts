import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import {
  loadAccountCredentials,
  newAccountId,
  type PlatformCredentials,
  readAccounts,
  signInAccount,
} from "../../src/accountRegistry";

function firstAccountId(authDir: string, platform: Platform, env: NodeJS.ProcessEnv): string {
  const first = readAccounts(authDir, env).accounts.find(
    (account) => account.platform === platform,
  );
  return first?.id ?? newAccountId(authDir, platform, env);
}

// Signs in to the first account of each platform the credentials have, without
// saying who it is.
export function signIn(authDir: string, credentials: PlatformCredentials): void {
  for (const platform of PLATFORMS) {
    if (!credentials[platform]) continue;
    signInAccount(authDir, firstAccountId(authDir, platform, {}), platform, credentials);
  }
}

// The credentials of each platform's first account.
export function storedCredentials(
  authDir: string,
  env: NodeJS.ProcessEnv = {},
): PlatformCredentials {
  const load = (platform: "twitch" | "kick") =>
    loadAccountCredentials(authDir, firstAccountId(authDir, platform, env), env);
  return { ...load("twitch"), ...load("kick") };
}
