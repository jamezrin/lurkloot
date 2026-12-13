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

/** How the Streaks tab filters and orders its rows, kept with the host's UI
 * preferences. A change shows at once; a failed save only loses it on reload.
 * Outside a popup runtime (a preview, or the panel on its own) it is kept for
 * the visit only. */
export function useWatchStreakView(): [WatchStreakView, (change: WatchStreakView) => void] {
  const runtime = useContext(PopupRuntimeContext);
  const adapter = runtime?.adapter;
  const preview = !adapter || runtime.preview;
  const [stored, setStored] = useState<WatchStreakView>({});
  const [changed, setChanged] = useState<WatchStreakView>({});

  useEffect(() => {
    if (!adapter || preview) return;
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
  }, [adapter, preview]);

  const view = useMemo(() => ({ ...stored, ...changed }), [stored, changed]);
  const update = useMemo(
    () => (change: WatchStreakView) => {
      setChanged((current) => ({ ...current, ...change }));
      if (!adapter || preview) return;
      void adapter.patchStorage(WATCH_STREAK_VIEW_KEY, { ...change }).catch(() => {});
    },
    [adapter, preview],
  );
  return [view, update];
}
