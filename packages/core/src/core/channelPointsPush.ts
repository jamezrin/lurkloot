import type { DiagnosticEvent } from "@lurkloot/shared/events";

// The viewer's push connection as the engine sees it: what it can follow and
// what it reports. An adapter creates one through
// `PlatformAdapter.createChannelPointsPushController`; the channel-points
// service (background/channelPoints.ts) decides when it runs and acts on its
// notices. Only Twitch has one (platforms/twitch/channelPointsPush.ts).

export interface ChannelPointsClaimNotice {
  claimId: string;
  channelId: string;
}

// A watch-streak payout on the viewer's channel-points topic (#897): the
// points-earned event Twitch sends with reason WATCH_STREAK. Evidence that a
// payout happened, not the viewer's streak count.
export interface WatchStreakNotice {
  // The viewer the topic belongs to.
  userId: string;
  channelId: string;
  // When Twitch says it paid out, or when it arrived when it says nothing.
  at: number;
}

// Any channel-points gain on the viewer's topic: the points-earned event with
// its reason (WATCH, CLAIM, WATCH_STREAK, RAID, ...) and point count. The topic
// covers the whole account, so gains made on other devices arrive too.
export interface PointsEarnedNotice {
  userId: string;
  channelId: string;
  reason: string;
  amount: number;
  at: number;
}

// The viewer's balance on one channel after a gain or a spend, which the points
// events carry with them (#1455).
export interface PointsBalanceNotice {
  userId: string;
  channelId: string;
  balance: number;
}

export type PlaybackNoticeType = "stream-up" | "stream-down";

export interface PlaybackNotice {
  type: PlaybackNoticeType;
  channelId: string;
}

// A raid the followed channel started. "raid-update" repeats all through the
// countdown; "raid-over" says it left or was cancelled.
export interface RaidNotice {
  type: "raid-update" | "raid-over";
  raidId: string;
  // The channel that raids, never the one it raids.
  channelId: string;
}

// The platform no longer knows the request that joins a raid, so no other raid
// can be joined either.
export class RaidJoinUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RaidJoinUnsupportedError";
  }
}

// What the one Hermes connection follows. Each owner is optional; the
// connection subscribes the topics of the owners present and leaves the rest.
export interface ChannelPointsPushOwners {
  // The viewer's channel-points topic (#590).
  onClaimAvailable?: (notice: ChannelPointsClaimNotice) => void;
  // Watch-streak payouts on the same topic (#897). Subscribes the topic on its
  // own, so observing streaks never depends on claiming.
  onWatchStreakEarned?: (notice: WatchStreakNotice) => void;
  // Every points gain on the same topic, for the activity summary. Subscribes
  // the topic on its own, like streaks.
  onPointsEarned?: (notice: PointsEarnedNotice) => void;
  // Balances carried by the same topic's events. Never subscribes the topic: a
  // balance is only shown, and is read on its own job when no event brings it.
  onBalance?: (notice: PointsBalanceNotice) => void;
  // The watched channel's playback topic (#759).
  playback?: { channelId: string; onNotice: (notice: PlaybackNotice) => void };
  // The watched channel's raid topic (#1457).
  raid?: { channelId: string; onNotice: (notice: RaidNotice) => void };
  // A Twitch Extension's broadcast topic on the watched channel (#757). Only
  // the message's event name is passed on, never its payload. Hermes accepts
  // the topic only as an `extension` subscription carrying the extension's own
  // JWT for that channel, as Twitch's web client sends it; the user's token
  // alone is refused.
  extensionBroadcast?: {
    channelId: string;
    extensionId: string;
    token: string;
    onEvent: (event: string) => void;
  };
}

// Shaped as a SlotObserver (stop + drainEvents) so the service can hold it in an
// ObserverSlot.
export interface ChannelPointsPushController {
  // Whether claim notices are being delivered right now.
  readonly claimsSubscribed: boolean;
  // False while the connection stays down.
  readonly pointsAvailable: boolean;
  // Starts the connection, or updates what a running one follows.
  start(owners: ChannelPointsPushOwners): Promise<void>;
  drainEvents(): DiagnosticEvent[];
  stop(): Promise<void>;
}
