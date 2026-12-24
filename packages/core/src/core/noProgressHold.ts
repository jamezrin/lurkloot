import type { ChannelCandidate, DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { streamLanguageRank, type StreamLanguage } from "@lurkloot/shared/streamLanguages";

// The no-progress hold (#1209): channels the no-progress rotation moved a
// reward's watch away from, recorded on the session as `noProgressChannels`.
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

// Whether the reward gained minutes since the watch on this channel began. Unlike
// a stall's own readings it also sees minutes that arrive with the first one.
export function channelEarned(session: WatchSession, campaigns: readonly DropCampaign[]): boolean {
  const reward = campaigns
    .find(({ id }) => id === session.campaignId)
    ?.rewards.find(({ id }) => id === session.rewardId);
  return (
    session.startMinutes !== undefined
    && reward !== undefined
    && reward.watchedMinutes > session.startMinutes
  );
}

// Two, because a stall can also mark a channel that earns.
const LANGUAGE_STALLED_CHANNEL_LIMIT = 2;

// "Preferred stream languages" for the reward `entries` belong to: none of them
// once its watch stalled on that many channels in those languages. Without
// this, every next channel in the language would take the watch and earn
// nothing until its own stall. One channel that keeps stalling counts once: its
// growing hold already limits it. `stalling` is a stall not recorded yet. The
// stalls in a language stop counting once a channel in it earns; earning in
// another one changes nothing, or the watch would go back to the next such
// channel at once.
export function languagesForReward(
  preferred: readonly StreamLanguage[],
  entries: readonly NoProgressEntry[],
  stalling?: ChannelCandidate,
): readonly StreamLanguage[] {
  const inPreferred = ({ language }: Pick<NoProgressEntry, "language">) =>
    streamLanguageRank(language, preferred) < preferred.length;
  const stalled = new Set(entries.filter(inPreferred).map(({ login }) => login));
  if (stalling && inPreferred(stalling)) stalled.add(stalling.username.toLowerCase());
  return stalled.size >= LANGUAGE_STALLED_CHANNEL_LIMIT ? [] : preferred;
}
