import type React from "react";
import { useState } from "react";
import type { Platform } from "@lurkloot/shared/models";
import { cn } from "./primitives";
import type { WorkspaceRail } from "./shell";
import type { StatusStrip } from "./statusStrip";
import { TooltipScope } from "./tooltip";
import { ViewToolbarSlotContext } from "./viewToolbar";

// What the compact frame (compactFrame.tsx) and the window frame
// (windowFrame.tsx) are both built from. Popup.tsx fills in FrameProps without
// knowing which of the two draws them; nothing here knows either.

type RailProps = React.ComponentProps<typeof WorkspaceRail>;

/** What every frame draws, whatever its shape. */
export interface FrameProps extends Omit<FrameRootProps, "kind" | "className"> {
  // The rail without what only one frame has.
  rail: Omit<
    RailProps,
    | "onOpenInTab"
    | "sidebar"
    | "account"
    | "hostViews"
    | "hostView"
    | "onHostViewChange"
    | "combineDropViews"
  >;
  // Each frame places the status strip itself.
  status: Omit<React.ComponentProps<typeof StatusStrip>, "inHeader">;
  // The view's title, and an action beside it.
  title: string;
  titleAction: React.ReactNode;
}

interface FrameRootProps {
  kind: "popup" | "window";
  className: string;
  dir: "ltr" | "rtl";
  platform: Platform;
  viewId: string;
  // Nothing in the frame can be used: only the overlay, above it, can.
  inert: boolean;
  overlay?: React.ReactNode;
  children: React.ReactNode;
}

export function FrameRoot({
  kind,
  className,
  dir,
  platform,
  viewId,
  inert,
  overlay,
  children,
}: FrameRootProps): React.ReactElement {
  const content = <TooltipScope>{children}</TooltipScope>;
  return (
    <main
      dir={dir}
      data-platform={platform}
      data-view={viewId}
      // The frame's own mark resets the type steps for a popup in a document a
      // window frame marked, and names the group window-only styles below it
      // match.
      data-frame={kind}
      className={className}
    >
      {/* Without a tour there is no wrapper, so the frame's DOM (which the store
      artwork styles as `main > nav`) is as it always was. */}
      {inert ? (
        <div inert className="contents">
          {content}
        </div>
      ) : (
        content
      )}
      {overlay}
    </main>
  );
}

/** Everything beside the rail: the status above every view, so what is being
 * farmed is never more than a glance away, then the view's title row and the
 * view. */
export function FrameContent({
  header,
  inert,
  title,
  titleAction,
  titleRowClass,
  titleClass,
  toolbarClass,
  bodyClass,
  fill = false,
  children,
}: {
  header: React.ReactNode;
  inert?: boolean;
  title: string;
  titleAction: React.ReactNode;
  titleRowClass: string;
  titleClass: string;
  toolbarClass: string;
  bodyClass: string;
  // The view fills the frame and scrolls each of its cards on its own,
  // instead of the whole view scrolling.
  fill?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  // The element a view's ViewToolbar moves its controls into.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  return (
    <div inert={inert} data-frame-content className="flex min-h-0 min-w-0 flex-1 flex-col">
      {header}

      {/* The view's title and its own controls share one row: a view hands
      them to ViewToolbar, which moves them into the slot here. */}
      <div data-title-row className={cn("flex shrink-0 items-center", titleRowClass)}>
        <h1
          className={cn(
            "font-display truncate-heading font-bold tracking-[-0.01em] text-zinc-900 dark:text-zinc-50",
            titleClass,
          )}
        >
          {title}
        </h1>
        {titleAction ? <div className="-ms-1.5 shrink-0">{titleAction}</div> : null}
        <div
          ref={setToolbarSlot}
          data-view-toolbar
          className={cn("flex min-w-0 flex-wrap items-center gap-1.5", toolbarClass)}
        />
      </div>

      <ViewToolbarSlotContext.Provider value={toolbarSlot}>
        <div
          id="popup-platform-panel"
          data-scroll-panel={fill ? undefined : ""}
          className={cn(
            "nice-scroll @container min-h-0 flex-1 text-zinc-700 dark:text-zinc-300",
            fill ? "flex flex-col overflow-hidden" : "overflow-y-auto",
          )}
        >
          <div className={cn("space-y-2 pt-2", bodyClass, fill && "flex min-h-0 flex-1 flex-col")}>
            <div className={fill ? "flex min-h-0 flex-1 flex-col gap-3" : "space-y-3"}>
              {children}
            </div>
          </div>
        </div>
      </ViewToolbarSlotContext.Provider>
    </div>
  );
}
