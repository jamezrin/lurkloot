import { PLATFORMS, type Platform, type PlatformAuthHealth, type SchedulerState } from "./models";

// Splits a scheduler state into its platforms' parts and joins such parts into
// one state again. A host that farms one platform per engine stores the parts;
// the popup shows them joined.

// Who owns each SchedulerState key. The map is exhaustive, so adding a key to
// SchedulerState fails to compile until it is classified here:
// - "platform": a record with an entry per platform.
// - "twitch": belongs to Twitch as a whole.
// - "shared": an ISO timestamp that belongs to no platform. Every part keeps it.
const OWNERS: Record<keyof SchedulerState, "platform" | "twitch" | "shared"> = {
  sessions: "platform",
  authHealth: "platform",
  campaigns: "platform",
  criticalHealth: "platform",
  problemAlerts: "platform",
  managedWatchTabs: "platform",
  managedPageContextTabs: "platform",
  manualWatch: "platform",
  manualWatchTabs: "platform",
  manualClosePause: "platform",
  gamification: "platform",
  farmingSessions: "platform",
  accountProgress: "platform",
  watchlistStatus: "platform",
  channelPointsBalances: "platform",
  campaignSearchBackoffs: "platform",
  campaignHolds: "platform",
  removedCampaigns: "platform",
  campaignHistory: "platform",
  campaignAccounts: "platform",
  deadlineInfeasibleRewardIds: "platform",
  watchStreaks: "platform",
  watchStreakLists: "platform",
  secondChannels: "platform",
  rewardCodes: "platform",
  obtainedRewardTimes: "platform",
  raidJoins: "platform",
  chatPresence: "platform",
  twitchExtensions: "twitch",
  lastTickAt: "shared",
  installedAt: "shared",
};

const KEYS = Object.keys(OWNERS) as (keyof SchedulerState)[];

// The state with only `platform`'s part. The other platform's part is that of
// `empty`. The result is a copy, so changing it changes neither input.
export function pickPlatformState(
  state: SchedulerState,
  platform: Platform,
  empty: SchedulerState,
): SchedulerState {
  const parts = { twitch: empty, kick: empty, [platform]: state };
  return join(parts, [state]);
}

// One state with each platform's part from its own state, or from `base` for a
// platform that has none. A shared timestamp is the latest one the states have.
// The result is a copy, so changing it changes none of the inputs.
export function mergePlatformStates(
  states: Partial<Record<Platform, SchedulerState>>,
  base: SchedulerState,
): SchedulerState {
  const given = PLATFORMS.flatMap((platform) => states[platform] ?? []);
  const parts = { twitch: states.twitch ?? base, kick: states.kick ?? base };
  return join(parts, given.length > 0 ? given : [base]);
}

function join(
  parts: Record<Platform, SchedulerState>,
  timestampSources: readonly SchedulerState[],
): SchedulerState {
  const joined: Record<string, unknown> = {};
  for (const key of KEYS) {
    const owner = OWNERS[key];
    const value =
      owner === "platform"
        ? joinEntries(key, parts)
        : owner === "twitch"
          ? parts.twitch[key]
          : latest(timestampSources.map((state) => state[key] as string | undefined));
    if (value !== undefined) joined[key] = value;
  }
  return structuredClone(joined) as unknown as SchedulerState;
}

// Undefined when neither part has the record, so an absent key stays absent.
function joinEntries(
  key: keyof SchedulerState,
  parts: Record<Platform, SchedulerState>,
): Partial<Record<Platform, unknown>> | undefined {
  const entries: Partial<Record<Platform, unknown>> = {};
  let present = false;
  for (const platform of PLATFORMS) {
    const record = parts[platform][key] as Partial<Record<Platform, unknown>> | undefined;
    if (!record) continue;
    present = true;
    if (record[platform] !== undefined) entries[platform] = record[platform];
  }
  return present ? entries : undefined;
}

function latest(timestamps: readonly (string | undefined)[]): string | undefined {
  return timestamps
    .filter((at) => at !== undefined)
    .sort()
    .at(-1);
}

/** What was stored for an account, while that account is the one signed in. A
 * probe that could not tell who is signed in keeps the last one. "checking"
 * means a credential changed since the last probe, maybe to another account's. */
export function signedInAccountOnly<T extends { accountId: string }>(
  stored: T | undefined,
  auth: PlatformAuthHealth,
): T | undefined {
  if (
    auth.status === "checking"
    || auth.status === "missing_credentials"
    || auth.status === "invalid_credentials"
  )
    return undefined;
  return auth.accountId === undefined || auth.accountId === stored?.accountId ? stored : undefined;
}
