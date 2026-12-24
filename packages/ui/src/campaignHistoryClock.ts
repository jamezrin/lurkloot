import { useEffect, useState } from "react";
import type { CampaignHistoryEntry } from "@lurkloot/shared/models";

// setTimeout fires at once past this delay, so a later end is waited for in
// steps.
const MAX_TIMER_MS = 2 ** 31 - 1;

// The earliest time after `now` at which a kept campaign has ended: the first
// millisecond past its end, as hasCampaignEnded judges it.
export function nextCampaignHistoryEnd(
  history: readonly CampaignHistoryEntry[] | undefined,
  now: number,
): number | undefined {
  let next: number | undefined;
  for (const { campaign } of history ?? []) {
    const ended = (campaign.endsAt ? Date.parse(campaign.endsAt) : Number.NaN) + 1;
    if (ended > now && (next === undefined || ended < next)) next = ended;
  }
  return next;
}

// Re-renders when a kept campaign ends. The popup keeps an unchanged snapshot's
// identity and then does not re-render, but a kept campaign that ends while
// farming is paused moves to Completed (campaignsWithHistory) with nothing else
// changing.
export function useCampaignHistoryClock(
  history: readonly CampaignHistoryEntry[] | undefined,
): void {
  useRenderAt(nextCampaignHistoryEnd(history, Date.now()));
}

// Re-renders at a time, for what ends without the snapshot changing.
export function useRenderAt(end: number | undefined): void {
  const [ends, setEnds] = useState(0);
  useEffect(() => {
    if (end === undefined) return;
    // `ends` is a dependency so a timer that fired early schedules again.
    void ends;
    const handle = setTimeout(
      () => setEnds((count) => count + 1),
      Math.min(MAX_TIMER_MS, Math.max(0, end - Date.now())),
    );
    return () => clearTimeout(handle);
  }, [end, ends]);
}
