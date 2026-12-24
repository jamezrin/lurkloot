import type { WatchSession } from "@lurkloot/shared/models";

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
