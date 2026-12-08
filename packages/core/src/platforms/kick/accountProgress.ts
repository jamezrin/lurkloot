import type { EventEmitter } from "@lurkloot/shared/events";
import type {
  KickAccountProgress,
  KickDailyReward,
  KickStreak,
  KickStreakDay,
  KickStreakDayStatus,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import { diagnostic, type PageFetcher } from "../adapter";

// Kick's global viewer level, its daily streak and the daily reward that keeps
// the streak. All are internal web endpoints read with the signed-in session,
// the same way kick.com's own navbar streak card reads them; shapes confirmed
// against live responses.
export const KICK_LEVEL_URL = "https://web.kick.com/api/v1/gamification/user/level";
// The signed-in user's own streak, with the day window and the recharges. The
// window is seven days wide, as on kick.com's streak card.
export const KICK_STREAK_WINDOW_DAYS = 7;
export const KICK_STREAK_URL = `https://web.kick.com/api/v1/gamification/streak?window_size=${KICK_STREAK_WINDOW_DAYS}`;
export const KICK_CHALLENGES_URL = "https://web.kick.com/api/v1/gamification/challenges";

interface KickLevelBody {
  level?: unknown;
  progress_xp?: unknown;
  xp_to_next_level?: unknown;
}

interface KickStreakCellBody {
  status?: unknown;
  streak_number?: unknown;
}

interface KickStreakBody {
  current_streak?: unknown;
  recharge?: {
    balance?: unknown;
    gap?: { start?: unknown; end?: unknown } | null;
    // Null when a recharge can be used now; otherwise why not ("no_gap", ...).
    unavailable_reason?: unknown;
  } | null;
  window?: {
    start?: unknown;
    end?: unknown;
    cells?: unknown;
    previous_cells?: unknown;
  } | null;
}

interface KickChallengeBody {
  recurrence?: unknown;
  status?: unknown;
  claimed_at?: unknown;
  contributes_to_streak?: unknown;
  condition?: { progress?: unknown; threshold?: unknown; type?: unknown } | null;
}

// Kick wraps these in `data`; a bare body is accepted too, as elsewhere in this
// adapter, so an envelope change does not silently read as "no level".
function body<T>(response: unknown): T | undefined {
  if (!response || typeof response !== "object") return undefined;
  const data = (response as { data?: unknown }).data;
  if (data && typeof data === "object") return data as T;
  return response as T;
}

function count(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 0 ? number : undefined;
}

export function parseKickLevel(
  response: unknown,
): Omit<KickAccountProgress, "streak" | "dailyReward"> | undefined {
  const level = body<KickLevelBody>(response);
  if (!level) return undefined;
  const value = count(level.level);
  const progressXp = count(level.progress_xp);
  const xpToNextLevel = count(level.xp_to_next_level);
  if (value === undefined || progressXp === undefined || xpToNextLevel === undefined) {
    return undefined;
  }
  return { platform: "kick", level: value, progressXp, xpToNextLevel };
}

const STREAK_DAY_STATUSES: ReadonlySet<string> = new Set<KickStreakDayStatus>([
  "claimed",
  "recharged",
  "pending",
  "future",
  "missing",
]);

// A cell with a status this parser does not know is dropped rather than
// guessed at; the rest of the window still stands.
function streakDays(value: unknown): KickStreakDay[] {
  if (!Array.isArray(value)) return [];
  const days: KickStreakDay[] = [];
  for (const cell of value as KickStreakCellBody[]) {
    const number = count(cell?.streak_number);
    const status = cell?.status;
    if (number === undefined || typeof status !== "string" || !STREAK_DAY_STATUSES.has(status)) {
      continue;
    }
    days.push({ number, status: status as KickStreakDayStatus });
  }
  return days.sort((a, b) => a.number - b.number);
}

// Kick sends only the days it has reached; kick.com pads the rest of the
// window with upcoming days, and so does this.
function padWindow(days: KickStreakDay[], width: number): KickStreakDay[] {
  const last = days.at(-1)?.number ?? 0;
  const padding = Array.from({ length: Math.max(width - days.length, 0) }, (_, index) => ({
    number: last + index + 1,
    status: "future" as const,
  }));
  return [...days, ...padding];
}

export function parseKickStreak(
  response: unknown,
  windowDays = KICK_STREAK_WINDOW_DAYS,
): KickStreak | undefined {
  const streak = body<KickStreakBody>(response);
  const length = count(streak?.current_streak);
  if (!streak || length === undefined) return undefined;
  const current = streakDays(streak.window?.cells);
  const previous = streakDays(streak.window?.previous_cells);
  // kick.com's rule: the run is breaking when the day just before today's
  // pending one was missed, looking across both windows.
  const track = [...previous, ...current];
  const today = track.findIndex((day) => day.status === "pending");
  const broken = today > 0 && track[today - 1]?.status === "missing";
  const recharge = streak.recharge;
  const recharges = count(recharge?.balance) ?? 0;
  const gapStart = count(recharge?.gap?.start);
  const gapEnd = count(recharge?.gap?.end);
  const rechargeableDays =
    recharge?.unavailable_reason === null
    && recharges > 0
    && gapStart !== undefined
    && gapEnd !== undefined
    && gapEnd >= gapStart
      ? gapEnd - gapStart + 1
      : undefined;
  return {
    length,
    days: padWindow(current, windowDays),
    recharges,
    broken,
    ...(rechargeableDays === undefined ? {} : { rechargeableDays }),
  };
}

// The daily challenge that keeps the streak. Kick marks it with
// contributes_to_streak; a list without one (or with an unreadable one) reads
// as no daily reward.
export function parseKickDailyReward(response: unknown): KickDailyReward | undefined {
  const challenges = (response as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(challenges)) return undefined;
  const reward = (challenges as KickChallengeBody[]).find(
    (challenge) => challenge?.contributes_to_streak === true,
  );
  if (!reward) return undefined;
  const progressMinutes = count(reward.condition?.progress);
  const thresholdMinutes = count(reward.condition?.threshold);
  if (progressMinutes === undefined || thresholdMinutes === undefined || thresholdMinutes <= 0) {
    return undefined;
  }
  const claimed =
    (typeof reward.claimed_at === "string" && reward.claimed_at.length > 0)
    || reward.status === "claimed";
  return {
    progressMinutes: Math.min(progressMinutes, thresholdMinutes),
    thresholdMinutes,
    claimed,
  };
}

async function optionalRead<T>(
  label: string,
  read: () => Promise<T | undefined>,
  { signal, emit }: { signal?: AbortSignal; emit: EventEmitter },
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    diagnostic(emit, "debug", `Kick ${label} read failed: ${errorMessage(error)}`, "kick");
    return undefined;
  }
}

// Reads the level, then the streak and the daily reward together. The level
// is the progress: without it this throws (or returns undefined on an
// unreadable body). The streak and the daily reward are optional, so a failure
// of either is reported and left out.
export async function fetchKickAccountProgress(
  fetcher: PageFetcher,
  { signal, emit }: { signal?: AbortSignal; emit: EventEmitter },
): Promise<KickAccountProgress | undefined> {
  const level = parseKickLevel(await fetcher.fetchJson<unknown>(KICK_LEVEL_URL, { signal }, emit));
  if (!level) {
    diagnostic(emit, "debug", "Kick level response had no readable level", "kick");
    return undefined;
  }
  const [streak, dailyReward] = await Promise.all([
    optionalRead(
      "streak",
      async () =>
        parseKickStreak(await fetcher.fetchJson<unknown>(KICK_STREAK_URL, { signal }, emit)),
      { signal, emit },
    ),
    optionalRead(
      "daily reward",
      async () =>
        parseKickDailyReward(
          await fetcher.fetchJson<unknown>(KICK_CHALLENGES_URL, { signal }, emit),
        ),
      { signal, emit },
    ),
  ]);
  return {
    ...level,
    ...(streak ? { streak } : {}),
    ...(dailyReward ? { dailyReward } : {}),
  };
}
