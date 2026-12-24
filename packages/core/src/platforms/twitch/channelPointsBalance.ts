import { isRecord } from "@lurkloot/shared/records";
import type { ChannelPointsBalanceRead } from "../adapter";

// The signed-in viewer's channel points on one channel, for the Watchlist's
// rows. A small query of its own: the context the claim check reads carries the
// channel's whole rewards menu, some 25 KB. `user` is null for a login that does
// not exist, and `communityPoints` is null on a channel without points.
export const CHANNEL_POINTS_BALANCE_OPERATION = "WatchlistPointsBalance";
export const CHANNEL_POINTS_BALANCE_QUERY = `query WatchlistPointsBalance($login: String!) {
  currentUser { id }
  user(login: $login) {
    id
    channel {
      self { communityPoints { balance } }
      communityPointsSettings { isEnabled }
    }
  }
}`;

// A balance as Twitch sends it. Zero is one.
export function twitchPointsBalance(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parseTwitchChannelPointsBalance(data: unknown): ChannelPointsBalanceRead {
  const viewer = isRecord(data) ? data.currentUser : undefined;
  // Signed out, Twitch answers null rather than an error, and then every
  // channel looks like one without points.
  if (!isRecord(data) || !isRecord(viewer) || typeof viewer.id !== "string" || !viewer.id)
    throw new Error("Twitch did not say whose channel points these are");
  const accountId = viewer.id;
  if (data.user === null) return { outcome: "none", accountId };
  const user = isRecord(data.user) ? data.user : undefined;
  const channel = isRecord(user?.channel) ? user.channel : undefined;
  const known = {
    accountId,
    ...(typeof user?.id === "string" && user.id ? { channelId: user.id } : {}),
  };
  const settings = channel?.communityPointsSettings;
  if (isRecord(settings) && settings.isEnabled === false) return { outcome: "none", ...known };
  const self = isRecord(channel?.self) ? channel.self : undefined;
  if (self?.communityPoints === null) return { outcome: "none", ...known };
  const points = isRecord(self?.communityPoints)
    ? twitchPointsBalance(self.communityPoints.balance)
    : undefined;
  if (points === undefined) throw new Error("Twitch returned an unreadable channel points balance");
  return { outcome: "balance", points, ...known };
}
