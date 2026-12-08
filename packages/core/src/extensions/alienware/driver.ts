import type { TwitchExtensionReasonCode } from "@lurkloot/shared/models";
import { withHeartbeatTimeout } from "../../platforms/twitch/heartbeat/timeout";
import type { TwitchExtensionFetch } from "../discovery";
import type { TwitchExtensionDriverFactory } from "../host/runtime";
import { ALIENWARE_DEFAULT_DAILY_CAP, alienwareReport, parseAlienwareTrack } from "./state";

// The tracker always calls www, whatever regional host the viewer's Arena
// pages redirect to; it answers there directly.
const TRACK_URL = "https://www.alienwarearena.com/twitch/extensions/track";
const MAX_BODY_BYTES = 1_048_576;

class ProviderFailure extends Error {
  constructor(readonly reason: TwitchExtensionReasonCode) {
    super(reason);
  }
}

// Matches the published Arena Rewards Tracker 1.0.3 (`js/rewards-tracker.js`):
// one GET a minute with the viewer's extension JWT and the channel id in
// headers, no cookies, and no other request. Arena credits the minute from
// that request alone; the tracker reads nothing from the player or the page.
// It is a GET, so the extension presents no Origin and needs no rewrite.
export function createAlienwareDriver(
  fetcher: TwitchExtensionFetch,
  now: () => number = Date.now,
  diagnostic: (message: string) => void = () => {},
): TwitchExtensionDriverFactory {
  return async (session, emit) => {
    const lifetime = new AbortController();
    const parent = session.signal;
    const abort = () => lifetime.abort();
    parent?.addEventListener("abort", abort, { once: true });
    if (parent?.aborted) abort();
    const active = () => !lifetime.signal.aborted;
    // The cap a response last named, for a capped answer that names none.
    let cap = ALIENWARE_DEFAULT_DAILY_CAP;
    // Each diagnostic once per session, so a minute poll cannot flood the log.
    const reported = new Set<string>();
    const once = (message: string) => {
      if (reported.has(message)) return;
      reported.add(message);
      diagnostic(message);
    };
    let pending: Promise<void> | undefined;

    async function track(): Promise<unknown> {
      if (now() >= session.expiresAt) throw new ProviderFailure("auth-required");
      return withHeartbeatTimeout(
        async (signal) => {
          const response = await fetcher(TRACK_URL, {
            method: "GET",
            headers: {
              "x-extension-jwt": session.jwt,
              "x-extension-channel": session.channelId,
            },
            credentials: "omit",
            cache: "no-store",
            signal,
          });
          if (!response.ok) {
            once(`Alienware Arena tracker rejected: HTTP ${response.status}`);
            throw new ProviderFailure(
              response.status === 401 || response.status === 403
                ? "auth-required"
                : "provider-error",
            );
          }
          const text = await response.text();
          if (text.length > MAX_BODY_BYTES) throw new ProviderFailure("compatibility-error");
          try {
            return JSON.parse(text) as unknown;
          } catch {
            throw new ProviderFailure("compatibility-error");
          }
        },
        lifetime.signal,
        Math.max(0, Math.min(20_000, session.expiresAt - now())),
      );
    }

    async function poll(): Promise<void> {
      try {
        const answer = parseAlienwareTrack(await track());
        if (!active()) return;
        if (answer.state === "streamer_online" && answer.cap) cap = answer.cap;
        if (answer.state === "unknown")
          once(
            `Alienware Arena tracker answered an unknown state${answer.name ? `: ${answer.name}` : ""}`,
          );
        emit(alienwareReport(answer, cap));
      } catch (error) {
        if (active())
          emit({
            status: "error",
            reasonCode: error instanceof ProviderFailure ? error.reason : "transport-error",
            progress: [],
            pending: [],
          });
      }
    }

    function refresh(): Promise<void> {
      if (!active() || !session.identityLinked) return Promise.resolve();
      if (pending) return pending;
      pending = poll().finally(() => {
        pending = undefined;
      });
      return pending;
    }

    function stop(): void {
      parent?.removeEventListener("abort", abort);
      abort();
    }

    // A token without the viewer's Twitch id can only be told to grant it, so
    // it is not sent: the user shares their identity on the channel first.
    if (!session.identityLinked) {
      if (active())
        emit({
          status: "unavailable",
          reasonCode: "identity-required",
          progress: [],
          pending: [{ key: "account-link", state: "blocked" }],
        });
    } else await refresh();
    return { stop, refresh };
  };
}
