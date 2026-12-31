import type { Platform, RewardCodeList, RewardCodeRecord, SchedulerState } from "./models";

// Reward codes (#1454): which records of a RewardCodeList the user is shown, and
// when one is due its reminder. The code is in none of them.

// How long before a code expires the reminder is raised.
export const REWARD_CODE_REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;

export function rewardCodeKey({
  campaignId,
  rewardId,
}: Pick<RewardCodeRecord, "campaignId" | "rewardId">): string {
  return `${campaignId}\n${rewardId}`;
}

// Whether the code can still be redeemed: the platform lists
// it and it has not expired. Redeemed ones count, so a mark can be undone.
export function isRewardCodeUsable(record: RewardCodeRecord, now: number): boolean {
  if (record.missingSince) return false;
  const expiresAt = Date.parse(record.expiresAt ?? "");
  return !Number.isFinite(expiresAt) || expiresAt > now;
}

// The codes list of the account signed in now, or none. Only a healthy sign-in
// names its account; while one cannot be checked, the last list stands, so a
// failed check does not take a code off the screen.
export function signedInRewardCodes(
  state: Pick<SchedulerState, "authHealth" | "rewardCodes">,
  platform: Platform,
): RewardCodeList | undefined {
  const list = state.rewardCodes?.[platform];
  const { status, accountId } = state.authHealth[platform];
  return status === "unavailable" || (list && list.accountId === accountId) ? list : undefined;
}

// When a code's reminder is due: the lead time before it expires, or half the
// time that was left when a code was found later than that. A code "found" after
// it expired tells only that the clock was wrong.
export function rewardCodeReminderAt(record: RewardCodeRecord): number | undefined {
  const expiresAt = Date.parse(record.expiresAt ?? "");
  if (!Number.isFinite(expiresAt)) return undefined;
  const foundAt = Date.parse(record.foundAt ?? "");
  const left = expiresAt - foundAt;
  const foundLate = left > 0 && left <= REWARD_CODE_REMINDER_LEAD_MS;
  return expiresAt - (foundLate ? left / 2 : REWARD_CODE_REMINDER_LEAD_MS);
}

export function isRewardCodeReminderDue(record: RewardCodeRecord, now: number): boolean {
  if (record.redeemedAt || record.remindedAt || !isRewardCodeUsable(record, now)) return false;
  const remindAt = rewardCodeReminderAt(record);
  return remindAt !== undefined && remindAt <= now;
}
