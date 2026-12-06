import type { WatchlistChannelStatus, WatchlistChannelStatusEntry } from "./models";

// How often a Watchlist is read. A live badge does not need to be fresher, and
// Kick has no batch lookup, so each read there costs a request per channel.
export const WATCHLIST_STATUS_POLL_INTERVAL_MS = 5 * 60 * 1000;

// An answer older than this is not shown: after two missed reads, or once
// reads stop (the platform was turned off), the row shows no badge rather than
// a stale one. The background job and the popup both apply it.
export const WATCHLIST_STATUS_MAX_AGE_MS = 2 * WATCHLIST_STATUS_POLL_INTERVAL_MS;

// The entry's answer while it is fresh enough to show, else undefined.
export function freshWatchlistStatus(
  entry: WatchlistChannelStatusEntry | undefined,
  now: number,
): WatchlistChannelStatus | undefined {
  if (!entry?.status) return undefined;
  const fetchedAt = Date.parse(entry.fetchedAt ?? "");
  // A stamp in the future means the clock moved backwards; it proves nothing.
  if (!Number.isFinite(fetchedAt) || fetchedAt > now) return undefined;
  return now - fetchedAt < WATCHLIST_STATUS_MAX_AGE_MS ? entry.status : undefined;
}
