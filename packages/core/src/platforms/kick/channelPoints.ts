import { isRecord } from "@lurkloot/shared/records";
import { errorMessage } from "@lurkloot/shared/errors";
import { isSafeFetchError } from "../../core/fetchError";
import type { ChannelPointsBalanceRead } from "../adapter";
import { KickWafBlockedError } from "./transport";

// The signed-in viewer's channel points on one channel, as kick.com's own
// channel page reads them: `{ data: { points } }`, or a 404 for a channel
// without points. Signed out, Kick answers 401, so the request carries the
// session Bearer (needsKickSessionBearer in ./transport.ts).
export function kickChannelPointsUrl(login: string): string {
  return `https://kick.com/api/v2/channels/${encodeURIComponent(login)}/points`;
}

export function parseKickChannelPoints(response: unknown): ChannelPointsBalanceRead {
  // A page where the API should be: a challenge a host's fetcher passed on.
  if (isRecord(response) && typeof response.html === "string")
    return { outcome: "refused", reason: "Kick answered with a page instead of the balance" };
  // Without `data` this is not the points answer at all: Kick serves some
  // signed-in endpoints as an empty 200 to a session it does not know.
  if (!isRecord(response) || !("data" in response))
    throw new Error("Kick returned an unreadable channel points answer");
  const points = isRecord(response.data) ? response.data.points : undefined;
  if (points === undefined || points === null) return { outcome: "none" };
  if (!Number.isSafeInteger(points) || (points as number) < 0)
    throw new Error("Kick returned an unreadable channel points balance");
  return { outcome: "balance", points: points as number };
}

// What a failed read says of the channel or the platform. Undefined for an
// ordinary failure, such as a dropped connection or a server error.
export function kickChannelPointsFailure(error: unknown): ChannelPointsBalanceRead | undefined {
  if (!isSafeFetchError(error)) return undefined;
  const { kind, status } = error.failure;
  if (kind === "http_error" && status === 404) return { outcome: "none" };
  const refused =
    kind === "security_policy_blocked"
    || kind === "request_challenged"
    || kind === "authentication_rejected"
    || (error instanceof KickWafBlockedError && error.challenge)
    || status === 401
    || status === 403
    || status === 429;
  return refused ? { outcome: "refused", reason: errorMessage(error) } : undefined;
}
