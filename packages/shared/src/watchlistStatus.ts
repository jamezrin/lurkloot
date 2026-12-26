import type {
  WatchlistChannelStatus,
  WatchlistChannelStatusEntry,
  WatchlistStatusPoll,
} from "./models";

// How often a Watchlist is read. A live badge does not need to be fresher, and
// Kick has no batch lookup, so each read there costs a request per channel.
export const WATCHLIST_STATUS_POLL_INTERVAL_MS = 5 * 60 * 1000;

// How often each Watchlist channel's channel points setting is asked about.
// Streamers rarely change it, so it needs far fewer requests than the live
// badge.
export const WATCHLIST_POINTS_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Whether the Watchlist's last check found the channel with channel points
 * off. A channel never checked counts as on, and so does one no longer in
 * `watchlist`: its stored answer outlives it until the next read prunes it. */
export function channelPointsOff(
  poll: WatchlistStatusPoll | undefined,
  login: string,
  watchlist: readonly string[],
): boolean {
  const channel = login.trim().toLowerCase();
  return (
    poll?.channels[channel]?.pointsEnabled === false
    && watchlist.some((listed) => listed.trim().toLowerCase() === channel)
  );
}

// Whether the entry's channel points setting should be asked about again: it
// never has been, or the last ask is older than the interval.
export function watchlistPointsDue(
  entry: WatchlistChannelStatusEntry | undefined,
  now: number,
): boolean {
  const checked = Date.parse(entry?.pointsCheckedAt ?? "");
  // A stamp in the future means the clock moved backwards; treat it as stale.
  if (!Number.isFinite(checked) || checked > now) return true;
  return now - checked >= WATCHLIST_POINTS_CHECK_INTERVAL_MS;
}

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

// When the earliest answer in the poll that shows a badge (live, or no such
// channel) stops being fresh, or undefined when there is none. Lets a view that
// may not re-render on its own (an unchanged snapshot keeps its identity) take
// the badge down on time.
export function nextWatchlistStatusExpiry(
  poll: WatchlistStatusPoll | undefined,
  now: number,
): number | undefined {
  let next: number | undefined;
  for (const entry of Object.values(poll?.channels ?? {})) {
    const status = freshWatchlistStatus(entry, now);
    if (!status?.live && !status?.notFound) continue;
    const expiry = Date.parse(entry.fetchedAt ?? "") + WATCHLIST_STATUS_MAX_AGE_MS;
    if (next === undefined || expiry < next) next = expiry;
  }
  return next;
}
