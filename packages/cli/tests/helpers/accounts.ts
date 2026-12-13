import { PLATFORMS } from "@lurkloot/shared/models";
import { accountIdFor, signInAccount, type PlatformCredentials } from "../../src/accountRegistry";

// Signs in to each platform the credentials have, as the sign-in flows do.
export function signIn(authDir: string, credentials: PlatformCredentials): void {
  for (const platform of PLATFORMS) {
    if (!credentials[platform]) continue;
    signInAccount(authDir, accountIdFor(authDir, platform, {}), platform, credentials);
  }
}
