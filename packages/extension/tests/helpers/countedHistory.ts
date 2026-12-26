import {
  activityPageLimit,
  activityQueryMatcher,
  compareActivityRecords,
  decodeActivityCursor,
  encodeActivityCursor,
} from "@lurkloot/shared/activityHistory";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type { ActivityPage, ActivityQuery } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";

export const HISTORY_START = Date.parse("2026-08-01T00:00:00.000Z");

export function diagnosticRow(
  seconds: number,
  message: string,
  id = String(seconds).padStart(8, "0"),
  platform: Platform = "twitch",
): ActivityHistoryRecord {
  return {
    id,
    at: new Date(HISTORY_START + seconds * 1_000).toISOString(),
    category: "diagnostic",
    level: "info",
    platform,
    message,
  };
}

/** Answers `getActivity` as the extension's store does (`activityStorage.test.ts`
 * holds that one to the same rules), and counts the rows it had to read. */
export class CountedHistory {
  rows: ActivityHistoryRecord[];
  reads: Array<{ query: ActivityQuery; rowsRead: number }> = [];

  constructor(rows: readonly ActivityHistoryRecord[]) {
    this.rows = [...rows];
  }

  rowsReadFor(word?: string): number {
    return this.reads
      .filter(({ query }) => query.query === word)
      .reduce((sum, { rowsRead }) => sum + rowsRead, 0);
  }

  load(query: ActivityQuery): ActivityPage {
    const limit = activityPageLimit(query.limit);
    const matches = activityQueryMatcher(query);
    const before = query.cursor ? decodeActivityCursor(query.cursor) : undefined;
    const read = { query, rowsRead: 0 };
    this.reads.push(read);
    const events: ActivityHistoryRecord[] = [];
    for (const row of [...this.rows].sort((a, b) => compareActivityRecords(b, a))) {
      if (before && compareActivityRecords(row, { at: before[0], id: before[1] }) >= 0) continue;
      read.rowsRead += 1;
      if (matches(row) && events.push(row) > limit) {
        events.pop();
        const last = events.at(-1)!;
        return { events, nextCursor: encodeActivityCursor([last.at, last.id]) };
      }
      if (read.rowsRead === query.scanLimit)
        return { events, nextCursor: encodeActivityCursor([row.at, row.id]), partial: true };
    }
    return { events };
  }
}
