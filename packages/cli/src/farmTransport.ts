import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import {
  accountCredentialHealth,
  farmAccounts,
  loadAccountCredentials,
  refreshAccountCredentials,
  updateSessionCookie,
  type LocalCredentialHealth,
  type PlatformCredentials,
} from "./accountRegistry";
import type { Transport } from "./config";
import type { Logger } from "./logger";
import {
  createCredentialRefreshingTransport,
  createTransport,
  type EnabledPlatforms,
  type TransportHandle,
} from "./transport";

// One engine still farms both platforms, so its transport carries the
// credentials of one account per platform: the first that farmAccounts names.

// After a failed lookup the bare id is safe, because only the SA_* variables,
// which belong to it, are left to read.
function farmAccountId(authDir: string, platform: Platform, env: NodeJS.ProcessEnv): string {
  const { accounts } = farmAccounts(authDir, env);
  return accounts.find((account) => account.platform === platform)?.id ?? platform;
}

export function loadFarmCredentials(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PlatformCredentials {
  const load = (platform: Platform) =>
    loadAccountCredentials(authDir, farmAccountId(authDir, platform, env), env);
  return { ...load("twitch"), ...load("kick") };
}

// Looks the accounts up again, because a sign-in after a removal has a new id.
export function refreshFarmCredentials(
  target: PlatformCredentials,
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { accounts, lookupFailed } = farmAccounts(authDir, env);
  if (lookupFailed) return;
  for (const platform of PLATFORMS) {
    const account = accounts.find((candidate) => candidate.platform === platform);
    if (account) refreshAccountCredentials(target, authDir, account.id, env);
  }
}

export function farmCredentialHealth(
  authDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<Platform, LocalCredentialHealth> {
  const health = (platform: Platform) =>
    accountCredentialHealth(authDir, farmAccountId(authDir, platform, env), env);
  return { twitch: health("twitch"), kick: health("kick") };
}

// The transport and the credentials object it reads. The registry is reloaded
// into that object before each adapter is built, so a sign-in or sign-out made
// while this runs reaches the engine without a restart.
export async function createFarmTransport(
  transport: Transport,
  authDir: string,
  enabled: EnabledPlatforms,
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ handle: TransportHandle; credentials: PlatformCredentials }> {
  const credentials = loadFarmCredentials(authDir, env);
  // The cookie belongs to the account this transport started with. One added
  // later under another id must not receive it.
  const twitchId = farmAccountId(authDir, "twitch", env);
  const handle = await createTransport(transport, credentials, enabled, {
    saveSessionCookie: (value) => {
      try {
        updateSessionCookie(authDir, twitchId, value);
      } catch (error) {
        // The running session keeps the new cookie; only a restart would miss it.
        logger.warn(
          `Could not save Twitch's renewed session cookie: ${errorMessage(error)}`,
          "twitch",
        );
      }
    },
  });
  return {
    handle: createCredentialRefreshingTransport(handle, () =>
      refreshFarmCredentials(credentials, authDir, env),
    ),
    credentials,
  };
}
