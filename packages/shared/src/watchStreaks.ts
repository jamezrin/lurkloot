import type {
  EngineSettings,
  Platform,
  WatchStreakAttempt,
  WatchStreakDayOutcome,
  WatchStreakDefault,
  WatchStreakEntry,
  WatchStreakList,
} from "./models";
import { isChannelBlocked } from "./blockedChannels";
import { localDayKey, shiftDayKey } from "./watchStreakHistory";

// Which channels' watch streaks Lurkloot keeps (#1272). The engine, the popup
// and the CLI all ask here, so a flame always shows what the engine will do.

export const WATCH_STREAK_DEFAULTS: readonly WatchStreakDefault[] = ["picked", "watchlist", "all"];

export interface WatchStreakChoice {
  watchStreakDefault: WatchStreakDefault;
  // Channels the user turned on by hand, as lowercase logins.
  watchStreakChannels: readonly string[];
  // Channels the user turned off by hand. Wins over the list above.
  watchStreakIgnoredChannels: readonly string[];
  watchlistChannels: readonly string[];
  // The platform's blocked channels. Wins over everything above.
  excludedChannels?: readonly string[];
}

const normalized = (login: string) => login.trim().toLowerCase();

// A channel the user switched by hand stays as they set it. The default decides
// the rest.
export function keepsWatchStreak(choice: WatchStreakChoice, login: string): boolean {
  const channel = normalized(login);
  if (!channel || choice.watchStreakIgnoredChannels.includes(channel)) return false;
  if (isChannelBlocked(choice.excludedChannels, channel)) return false;
  if (choice.watchStreakChannels.includes(channel)) return true;
  if (choice.watchStreakDefault === "all") return true;
  return choice.watchStreakDefault === "watchlist" && choice.watchlistChannels.includes(channel);
}

// The settings one click on a flame changes: the channel ends up in exactly one
// of the two lists, so the click survives a later change of the default.
export function setWatchStreakKept(
  choice: WatchStreakChoice,
  login: string,
  kept: boolean,
): { watchStreakChannels: string[]; watchStreakIgnoredChannels: string[] } {
  const channel = normalized(login);
  const without = (list: readonly string[]) => list.filter((entry) => entry !== channel);
  const watchStreakChannels = without(choice.watchStreakChannels);
  const watchStreakIgnoredChannels = without(choice.watchStreakIgnoredChannels);
  if (channel) (kept ? watchStreakChannels : watchStreakIgnoredChannels).push(channel);
  return { watchStreakChannels, watchStreakIgnoredChannels };
}

// The user's streak choices on a platform, or undefined where its settings have
// none.
export function watchStreakChoiceFor(
  settings: Pick<EngineSettings, "platform">,
  platform: Platform,
): WatchStreakChoice | undefined {
  const block = settings.platform[platform];
  return "watchStreakDefault" in block ? block : undefined;
}

// Whether any channel could have its streak kept.
export function keepsAnyWatchStreak(choice: WatchStreakChoice | undefined): boolean {
  if (!choice) return false;
  if (choice.watchStreakDefault === "all") return true;
  return [...choice.watchStreakChannels, ...choice.watchlistChannels].some((login) =>
    keepsWatchStreak(choice, login),
  );
}

// A list this old is not used: its streams may be over, and nothing is sent on
// it. The engine then pauses streaks and the popup says so.
export const WATCH_STREAK_LIST_MAX_AGE_MS = 15 * 60_000;
// A streak counts as being kept this long after its last event. They go out
// about once a minute.
const WATCH_STREAK_KEEPING_MS = 150_000;

export type WatchStreakRowStatus = "keeping" | "due" | "counted" | "offline" | "not_confirmed";

export interface WatchStreakRow {
  // Lowercase.
  login: string;
  displayName?: string;
  imageUrl?: string;
  // The platform's own count. 0 for a Watchlist channel without a streak.
  count: number;
  // When the platform last counted a stream toward it. Unset when it never has.
  countedAt?: string;
  kept: boolean;
  // On the platform's blocked channels, so never kept whatever its flame says.
  blocked: boolean;
  status: WatchStreakRowStatus;
  // Whether the account follows the channel. Unset while unknown.
  followed?: boolean;
}

// The account's streaks and the Watchlist channels without one: the ones being
// kept now, the ones that are due, then the rest by count. A click on a flame
// never moves its row. Undefined while the list is missing or too old.
export function watchStreakRows(
  list: WatchStreakList | undefined,
  attempts: readonly WatchStreakAttempt[],
  choice: WatchStreakChoice,
  now: number,
): WatchStreakRow[] | undefined {
  if (!list?.fetchedAt || !(now - Date.parse(list.fetchedAt) < WATCH_STREAK_LIST_MAX_AGE_MS))
    return undefined;
  const listed = new Set(list.entries.map(({ login }) => login));
  const entries: Array<Omit<WatchStreakEntry, "channelId"> & { channelId?: string }> = [
    ...list.entries.filter(
      ({ count, login }) => count > 0 || choice.watchlistChannels.includes(login),
    ),
    ...choice.watchlistChannels
      .filter((login) => !listed.has(login))
      .map((login) => ({ login, count: 0, due: true })),
  ];
  return entries
    .map((entry) => {
      const attempt = attempts.find(
        ({ accountId, channelId, broadcastId, startCountedAt }) =>
          accountId === list.accountId
          && channelId === entry.channelId
          && broadcastId === entry.stream?.broadcastId
          && startCountedAt === entry.countedAt,
      );
      const sending =
        entry.due
        && attempt?.outcome === "pending"
        && now - Date.parse(attempt.lastSentAt ?? "") < WATCH_STREAK_KEEPING_MS;
      const kept = keepsWatchStreak(choice, entry.login);
      const { login, displayName, imageUrl, count, countedAt, followed } = entry;
      return {
        row: {
          login,
          ...(displayName ? { displayName } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          count,
          ...(countedAt ? { countedAt } : {}),
          kept,
          blocked: isChannelBlocked(choice.excludedChannels, login),
          status: rowStatus(entry, attempt, kept && sending),
          ...(followed !== undefined ? { followed } : {}),
        },
        rank: sending ? 0 : entry.due && entry.stream ? 1 : 2,
      };
    })
    .sort((left, right) => left.rank - right.rank || right.row.count - left.row.count)
    .map(({ row }) => row);
}

// Credited days with no count from the platform before a channel's streak
// reads as switched off.
export const WATCH_STREAKS_OFF_DAYS = 2;
// The newest of those days must be this recent. A credit on a channel with
// streaks on makes the platform count it, so a credited channel at 0 either
// has streaks off or broke its streak since; the older the credit, the likelier
// the second.
export const WATCH_STREAKS_OFF_RECENT_DAYS = 7;

/** Whether the channel seems to have watch streaks switched off. Twitch lets a
 * channel turn them off and still pays the watch streak's channel point bonus,
 * so Lurkloot's history credits days while Twitch's count stays at 0.
 *
 * A streak that ended and went back to 0 is not one. Twitch may keep it with
 * its last count (`countedAt`) or drop it from the list, and then the row has
 * neither. So only credited days after the platform's last count and after
 * Lurkloot's last missed day count, and the newest must be recent: a credit
 * the platform has not counted since is not explained by a break before it. */
export function watchStreaksOff(
  row: Pick<WatchStreakRow, "count" | "countedAt">,
  days: Readonly<Record<string, WatchStreakDayOutcome>> | undefined,
  now: number,
): boolean {
  if (row.count > 0) return false;
  const counted = Date.parse(row.countedAt ?? "");
  let since = Number.isFinite(counted) ? localDayKey(counted) : "";
  const entries = Object.entries(days ?? {});
  for (const [day, outcome] of entries) if (outcome === "missed" && day > since) since = day;
  const credited = entries
    .filter(([day, outcome]) => outcome === "credited" && day > since)
    .map(([day]) => day);
  if (credited.length < WATCH_STREAKS_OFF_DAYS) return false;
  const newest = credited.reduce((left, right) => (right > left ? right : left));
  return newest >= shiftDayKey(localDayKey(now), -WATCH_STREAKS_OFF_RECENT_DAYS);
}

function rowStatus(
  entry: Pick<WatchStreakEntry, "due" | "stream">,
  attempt: WatchStreakAttempt | undefined,
  keeping: boolean,
): WatchStreakRowStatus {
  if (!entry.due || attempt?.outcome === "credited") return "counted";
  if (keeping) return "keeping";
  if (attempt?.outcome === "not_confirmed") return "not_confirmed";
  return entry.stream ? "due" : "offline";
}

// How the Streaks tab shows its rows. A view choice kept with the UI's own
// preferences, never a setting: it changes nothing the engine does.
export type WatchStreakSort = "due" | "count";
export const WATCH_STREAK_SORTS: readonly WatchStreakSort[] = ["due", "count"];

export interface WatchStreakView {
  // Only channels the account follows. A channel not known to be followed is
  // left out.
  followedOnly?: boolean;
  // "due" keeps the order of watchStreakRows; "count" is the highest first.
  sort?: WatchStreakSort;
}

export function viewWatchStreakRows<Row extends WatchStreakRow>(
  rows: readonly Row[],
  { followedOnly = false, sort = "due" }: WatchStreakView,
): Row[] {
  const shown = followedOnly ? rows.filter(({ followed }) => followed === true) : [...rows];
  // Stable, so equal counts keep their order from watchStreakRows.
  return sort === "count" ? shown.sort((left, right) => right.count - left.count) : shown;
}
