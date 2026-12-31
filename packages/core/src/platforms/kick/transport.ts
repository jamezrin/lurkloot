import { SafeFetchError, safeFetchFailure, type SafeFetchFailure } from "../../core/fetchError";
import type { CookieApi } from "../../core/transport";

// Exact kick.com pathnames that require the session_token Bearer. Kept as a
// literal list (not a prefix match) mirrored into the pageFetchJson predicate
// below: /api/v1/user because Kick serves it anonymously as `200 {}` instead of
// a 401 (see KickAdapter.checkAuthHealth), and /api/v1/user/livestreams for the
// followed-live lookup, which instead answers anonymously with a clean 401 (no
// same ambiguity, but the Bearer is still required to identify the account).
const KICK_BEARER_PATHS = ["/api/v1/user", "/api/v1/user/livestreams"];
// The one signed-in endpoint under the otherwise public /api/v2: the viewer's
// channel points on a channel, a clean 401 without the Bearer. The whole
// pathname is matched, with one path segment for the channel.
const KICK_CHANNEL_POINTS_PATH = /^\/api\/v2\/channels\/[^/]+\/points$/;

// Kick endpoints that replay the session_token cookie as a Bearer (mirrors the
// predicate inlined in pageFetchJson). The rest of kick.com/api/v2/* and
// /api/search are public and do not need it.
//
// Matched on the parsed host and pathname rather than by substring: `includes` would
// also attach the session token to hosts that merely mention a Kick host (e.g.
// https://evil.example/?r=web.kick.com) and to unintended subpaths of /api/v1/user.
//
// Exported so packages/cli/src/transport/cycle.ts shares this decision instead of
// reimplementing it (see #370): the CLI's WebSocket transport reaches
// websockets.kick.com over wss, not https, which this module's own callers never
// do, so the accepted protocols are parameterized rather than hardcoded here.
export function needsKickSessionBearer(
  url: string,
  options?: { protocols?: readonly string[] },
): boolean {
  const protocols = options?.protocols ?? ["https:"];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!protocols.includes(parsed.protocol)) return false;
  if (parsed.host === "web.kick.com" || parsed.host === "websockets.kick.com") return true;
  return (
    parsed.host === "kick.com"
    && (KICK_BEARER_PATHS.includes(parsed.pathname)
      || KICK_CHANNEL_POINTS_PATH.test(parsed.pathname))
  );
}

// Distinguishes "Kick's WAF / origin check rejected the service-worker request"
// (fall back to the page-context tab) from a genuine error. Thrown by
// fetchKickInBackground so the adapter wrapper can log and fall back cleanly.
export class KickWafBlockedError extends SafeFetchError {
  readonly challenge: boolean;

  constructor(candidate: string | SafeFetchFailure, challenge = typeof candidate === "string") {
    super(typeof candidate === "string" ? { kind: "network_error", reason: candidate } : candidate);
    this.name = "KickWafBlockedError";
    this.challenge = challenge;
  }
}

// The request never got an answer: offline, DNS, a refused or dropped
// connection, or a CORS rejection, which the browser reports the same way.
export function isKickRequestUnanswered(error: unknown): boolean {
  return (
    error instanceof KickWafBlockedError
    && !error.challenge
    && error.failure.kind === "network_error"
  );
}

export function kickHttpChallenge(status: number): KickWafBlockedError {
  return new KickWafBlockedError(
    {
      kind: "http_error",
      status,
      reason: "Non-JSON response (likely a Cloudflare challenge page)",
    },
    true,
  );
}

export function isKickHttpChallenge(error: unknown): error is KickWafBlockedError {
  return (
    error instanceof KickWafBlockedError
    && error.challenge
    && (error.failure.status === 401 || error.failure.status === 403)
  );
}

// Shared by native fetch and the CLI's CycleTLS-backed fetcher.
export function kickHttpError(status: number, text: string): SafeFetchError {
  const authStatus = status === 401 || status === 403;
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      body = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON response bodies are never retained.
    if (authStatus && text.trim() !== "") return kickHttpChallenge(status);
  }
  const reason =
    typeof body.error === "string"
      ? body.error
      : typeof body.message === "string"
        ? body.message
        : undefined;
  const blocked = /security policy|request blocked/i.test(reason ?? "");
  const failure = safeFetchFailure({
    kind: blocked
      ? "security_policy_blocked"
      : authStatus
        ? "authentication_rejected"
        : "http_error",
    status,
    reason,
    reference: body.reference,
  });
  return blocked ? new KickWafBlockedError(failure) : new SafeFetchError(failure);
}

// Spike: attempt a Kick API call straight from the service worker (no tab),
// mirroring pageFetchJson's auth/credentials so a success is equivalent. Kick's
// Cloudflare WAF may reject the chrome-extension:// origin; that surfaces as a
// KickWafBlockedError for the caller to fall back on. Only the real extension SW
// can answer whether this works — the Playwright harness cannot (its request
// stack is WAF-blocked for unrelated reasons).
export async function fetchKickInBackgroundWith<T>(
  api: CookieApi,
  url: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  if (needsKickSessionBearer(url) && !headers.has("authorization")) {
    const sessionToken = (
      await api.cookies?.get({ url: "https://kick.com", name: "session_token" })
    )?.value;
    if (sessionToken) headers.set("authorization", `Bearer ${decodeURIComponent(sessionToken)}`);
  }

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, credentials: init?.credentials ?? "include" });
  } catch (error) {
    // A network/CORS rejection from the extension origin is exactly the
    // origin-level failure we want to fall back on, not a hard error.
    throw new KickWafBlockedError({
      kind: "network_error",
      reason: error instanceof Error ? error.message : "network error",
    });
  }

  const text = await response.text();
  if (!response.ok) throw kickHttpError(response.status, text);

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new KickWafBlockedError("service worker got a non-JSON body (likely a challenge page)");
    }
  }
  // Non-API kick.com pages (e.g. a channel page) legitimately return HTML; API
  // endpoints returning non-JSON means a challenge interstitial slipped a 200, so
  // treat that as blocked and let the caller use the page tab.
  if (url.includes("/api/") || url.includes("websockets.kick.com")) {
    throw new KickWafBlockedError(
      "service worker got a non-JSON API response (likely a challenge page)",
    );
  }
  return { html: text } as T;
}
