import type { CookieApi } from "../../core/transport";
import {
  createTwitchRequestIdentity,
  type TwitchRequestIdentity,
} from "../../core/twitchIntegrity";

// Twitch's GQL endpoint cannot be reached from the twitch.tv page's MAIN world:
// the cross-origin request is blocked by CORS / anti-tampering (observed as a
// status=0 "Failed to fetch", for both fetch and XHR). The extension background,
// however, has host permissions for gql.twitch.tv, so its fetch is not subject
// to page CORS — mirroring TwitchDropsMiner's plain HTTP client, which works
// with just Client-Id + Authorization + Client-Session-Id + X-Device-Id (no
// integrity token). We read auth-token / unique_id via chrome.cookies (these can
// be httpOnly) and attach them, exactly as the web client does.
//
// The integrity bundle and the self-generated session id come from an injected
// identity, so this module keeps no integrity state of its own: the extension
// passes the page-captured token, tabless hosts pass none.

// Hosts that never capture integrity share one session id per process, as before.
const defaultTwitchRequestIdentity = createTwitchRequestIdentity();

function twitchGqlErrorEnvelope(
  summary: string,
  status: number,
  body: string,
  headers: Headers,
): {
  __twitchGqlError: string;
  __twitchGqlFailureKind: "network" | "credentials" | "platform";
  __twitchGqlStatus: number;
} {
  return {
    __twitchGqlError: [
      `Twitch GQL ${summary}`,
      `status=${status}`,
      `authHeader=${headers.has("authorization") ? "yes" : "no"}`,
      `body=${body.slice(0, 300)}`,
    ].join("; "),
    __twitchGqlStatus: status,
    __twitchGqlFailureKind: status === 0 ? "network" : status === 401 ? "credentials" : "platform",
  };
}

function isUsableTwitchGql(value: unknown): boolean {
  const entries = Array.isArray(value) ? value : [value];
  return (
    entries.length > 0
    && entries.every((entry) => entry != null && typeof entry === "object" && !Array.isArray(entry))
  );
}

export async function fetchTwitchInBackgroundWith<T>(
  api: CookieApi,
  url: string,
  init?: RequestInit,
  identity: TwitchRequestIdentity = defaultTwitchRequestIdentity,
): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  const isGql = url.includes("gql.twitch.tv");
  // Public queries pass credentials: "omit" so Twitch treats them as anonymous.
  const anonymous = init?.credentials === "omit";
  if (isGql && !anonymous) {
    const cookie = async (name: string) =>
      (await api.cookies?.get({ url: "https://www.twitch.tv", name }))?.value;
    const authToken = await cookie("auth-token");
    const deviceId = await cookie("unique_id");
    if (authToken && !headers.has("authorization"))
      headers.set("authorization", `OAuth ${authToken}`);
    // A captured Client-Integrity token is bound to the device id / session id it
    // was minted with, so when one is present (and unexpired) replay the whole
    // trio together; otherwise fall back to the cookie device id plus a
    // self-generated session id, which is enough for queries but not mutations.
    const integrity = identity.integrity?.();
    if (integrity && !headers.has("client-integrity"))
      headers.set("client-integrity", integrity.integrity);
    const effectiveDeviceId = integrity?.deviceId ?? deviceId;
    if (effectiveDeviceId && !headers.has("x-device-id"))
      headers.set("x-device-id", effectiveDeviceId);
    if (!headers.has("client-session-id")) {
      headers.set("client-session-id", integrity?.clientSessionId ?? identity.clientSessionId());
    }
  }

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, credentials: anonymous ? "omit" : "include" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "network error";
    if (isGql) return twitchGqlErrorEnvelope(`request failed (${message})`, 0, "", headers) as T;
    throw error instanceof Error ? error : new Error(message);
  }

  const text = await response.text();
  if (!isGql) {
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return (
      (response.headers.get("content-type") ?? "").includes("application/json")
        ? JSON.parse(text)
        : { html: text }
    ) as T;
  }
  if (!response.ok)
    return twitchGqlErrorEnvelope(
      `HTTP ${response.status} ${response.statusText}`,
      response.status,
      text,
      headers,
    ) as T;
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return twitchGqlErrorEnvelope("returned invalid JSON", response.status, text, headers) as T;
  }
  return (
    isUsableTwitchGql(json)
      ? json
      : twitchGqlErrorEnvelope("returned an unusable response", response.status, text, headers)
  ) as T;
}
