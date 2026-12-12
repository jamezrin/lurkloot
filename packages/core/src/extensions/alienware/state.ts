import type { TwitchExtensionReport } from "@lurkloot/shared/models";

// What `GET /twitch/extensions/track` says, as the Arena Rewards Tracker 1.0.3
// reads it. Its panel shows one message per `state` and nothing else drives it:
// - streamer_online: earning; `userCurrentArp` of `userMaxArp` today.
// - daily_cap_reached: today's cap is earned.
// - streamer_offline: the channel is not live as far as Arena knows.
// - no_channel_found: the channel is not one Arena rewards.
// - grant_permission: the viewer has not shared their Twitch identity.
// - logged_out: the panel's default, shown when `success` is false. The
//   viewer's Twitch account is not linked to an Arena account.
export type AlienwareTrack =
  | { state: "streamer_online"; earned?: number; cap?: number }
  | { state: "daily_cap_reached" }
  | { state: "streamer_offline" }
  | { state: "no_channel_found" }
  | { state: "grant_permission" }
  | { state: "logged_out" }
  // A state the published client does not have. Its name is kept only when it
  // looks like one, for a diagnostic.
  | { state: "unknown"; name?: string };

// The tracker's own fallback when a response names no cap.
export const ALIENWARE_DEFAULT_DAILY_CAP = 15;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function points(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1_000_000
    ? value
    : undefined;
}

export function parseAlienwareTrack(value: unknown): AlienwareTrack {
  const data = object(value);
  const state = data?.state;
  switch (state) {
    case "streamer_online": {
      const cap = points(data?.userMaxArp);
      return {
        state,
        earned: points(data?.userCurrentArp),
        ...(cap ? { cap } : {}),
      };
    }
    case "daily_cap_reached":
    case "streamer_offline":
    case "no_channel_found":
    case "grant_permission":
    case "logged_out":
      return { state };
  }
  // The client hides its logged-out message only on success, so a failed
  // response with no state it knows is that message.
  if (data && data.success !== true) return { state: "logged_out" };
  return {
    state: "unknown",
    ...(typeof state === "string" && /^[a-z0-9_]{1,40}$/.test(state) ? { name: state } : {}),
  };
}

// Points come in tenths (0.2 or 0.4 a minute); keep the counter readable.
function tenths(value: number): number {
  return Math.round(value * 10) / 10;
}

// `cap` is the last cap a response named, for a capped answer that names none.
export function alienwareReport(track: AlienwareTrack, cap: number): TwitchExtensionReport {
  switch (track.state) {
    case "streamer_online": {
      const required = track.cap ?? cap;
      if (track.earned === undefined)
        return { status: "farming", reasonCode: "watchtime", progress: [], pending: [] };
      const earned = tenths(track.earned);
      const complete = earned >= required;
      return {
        status: complete ? "complete" : "farming",
        reasonCode: complete ? "rewards-complete" : "watchtime",
        progress: [{ key: "daily-arp", earned, required }],
        pending: [],
      };
    }
    case "daily_cap_reached":
      return {
        status: "complete",
        reasonCode: "rewards-complete",
        progress: [{ key: "daily-arp", earned: cap, required: cap }],
        pending: [],
      };
    case "streamer_offline":
    case "no_channel_found":
      return { status: "unavailable", reasonCode: "channel-ineligible", progress: [], pending: [] };
    case "grant_permission":
    case "logged_out":
      return {
        status: "unavailable",
        reasonCode: "identity-required",
        progress: [],
        pending: [{ key: "account-link", state: "blocked" }],
      };
    default:
      return { status: "error", reasonCode: "compatibility-error", progress: [], pending: [] };
  }
}
