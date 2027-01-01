import type { ActivityEvent, StoredEngineEvent } from "./events";
import type { Platform } from "./models";
import type { RewardCountKey, TalliedKind } from "./rewardEvents";

export interface TallyEntry {
  kind: TalliedKind;
  subject: { id: string; login?: string; name?: string; imageUrl?: string };
  total: number;
  // Per reason code: how many gains and how much they added up to.
  breakdown: Record<string, { count: number; amount: number }>;
}

export interface FarmingSessionSummary {
  id: string;
  platform: Platform;
  startedAt: string;
  endedAt?: string;
  tallies: Record<string, TallyEntry>;
  rewardCounts: Partial<Record<RewardCountKey, number>>;
}

// Tab open/close is plumbing: it stays in the engine's event contract (the
// churn breaker reads it) but is shown only in diagnostics.
const NON_TIMELINE_CODES: ReadonlySet<string> = new Set([
  "page_context_opened",
  "page_context_closed",
]);

export function isActivityTimelineEvent(event: { category: string; code?: string }): boolean {
  return event.category === "activity" && !NON_TIMELINE_CODES.has(event.code ?? "");
}

export function rewardCountKey(event: ActivityEvent): RewardCountKey | undefined {
  if (event.code === "reward_claimed") return "drop";
  if (event.code === "reward_obtained") return event.data.kind;
  return undefined;
}

export function tallyKey(event: ActivityEvent): string | undefined {
  if (event.code === "points_earned") return `channel_points:${event.data.channelId}`;
  return undefined;
}

// Folds one stored event into its session's summary. Pure: the host applies it
// inside the transaction that stores the event, so concurrent writers each fold
// onto the latest record. An event outside any session leaves it unchanged.
export function foldSessionEvent(
  summary: FarmingSessionSummary | undefined,
  event: StoredEngineEvent,
): FarmingSessionSummary | undefined {
  if (event.category !== "activity" || typeof event.sessionId !== "string" || !event.platform)
    return summary;
  const base: FarmingSessionSummary = summary ?? {
    id: event.sessionId,
    platform: event.platform,
    startedAt: event.code === "session_started" ? event.data.startedAt : event.at,
    tallies: {},
    rewardCounts: {},
  };
  if (event.code === "session_started") {
    return event.data.startedAt < base.startedAt
      ? { ...base, startedAt: event.data.startedAt }
      : base;
  }
  if (event.code === "session_ended") return { ...base, endedAt: event.data.endedAt };
  const key = tallyKey(event);
  if (key !== undefined && event.code === "points_earned") {
    const previous = base.tallies[key];
    const reason = previous?.breakdown[event.data.reason] ?? { count: 0, amount: 0 };
    const subject = {
      ...(previous?.subject ?? { id: event.data.channelId }),
      ...(event.data.channelLogin ? { login: event.data.channelLogin } : {}),
      ...(event.data.channelDisplayName ? { name: event.data.channelDisplayName } : {}),
      ...(event.data.channelImageUrl ? { imageUrl: event.data.channelImageUrl } : {}),
    };
    return {
      ...base,
      tallies: {
        ...base.tallies,
        [key]: {
          kind: "channel_points",
          subject,
          total: (previous?.total ?? 0) + event.data.amount,
          breakdown: {
            ...previous?.breakdown,
            [event.data.reason]: {
              count: reason.count + 1,
              amount: reason.amount + event.data.amount,
            },
          },
        },
      },
    };
  }
  const counted = rewardCountKey(event);
  if (counted !== undefined) {
    return {
      ...base,
      rewardCounts: { ...base.rewardCounts, [counted]: (base.rewardCounts[counted] ?? 0) + 1 },
    };
  }
  return summary === undefined ? base : summary;
}

// A history loaded after an outage already has a separately folded, disjoint
// batch of live activity. Timeline retention must never truncate its tallies.
export function mergeSessionDelta(
  base: FarmingSessionSummary,
  delta: FarmingSessionSummary,
): FarmingSessionSummary {
  const rewardCounts = { ...base.rewardCounts };
  for (const key of Object.keys(delta.rewardCounts) as RewardCountKey[]) {
    rewardCounts[key] = (rewardCounts[key] ?? 0) + (delta.rewardCounts[key] ?? 0);
  }
  const tallies = { ...base.tallies };
  for (const [key, gain] of Object.entries(delta.tallies)) {
    const previous = tallies[key];
    if (!previous) {
      tallies[key] = gain;
      continue;
    }
    const breakdown = { ...previous.breakdown };
    for (const [reason, change] of Object.entries(gain.breakdown)) {
      const prior = breakdown[reason];
      breakdown[reason] = {
        count: (prior?.count ?? 0) + change.count,
        amount: (prior?.amount ?? 0) + change.amount,
      };
    }
    tallies[key] = {
      kind: gain.kind,
      subject: { ...previous.subject, ...gain.subject },
      total: previous.total + gain.total,
      breakdown,
    };
  }
  return {
    ...base,
    ...delta,
    startedAt: base.startedAt < delta.startedAt ? base.startedAt : delta.startedAt,
    rewardCounts,
    tallies,
  };
}

// A session can appear in more than one page. Count its newest supplied
// summary once. Session time includes waiting for a channel to go live.
export function farmingStatistics(sessions: readonly FarmingSessionSummary[], now: number) {
  const unique = new Map(sessions.map((s) => [s.id, s]));
  let points = 0;
  let rewards = 0;
  let durationMs = 0;
  for (const session of unique.values()) {
    for (const entry of Object.values(session.tallies)) {
      if (entry.kind === "channel_points") points += entry.total;
    }
    for (const count of Object.values(session.rewardCounts)) rewards += count;
    const end = session.endedAt ? Date.parse(session.endedAt) : now;
    const elapsed = Math.min(end, now) - Date.parse(session.startedAt);
    if (elapsed > 0) durationMs += elapsed;
  }
  return {
    sessionCount: unique.size,
    points,
    rewards,
    durationMs,
    pointsPerHour: durationMs > 0 ? (points * 3_600_000) / durationMs : undefined,
  };
}
