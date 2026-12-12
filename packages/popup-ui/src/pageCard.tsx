import type React from "react";
import { useState } from "react";
import { useT } from "./context";
import { cn } from "./primitives";
import { ViewToolbarSlotContext } from "./viewToolbar";

/** One card of a window frame's combined page (Drops, the Watchlist): a
 * titled section whose body scrolls on its own, a `data-scroll-panel` so
 * `scrollIntoPanel` moves the right one, and its own `@container`, so a card
 * lays its rows out for its own width. */
export function PageCard({
  headingId,
  labelKey,
  count,
  toolbar = false,
  lead,
  footer,
  attributes,
  className,
  children,
}: {
  headingId: string;
  labelKey: string;
  count?: React.ReactNode;
  // The card's header holds its view's toolbar.
  toolbar?: boolean;
  // Stays in view above the scrolling body. In a card too short for both it
  // gives way, scrolling on its own, so the body never leaves the card.
  lead?: React.ReactNode;
  footer?: React.ReactNode;
  // The section's own data attributes.
  attributes?: Readonly<Record<`data-${string}`, string>>;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const t = useT();
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  return (
    <section
      data-ui="panel"
      {...attributes}
      aria-labelledby={headingId}
      tabIndex={-1}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--surface-edge)] bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
        className,
      )}
    >
      <header className="flex min-h-[46px] shrink-0 items-center gap-2 border-b border-[var(--surface-edge)] px-3.5 py-2">
        <h2
          id={headingId}
          className="font-display flex shrink-0 items-baseline gap-2 text-title font-bold text-zinc-900 dark:text-zinc-50"
        >
          {t(labelKey)}
          {count !== undefined ? (
            <span className="tabular font-mono text-meta font-medium text-zinc-400">{count}</span>
          ) : null}
        </h2>
        {toolbar ? (
          <div
            ref={setToolbarSlot}
            data-view-toolbar
            className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5"
          />
        ) : null}
      </header>
      {lead ? (
        <div
          data-card-lead
          className="nice-scroll @container min-h-0 overflow-y-auto px-2.5 pt-2.5"
        >
          {lead}
        </div>
      ) : null}
      <div
        data-scroll-panel
        className={cn(
          "nice-scroll @container flex-1 overflow-y-auto p-2.5",
          lead ? "min-h-20" : "min-h-0",
        )}
      >
        <ViewToolbarSlotContext.Provider value={toolbarSlot}>
          {children}
        </ViewToolbarSlotContext.Provider>
      </div>
      {footer}
    </section>
  );
}
