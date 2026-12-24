import {
  PLATFORMS,
  type PlatformSettings,
  type SchedulerState,
  type SecondChannelWatch,
  type WatchlistStatusPoll,
} from "@lurkloot/shared/models";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import { isRecord } from "@lurkloot/shared/records";
import { channelPointsOff, freshWatchlistStatus } from "@lurkloot/shared/watchlistStatus";
import type { WatchStreakLiveChannel } from "../platforms/adapter";

// Which Watchlist channel is watched for channel points beside the farmed one
// (#1458). Pure and platform-free. background/watchStreakLane.ts decides whether
// there is a place at all, sends the events and stores what these return.

// A chosen channel keeps the place this long, in events of a minute each, before
// a channel higher in the Watchlist may take over. Points are paid out every
// five minutes of watching, and each change costs about two minutes in which
// nothing is sent.
export const SECOND_CHANNEL_MIN_EVENTS = 15;
// A stay outlives a restart or a due streak, but not a longer break than this.
const SECOND_CHANNEL_MAX_GAP_MS = 10 * 60_000;

// The stay that is still going on, from the stored record.
export function currentSecondChannel(
  stored: SecondChannelWatch | undefined,
  accountId: string,
  now: number,
): SecondChannelWatch | undefined {
  if (stored?.accountId !== accountId) return undefined;
  const gap = now - Date.parse(stored.lastSentAt);
  return gap >= 0 && gap < SECOND_CHANNEL_MAX_GAP_MS ? stored : undefined;
}

// The channel to send the next event for: the current one while its stay lasts,
// otherwise the first in Watchlist order. Only channels that are known to be
// live, are not in `busy` (lowercase logins), are not blocked and have not
// turned channel points off.
export function nextSecondChannel(
  poll: WatchlistStatusPoll | undefined,
  {
    watchlistChannels,
    excludedChannels,
  }: Pick<PlatformSettings, "watchlistChannels" | "excludedChannels">,
  busy: ReadonlySet<string>,
  current: SecondChannelWatch | undefined,
  now: number,
): WatchStreakLiveChannel | undefined {
  const live = watchlistChannels.flatMap((channel): WatchStreakLiveChannel[] => {
    const login = channel.trim().toLowerCase();
    const status = freshWatchlistStatus(poll?.channels[login], now);
    if (!status?.live || !status.channelId || !status.stream) return [];
    if (busy.has(login) || isChannelBlocked(excludedChannels, login)) return [];
    if (channelPointsOff(poll, login, watchlistChannels)) return [];
    const { channelId, displayName, stream } = status;
    return [{ channelId, login, ...(displayName ? { displayName } : {}), stream }];
  });
  const staying =
    current && current.sent < SECOND_CHANNEL_MIN_EVENTS
      ? live.find(({ channelId }) => channelId === current.channelId)
      : undefined;
  return staying ?? live[0];
}

// Counts one event for the channel, starting over when it is another one.
export function recordSecondChannelEvent(
  current: SecondChannelWatch | undefined,
  { channelId, login, displayName }: WatchStreakLiveChannel,
  accountId: string,
  now: number,
): SecondChannelWatch {
  return {
    accountId,
    channelId,
    login,
    ...(displayName ? { displayName } : {}),
    sent: (current?.channelId === channelId ? current.sent : 0) + 1,
    lastSentAt: new Date(now).toISOString(),
  };
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function normalizeSecondChannel(value: unknown): SecondChannelWatch | undefined {
  if (!isRecord(value)) return undefined;
  const { accountId, channelId, login, displayName, sent, lastSentAt } = value;
  if (!isText(accountId) || !isText(channelId) || !isText(login) || !isText(lastSentAt))
    return undefined;
  if (!Number.isFinite(Date.parse(lastSentAt))) return undefined;
  if (typeof sent !== "number" || !Number.isSafeInteger(sent) || sent < 1) return undefined;
  return {
    accountId,
    channelId,
    login,
    ...(isText(displayName) ? { displayName } : {}),
    sent,
    lastSentAt,
  };
}

// Restores the stored record, dropping anything malformed.
export function normalizeSecondChannels(value: unknown): SchedulerState["secondChannels"] {
  if (!isRecord(value)) return undefined;
  const channels: NonNullable<SchedulerState["secondChannels"]> = {};
  for (const platform of PLATFORMS) {
    const watch = normalizeSecondChannel(value[platform]);
    if (watch) channels[platform] = watch;
  }
  return Object.keys(channels).length > 0 ? channels : undefined;
}
