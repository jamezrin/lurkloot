import { useEffect, useState } from "react";
import {
  DEFAULT_ACTIVITY_PAGE_LIMIT,
  decodeActivityCursor,
} from "@lurkloot/shared/activityHistory";
import type { ActivityPage, ActivityQuery } from "@lurkloot/shared/messages";
import { DIAGNOSTIC_POLLED_ROW_LIMIT } from "./activity.logic";
import { pollWhileVisible } from "./pollWhileVisible";

// A day of diagnostics is tens of thousands of rows. A word that few of them have,
// or a platform that has few of them, fills a page only once they are all read. So
// the popup asks for them a slice at a time: a page nobody waits for any more ends
// with the slice it is at, one that was cut off goes on where it was, and the
// background keeps nothing between them.

/** The rows one request reads, about 50 ms of the background's time. */
export const HISTORY_SLICE_ROWS = 2_000;
/** How late a row can be stored: a check stores what it logs when it ends. */
const LATE_ROWS_MS = 10 * 60_000;
/** A browser that stops its background can lose an answer. The next look sends the
 * request again instead of waiting for ever. */
const LOST_ANSWER_MS = 30_000;
const TYPING_PAUSE_MS = 250;

export type ReadHistory = (
  part: Pick<ActivityQuery, "cursor" | "limit" | "scanLimit">,
) => Promise<ActivityPage>;

interface PagePosition {
  cursor?: string;
  missing: number;
}

/** A whole page, below `cursor` when there is one. */
export const historyPage = (cursor?: string): PagePosition => ({
  cursor,
  missing: DEFAULT_ACTIVITY_PAGE_LIMIT,
});

/** Reads one page, however many slices it takes, and shows what each one finds.
 * Rows older than `until` need not be read. Answers false when it ended early,
 * because `isWanted` said no. `position` keeps up with what was shown, so a caller
 * can go on from there, also after a failure. */
export async function readHistoryPage(
  read: ReadHistory,
  show: (page: ActivityPage) => void,
  isWanted: () => boolean,
  position: PagePosition,
  until = "",
): Promise<boolean> {
  for (;;) {
    const page = await read({
      cursor: position.cursor,
      limit: position.missing,
      scanLimit: HISTORY_SLICE_ROWS,
    });
    if (!isWanted()) return false;
    position.cursor = page.nextCursor;
    position.missing -= page.events.length;
    const complete =
      !page.partial
      || !page.nextCursor
      || position.missing <= 0
      || decodeActivityCursor(page.nextCursor)[0] < until;
    if (complete || page.events.length > 0) show(page);
    if (complete) return true;
  }
}

/** Reads the first page of the diagnostics, for a platform and maybe a search word,
 * then looks for new rows every five seconds while the page can be seen. Returns what
 * stops it. */
export function startDiagnosticReader(host: {
  read: ReadHistory;
  show(page: ActivityPage, kind: "refresh" | "page"): void;
  // The first page is complete, or there is no more to find.
  onComplete(): void;
  // Something else reads or changes the list, so the reader waits for it.
  isPaused(): boolean;
}): () => void {
  let firstPage: PagePosition | undefined = historyPage();
  // Every row stored before this is read, but for those stored late.
  let readUpTo = Date.now();
  // The rows of the last look, to know where new ones end.
  let known = new Set<string>();
  let sentAt: number | undefined;
  let newestLook = 0;

  const look = async (): Promise<void> => {
    const thisLook = ++newestLook;
    const startedAt = Date.now();
    const isNewest = () => thisLook === newestLook;
    const isWanted = () => isNewest() && !host.isPaused();
    const read: ReadHistory = (part) => {
      sentAt = Date.now();
      return host.read(part);
    };
    try {
      if (firstPage) {
        const show = (page: ActivityPage) => {
          for (const event of page.events) known.add(event.id);
          host.show(page, "page");
        };
        if (!(await readHistoryPage(read, show, isWanted, firstPage))) return;
        firstPage = undefined;
        host.onComplete();
        return;
      }
      // One slice, unless the last look was long ago, as in a frozen tab.
      const until = new Date(Math.min(readUpTo, startedAt) - LATE_ROWS_MS).toISOString();
      const events: ActivityPage["events"] = [];
      const collect = (page: ActivityPage) => events.push(...page.events);
      let nextCursor: string | undefined;
      // One check can store more than a page. Rows left out here would be a hole in
      // the list, and "Load more" would go from there through all that is below it.
      do {
        const position = historyPage(nextCursor);
        if (!(await readHistoryPage(read, collect, isWanted, position, until))) return;
        // Below a page that is not full, all rows were read before: its end is no
        // place for "Load more" to start.
        nextCursor = position.missing > 0 ? undefined : position.cursor;
      } while (
        nextCursor
        && events.length < DIAGNOSTIC_POLLED_ROW_LIMIT
        && !events.some((event) => known.has(event.id))
      );
      readUpTo = startedAt;
      known = new Set(events.map((event) => event.id));
      host.show({ events, nextCursor }, "refresh");
    } catch {
      // The next look goes on from here.
    } finally {
      if (isNewest()) sentAt = undefined;
    }
  };
  const lookIfFree = () => {
    if (host.isPaused()) return;
    if (sentAt === undefined || Date.now() - sentAt > LOST_ANSWER_MS) void look();
  };

  lookIfFree();
  const stopLooking = pollWhileVisible(lookIfFree);
  return () => {
    newestLook += 1;
    stopLooking();
  };
}

/** `typed` once it has not changed for a moment, and "" at once. */
export function useSettledSearch(typed: string): string {
  const [settled, setSettled] = useState(typed);
  useEffect(() => {
    if (!typed) {
      setSettled("");
      return undefined;
    }
    const timer = setTimeout(() => setSettled(typed), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  return typed && settled;
}
