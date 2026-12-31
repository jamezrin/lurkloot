import type React from "react";
import { FrameContent, type FrameProps, FrameRoot } from "./frame";
import { WorkspaceRail } from "./shell";
import { StatusStrip } from "./statusStrip";

// The popup's own frame. Kept as one constant so a test can hold the
// extension popup to it byte for byte.
// overflow-clip, not hidden: a hidden box can still be scrolled by script,
// and nothing may move the frame itself.
// contain-strict: the frame's size never depends on what is inside it, so
// a change inside never makes the extension popup re-lay-out and
// re-measure the whole document to resize its window.
// popup.css sets --popup-width and --popup-height for the size chosen in
// Settings; anywhere else the frame is 720x600.
export const POPUP_FRAME_CLASS =
  "group/frame @container relative flex h-[var(--popup-height,600px)] w-[var(--popup-width,720px)] max-w-full overflow-clip [contain:strict] border border-zinc-200/80 bg-zinc-50 shadow-2xl shadow-black/30 dark:border-zinc-800 dark:bg-zinc-950";

/** The popup's own frame: the extension's toolbar popup, the in-page panel, the
 * site demo and the onboarding tour. */
export function CompactFrame({
  rail,
  status,
  title,
  titleAction,
  onOpenInTab,
  children,
  ...root
}: FrameProps & {
  // Moves the popup to a browser tab, where the host has one to move to.
  onOpenInTab?(): void;
}): React.ReactElement {
  return (
    <FrameRoot {...root} kind="popup" className={POPUP_FRAME_CLASS}>
      <WorkspaceRail {...rail} onOpenInTab={onOpenInTab} />
      <FrameContent
        header={<StatusStrip {...status} />}
        title={title}
        titleAction={titleAction}
        titleRowClass="gap-2 px-3 pt-2.5"
        titleClass="text-[15px]"
        toolbarClass="flex-1"
        bodyClass="px-3 pb-3"
      >
        {children}
      </FrameContent>
    </FrameRoot>
  );
}

// The popup's size and surface before there is anything to show: the frame's
// own loading state, and the tour host's while it asks whether a tour is due.
// A window frame fills its page instead: WindowLoading.
export function PopupLoadingShell({
  dir,
  children,
}: {
  dir: "ltr" | "rtl";
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <main
      dir={dir}
      className="grid h-[var(--popup-height,600px)] w-[var(--popup-width,720px)] max-w-full place-items-center border border-zinc-200 bg-zinc-50 text-sm font-semibold text-zinc-500 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400"
      data-platform="twitch"
    >
      {children}
    </main>
  );
}
