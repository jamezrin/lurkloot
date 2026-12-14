import type React from "react";
import { useLayoutEffect } from "react";
import type { Platform, PlatformAuthHealth } from "@lurkloot/shared/models";
import { useCombinedDropsViewport } from "./combinedDrops";
import { FrameContent, type FrameProps, FrameRoot } from "./frame";
import { cn } from "./primitives";
import type { PopupHostSettingsGroup } from "./hostSettings";
import { type PopupHostView, WorkspaceRail } from "./shell";
import { StatusStrip } from "./statusStrip";
import { AccountSwitcher, useSidebarCollapsed, WindowHeader } from "./windowShell";

/** A full-window frame instead of the popup's fixed 720x600 one, for a host
 * that runs in a whole browser tab (the CLI app, the extension's app tab). The
 * same views render in it; the host can add destinations of its own to the
 * rail. */
export interface PopupWindowFrame {
  // The host's own destinations, after Activity and Settings in the rail.
  hostViews?: readonly PopupHostView[];
  // The host view the status line's Sign in action opens. Without it the
  // action opens the platform's sign-in page, as in the extension.
  signInView?: string;
  // The host's own groups of settings, after Appearance in General. Search
  // finds them like any other entry.
  settingsGroups?: readonly PopupHostSettingsGroup[];
  // On a wide viewport (COMBINED_DROPS_MEDIA_QUERY), Completed and Games
  // join the Queue on one drops page, beside the queue instead of behind
  // their own rail entries. Asking for either view then opens the Queue at
  // that section. A narrower window keeps the popup's three views.
  combineDropViews?: boolean;
  // Without a saved choice or host default, follow the viewport.
  initialSidebar?: "expanded" | "collapsed";
  // The host view that manages accounts. With it the foot of the sidebar
  // carries an account block for the platform shown, whose menu lists the
  // accounts and opens that view, in place of the view's own rail entry and
  // of the platform switch.
  accountsView?: string;
  // The account the host shows, where a platform can have several. Its platform
  // is then the one shown, and `key` is that account's in a snapshot's
  // `accountKeys`. A new one empties what the frame holds of the last account.
  selection?: PopupAccountSelection;
  // With `selection`: the user picked a platform. The host chooses its account.
  onPlatformChange?(platform: Platform): void;
}

export interface PopupAccountSelection {
  key: string;
  platform: Platform;
}

// How many window frames are drawn in each document: the root's mark is
// removed only when the last one goes.
const windowFrameCounts = new WeakMap<HTMLElement, number>();

function markWindowFrame(root: HTMLElement): () => void {
  windowFrameCounts.set(root, (windowFrameCounts.get(root) ?? 0) + 1);
  root.dataset.frame = "window";
  return () => {
    const left = (windowFrameCounts.get(root) ?? 1) - 1;
    windowFrameCounts.set(root, left);
    if (left === 0) delete root.dataset.frame;
  };
}

/** What a window frame decides for the views in it, and its mark on the
 * document. Called whether or not the host passed a frame: without one nothing
 * is wide or combined, and the document is left alone. */
export function useWindowFrameLayout(windowFrame: PopupWindowFrame | undefined): {
  // A window frame on a wide viewport (COMBINED_DROPS_MEDIA_QUERY).
  wide: boolean;
  combineDropViews: boolean;
} {
  const wideViewport = useCombinedDropsViewport();
  const inWindowFrame = Boolean(windowFrame);
  // The window frame's type steps are set on the root element (styles.css),
  // so menus and tooltips portalled to the body read them too. Before paint,
  // so the first frame is not drawn at the popup's sizes. Counted, so the
  // mark stays while any window frame in the document is still drawn.
  useLayoutEffect(() => {
    if (!inWindowFrame || typeof document === "undefined") return;
    return markWindowFrame(document.documentElement);
  }, [inWindowFrame]);
  const wide = inWindowFrame && wideViewport;
  return { wide, combineDropViews: wide && Boolean(windowFrame?.combineDropViews) };
}

const WINDOW_FRAME_CLASS =
  "group/frame @container relative flex h-dvh w-full overflow-clip [contain:strict] bg-zinc-50 dark:bg-zinc-950";
// In the window frame, a view's title row and body share one column, so a
// wide screen gets a margin instead of rows stretched edge to edge. Every
// page's column starts at the same edge, next to the sidebar, so the title
// stays put when the page changes: centring columns of different widths made
// it jump sideways. The combined pages (Drops, and the Watchlist's channels
// beside its streaks) are wider: they hold more than one card across.
const WINDOW_CONTENT_CLASS = "w-full max-w-[64rem]";
const WINDOW_COMBINED_CONTENT_CLASS = "w-full max-w-[120rem]";

/** The full-window frame, the same in every host: a collapsible sidebar, a
 * header with the farming status, and the view under it. */
export function WindowFrame({
  rail,
  status,
  title,
  titleAction,
  windowFrame,
  wide,
  combineDropViews,
  combinedPage,
  hostView,
  onHostViewChange,
  accountAuthOf,
  platformSwitch,
  children,
  ...root
}: FrameProps & {
  windowFrame: PopupWindowFrame;
  wide: boolean;
  combineDropViews: boolean;
  // The view is laid out as cards that fill the window.
  combinedPage: boolean;
  // The host's own destination that is open, if any.
  hostView?: string;
  onHostViewChange(id: string): void;
  accountAuthOf(platform: Platform): PlatformAuthHealth | undefined;
  // Show the platform switch beside the account block too.
  platformSwitch?: boolean;
}): React.ReactElement {
  const [collapsed, toggleCollapsed] = useSidebarCollapsed(
    windowFrame.initialSidebar ? windowFrame.initialSidebar === "expanded" : wide,
  );
  const { accountsView } = windowFrame;
  const contentClass = combinedPage ? WINDOW_COMBINED_CONTENT_CLASS : WINDOW_CONTENT_CLASS;
  return (
    <FrameRoot {...root} kind="window" className={WINDOW_FRAME_CLASS}>
      <WorkspaceRail
        {...rail}
        sidebar={{ collapsed, onToggleCollapsed: toggleCollapsed }}
        // The account block opens the accounts view, so it needs no entry of
        // its own.
        hostViews={windowFrame.hostViews?.filter((entry) => entry.id !== accountsView)}
        hostView={hostView}
        onHostViewChange={onHostViewChange}
        combineDropViews={combineDropViews}
        platformSwitch={platformSwitch}
        account={
          accountsView ? (
            <AccountSwitcher
              platform={rail.platform}
              authOf={accountAuthOf}
              collapsed={collapsed}
              selected={hostView === accountsView}
              onPick={rail.onPlatformChange}
              onManage={() => onHostViewChange(accountsView)}
            />
          ) : undefined
        }
      />
      <FrameContent
        header={
          <WindowHeader>
            <StatusStrip {...status} inHeader />
          </WindowHeader>
        }
        title={title}
        titleAction={titleAction}
        // Every page's title row is one height, whatever controls it carries,
        // so the content below starts at the same line on every page. The row
        // has nothing after the controls, so when they do not fit beside the
        // title they wrap onto a row of their own rather than being clipped.
        titleRowClass={cn("min-h-[52px] flex-wrap gap-x-3 gap-y-2 px-4 pt-3", contentClass)}
        titleClass="text-[19px]"
        toolbarClass="flex-[1_1_auto]"
        bodyClass={cn("px-4 pb-4", contentClass)}
        fill={combinedPage}
      >
        {children}
      </FrameContent>
    </FrameRoot>
  );
}
