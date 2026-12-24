import type { WatchSession } from "@lurkloot/shared/models";
import { TAB_CHURN_LIMIT, TAB_CHURN_WINDOW_MS } from "./criticalHealth";

// The no-progress hold (#1209): channels the no-progress rotation, or the user
// (#1456), moved a reward's watch away from, recorded on the session as
// `noProgressChannels`.
// The scheduler is the only writer (nextNoProgressChannels in scheduler.ts).
// The scheduler and discovery both read it through these helpers, so they
// agree on its scope and on when a hold has expired.

export type NoProgressRecord = NonNullable<WatchSession["noProgressChannels"]>;
export type NoProgressEntry = NoProgressRecord["channels"][number];

// Every entry of `record` for the reward `scope` farms, expired or not. A
// record for another reward, or a malformed one, has none.
export function noProgressEntries(
  record: NoProgressRecord | undefined,
  scope: { campaignId?: string; rewardId?: string },
): NoProgressEntry[] {
  if (
    !record
    || record.campaignId !== scope.campaignId
    || record.rewardId !== scope.rewardId
    || !Array.isArray(record.channels)
  )
    return [];
  return record.channels;
}

// The lowercased logins of `entries` whose hold has not expired at `now`.
export function heldLogins(entries: readonly NoProgressEntry[], now: number): string[] {
  return entries.filter(({ until }) => Date.parse(until) > now).map(({ login }) => login);
}

// How many times the user may move one reward to another channel within the
// window. A switch can open a watch tab, when the channel it goes to cannot be
// watched without one, so the limit stays below TAB_CHURN_LIMIT opens in
// TAB_CHURN_WINDOW_MS: pressing the button must not look like a tab that keeps
// reopening.
export const CHANNEL_SWITCH_WINDOW_MS = TAB_CHURN_WINDOW_MS;
export const CHANNEL_SWITCH_LIMIT = TAB_CHURN_LIMIT - 1;

export function channelSwitchLimited(
  record: NoProgressRecord | undefined,
  scope: { campaignId?: string; rewardId?: string },
  now: number,
): boolean {
  const recent = noProgressEntries(record, scope).filter(
    ({ switchedAt }) => now - Date.parse(switchedAt ?? "") < CHANNEL_SWITCH_WINDOW_MS,
  );
  return recent.length >= CHANNEL_SWITCH_LIMIT;
}
