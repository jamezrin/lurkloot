import type { WatchStreakEntry, WatchStreakStream } from "@lurkloot/shared/models";

// Twitch's own list of the viewer's watch streaks (#1272), as its web client
// reads it. `ALL` is every streak; `NEEDS_PROGRESS` is the ones that still need
// a watch, which it can also say of a channel that has just gone offline. Needs
// the viewer's sign-in but no Client-Integrity
// (docs/spikes/twitch-watch-crediting.md, "Watch streaks").
export const WATCH_STREAKS_OPERATION = "BatchGetWatchStreaks";
export const WATCH_STREAKS_QUERY = `query BatchGetWatchStreaks($filter: WatchStreakFilter) {
  currentUser { id }
  batchGetWatchStreaks(filter: $filter) {
    channel {
      id
      displayName
      owner { id login profileImageURL(width: 70) }
      stream { id createdAt game { id name } }
    }
    value
    achievedAt
  }
}`;

interface TwitchWatchStreakRow {
  channel?: {
    id?: string;
    displayName?: string;
    owner?: { login?: string; profileImageURL?: string } | null;
    stream?: {
      id?: string;
      createdAt?: string;
      game?: { id?: string; name?: string } | null;
    } | null;
  } | null;
  value?: number | string | null;
  achievedAt?: string | null;
}

export interface TwitchWatchStreaksData {
  currentUser?: { id?: string } | null;
  batchGetWatchStreaks?: unknown;
}

function streamOf(row: TwitchWatchStreakRow): WatchStreakStream | undefined {
  const stream = row.channel?.stream;
  if (!stream?.id) return undefined;
  return {
    broadcastId: String(stream.id),
    ...(stream.createdAt ? { startedAt: stream.createdAt } : {}),
    ...(stream.game?.id ? { gameId: String(stream.game.id) } : {}),
    ...(stream.game?.name ? { gameName: stream.game.name } : {}),
  };
}

function parseRow(row: TwitchWatchStreakRow | null, due: boolean): WatchStreakEntry | undefined {
  const channel = row?.channel;
  const login = channel?.owner?.login?.trim().toLowerCase();
  // A deleted channel has no owner; without a login it cannot be matched to a
  // setting or shown.
  if (!row || !channel?.id || !login) return undefined;
  const count = row.value == null || row.value === "" ? Number.NaN : Number(row.value);
  if (!Number.isSafeInteger(count) || count < 0) return undefined;
  const stream = streamOf(row);
  const imageUrl = channel.owner?.profileImageURL;
  return {
    channelId: String(channel.id),
    login,
    ...(channel.displayName ? { displayName: channel.displayName } : {}),
    ...(imageUrl?.startsWith("https://") ? { imageUrl } : {}),
    count,
    ...(row.achievedAt ? { countedAt: row.achievedAt } : {}),
    due,
    ...(stream ? { stream } : {}),
  };
}

// Merges the two filters into one entry per channel. An unreadable row is
// skipped, so one bad channel never costs the rest of the list.
export function parseTwitchWatchStreaks(all: unknown, due: unknown): WatchStreakEntry[] {
  const entries = new Map<string, WatchStreakEntry>();
  for (const [rows, isDue] of [
    [all, false],
    [due, true],
  ] as const) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows as (TwitchWatchStreakRow | null)[]) {
      const entry = parseRow(row, isDue);
      if (entry) entries.set(entry.channelId, entry);
    }
  }
  return [...entries.values()];
}
