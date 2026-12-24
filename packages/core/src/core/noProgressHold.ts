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

// The held logins in the order they are tried once no other channel is live:
// first those held only because the user left them, then those that stalled.
// Leaving a channel says nothing about whether it pays (#1456). `stalling`, the
// channel that stalls right now, is one that stalled whatever its entry says.
export function heldLoginGroups(
  entries: readonly NoProgressEntry[],
  now: number,
  stalling?: string,
): [left: ReadonlySet<string>, stalled: ReadonlySet<string>] {
  const left = new Set(
    heldLogins(
      entries.filter(({ stalls }) => stalls === 0),
      now,
    ),
  );
  if (stalling) left.delete(stalling);
  const stalled = heldLogins(entries, now).filter((login) => !left.has(login));
  return [left, new Set(stalling ? [...stalled, stalling] : stalled)];
}
