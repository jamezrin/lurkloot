import type { ChannelPointsBalances } from "./models";

// How often each Watchlist channel's balance is asked for. A balance the
// platform sent by itself in the meantime pushes the next ask back.
export const CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS = 60 * 60 * 1000;

// Past two missed reads a balance is shown with its age: the reads failed, or
// stopped for the daily pause or because the platform is off.
const CHANNEL_POINTS_BALANCE_FRESH_MS = 2 * CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS;

/** What a Watchlist row says of the account's channel points. */
export type ChannelPointsBalanceView =
  // No answer yet.
  | { kind: "unread" }
  // The channel has no channel points.
  | { kind: "none" }
  // `since` is when the balance was read, set when it may no longer hold.
  | { kind: "balance"; points: number; since?: string };

export function channelPointsBalanceView(
  balances: ChannelPointsBalances | undefined,
  login: string,
  now: number,
): ChannelPointsBalanceView {
  const entry = balances?.channels[login.trim().toLowerCase()];
  if (entry?.noPoints) return { kind: "none" };
  if (entry?.points === undefined) return { kind: "unread" };
  const { points, fetchedAt, checkedAt } = entry;
  const age = now - Date.parse(fetchedAt ?? "");
  const current = fetchedAt === checkedAt && age < CHANNEL_POINTS_BALANCE_FRESH_MS;
  // A stamp later than now (the clock moved back) gives no age to show.
  return {
    kind: "balance",
    points,
    ...(fetchedAt && age >= 0 && !current ? { since: fetchedAt } : {}),
  };
}
