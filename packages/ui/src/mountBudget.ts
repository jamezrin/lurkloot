import { startTransition, useEffect, useState } from "react";

/** How many items of the long list keyed by `resetKey` to render: `firstPaint`
 * when the list is new, then every item once a transition has mounted the
 * rest. A click that opens the list is answered by its first screenful instead
 * of waiting for every item to mount, and the remainder renders as
 * interruptible work right after. A new key (another platform, search results
 * instead of the full list) starts over; `renderAll` skips the budget, for a
 * list that must show an item at once, such as one about to be scrolled to.
 * The queue and Settings both use it. */
export function useMountBudget(resetKey: string, renderAll: boolean, firstPaint: number): number {
  const [state, setState] = useState({ key: resetKey, complete: renderAll });
  if (state.key !== resetKey) setState({ key: resetKey, complete: renderAll });
  const complete = renderAll || (state.key === resetKey && state.complete);
  useEffect(() => {
    if (complete) return;
    startTransition(() => setState({ key: resetKey, complete: true }));
  }, [complete, resetKey]);
  return complete ? Number.POSITIVE_INFINITY : firstPaint;
}

/** Spends one render's budget across the lists it draws, in render order:
 * each call returns as much of `items` as the budget has left. */
export function budgetTaker(budget: number): <T>(items: readonly T[]) => readonly T[] {
  let left = budget;
  return (items) => {
    const shown = items.length <= left ? items : items.slice(0, left);
    left -= shown.length;
    return shown;
  };
}
