import { isRecord } from "@lurkloot/shared/records";

// Whether each Watchlist channel has channel points turned on, for the
// Watchlist's rows: a channel that turned them off earns nothing there. A
// separate request from the live read, so an error here never costs the live
// badges. Needs no sign-in. `users` answers null for a login that does not
// exist, and `communityPointsSettings` is null for a channel without them.
export const CHANNEL_POINTS_SETTINGS_OPERATION = "WatchlistChannelPoints";
export const CHANNEL_POINTS_SETTINGS_QUERY = `query WatchlistChannelPoints($logins: [String!]) {
  users(logins: $logins) { login channel { communityPointsSettings { isEnabled } } }
}`;
// Twitch answers at most 100 users per request.
export const CHANNEL_POINTS_SETTINGS_BATCH = 100;

export interface TwitchChannelPointsSettingsData {
  users?: unknown;
}

// Lowercase login to whether points are on. Only channels whose answer says
// either way; the rest stay unknown.
export function parseTwitchChannelPointsSettings(users: unknown): Map<string, boolean> {
  const enabled = new Map<string, boolean>();
  if (!Array.isArray(users)) return enabled;
  for (const user of users as unknown[]) {
    if (!isRecord(user) || typeof user.login !== "string" || !isRecord(user.channel)) continue;
    const settings = user.channel.communityPointsSettings;
    if (!isRecord(settings) || typeof settings.isEnabled !== "boolean") continue;
    const login = user.login.trim().toLowerCase();
    if (login) enabled.set(login, settings.isEnabled);
  }
  return enabled;
}
