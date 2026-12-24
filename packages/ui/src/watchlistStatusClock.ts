import { useEffect, useState } from "react";
import type { SecondChannelWatch, WatchlistStatusPoll } from "@lurkloot/shared/models";
import { secondChannelExpiry } from "@lurkloot/shared/secondChannel";
import { nextWatchlistStatusExpiry } from "@lurkloot/shared/watchlistStatus";

// The time to judge Watchlist answers by. The popup keeps an unchanged
// snapshot's identity and then does not re-render, so a live badge would stay
// up past its freshness limit; this re-renders when the earliest live answer or
// the second channel's last event (#1458) expires instead.
export function useWatchlistStatusNow(
  poll: WatchlistStatusPoll | undefined,
  secondChannel?: SecondChannelWatch,
): number {
  const [expiries, setExpiries] = useState(0);
  const now = Date.now();
  const next = Math.min(
    nextWatchlistStatusExpiry(poll, now) ?? Infinity,
    secondChannelExpiry(secondChannel, now) ?? Infinity,
  );
  const expiry = Number.isFinite(next) ? next : undefined;
  useEffect(() => {
    if (expiry === undefined) return;
    // `expiries` is a dependency so a timer that fired early schedules again.
    void expiries;
    const handle = setTimeout(
      () => setExpiries((count) => count + 1),
      Math.max(0, expiry - Date.now()),
    );
    return () => clearTimeout(handle);
  }, [expiry, expiries]);
  return now;
}
