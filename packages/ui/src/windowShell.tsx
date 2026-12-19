import type React from "react";
import { useCallback, useState } from "react";
import { SIDEBAR_STORAGE_KEY } from "@lurkloot/shared/preferences";
import { usePopupRuntime } from "./context";

export function useSidebarCollapsed(expandByDefault: boolean): [boolean, () => void] {
  const { adapter } = usePopupRuntime();
  const [choice, setChoice] = useState<"collapsed" | "expanded" | null>(null);
  const collapsed = choice ? choice === "collapsed" : !expandByDefault;
  const toggle = useCallback(() => {
    const next = collapsed ? "expanded" : "collapsed";
    setChoice(next);
    void adapter.setStorage({ [SIDEBAR_STORAGE_KEY]: next }).catch(() => {});
  }, [collapsed, adapter]);
  return [collapsed, toggle];
}

/** A window frame's header, across the top of the content: what the platform
 * shown is farming, next to the app's logo, with that platform's farming switch
 * at its far end. It is the same in every host: what only one host has, such as
 * accounts, goes in the sidebar, as does picking the platform. */
export function WindowHeader({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <header
      data-ui="header"
      data-window-header
      className="flex min-h-[60px] shrink-0 items-center border-b border-[var(--surface-edge)] bg-[var(--surface)] px-4 py-1.5"
    >
      {children}
    </header>
  );
}
