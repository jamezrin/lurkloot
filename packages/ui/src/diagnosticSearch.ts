import { useEffect, useState } from "react";
import { DEFAULT_ACTIVITY_PAGE_LIMIT } from "@lurkloot/shared/activityHistory";
import type { ActivityPage, ActivityQuery } from "@lurkloot/shared/messages";

// A day of diagnostics is tens of thousands of rows, and a word that few of them
// have is only found by reading them all. So the popup asks for them a slice at a
// time: a search nobody waits for any more ends with the slice it is at, one that
// was cut off goes on where it was, and the background keeps nothing between them.

/** The rows one request reads, about 50 ms of the background's time. A look for
 * new rows reads as many: at 11,000 rows an hour, a large account's rate, they
 * reach back ten minutes, so rows a long check stored late are among them. */
export const SEARCH_SLICE_ROWS = 2_000;
const LOOK_INTERVAL_MS = 5_000;
/** After this long without a look, new rows may not fit in one slice any more
 * (a frozen tab), so the search starts over. */
const START_OVER_AFTER_MS = 2 * 60_000;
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
 * Answers false when it ended early, because `isWanted` said no. `position` keeps up
 * with what was shown, so a caller can go on from there, also after a failure. */
export async function readHistoryPage(
  read: ReadHistory,
  show: (page: ActivityPage) => void,
  isWanted: () => boolean,
  position: PagePosition,
): Promise<boolean> {
  for (;;) {
    const page = await read({
      cursor: position.cursor,
      limit: position.missing,
      scanLimit: SEARCH_SLICE_ROWS,
    });
    if (!isWanted()) return false;
    position.cursor = page.nextCursor;
    position.missing -= page.events.length;
    const complete = !page.partial || position.missing <= 0;
    if (complete || page.events.length > 0) show(page);
    if (complete) return true;
  }
}

/** Searches the history for one page of matches, then looks for new ones every
 * five seconds. Returns what stops it. */
export function startDiagnosticSearch(host: {
  read: ReadHistory;
  show(page: ActivityPage, kind: "refresh" | "page"): void;
  // The first page is complete, or there is no more to find.
  onAnswered(): void;
  // Something else reads or changes the list, so the search waits for it.
  isPaused(): boolean;
}): () => void {
  let unread: PagePosition | undefined = historyPage();
  let lastLookAt = Date.now();
  let sentAt: number | undefined;
  let newestLook = 0;

  const look = async (): Promise<void> => {
    const thisLook = ++newestLook;
    const isNewest = () => thisLook === newestLook;
    const isWanted = () => isNewest() && !host.isPaused();
    const read: ReadHistory = (part) => {
      sentAt = Date.now();
      return host.read(part);
    };
    if (Date.now() - lastLookAt > START_OVER_AFTER_MS) unread ??= historyPage();
    try {
      if (unread) {
        const show = (page: ActivityPage) => host.show(page, "page");
        if (!(await readHistoryPage(read, show, isWanted, unread))) return;
        unread = undefined;
        host.onAnswered();
      } else {
        const page = await read({
          limit: DEFAULT_ACTIVITY_PAGE_LIMIT,
          scanLimit: SEARCH_SLICE_ROWS,
        });
        if (!isWanted()) return;
        // What is below this slice was read before, so its end is no place for
        // "Load more" to start.
        host.show(page.partial ? { events: page.events } : page, "refresh");
      }
      lastLookAt = Date.now();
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
  const interval = setInterval(lookIfFree, LOOK_INTERVAL_MS);
  return () => {
    newestLook += 1;
    clearInterval(interval);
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
