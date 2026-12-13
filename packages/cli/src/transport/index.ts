import type { Transport } from "../config";
import { errorMessage } from "@lurkloot/shared/errors";
import {
  type Account,
  loadSignIn,
  type PlatformCredentials,
  refreshAccountCredentials,
  retryWhileLocked,
  updateSessionCookie,
} from "../accountRegistry";
import type { Logger } from "../logger";
import { TwitchWebIntegrityManager } from "../auth/twitchWebIntegrity";
import { TWITCH_WEB_CLIENT_ID } from "../twitch";
import { createHttpTransport } from "./http";
import { createImpersonateTransport } from "./impersonate";
import type { EnabledPlatforms, TransportHandle } from "./common";
import { createImpersonatingClient, type ImpersonationBackend } from "./impersonation";

export type { TransportHandle, EnabledPlatforms } from "./common";
export type { ImpersonationBackend } from "./impersonation";

// The browser-impersonating library each transport sends Kick through, or
// undefined for plain fetch. "impersonate" names whichever one is the default,
// impit today, and is resolved here rather than rewritten in config.json.
export function impersonationBackendOf(transport: Transport): ImpersonationBackend | undefined {
  switch (transport) {
    case "http":
      return undefined;
    case "cycletls":
      return "cycletls";
    case "impit":
    case "impersonate":
      return "impit";
  }
}

// The library the Kick TV-link sign-in uses under a transport. Its endpoint
// sits behind Kick's WAF, so the plain http transport still signs in through
// the default impersonating backend.
export function signInBackendOf(transport: Transport): ImpersonationBackend {
  return impersonationBackendOf(transport) ?? "impit";
}

// Rejects when the library of the transport cannot be loaded or started, with
// the library's own error. For a command that has to stop then, because a
// supervised engine would go on trying. Nothing it starts is left running.
export async function assertTransportLoads(transport: Transport): Promise<void> {
  const backend = impersonationBackendOf(transport);
  if (backend) await (await createImpersonatingClient(backend)).close();
}

// Builds the adapter set for the configured transport. Returns a disposable
// handle so callers can release transport-owned resources. Async because the
// impersonating transports load their library (and cycletls starts its helper
// process) on creation; `http` resolves immediately.
export async function createTransport(
  transport: Transport,
  credentials: PlatformCredentials,
  enabled: EnabledPlatforms,
  // Stores Twitch's rotated Kasada cookie.
  options: { saveSessionCookie?(value: string): void } = {},
): Promise<TransportHandle> {
  const twitch = credentials.twitch;
  const webIntegrity =
    enabled.twitch && twitch?.clientId === TWITCH_WEB_CLIENT_ID && twitch.authToken
      ? new TwitchWebIntegrityManager({
          authToken: twitch.authToken,
          deviceId: twitch.deviceId ?? "",
          kasadaSessionCookie: twitch.kasadaSessionCookie,
          onSessionCookie: options.saveSessionCookie,
        })
      : undefined;
  const backend = impersonationBackendOf(transport);
  if (backend === undefined) {
    if (transport !== "http") throw new Error(`Unknown transport: ${transport as string}`);
    return createHttpTransport(credentials, enabled, webIntegrity);
  }
  return createImpersonateTransport(credentials, enabled, { backend }, webIntegrity);
}

// The transport of one account, and the credentials object it reads. It has
// that account's credentials and platform only. The registry is reloaded into
// the object before each adapter is built, so a sign-in or sign-out made while
// this runs reaches the engine without a restart. The manager that mints
// Twitch's web integrity token does not follow: it is built once, here, from
// the credentials of this moment, so a later sign-in with the web client needs
// a restart.
export async function createAccountTransport(
  transport: Transport,
  authDir: string,
  { id, platform }: Pick<Account, "id" | "platform">,
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ handle: TransportHandle; credentials: PlatformCredentials }> {
  const { credentials, signedInAt } = loadSignIn(authDir, id, env);
  const enabled = { twitch: platform === "twitch", kick: platform === "kick" };
  let newestCookie: string | undefined;
  const handle = await createTransport(transport, credentials, enabled, {
    saveSessionCookie: (value) => {
      newestCookie = value;
      retryWhileLocked(() => {
        // One that had to wait must not replace a later one.
        if (value === newestCookie) updateSessionCookie(authDir, id, value, signedInAt);
      }).catch(
        // The running session keeps the new cookie; only a restart would miss it.
        (error: unknown) =>
          logger.warn(`Could not save Twitch's renewed session cookie: ${errorMessage(error)}`, id),
      );
    },
  });
  return {
    handle: createCredentialRefreshingTransport(handle, () =>
      refreshAccountCredentials(credentials, authDir, id, env),
    ),
    credentials,
  };
}

// Calls `refresh`, which reloads the stored sign-in into the transport's
// credentials object, before each adapter is built. `run` and `serve` then pick
// up a login or logout made while they run (from `auth …` in another terminal
// or the control plane's sign-in routes) without a restart. Before the adapter,
// not in the availability check: the adapter fixes the Twitch Client-ID when it
// is built, and a new token sent with the previous login's Client-ID would be
// rejected.
export function createCredentialRefreshingTransport(
  handle: TransportHandle,
  refresh: () => void,
): TransportHandle {
  return {
    adapters: handle.adapters,
    createAdapter: (platform, emit, settings) => {
      refresh();
      return handle.createAdapter(platform, emit, settings);
    },
    createAdapters: (emit, settings) => {
      refresh();
      return handle.createAdapters(emit, settings);
    },
    twitchExtensionAccess: () => {
      refresh();
      return handle.twitchExtensionAccess?.();
    },
    dispose: () => handle.dispose(),
  };
}
