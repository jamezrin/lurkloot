import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { COLLAPSED_SETTINGS_SECTIONS_KEY } from "./constants";
import { usePopupRuntime } from "./context";

type CollapsedMap = Readonly<Record<string, boolean | undefined>>;

export interface CollapsedSettingsSections {
  // False until the stored state has been applied. Every section folds at that
  // moment, so nothing may be scrolled to before it.
  ready: boolean;
  isCollapsed(id: string): boolean;
  setCollapsed(id: string, collapsed: boolean): void;
}

const CollapsedSettingsSectionsContext = createContext<CollapsedSettingsSections | null>(null);
export const CollapsedSettingsSectionsProvider = CollapsedSettingsSectionsContext.Provider;

export function useCollapsedSettingsSectionState(): CollapsedSettingsSections {
  const sections = useContext(CollapsedSettingsSectionsContext);
  if (!sections) throw new Error("Collapsed settings sections context is missing");
  return sections;
}

/** The sections a link to `focusGroupId` needs open. The target is a section
 * itself ("general.drops", "kick") or a group inside a platform's section
 * ("kick.watchSourcePriority"). */
function openFor(focusGroupId: string | undefined): CollapsedMap {
  if (!focusGroupId) return {};
  return { [focusGroupId]: false, [focusGroupId.split(".")[0]!]: false };
}

/** Which Settings sections are folded, for the whole view at once: stored
 * state, under what this visit changed. A section holding `focusGroupId` opens
 * for the visit without touching what the user stored for it. */
export function useCollapsedSettingsSections(
  focusGroupId: string | undefined,
): CollapsedSettingsSections {
  const { adapter, preview } = usePopupRuntime();
  const [stored, setStored] = useState<CollapsedMap | null>(preview ? {} : null);
  const [visit, setVisit] = useState({ focusGroupId, collapsed: openFor(focusGroupId) });
  if (visit.focusGroupId !== focusGroupId) {
    setVisit({ focusGroupId, collapsed: { ...visit.collapsed, ...openFor(focusGroupId) } });
  }

  useEffect(() => {
    if (preview) return;
    let mounted = true;
    void adapter
      .getStorage(COLLAPSED_SETTINGS_SECTIONS_KEY)
      .then(
        (values) => (values[COLLAPSED_SETTINGS_SECTIONS_KEY] as CollapsedMap | undefined) ?? {},
        // Unreadable state leaves every section open, and still lets a link scroll.
        () => ({}),
      )
      .then((map) => {
        if (mounted) setStored(map);
      });
    return () => {
      mounted = false;
    };
  }, [adapter, preview]);

  return useMemo(
    () => ({
      ready: stored !== null,
      isCollapsed: (id) => (visit.collapsed[id] ?? stored?.[id]) === true,
      setCollapsed(id, collapsed) {
        setVisit((current) => ({
          ...current,
          collapsed: { ...current.collapsed, [id]: collapsed },
        }));
        if (preview) return;
        void adapter.getStorage(COLLAPSED_SETTINGS_SECTIONS_KEY).then((values) => {
          const map = (values[COLLAPSED_SETTINGS_SECTIONS_KEY] as CollapsedMap | undefined) ?? {};
          void adapter.setStorage({
            [COLLAPSED_SETTINGS_SECTIONS_KEY]: { ...map, [id]: collapsed },
          });
        });
      },
    }),
    [adapter, preview, stored, visit.collapsed],
  );
}
