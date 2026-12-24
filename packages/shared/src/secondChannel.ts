import type { EngineSettings, Platform, SchedulerState, SecondChannelWatch } from "./models";

// The Watchlist channel watched for channel points beside the farmed one
// (#1458). The engine and the popup both ask here, so both go by the same
// attempts.

// Whether the user asked for it. False where a platform's settings have no such
// choice.
export function secondChannelWanted(
  settings: Pick<EngineSettings, "platform">,
  platform: Platform,
): boolean {
  const block = settings.platform[platform];
  return "watchlistSecondChannel" in block && block.watchlistSecondChannel;
}

// Events go out about once a minute, as for watch streaks.
const SECOND_CHANNEL_WATCHED_MS = 150_000;

// When the record stops counting as recent, or undefined once it has. Lets a
// view that may not re-render on its own take the label down on time.
export function secondChannelExpiry(
  watch: SecondChannelWatch | undefined,
  now: number,
): number | undefined {
  const age = now - Date.parse(watch?.lastSentAt ?? "");
  return age >= 0 && age < SECOND_CHANNEL_WATCHED_MS
    ? now - age + SECOND_CHANNEL_WATCHED_MS
    : undefined;
}

// The channel being watched that way now: its last event is recent, it belongs
// to the signed-in account, and the watch it runs beside is still on.
export function secondChannelWatched(
  settings: Pick<EngineSettings, "platform">,
  state: Pick<SchedulerState, "authHealth" | "secondChannels" | "sessions">,
  platform: Platform,
  now: number,
): SecondChannelWatch | undefined {
  const watch = state.secondChannels?.[platform];
  const health = state.authHealth[platform];
  if (!watch || !secondChannelWanted(settings, platform)) return undefined;
  if (health.status !== "healthy" || health.accountId !== watch.accountId) return undefined;
  if (state.sessions[platform].status !== "watching") return undefined;
  return secondChannelExpiry(watch, now) === undefined ? undefined : watch;
}
