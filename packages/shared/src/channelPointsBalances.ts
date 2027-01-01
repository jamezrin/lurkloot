import type {
  SchedulerState,
  PlatformSettings,
  Platform,
  ChannelPointsBalanceEntry,
  ChannelPointsBalances,
} from "./models";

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

const isFresh = ({ fetchedAt, checkedAt }: ChannelPointsBalanceEntry, age: number): boolean =>
  fetchedAt === checkedAt && age < CHANNEL_POINTS_BALANCE_FRESH_MS;

export function channelPointsBalanceView(
  balances: ChannelPointsBalances | undefined,
  login: string,
  now: number,
): ChannelPointsBalanceView {
  const entry = balances?.channels[login.trim().toLowerCase()];
  if (entry?.noPoints) return { kind: "none" };
  if (entry?.points === undefined) return { kind: "unread" };
  const { points, fetchedAt } = entry;
  const age = now - Date.parse(fetchedAt ?? "");
  // A stamp later than now (the clock moved back) gives no age to show.
  return {
    kind: "balance",
    points,
    ...(fetchedAt && age >= 0 && !isFresh(entry, age) ? { since: fetchedAt } : {}),
  };
}

/** When a balance on screen reads differently with nothing new stored: one
 * starts to show its age, or an age shown moves on by a minute. */
export function nextChannelPointsBalanceChange(
  balances: ChannelPointsBalances | undefined,
  now: number,
): number | undefined {
  let next: number | undefined;
  for (const entry of Object.values(balances?.channels ?? {})) {
    const read = Date.parse(entry.fetchedAt ?? "");
    const age = now - read;
    // Without a balance, or read later than now, it shows no age.
    if (entry.points === undefined || !(age >= 0)) continue;
    const change =
      read
      + (isFresh(entry, age)
        ? CHANNEL_POINTS_BALANCE_FRESH_MS
        : (Math.floor(age / 60_000) + 1) * 60_000);
    if (next === undefined || change < next) next = change;
  }
  return next;
}

// A stable partition for selection only. Never change the user's saved order,
// or use a balance that belongs to a different account.
export function watchlistGoalOrder(
  state: SchedulerState,
  platform: Platform,
  choice: PlatformSettings,
) {
  const { watchlistChannels, channelPointGoals } = choice;
  const balances = state.channelPointsBalances?.[platform];
  const auth = state.authHealth[platform];
  const reached = new Set<string>();
  if (
    choice.deprioritizeCompletedGoals
    && balances
    && auth.status === "healthy"
    && auth.accountId === balances.accountId
  ) {
    for (const name of watchlistChannels) {
      const login = name.trim().toLowerCase();
      const goal = channelPointGoals?.[login];
      const points = balances.channels[login]?.points;
      if (goal && points !== undefined && points >= goal) reached.add(login);
    }
  }
  const last = (name: string) => reached.has(name.trim().toLowerCase());
  return {
    reached,
    channels: reached.size
      ? [...watchlistChannels.filter((name) => !last(name)), ...watchlistChannels.filter(last)]
      : watchlistChannels,
  };
}
