import type * as React from "react";
import { LurklootMark } from "./mark";

/** A window frame's page before there is anything to show in it: the whole
 * window on the frame's own surface, with Lurkloot's mark in the middle, its
 * ring turning, and one line saying what is going on. */
export function WindowLoading({
  dir,
  turning = true,
  children,
}: {
  // Left out, the page follows the direction of the document around it.
  dir?: "ltr" | "rtl";
  // False while the page waits for the user, such as behind a sign-in dialog. That can
  // last for days, and a turning ring is drawn 60 times a second even when it is covered.
  turning?: boolean;
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <main
      dir={dir}
      // The frame's own mark, so window.css sizes this page as it sizes the
      // frame and nothing moves when one replaces the other.
      data-frame="window"
      data-window-loading
      aria-busy
      className="grid h-dvh w-full place-items-center bg-zinc-50 p-6 dark:bg-zinc-950"
    >
      <div className="lurk-loading-in flex flex-col items-center gap-5 text-center">
        <LurklootMark size={72} turning={turning} />
        <p className="font-display text-title font-semibold text-zinc-600 dark:text-zinc-400">
          {children}
        </p>
      </div>
    </main>
  );
}
