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

// Whether the reward has a code that can still be redeemed: the platform lists
// it and it has not expired. Redeemed ones count, so a mark can be undone.
export function isRewardCodeUsable(record: RewardCodeRecord, now: number): boolean {
  if (record.status !== "code" || record.missingSince) return false;
  const expiresAt = Date.parse(record.expiresAt ?? "");
  return !Number.isFinite(expiresAt) || expiresAt > now;
}

// The codes list of the account signed in now, or none.
export function signedInRewardCodes(
  state: Pick<SchedulerState, "authHealth" | "rewardCodes">,
  platform: Platform,
): RewardCodeList | undefined {
  const list = state.rewardCodes?.[platform];
  return list && list.accountId === state.authHealth[platform].accountId ? list : undefined;
}

// When a code's reminder is due: the lead time before it expires, or half the
// time that was left when a code was found later than that.
export function rewardCodeReminderAt(record: RewardCodeRecord): number | undefined {
  const expiresAt = Date.parse(record.expiresAt ?? "");
  if (!Number.isFinite(expiresAt)) return undefined;
  const foundAt = Date.parse(record.foundAt ?? "");
  const left = Number.isFinite(foundAt) ? expiresAt - foundAt : Number.POSITIVE_INFINITY;
  return (
    expiresAt - (left > REWARD_CODE_REMINDER_LEAD_MS ? REWARD_CODE_REMINDER_LEAD_MS : left / 2)
  );
}

export function isRewardCodeReminderDue(record: RewardCodeRecord, now: number): boolean {
  if (record.redeemedAt || record.remindedAt || !isRewardCodeUsable(record, now)) return false;
  const remindAt = rewardCodeReminderAt(record);
  return remindAt !== undefined && remindAt <= now;
}
