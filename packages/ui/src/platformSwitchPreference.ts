import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PLATFORM_SWITCH_KEY, type PreferenceStore } from "@lurkloot/shared/preferences";

/** The "Show the platform switch" preference. Only a window frame with an
 * account switcher (`accounts`) offers it: everywhere else the platform
 * switch is always there. Off until the stored value says otherwise. */
export interface PlatformSwitchPreference {
  // The host has an account switcher, so the choice means something.
  available: boolean;
  shown: boolean;
  setShown(shown: boolean): void;
}

export function usePlatformSwitchPreference(
  store: Pick<PreferenceStore, "getStorage" | "setStorage">,
  available: boolean,
  preview: boolean,
): PlatformSwitchPreference {
  const [shown, setShownState] = useState(false);

  const revision = useRef(0);
  const readSaved = useCallback(
    async (edit: number) => {
      const values = await store.getStorage(PLATFORM_SWITCH_KEY);
      if (edit === revision.current) setShownState(values[PLATFORM_SWITCH_KEY] === true);
    },
    [store],
  );

  useEffect(() => {
    if (!available || preview) return;
    void readSaved(revision.current).catch(() => {});
    return () => {
      revision.current++;
    };
  }, [readSaved, available, preview]);

  const setShown = useCallback(
    (next: boolean) => {
      setShownState(next);
      if (preview) return;
      const edit = ++revision.current;
      // The server adapter serializes saves and reads its last committed value.
      void store
        .setStorage({ [PLATFORM_SWITCH_KEY]: next })
        .catch(() => {
          if (edit === revision.current) return readSaved(edit);
        })
        .catch(() => {});
    },
    [store, preview, readSaved],
  );

  return useMemo(
    () => ({ available, shown: available && shown, setShown }),
    [available, shown, setShown],
  );
}
