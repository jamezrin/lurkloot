import type { PageFetcher } from "@lurkloot/core/adapter";
import type { KickRealtimeConnection } from "@lurkloot/core/kick/realtime";
import { androidHttp, createNodeKickWebSocketFactory } from "./kick";
import { createNodeKickRealtime } from "./kickRealtime";
import { fetchKickInBackgroundWith } from "@lurkloot/core/kick/transport";
import { fetchTwitchInBackgroundWith } from "@lurkloot/core/twitch/transport";
import type { PlatformCredentials } from "../accountRegistry";
import { kickCookieApi, twitchCookieApi } from "./cookieApi";
import {
  createCliAdapters,
  twitchHeartbeatFailure,
  withHeartbeatTimeout,
  type CliTwitchIntegrity,
  type EnabledPlatforms,
  type TransportHandle,
} from "./common";

// Plain Node fetch transport. Twitch GQL works (no WAF). Kick's Cloudflare WAF
// fingerprints the TLS/HTTP-2 stack, so plain requests can get HTTP 403 — that
// surfaces as the engine's KickWafBlockedError, which `discover`/`run` report
// cleanly (reach Kick without a browser via the impersonate transport instead).
export function createHttpTransport(
  creds: PlatformCredentials,
  _enabled: EnabledPlatforms,
  twitchIntegrity?: CliTwitchIntegrity,
): TransportHandle {
  const kickApi = kickCookieApi(creds);
  const kickFetcher: PageFetcher = {
    fetchJson: (url, init) => fetchKickInBackgroundWith(kickApi, url, init),
  };
  let realtime: KickRealtimeConnection | undefined;
  const adapters = createCliAdapters(creds, {
    twitchIntegrity,
    twitchFetcher: (credentials) => ({
      fetchJson: (url, init) =>
        fetchTwitchInBackgroundWith(twitchCookieApi(credentials), url, init),
    }),
    twitchHeartbeat: () => ({
      heartbeatFetchText: async (url, init) => {
        const response = await withHeartbeatTimeout(
          (signal) => fetch(url, { ...init, signal }),
          init?.signal,
        );
        return response.text();
      },
      heartbeatPost: async (url, init) => {
        const response = await withHeartbeatTimeout(
          (signal) => fetch(url, { ...init, signal }),
          init.signal,
        );
        return { status: response.status };
      },
      heartbeatExchange: async (url, init) => {
        try {
          return await withHeartbeatTimeout(async (signal) => {
            const response = await fetch(url, { ...init, signal });
            const redirecting = response.status >= 300 && response.status < 400;
            const body =
              init.method === "HEAD" || redirecting || response.status === 0
                ? ""
                : await response.text();
            const location = response.headers.get("location")?.trim() || undefined;
            return {
              status: response.status,
              body,
              ...(response.url ? { url: response.url } : {}),
              ...(location ? { location } : {}),
            };
          }, init.signal);
        } catch (error) {
          throw twitchHeartbeatFailure(url, error);
        }
      },
    }),
    kickFetcher: () => kickFetcher,
    ...(androidHttp
      ? {
          kickWebSocketFactory: () => createNodeKickWebSocketFactory(creds),
          createKickChatPresenceConnection: () =>
            (realtime ??= createNodeKickRealtime(kickFetcher)),
        }
      : {}),
  });
  return {
    ...adapters,
    async dispose() {
      await realtime?.stop();
    },
  };
}
