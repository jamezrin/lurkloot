/** How often the popup and the app ask for what they show. */
export const POLL_MS = 5000;

/** Whether nobody can see the page: another tab is in front, or its window is
 * minimized or in the tray. */
export const isPageHidden = (): boolean => document.visibilityState === "hidden";

/** Asks every five seconds while the page can be seen, and at once when it is shown
 * again after a turn was left out. Returns what ends it.
 *
 * The timer goes on while the page is hidden and looks for itself, so a page that is
 * shown without the event is late by five seconds at most. */
export function pollWhileVisible(ask: () => void): () => void {
  const page = document;
  let turnAt = Date.now();
  const turn = () => {
    if (isPageHidden()) return;
    turnAt = Date.now();
    ask();
  };
  let interval = setInterval(turn, POLL_MS);
  // Goes by the clock, as a browser may slow or stop the timers of a hidden page. The
  // next turn is five seconds after this one, so that no two are ever closer.
  const onVisibilityChange = () => {
    if (isPageHidden() || Date.now() - turnAt < POLL_MS) return;
    clearInterval(interval);
    interval = setInterval(turn, POLL_MS);
    turn();
  };
  page.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    clearInterval(interval);
    page.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
