import { useContext, useEffect, useMemo, useState } from "react";
import { WATCH_STREAK_VIEW_KEY } from "@lurkloot/shared/preferences";
import { WATCH_STREAK_SORTS, type WatchStreakView } from "@lurkloot/shared/watchStreaks";
import { PopupRuntimeContext } from "./context";

// Only the fields this build knows, so a value from a newer one or a damaged
// store is read as the default instead.
function readView(value: unknown): WatchStreakView {
  if (typeof value !== "object" || value === null) return {};
  const { followedOnly, sort } = value as Record<string, unknown>;
  return {
    ...(typeof followedOnly === "boolean" ? { followedOnly } : {}),
    ...(WATCH_STREAK_SORTS.some((known) => known === sort)
      ? { sort: sort as WatchStreakView["sort"] }
      : {}),
  };
}

// The choices made on this page, per host, outlive the tab that made them. A
// host answers with the old value until a save lands, so a tab mounted again
// meanwhile (leaving the Watchlist and coming back) would otherwise read the stale one
// and keep it.
const changedThisVisit = new WeakMap<object, WatchStreakView>();

/** How the Streaks tab filters and orders its rows, kept with the host's UI
 * preferences. A change shows at once and for the rest of the visit; a failed
 * save only loses it on reload. Outside a popup runtime (a preview, or the
 * panel on its own) it is kept by the mounted tab only. Not `enabled` (no
 * streaks on this platform), nothing is read. */
export function useWatchStreakView(
  enabled = true,
): [WatchStreakView, (change: WatchStreakView) => void] {
  const runtime = useContext(PopupRuntimeContext);
  const adapter = runtime?.adapter;
  const preview = !adapter || runtime.preview;
  const [stored, setStored] = useState<WatchStreakView>({});
  const [changed, setChanged] = useState<WatchStreakView>(
    () => (adapter && !preview && changedThisVisit.get(adapter)) || {},
  );

  useEffect(() => {
    if (!adapter || preview || !enabled) return;
    let mounted = true;
    void adapter.getStorage(WATCH_STREAK_VIEW_KEY).then(
      (values) => {
        if (mounted) setStored(readView(values[WATCH_STREAK_VIEW_KEY]));
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [adapter, preview, enabled]);

  const view = useMemo(() => ({ ...stored, ...changed }), [stored, changed]);
  const update = useMemo(
    () => (change: WatchStreakView) => {
      setChanged((current) => ({ ...current, ...change }));
      if (!adapter || preview) return;
      changedThisVisit.set(adapter, { ...changedThisVisit.get(adapter), ...change });
      void adapter.patchStorage(WATCH_STREAK_VIEW_KEY, { ...change }).catch(() => {});
    },
    [adapter, preview],
  );
  return [view, update];
}
