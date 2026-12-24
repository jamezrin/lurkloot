import {
  PLATFORMS,
  type DropCampaign,
  type RewardCodeList,
  type RewardCodeRecord,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { isRecord } from "@lurkloot/shared/records";
import { isRewardCodeUsable, rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import { isCodeReward, isRewardObtained } from "@lurkloot/shared/rewards";
import type { CompletedReward, RewardCodeCheck } from "../platforms/adapter";

// The rules of the reward-code service (background/rewardCodes.ts, #1454): when
// the inventory is due a read, which rewards are asked about, and what is kept
// of the answers. Never the code: no type here has a place for one.

const REWARD_CODE_LIST_INTERVAL_MS = 6 * 60 * 60 * 1000;
// A code reward just earned: the inventory may take a while to list it, so it is
// read more often until its code is found, for an hour.
const FRESH_REWARD_WINDOW_MS = 60 * 60 * 1000;
const FRESH_REWARD_INTERVAL_MS = 15 * 60 * 1000;
// After a read that was not answered: this long, doubling up to the interval.
const FAILURE_RETRY_MS = 30 * 60 * 1000;
export const REWARD_CODE_CHECKS_PER_READ = 10;
// After this many answers without a code, the reward is taken to have none.
export const REWARD_CODE_MAX_ATTEMPTS = 5;
export const MAX_REWARD_CODE_RECORDS = 200;
// How long the marks of a reward the inventory stopped listing are kept.
const MISSING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const time = (stamp: string | undefined): number => Date.parse(stamp ?? "");

// The campaigns that gave a code reward within the last hour and whose code has
// not been found since.
export function freshCodeCampaigns(
  campaigns: readonly DropCampaign[],
  records: readonly RewardCodeRecord[],
  now: number,
): Set<string> {
  const fresh = campaigns.filter(({ id, rewards }) =>
    rewards.some((reward) => {
      const obtainedAt = time(reward.obtainedAt);
      return (
        isCodeReward(reward)
        && isRewardObtained(reward)
        && obtainedAt <= now
        && now - obtainedAt < FRESH_REWARD_WINDOW_MS
        && !records.some((record) => record.campaignId === id && time(record.foundAt) >= obtainedAt)
      );
    }),
  );
  return new Set(fresh.map(({ id }) => id));
}

// How old the last read may be before the inventory is read again.
export function rewardCodeReadInterval(list: RewardCodeList, hasFresh: boolean): number {
  if (list.failures)
    return Math.min(FAILURE_RETRY_MS * 2 ** (list.failures - 1), REWARD_CODE_LIST_INTERVAL_MS);
  return hasFresh ? FRESH_REWARD_INTERVAL_MS : REWARD_CODE_LIST_INTERVAL_MS;
}

// The records after the inventory answered. A reward keeps what is known of it;
// one no longer listed is hidden and its marks are kept for a while, so an
// answer that leaves it out once does not bring back a redeemed code.
export function recordsAfterListing(
  records: readonly RewardCodeRecord[],
  rewards: readonly CompletedReward[],
  now: number,
): RewardCodeRecord[] {
  const known = new Map(records.map((record) => [rewardCodeKey(record), record]));
  const next = new Map<string, RewardCodeRecord>();
  for (const { redeemUrl: _unchecked, ...reward } of rewards) {
    const key = rewardCodeKey(reward);
    const { missingSince: _back, ...stored } = known.get(key) ?? {
      status: "unknown" as const,
      attempts: 0,
    };
    next.set(key, { ...stored, ...reward });
  }
  for (const [key, record] of known) {
    if (next.has(key) || record.status !== "code") continue;
    const missingSince = record.missingSince ?? new Date(now).toISOString();
    const expired = time(record.expiresAt) <= now;
    if (!expired && now - time(missingSince) < MISSING_RETENTION_MS)
      next.set(key, { ...record, missingSince });
  }
  const all = [...next.values()];
  if (all.length <= MAX_REWARD_CODE_RECORDS) return all;
  // Over the bound, those that can matter to the user stay.
  const weight = (record: RewardCodeRecord) =>
    isRewardCodeUsable(record, now) ? 0 : record.status === "unknown" ? 1 : 2;
  return all.sort((left, right) => weight(left) - weight(right)).slice(0, MAX_REWARD_CODE_RECORDS);
}

// The rewards worth asking about now, best first. A code that was found is never
// asked about again in the background: it is known until it expires.
export function rewardsToCheck(
  records: readonly RewardCodeRecord[],
  rewards: readonly CompletedReward[],
  fresh: ReadonlySet<string>,
  // Between regular reads only the campaigns just earned are asked about.
  freshOnly: boolean,
): CompletedReward[] {
  const known = new Map(records.map((record) => [rewardCodeKey(record), record]));
  return rewards
    .flatMap((reward) => {
      const record = known.get(rewardCodeKey(reward));
      const isFresh = fresh.has(reward.campaignId);
      if (record?.status !== "unknown" || (freshOnly && !isFresh)) return [];
      const weight = (isFresh ? 0 : 100) + (reward.redeemUrl ? 0 : 10) + record.attempts;
      return [{ reward, weight }];
    })
    .sort((left, right) => left.weight - right.weight)
    .slice(0, REWARD_CODE_CHECKS_PER_READ)
    .map(({ reward }) => reward);
}

export function recordAfterCheck(
  record: RewardCodeRecord,
  check: Exclude<RewardCodeCheck, { kind: "unavailable" }>,
  now: number,
): RewardCodeRecord {
  if (check.kind === "code")
    return {
      ...record,
      status: "code",
      foundAt: new Date(now).toISOString(),
      ...(check.expiresAt ? { expiresAt: check.expiresAt } : {}),
      ...(check.redeemUrl ? { redeemUrl: check.redeemUrl } : {}),
    };
  const attempts = record.attempts + 1;
  return { ...record, attempts, status: attempts >= REWARD_CODE_MAX_ATTEMPTS ? "none" : "unknown" };
}

// The list with one record changed, or undefined when there is no such record.
export function withRewardCodeRecord(
  list: RewardCodeList,
  target: Pick<RewardCodeRecord, "campaignId" | "rewardId">,
  change: (record: RewardCodeRecord) => RewardCodeRecord,
): RewardCodeList | undefined {
  const key = rewardCodeKey(target);
  if (!list.records.some((record) => rewardCodeKey(record) === key)) return undefined;
  return {
    ...list,
    records: list.records.map((record) =>
      rewardCodeKey(record) === key ? change(record) : record,
    ),
  };
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;
const stamp = (value: unknown): string | undefined =>
  Number.isFinite(Date.parse(text(value) ?? "")) ? (value as string) : undefined;
const count = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;

function normalizeRecord(value: unknown): RewardCodeRecord[] {
  if (!isRecord(value)) return [];
  const campaignId = text(value.campaignId);
  const rewardId = text(value.rewardId);
  const { status } = value;
  if (!campaignId || !rewardId) return [];
  if (status !== "unknown" && status !== "code" && status !== "none") return [];
  const optional = {
    gameName: text(value.gameName),
    redeemUrl: safeHttpsUrl(value.redeemUrl),
    foundAt: stamp(value.foundAt),
    expiresAt: stamp(value.expiresAt),
    redeemedAt: stamp(value.redeemedAt),
    remindedAt: stamp(value.remindedAt),
    missingSince: stamp(value.missingSince),
  };
  return [
    {
      campaignId,
      rewardId,
      rewardName: text(value.rewardName) ?? rewardId,
      status,
      attempts: count(value.attempts),
      ...Object.fromEntries(Object.entries(optional).filter(([, entry]) => entry !== undefined)),
    },
  ];
}

// The stored lists, field by field, so nothing else can ride along.
export function normalizeRewardCodes(value: unknown): SchedulerState["rewardCodes"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["rewardCodes"]> = {};
  for (const platform of PLATFORMS) {
    const list = value[platform];
    if (!isRecord(list) || !Array.isArray(list.records)) continue;
    const accountId = text(list.accountId);
    const checkedAt = stamp(list.checkedAt);
    if (!accountId || !checkedAt) continue;
    const failures = count(list.failures);
    normalized[platform] = {
      accountId,
      checkedAt,
      ...(failures ? { failures } : {}),
      records: list.records.flatMap(normalizeRecord).slice(0, MAX_REWARD_CODE_RECORDS),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
