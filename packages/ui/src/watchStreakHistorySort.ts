import { useCallback, useContext, useEffect, useState } from "react";
import { WATCH_STREAK_HISTORY_SORT_KEY } from "@lurkloot/shared/preferences";
import {
  isWatchStreakHistorySort,
  type WatchStreakHistorySort,
} from "@lurkloot/shared/watchStreakHistory";
import { PopupRuntimeContext } from "./context";

// The choice made on this page, per host, outlives the card that made it. A
// host answers with the old value until a save lands, so a card mounted again
// meanwhile (the narrow popup's tab switch) would otherwise read the stale one.
const changedThisVisit = new WeakMap<object, WatchStreakHistorySort>();

/** How the Watch Streak Tracker orders its channel strips, kept with the
 * host's UI preferences so it survives closing the popup. A change shows at
 * once and for the rest of the visit; a failed save only loses it on reload.
 * Outside a popup runtime (a preview, or the card on its own) it is kept by
 * the mounted card only. */
export function useWatchStreakHistorySort(): [
  WatchStreakHistorySort,
  (sort: WatchStreakHistorySort) => void,
] {
  const runtime = useContext(PopupRuntimeContext);
  const adapter = runtime?.adapter;
  const preview = !adapter || runtime.preview;
  const [stored, setStored] = useState<WatchStreakHistorySort>();
  const [changed, setChanged] = useState<WatchStreakHistorySort | undefined>(() =>
    adapter && !preview ? changedThisVisit.get(adapter) : undefined,
  );

  useEffect(() => {
    if (!adapter || preview) return;
    let mounted = true;
    void adapter.getStorage(WATCH_STREAK_HISTORY_SORT_KEY).then(
      (values) => {
        const value = values[WATCH_STREAK_HISTORY_SORT_KEY];
        // A value from a newer build, or a damaged store, reads as the default.
        if (mounted && isWatchStreakHistorySort(value)) setStored(value);
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [adapter, preview]);

  const update = useCallback(
    (sort: WatchStreakHistorySort) => {
      setChanged(sort);
      if (!adapter || preview) return;
      changedThisVisit.set(adapter, sort);
      void adapter.setStorage({ [WATCH_STREAK_HISTORY_SORT_KEY]: sort }).catch(() => {});
    },
    [adapter, preview],
  );
  return [changed ?? stored ?? "run", update];
}
