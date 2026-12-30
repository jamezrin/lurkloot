import {
  PLATFORMS,
  type CampaignCategory,
  type DropCampaign,
  type RewardBenefitType,
  type RewardCodeList,
  type RewardCodeProgress,
  type RewardCodeRecord,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { isRecord } from "@lurkloot/shared/records";
import { rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import { isCodeReward, isRewardObtained } from "@lurkloot/shared/rewards";
import type { CompletedReward, RewardCodeCheck } from "../platforms/adapter";

// The rules of the reward-code service (background/rewardCodes.ts, #1454): when
// the inventory is due a read, which rewards are asked about, and what is kept
// of the answers. Never the code: no type here has a place for one.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REWARD_CODE_LIST_INTERVAL_MS = 6 * HOUR_MS;
// A code reward just earned: the inventory may take a while to list it, so it is
// read more often until its code is found, for an hour. Those answers do not count
// towards giving up on it.
const FRESH_REWARD_WINDOW_MS = 60 * 60 * 1000;
const FRESH_REWARD_INTERVAL_MS = 15 * 60 * 1000;
// After a read that was not answered: this long, doubling up to the interval.
const FAILURE_RETRY_MS = 30 * 60 * 1000;
const REWARD_CODE_CHECKS_PER_READ = 10;
// A platform that says "no code" may only be late or in trouble, so the questions
// spread out: this long after the first, second and so on, then none. A reward
// whose campaign is known to give a code is asked about on the first few reads,
// then daily, for about two months.
const RETRY_DELAYS_MS = [0, DAY_MS, 3 * DAY_MS, 7 * DAY_MS];
const CODED_QUICK_ATTEMPTS = 4;
const CODED_MAX_ATTEMPTS = 60;
const MAX_REWARD_CODE_RECORDS = 200;
export const MAX_REWARD_CODE_PROGRESS = 500;
const MAX_REDEEM_URL_LENGTH = 2048;
const MAX_REWARD_CODE_CATEGORIES = 50;
// How long the marks of a reward the inventory stopped listing are kept.
const MISSING_RETENTION_MS = 30 * DAY_MS;
// What the platform delivers itself. An item or a pool may still be a code.
const NEVER_A_CODE: ReadonlySet<RewardBenefitType | undefined> = new Set(["badge", "emote"]);

const time = (stamp: string | undefined): number => Date.parse(stamp ?? "");

// The campaigns that gave code rewards within the last hour, more of them than
// codes found since. They are counted, because the inventory may know a reward by
// another id than the campaign does.
export function freshCodeCampaigns(
  campaigns: readonly DropCampaign[],
  records: readonly RewardCodeRecord[],
  now: number,
): Set<string> {
  const fresh = campaigns.filter(({ id, rewards }) => {
    const earned = rewards.flatMap((reward) => {
      const obtainedAt = time(reward.obtainedAt);
      return isCodeReward(reward)
        && isRewardObtained(reward)
        && obtainedAt <= now
        && now - obtainedAt < FRESH_REWARD_WINDOW_MS
        ? [obtainedAt]
        : [];
    });
    const since = Math.min(...earned);
    const found = records.filter(
      ({ campaignId, foundAt }) => campaignId === id && time(foundAt) >= since,
    );
    return earned.length > found.length;
  });
  return new Set(fresh.map(({ id }) => id));
}

// What is known of a completed reward: that it gives a code, that it cannot, or
// nothing. The inventory's own word goes first, then what the stored campaigns
// say. A reward the campaign does not name by the same id is judged by all of the
// campaign's rewards.
export function rewardCodeKinds(
  campaigns: readonly DropCampaign[],
): (reward: CompletedReward) => "code" | "never" | undefined {
  const known = new Map(campaigns.map(({ id, rewards }) => [id, rewards]));
  return ({ campaignId, rewardId, hasCode }) => {
    if (hasCode) return "code";
    const all = known.get(campaignId) ?? [];
    const own = all.filter(({ id }) => id === rewardId);
    const rewards = own.length > 0 ? own : all;
    if (rewards.some(isCodeReward)) return "code";
    const never =
      rewards.length > 0
      && rewards.every(
        ({ benefits }) => benefits?.length && benefits.every(({ type }) => NEVER_A_CODE.has(type)),
      );
    return never ? "never" : undefined;
  };
}

// What a record takes from the inventory. Its redeem link is not among them: only
// a check knows whether the link holds the code.
const namesOf = ({ campaignId, rewardId, rewardName, gameName, categories }: CompletedReward) => ({
  campaignId,
  rewardId,
  rewardName,
  ...(gameName ? { gameName } : {}),
  ...(categories ? { categories } : {}),
});

// The completed rewards with the categories of their stored campaign. The
// inventory gives no category ids, and no game at all for a campaign that spans
// several, so a code could not be matched as its campaign is.
export function withCampaignCategories(
  rewards: readonly CompletedReward[],
  campaigns: readonly DropCampaign[],
): CompletedReward[] {
  const known = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  return rewards.map((reward) => {
    const { categories, categoryId, gameName } = known.get(reward.campaignId) ?? {};
    const own = categories?.length
      ? categories
      : categoryId
        ? [{ id: categoryId, name: gameName ?? categoryId }]
        : [];
    return own.length > 0
      ? { ...reward, categories: own.slice(0, MAX_REWARD_CODE_CATEGORIES) }
      : reward;
  });
}

// How old the last read may be before the inventory is read again.
export function rewardCodeReadInterval(list: RewardCodeList, hasFresh: boolean): number {
  // Refusals, such as of one other reward, do not cost a new code its hour.
  if (hasFresh) return list.failures ? FAILURE_RETRY_MS : FRESH_REWARD_INTERVAL_MS;
  if (!list.failures) return REWARD_CODE_LIST_INTERVAL_MS;
  return Math.min(FAILURE_RETRY_MS * 2 ** (list.failures - 1), REWARD_CODE_LIST_INTERVAL_MS);
}

// The list after the inventory answered. A code keeps what is known of it; one no
// longer listed is hidden and its marks are kept for a while, so an answer that
// leaves it out once does not bring back a redeemed code.
export function listAfterListing(
  list: RewardCodeList,
  rewards: readonly CompletedReward[],
  kindOf: ReturnType<typeof rewardCodeKinds>,
  now: number,
): RewardCodeList {
  const progress = { ...list.progress };
  const listed = new Map(rewards.map((reward) => [rewardCodeKey(reward), reward]));
  for (const [key, reward] of listed) {
    const kind = kindOf(reward);
    const current = progress[key] ?? { attempts: 0 };
    // Learning that it gives a code starts it over, even one given up on.
    if (kind === "code" && !current.coded) progress[key] = { attempts: 0, coded: true };
    // The campaign may be gone by the next read, so what it said is kept.
    if (kind === "never") progress[key] = { ...current, done: true };
  }
  const kept = list.records.flatMap((record): RewardCodeRecord[] => {
    const key = rewardCodeKey(record);
    const reward = listed.get(key);
    // The date found with the code goes first. Without one the inventory's counts,
    // which may come later than the code.
    const expiresAt = record.expiresAt ?? reward?.expiresAt;
    if (time(expiresAt) <= now) {
      if (reward) progress[key] = { ...progress[key], attempts: 0, done: true };
      return [];
    }
    const { missingSince, ...rest } = record;
    if (reward) {
      return [{ ...rest, ...namesOf(reward), ...(expiresAt ? { expiresAt } : {}) }];
    }
    const since = missingSince ?? new Date(now).toISOString();
    if (now - time(since) < MISSING_RETENTION_MS) return [{ ...record, missingSince: since }];
    // Forgotten altogether, so it is found again if it ever comes back.
    delete progress[key];
    return [];
  });
  const bounded = boundedRecords(kept, progress);
  return {
    ...list,
    records: bounded.records,
    progress: boundedProgress(bounded.progress, listed),
  };
}

// Over the bound, the codes still to redeem stay. One that is dropped is not
// looked for again.
function boundedRecords(
  all: readonly RewardCodeRecord[],
  progress: Readonly<Record<string, RewardCodeProgress>>,
): Required<Pick<RewardCodeList, "records" | "progress">> {
  const weight = (record: RewardCodeRecord) =>
    record.missingSince ? 2 : record.redeemedAt ? 1 : 0;
  const records = [...all].sort((left, right) => weight(left) - weight(right));
  const next = { ...progress };
  for (const dropped of records.splice(MAX_REWARD_CODE_RECORDS)) {
    const key = rewardCodeKey(dropped);
    next[key] = { ...next[key], attempts: 0, done: true };
  }
  return { records, progress: next };
}

// Over the bound, what the inventory no longer lists goes first, then what is
// settled. rewardsToCheck asks about no other reward while it is full, so one
// dropped here does not start over.
function boundedProgress(
  progress: Record<string, RewardCodeProgress>,
  listed: ReadonlyMap<string, unknown>,
): Record<string, RewardCodeProgress> {
  const entries = Object.entries(progress);
  if (entries.length <= MAX_REWARD_CODE_PROGRESS) return progress;
  const weight = ([key, entry]: [string, RewardCodeProgress]) =>
    !listed.has(key) ? 3 : entry.coded ? 0 : entry.done ? 2 : 1;
  return Object.fromEntries(
    entries.sort((left, right) => weight(left) - weight(right)).slice(0, MAX_REWARD_CODE_PROGRESS),
  );
}

function isDue(entry: RewardCodeProgress | undefined, now: number): boolean {
  if (!entry || entry.refused || entry.attempts === 0) return true;
  const delay = entry.coded
    ? entry.attempts < CODED_QUICK_ATTEMPTS
      ? 0
      : DAY_MS
    : (RETRY_DELAYS_MS[entry.attempts - 1] ?? 0);
  const askedAt = time(entry.askedAt);
  // A stamp in the future means the clock moved back.
  return !(askedAt <= now && now - askedAt < delay);
}

// The rewards worth asking about now, best first: just earned, known to give a
// code, the others, and last those the platform refused to answer for, because a
// refusal ends the read. Within each, the one not asked about for longest. A code
// is not asked about again once its expiry date is known.
export function rewardsToCheck(
  { records, progress = {} }: RewardCodeList,
  rewards: readonly CompletedReward[],
  fresh: ReadonlySet<string>,
  // Between regular reads only the campaigns just earned are asked about.
  freshOnly: boolean,
  now: number,
): CompletedReward[] {
  const found = new Map(records.map((record) => [rewardCodeKey(record), record]));
  const full = Object.keys(progress).length >= MAX_REWARD_CODE_PROGRESS;
  return rewards
    .flatMap((reward) => {
      const key = rewardCodeKey(reward);
      const entry = progress[key];
      const record = found.get(key);
      const isFresh = fresh.has(reward.campaignId);
      if (entry?.done || record?.expiresAt || record?.redeemedAt) return [];
      // Expired by the inventory's own date: nothing left to show.
      if (time(reward.expiresAt) <= now) return [];
      if (!isFresh && (freshOnly || !isDue(entry, now) || (full && !entry))) return [];
      const rank = entry?.refused ? 3 : isFresh ? 0 : entry?.coded ? 1 : 2;
      const askedAt = time(entry?.askedAt) || 0;
      return [{ reward, order: [rank, askedAt, reward.redeemUrl ? 0 : 1] as const }];
    })
    .sort(
      ({ order: left }, { order: right }) =>
        left[0] - right[0] || left[1] - right[1] || left[2] - right[2],
    )
    .slice(0, REWARD_CODE_CHECKS_PER_READ)
    .map(({ reward }) => reward);
}

export function listAfterCheck(
  list: RewardCodeList,
  reward: CompletedReward,
  check: RewardCodeCheck,
  isFresh: boolean,
  now: number,
): RewardCodeList {
  const key = rewardCodeKey(reward);
  const { refused: _answered, ...entry } = list.progress?.[key] ?? { attempts: 0 };
  const askedAt = new Date(now).toISOString();
  const found = list.records.find((record) => rewardCodeKey(record) === key);
  let { records } = list;
  let next: RewardCodeProgress;
  if (check.kind === "unavailable") {
    next = { ...entry, askedAt, refused: true };
  } else {
    // A code without an expiry date is asked about a few times more, in case the
    // date comes later.
    const attempts = entry.attempts + (isFresh ? 0 : 1);
    const limit =
      entry.coded && !found && check.kind === "none"
        ? CODED_MAX_ATTEMPTS
        : RETRY_DELAYS_MS.length + 1;
    const done = attempts >= limit || (check.kind === "code" && check.expiresAt !== undefined);
    next = { ...entry, attempts, askedAt, ...(done ? { done: true as const } : {}) };
  }
  if (check.kind === "code") {
    const { kind: _kind, ...details } = check;
    const record = { ...namesOf(reward), foundAt: askedAt, ...found, ...details };
    records = found
      ? records.map((each) => (each === found ? record : each))
      : [...records, record];
  }
  return { ...list, ...boundedRecords(records, { ...list.progress, [key]: next }) };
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

// A link a page can open and the state can afford to carry.
export function redeemLink(value: unknown): string | undefined {
  const url = safeHttpsUrl(value, true);
  return url && url.length <= MAX_REDEEM_URL_LENGTH ? url : undefined;
}

function normalizeProgress(value: unknown): RewardCodeList["progress"] {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_REWARD_CODE_PROGRESS)
      .flatMap(([key, entry]): [string, RewardCodeProgress][] => {
        if (!isRecord(entry) || !key.includes("\n")) return [];
        const askedAt = stamp(entry.askedAt);
        return [
          [
            key,
            {
              attempts: count(entry.attempts),
              ...(askedAt ? { askedAt } : {}),
              ...(entry.refused === true ? { refused: true } : {}),
              ...(entry.coded === true ? { coded: true } : {}),
              ...(entry.done === true ? { done: true } : {}),
            },
          ],
        ];
      }),
  );
}

function normalizeCategories(value: unknown): CampaignCategory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const categories = value.slice(0, MAX_REWARD_CODE_CATEGORIES).flatMap((entry) => {
    const id = isRecord(entry) ? text(entry.id) : undefined;
    return id && isRecord(entry) ? [{ id, name: text(entry.name) ?? id }] : [];
  });
  return categories.length > 0 ? categories : undefined;
}

function normalizeRecord(value: unknown): RewardCodeRecord[] {
  if (!isRecord(value)) return [];
  const campaignId = text(value.campaignId);
  const rewardId = text(value.rewardId);
  if (!campaignId || !rewardId) return [];
  const optional = {
    gameName: text(value.gameName),
    categories: normalizeCategories(value.categories),
    redeemUrl: redeemLink(value.redeemUrl),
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
    const progress = normalizeProgress(list.progress);
    normalized[platform] = {
      accountId,
      checkedAt,
      ...(failures ? { failures } : {}),
      records: list.records.flatMap(normalizeRecord).slice(0, MAX_REWARD_CODE_RECORDS),
      ...(progress ? { progress } : {}),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
