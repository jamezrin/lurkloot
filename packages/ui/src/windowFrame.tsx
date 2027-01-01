import type React from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { Menu } from "lucide-react";
import type { Platform } from "@lurkloot/shared/models";
import type { AccountEntry } from "./accountStatus";
import { useT } from "./context";
import { AccountSwitcher } from "./accountSwitcher";
import { useCombinedDropsViewport } from "./combinedDrops";
import { FrameContent, type FrameProps, FrameRoot } from "./frame";
import { cn } from "./primitives";
import type { PopupHostSettingsGroup } from "./hostSettings";
import { PhoneNavigation, type PopupHostView, WorkspaceRail } from "./shell";
import { TooltipScope } from "./tooltip";
import { StatusStrip } from "./statusStrip";
import { useSidebarCollapsed, WindowHeader } from "./windowShell";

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
  // The host styles a temporary drawer instead of saving the sidebar width.
  drawer?: boolean;
  sidebarFooter?: React.ReactNode;
  // A dialog of the host's lies over the window until the user answers, which can take
  // days. The loading screen stands still behind it.
  covered?: boolean;
  // Without a saved choice or host default, follow the viewport.
  initialSidebar?: "expanded" | "collapsed";
  // The host's accounts. With them the top of the sidebar has the account
  // switcher, in place of the platform switch and of their view's own rail entry.
  accounts?: {
    // The host view that manages them, which the switcher opens.
    view: string;
    // Undefined until they are read. A platform's signed-out stand-in is none.
    entries: readonly AccountEntry[] | undefined;
    // The id of the one shown.
    selected?: string;
    // False when that account has nothing to show and another stays on screen.
    // The view opens then.
    onSelect(id: string): boolean;
    // The user asked to add an account, and the view was opened for it.
    onAdd(): void;
  };
  // The account the host shows, where a platform can have several. Its platform
  // is then the one shown, and `key` is that account's in a snapshot's
  // `accountKeys`. A new one empties what the frame holds of the last account.
  selection?: PopupAccountSelection;
  // With `selection`: the user picked a platform, on the platform switch kept
  // beside the accounts. The host chooses its account.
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
  // Show the platform switch beside the account switcher too.
  platformSwitch?: boolean;
}): React.ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const drawer = windowFrame.drawer;
  const [savedCollapsed, toggleSaved] = useSidebarCollapsed(
    windowFrame.initialSidebar ? windowFrame.initialSidebar === "expanded" : wide,
  );
  const collapsed = drawer ? !open : savedCollapsed;
  const close = () => setOpen(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!drawer && open) setOpen(false);
    if (drawer && open) {
      dialog.current?.showModal();
      dialog.current?.querySelector<HTMLElement>("[data-phone-close]")?.focus();
    } else if (wasOpen.current) {
      // The header can receive focus again once React has removed inert.
      trigger.current?.focus();
    }
    wasOpen.current = Boolean(drawer && open);
  }, [drawer, open]);
  const { accounts } = windowFrame;
  const contentClass = combinedPage ? WINDOW_COMBINED_CONTENT_CLASS : WINDOW_CONTENT_CLASS;
  const sidebar = (
    <WorkspaceRail
      {...rail}
      onViewChange={(view) => {
        close();
        rail.onViewChange(view);
      }}
      sidebar={{
        drawer,
        collapsed,
        footer: windowFrame.sidebarFooter,
        onToggleCollapsed: drawer ? () => setOpen(!open) : toggleSaved,
      }}
      // The account switcher opens the accounts' view, so it needs no entry of
      // its own.
      hostViews={windowFrame.hostViews?.filter((entry) => entry.id !== accounts?.view)}
      hostView={hostView}
      onHostViewChange={(id) => {
        close();
        onHostViewChange(id);
      }}
      combineDropViews={combineDropViews}
      platformSwitch={platformSwitch}
      account={
        accounts ? (
          <AccountSwitcher
            entries={accounts.entries}
            selected={accounts.selected}
            collapsed={collapsed}
            pageOpen={hostView === accounts.view}
            onSelect={(id) => {
              close();
              if (!accounts.onSelect(id)) onHostViewChange(accounts.view);
            }}
            onAdd={() => {
              close();
              onHostViewChange(accounts.view);
              accounts.onAdd();
            }}
            onManage={() => {
              close();
              onHostViewChange(accounts.view);
            }}
          />
        ) : undefined
      }
    />
  );
  return (
    <FrameRoot {...root} kind="window" className={cn(WINDOW_FRAME_CLASS, drawer && "phone-frame")}>
      {drawer ? (
        open ? (
          <dialog ref={dialog} data-phone-drawer aria-label={t("navWorkspace")} onCancel={close}>
            <button
              type="button"
              data-sidebar-backdrop
              tabIndex={-1}
              aria-label={t("appDismiss")}
              onClick={close}
            />
            <TooltipScope>{sidebar}</TooltipScope>
          </dialog>
        ) : null
      ) : (
        sidebar
      )}
      <FrameContent
        inert={drawer && open}
        header={
          <WindowHeader>
            {drawer ? (
              <button
                ref={trigger}
                type="button"
                data-phone-menu
                aria-label={t("navSidebarExpand")}
                aria-expanded={open}
                aria-controls={open ? "window-sidebar" : undefined}
                onClick={() => setOpen(true)}
                className="flex size-12 shrink-0 items-center justify-center rounded-full text-[var(--ink)]"
              >
                <Menu size={23} />
              </button>
            ) : null}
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
      {drawer ? (
        <PhoneNavigation
          combineDropViews={combineDropViews}
          current={hostView ? undefined : rail.view}
          onViewChange={(view) => {
            close();
            rail.onViewChange(view);
          }}
          open={open}
        />
      ) : null}
    </FrameRoot>
  );
}
