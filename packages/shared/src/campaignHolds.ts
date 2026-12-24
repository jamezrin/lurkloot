import { appliesToAccount } from "./campaignFilters";
import type { CampaignHold } from "./models";

// The campaign hold (#1448): a campaign whose watch time is not credited goes
// after every other one for a while. The engine and the popup both read
// SchedulerState.campaignHolds through these helpers, so they agree on when a
// campaign is set aside. Written only by the scheduler (campaignHolds.ts in
// core).

// How long a channel, or a campaign, that credited nothing waits before it is
// tried ahead of the others again. Each further failure doubles the wait, up
// to the cap: watch time can start counting again at any moment, and a retry
// costs minutes each time.
const NO_PROGRESS_HOLD_MS = 30 * 60_000;
const NO_PROGRESS_HOLD_MAX_MS = 4 * 60 * 60_000;

// The length of the `count`th hold in a row, counted from 1.
export function noProgressHoldMs(count: number): number {
  return Math.min(NO_PROGRESS_HOLD_MS * 2 ** (count - 1), NO_PROGRESS_HOLD_MAX_MS);
}

export interface CampaignHoldScope {
  // The platform's campaignPins.
  pins: readonly string[];
  accountId: string | undefined;
}

// The pins above a campaign, or undefined when it is not pinned.
export function pinsAbove(campaignId: string, pins: readonly string[]): string[] | undefined {
  const index = pins.indexOf(campaignId);
  return index < 0 ? undefined : pins.slice(0, index);
}

// Whether the record still stands for this account and ranking. The user
// pinning the campaign, or moving its pin above another, asks for it to be
// farmed first, so the record goes.
export function campaignHoldApplies(
  hold: CampaignHold,
  { pins, accountId }: CampaignHoldScope,
): boolean {
  if (!appliesToAccount(hold.accountId, accountId)) return false;
  const index = pins.indexOf(hold.campaignId);
  if (index < 0) return true;
  return hold.pinsAbove?.every((id) => pins.indexOf(id) < index) ?? false;
}

// Until when each campaign is set aside, by campaign id. A time further out
// than any hold means the clock moved back, so it does not count.
export function campaignsSetAside(
  holds: readonly CampaignHold[] | undefined,
  scope: CampaignHoldScope,
  now: number,
): ReadonlyMap<string, string> {
  const setAside = new Map<string, string>();
  for (const hold of holds ?? []) {
    if (!hold.until || !campaignHoldApplies(hold, scope)) continue;
    const left = Date.parse(hold.until) - now;
    if (left > 0 && left <= NO_PROGRESS_HOLD_MAX_MS) setAside.set(hold.campaignId, hold.until);
  }
  return setAside;
}
