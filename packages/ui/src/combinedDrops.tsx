import type React from "react";
import { useState, useSyncExternalStore } from "react";
import { NotInQueueSlotContext } from "./queue";
import { PageCard } from "./pageCard";

// The viewport from which a window frame combines the drops views. Narrower,
// the window gets the popup's own layout: Queue, Completed and Games as
// separate views. A viewport query, not a container one, because it decides
// which rail entries exist, outside any one panel.
export const COMBINED_DROPS_MEDIA_QUERY = "(min-width: 1280px)";

function subscribeToCombinedDropsQuery(onChange: () => void): () => void {
  if (typeof matchMedia !== "function") return () => undefined;
  const query = matchMedia(COMBINED_DROPS_MEDIA_QUERY);
  query.addEventListener?.("change", onChange);
  return () => query.removeEventListener?.("change", onChange);
}

function combinedDropsQueryMatches(): boolean {
  return typeof matchMedia === "function" && matchMedia(COMBINED_DROPS_MEDIA_QUERY).matches;
}

/** Whether the viewport is wide enough for a window frame's combined pages:
 * the drops page here, and the Watchlist's channels beside its streaks. */
export function useCombinedDropsViewport(): boolean {
  return useSyncExternalStore(
    subscribeToCombinedDropsQuery,
    combinedDropsQueryMatches,
    () => false,
  );
}

/** The window frame's drops page: Queue, Games and Completed as cards on one
 * page, instead of behind rail entries of their own.
 *
 * The page fills the window, which does not scroll: each card scrolls on its
 * own, each body a `data-scroll-panel` so `scrollIntoPanel` moves the right
 * one. The campaigns outside the queue (action required, skipped, upcoming)
 * stay in view at the foot of the Queue card, scrolling on their own past 45%
 * of it, and take no room when there are none.
 *
 * With room for it (the page's container from 92rem, a wide screen) the
 * three cards stand side by side, each the page's height. Narrower, which is
 * most screens, the Queue takes the larger share and Games and Completed stack
 * beside it, each only as tall as its content, sharing the height when both
 * overflow: three equal columns left the short Games and Completed lists in
 * mostly empty full-height cards and squeezed the Queue's rows.
 *
 * 92rem stays below the container's width just past each of the page's zoom
 * steps (window.css, from 2200px and 3000px), so widening the window
 * never drops it back to two columns.
 *
 * Each card body is its own `@container`, so a card lays its rows out for its
 * own width. Each view puts its toolbar (All campaigns/Only ones I pick,
 * All/Selected, Finished/Expired) in its card's header, not the page's title row. It is
 * only shown from `COMBINED_DROPS_MEDIA_QUERY` up. */
export function CombinedDropsPage({
  queue,
  games,
  completed,
  queueCount,
  gamesCount,
  completedCount,
}: {
  queue: React.ReactNode;
  games: React.ReactNode;
  completed: React.ReactNode;
  queueCount?: number;
  gamesCount?: number;
  completedCount?: number;
}): React.ReactElement {
  const [notInQueueSlot, setNotInQueueSlot] = useState<HTMLElement | null>(null);
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div
        data-drops-page
        className="@[92rem]:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)] grid min-h-0 flex-1 grid-cols-[minmax(0,1.7fr)_minmax(24rem,1fr)] grid-rows-[minmax(0,1fr)] gap-4"
      >
        <DropsCard
          section="queue"
          labelKey="navQueue"
          count={queueCount}
          toolbar
          footer={
            // The end of the queue stays in view below its list. Empty, it
            // takes no room.
            <div
              ref={setNotInQueueSlot}
              data-scroll-panel
              data-queue-tail
              className="nice-scroll @container max-h-[45%] shrink-0 space-y-1 overflow-y-auto border-t border-[var(--surface-edge)] bg-zinc-50/70 px-2.5 py-2 empty:hidden dark:bg-white/[0.02]"
            />
          }
        >
          <NotInQueueSlotContext.Provider value={notInQueueSlot}>
            <div className="space-y-3">{queue}</div>
          </NotInQueueSlotContext.Provider>
        </DropsCard>
        <div data-drops-aside className="@[92rem]:contents flex min-h-0 min-w-0 flex-col gap-4">
          <DropsCard section="games" labelKey="navGames" count={gamesCount} toolbar fitContent>
            {games}
          </DropsCard>
          <DropsCard
            section="completed"
            labelKey="navCompleted"
            count={completedCount}
            toolbar
            fitContent
          >
            {completed}
          </DropsCard>
        </div>
      </div>
    </div>
  );
}

function DropsCard({
  section,
  fitContent = false,
  ...card
}: {
  section: "queue" | "games" | "completed";
  labelKey: string;
  count?: number;
  toolbar?: boolean;
  // Stacked, the card is only as tall as its content.
  fitContent?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <PageCard
      {...card}
      headingId={`drops-section-${section}`}
      attributes={{ "data-drops-section": section }}
      // Grows from nothing and stops at its content's height, so a short
      // list leaves its space to the card under it; side by side, every
      // card is the page's height.
      className={fitContent ? "@[92rem]:max-h-none max-h-fit flex-1 basis-0" : undefined}
    />
  );
}
