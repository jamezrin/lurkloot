import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { isRecord } from "@lurkloot/shared/records";

// The checked reading of the state document from before accounts had their own.
// A tick or a snapshot relies on the shapes below, and no account could farm on
// a copy that breaks them, so a damaged part gives way to its default.

type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === "string";
const time: Check = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
// JSON has null for a number that was not finite.
const count: Check = (value) => typeof value === "number" || value === null;
const flag: Check = (value) => typeof value === "boolean";
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || value === null || check(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const entriesOf =
  (check: Check): Check =>
  (value) =>
    isRecord(value) && Object.values(value).every(check);
const shape =
  (fields: Record<string, Check>): Check =>
  (value) =>
    isRecord(value) && Object.entries(fields).every(([key, check]) => check(value[key]));

const channel = shape({
  username: text,
  url: text,
  displayName: optional(text),
  campaignId: optional(text),
  categoryId: optional(text),
  categoryName: optional(text),
  title: optional(text),
  broadcastId: optional(text),
  channelId: optional(text),
});

const session = shape({
  platform: text,
  status: text,
  offlineChecks: count,
  channel: optional(channel),
  campaignId: optional(text),
  rewardId: optional(text),
  startedAt: optional(time),
  watchTabOpenedAt: optional(time),
  lastCheckedAt: optional(time),
  retryAfter: optional(time),
  lastHeartbeatAt: optional(time),
  tablessFallbackAt: optional(time),
  message: optional(text),
  reasonCode: optional(text),
  supplementalWatch: optional(shape({ id: text })),
  noProgressChannels: optional(
    shape({
      campaignId: text,
      rewardId: text,
      channels: listOf(shape({ login: text, until: time, stalls: count })),
    }),
  ),
  playback: optional(isRecord),
  tablessHeartbeat: optional(shape({ contextKey: text, nextDueAt: time })),
});

const reward = shape({
  id: text,
  name: text,
  status: text,
  requiredMinutes: count,
  watchedMinutes: count,
  claimId: optional(text),
  claimKey: optional(text),
  obtainedAt: optional(text),
  availableFrom: optional(text),
  availableUntil: optional(text),
  claimUntil: optional(text),
  benefitIds: optional(listOf(text)),
  // Every field of a benefit is text, the ones of earlier versions included.
  benefits: optional(listOf(entriesOf(optional(text)))),
  preconditionRewardIds: optional(listOf(text)),
  claimGuidance: optional(isRecord),
  repeat: optional(isRecord),
  lane: optional(isRecord),
});

const campaign = shape({
  id: text,
  platform: text,
  name: text,
  status: text,
  rewards: listOf(reward),
  slug: optional(text),
  gameName: optional(text),
  categoryId: optional(text),
  categories: optional(listOf(shape({ id: text, name: text }))),
  startsAt: optional(text),
  endsAt: optional(text),
  allowedChannels: optional(listOf(text)),
  connectionUrls: optional(listOf(text)),
  laneChoices: optional(listOf(shape({ track: text, lanes: listOf(isRecord) }))),
  claimGuidance: optional(isRecord),
});

const manualWatch = shape({ checkedAt: text, channel: optional(channel) });

// What one platform's entry of a record has to be. The map is exhaustive, so a
// new key of SchedulerState fails to compile until it has a check. mergeSchedulerState
// checks the insides of the ones that are only `isRecord` or a plain list here.
const ENTRIES: Record<
  Exclude<keyof SchedulerState, "twitchExtensions" | "lastTickAt" | "installedAt">,
  Check
> = {
  sessions: session,
  authHealth: isRecord,
  campaigns: listOf(campaign),
  criticalHealth: isRecord,
  problemAlerts: isRecord,
  managedWatchTabs: shape({ tabId: count, channelUrl: text }),
  managedPageContextTabs: shape({ tabId: count, originUrl: text, origin: text }),
  manualWatch,
  manualWatchTabs: entriesOf(manualWatch),
  manualClosePause: isRecord,
  gamification: shape({ lastCheckedAt: text }),
  farmingSessions: shape({ id: text, startedAt: time }),
  accountProgress: shape({
    lastCheckedAt: text,
    progress: optional(
      shape({
        streak: optional(shape({ days: listOf(isRecord) })),
        dailyReward: optional(isRecord),
      }),
    ),
  }),
  watchlistStatus: shape({
    lastCheckedAt: text,
    channels: entriesOf(shape({ checkedAt: text, status: optional(isRecord) })),
  }),
  channelPointsBalances: shape({
    accountId: text,
    retryAt: optional(text),
    channels: entriesOf(
      shape({
        checkedAt: text,
        points: optional(count),
        fetchedAt: optional(text),
        noPoints: optional(flag),
        channelId: optional(text),
      }),
    ),
  }),
  campaignSearchBackoffs: shape({ campaignId: text, retryAt: text, fingerprint: text }),
  campaignHolds: Array.isArray,
  removedCampaigns: Array.isArray,
  campaignHistory: Array.isArray,
  campaignAccounts: text,
  deadlineInfeasibleRewardIds: listOf(text),
  obtainedRewardTimes: isRecord,
  watchStreaks: isRecord,
  watchStreakLists: shape({
    accountId: text,
    checkedAt: text,
    entries: listOf(
      shape({
        channelId: text,
        login: text,
        count,
        due: flag,
        followed: optional(flag),
        stream: optional(shape({ broadcastId: text })),
      }),
    ),
  }),
  secondChannels: shape({ accountId: text, channelId: text, login: text, sent: count }),
  raidJoins: listOf(text),
  rewardCodes: shape({ accountId: text, checkedAt: text, records: listOf(isRecord) }),
  chatPresence: shape({ state: text }),
};

// Those that are not split by platform.
const WHOLE = {
  twitchExtensions: entriesOf(
    shape({ status: text, updatedAt: text, progress: listOf(isRecord), pending: listOf(isRecord) }),
  ),
  lastTickAt: time,
  installedAt: time,
} satisfies Partial<Record<keyof SchedulerState, Check>>;

// One platform's part of a stored state, and the names of its damaged parts.
// Throws a SyntaxError for a value that is no state at all.
export function readOldState(
  value: unknown,
  platform: Platform,
): { state: SchedulerState; damaged: string[] } {
  if (!isRecord(value)) throw new SyntaxError("Invalid scheduler state");
  const usable: Record<string, unknown> = {};
  const damaged: string[] = [];
  for (const [key, check] of Object.entries(WHOLE)) {
    if (key === "twitchExtensions" && platform !== "twitch") continue;
    const part = value[key];
    if (part === undefined || part === null) continue;
    if (check(part)) usable[key] = part;
    else damaged.push(key);
  }
  for (const [key, check] of Object.entries(ENTRIES)) {
    const record = value[key];
    if (record === undefined || record === null) continue;
    const entry = isRecord(record) ? record[platform] : null;
    if (entry === undefined) continue;
    if (check(entry)) usable[key] = { [platform]: entry };
    else {
      damaged.push(key);
      // Each campaign has its own claims, so one that is damaged takes no other
      // with it.
      if (key === "campaigns" && Array.isArray(entry))
        usable[key] = { [platform]: entry.filter(campaign) };
    }
  }
  return {
    state: pickPlatformState(mergeSchedulerState(usable), platform, mergeSchedulerState(undefined)),
    damaged,
  };
}
