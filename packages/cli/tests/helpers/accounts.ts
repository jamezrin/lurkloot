import { PLATFORMS } from "@lurkloot/shared/models";
import {
  accountIdFor,
  loadAccountCredentials,
  signInAccount,
  type PlatformCredentials,
} from "../../src/accountRegistry";

// Signs in to each platform the credentials have, as the sign-in flows do.
export function signIn(authDir: string, credentials: PlatformCredentials): void {
  for (const platform of PLATFORMS) {
    if (!credentials[platform]) continue;
    signInAccount(authDir, accountIdFor(authDir, platform, {}), platform, credentials);
  }
}

// The credentials of each platform's first account.
export function storedCredentials(
  authDir: string,
  env: NodeJS.ProcessEnv = {},
): PlatformCredentials {
  const load = (platform: "twitch" | "kick") =>
    loadAccountCredentials(authDir, accountIdFor(authDir, platform, env), env);
  return { ...load("twitch"), ...load("kick") };
}
