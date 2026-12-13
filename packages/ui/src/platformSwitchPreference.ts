import { useCallback, useEffect, useMemo, useState } from "react";
import { PLATFORM_SWITCH_KEY, type PreferenceStore } from "@lurkloot/shared/preferences";

/** The "Show the platform switch" preference. Only a window frame with an
 * account block (`accountsView`) offers it: everywhere else the platform
 * switch is always there. Off until the stored value says otherwise. */
export interface PlatformSwitchPreference {
  // The host has an account block, so the choice means something.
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

  useEffect(() => {
    if (!available || preview) return;
    let mounted = true;
    void store.getStorage(PLATFORM_SWITCH_KEY).then(
      (values) => {
        if (mounted) setShownState(values[PLATFORM_SWITCH_KEY] === true);
      },
      // Unreadable leaves the default: no switch.
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [store, available, preview]);

  const setShown = useCallback(
    (next: boolean) => {
      setShownState(next);
      if (preview) return;
      void store.setStorage({ [PLATFORM_SWITCH_KEY]: next }).catch(() => {});
    },
    [store, preview],
  );

  return useMemo(
    () => ({ available, shown: available && shown, setShown }),
    [available, shown, setShown],
  );
}
