import { describe, expect, it, vi } from "vitest";
import type { EngineEvent } from "@lurkloot/shared/events";
import {
  fetchKickAccountProgress,
  KICK_CHALLENGES_URL,
  KICK_LEVEL_URL,
  KICK_STREAK_URL,
  parseKickDailyReward,
  parseKickLevel,
  parseKickStreak,
} from "@lurkloot/core/kick/accountProgress";

// Kick's level, streak and challenges, as kick.com returned them (live
// responses, trimmed of art URLs).
const LEVEL = {
  data: {
    badge: { badge_type: "global", name: "level", metadata: { level: 64 } },
    level: 64,
    progress_xp: 3144,
    total_xp: 322128,
    user_id: 25869961,
    xp_to_next_level: 12280,
  },
  message: "success",
};
// Fourteen days kept, today (15) not claimed yet: the current window holds
// only today, the previous one the last seven kept days.
const STREAK = {
  data: {
    current_streak: 14,
    recharge: { balance: 1, gap: null, unavailable_reason: "no_gap" },
    window: {
      cells: [{ status: "pending", streak_number: 15 }],
      end: 21,
      previous_cells: [8, 9, 10, 11, 12, 13, 14].map((streak_number) => ({
        status: "claimed",
        streak_number,
      })),
      start: 15,
    },
  },
  message: "success",
};
const CHALLENGES = {
  data: [
    {
      condition: { progress: 2, threshold: 60, type: "watch_time_minutes" },
      contributes_to_streak: true,
      featured: false,
      id: "019f1234-3dc2-71f4-a53e-7c4055ce5b12",
      name: "Daily Reward",
      recurrence: "daily",
      status: "in_progress",
    },
    {
      condition: { progress: 2, threshold: 180, type: "watch_time_minutes" },
      contributes_to_streak: false,
      featured: true,
      id: "01a1c81b-e588-721b-9f82-95f7b5ce426b",
      name: "Sunset Reward Case",
      recurrence: "daily",
      status: "in_progress",
    },
  ],
};

function fetcher(responses: Record<string, unknown>) {
  const fetchJson = vi.fn(async (url: string) => {
    const response = responses[url];
    if (response instanceof Error) throw response;
    if (response === undefined) throw new Error(`unexpected ${url}`);
    return response;
  });
  return { fetchJson } as unknown as Parameters<typeof fetchKickAccountProgress>[0] & {
    fetchJson: typeof fetchJson;
  };
}

const future = (number: number) => ({ number, status: "future" });

describe("Kick account progress", () => {
  it("parses the level and the XP inside it", () => {
    expect(parseKickLevel(LEVEL)).toEqual({
      platform: "kick",
      level: 64,
      progressXp: 3144,
      xpToNextLevel: 12280,
    });
  });

  it("rejects a level body missing any of level, progress or XP to next", () => {
    expect(parseKickLevel({ data: { level: 56, progress_xp: 10 } })).toBeUndefined();
    expect(
      parseKickLevel({ data: { level: -1, progress_xp: 1, xp_to_next_level: 1 } }),
    ).toBeUndefined();
    expect(
      parseKickLevel({ data: { level: "x", progress_xp: 1, xp_to_next_level: 1 } }),
    ).toBeUndefined();
    expect(parseKickLevel(null)).toBeUndefined();
    expect(parseKickLevel({})).toBeUndefined();
  });

  it("parses the streak with today's window padded to seven days", () => {
    expect(parseKickStreak(STREAK)).toEqual({
      length: 14,
      days: [{ number: 15, status: "pending" }, ...[16, 17, 18, 19, 20, 21].map(future)],
      recharges: 1,
      broken: false,
    });
  });

  it("keeps the window's own statuses and drops cells it cannot read", () => {
    const streak = parseKickStreak({
      data: {
        current_streak: 3,
        recharge: { balance: 0 },
        window: {
          cells: [
            { status: "claimed", streak_number: 1 },
            { status: "recharged", streak_number: 2 },
            { status: "claimed", streak_number: 3 },
            { status: "sparkly", streak_number: 4 },
            { status: "pending" },
          ],
        },
      },
    });
    expect(streak?.days).toEqual([
      { number: 1, status: "claimed" },
      { number: 2, status: "recharged" },
      { number: 3, status: "claimed" },
      ...[4, 5, 6, 7].map(future),
    ]);
    expect(streak?.recharges).toBe(0);
  });

  it("marks a run broken when the day before today was missed, and offers a recharge", () => {
    const streak = parseKickStreak({
      data: {
        current_streak: 9,
        recharge: { balance: 2, gap: { start: 10, end: 11 }, unavailable_reason: null },
        window: {
          cells: [
            { status: "missing", streak_number: 10 },
            { status: "missing", streak_number: 11 },
            { status: "pending", streak_number: 12 },
          ],
          previous_cells: [{ status: "claimed", streak_number: 9 }],
        },
      },
    });
    expect(streak).toMatchObject({ length: 9, broken: true, recharges: 2, rechargeableDays: 2 });
  });

  it("looks across both windows for the missed day", () => {
    const streak = parseKickStreak({
      data: {
        current_streak: 7,
        recharge: { balance: 0, gap: { start: 8, end: 8 }, unavailable_reason: "no_balance" },
        window: {
          cells: [{ status: "pending", streak_number: 9 }],
          previous_cells: [{ status: "missing", streak_number: 8 }],
        },
      },
    });
    expect(streak?.broken).toBe(true);
    // No recharge to spend, so none is offered.
    expect(streak).not.toHaveProperty("rechargeableDays");
  });

  it("reads no streak without a current length", () => {
    expect(parseKickStreak({ data: { length_days: 14 } })).toBeUndefined();
    expect(parseKickStreak({ data: { current_streak: 2.5 } })).toBeUndefined();
    expect(parseKickStreak(null)).toBeUndefined();
  });

  it("finds the daily reward that keeps the streak", () => {
    expect(parseKickDailyReward(CHALLENGES)).toEqual({
      progressMinutes: 2,
      thresholdMinutes: 60,
      claimed: false,
    });
    expect(
      parseKickDailyReward({
        data: [
          {
            contributes_to_streak: true,
            claimed_at: "2026-11-27T12:00:00Z",
            condition: { progress: 75, threshold: 60 },
          },
        ],
      }),
    ).toEqual({ progressMinutes: 60, thresholdMinutes: 60, claimed: true });
    expect(parseKickDailyReward({ data: [CHALLENGES.data[1]] })).toBeUndefined();
    expect(parseKickDailyReward({ data: {} })).toBeUndefined();
  });

  it("reads the streak and the daily reward after the level", async () => {
    const fake = fetcher({
      [KICK_LEVEL_URL]: LEVEL,
      [KICK_STREAK_URL]: STREAK,
      [KICK_CHALLENGES_URL]: CHALLENGES,
    });

    await expect(fetchKickAccountProgress(fake, { emit: () => undefined })).resolves.toEqual({
      platform: "kick",
      level: 64,
      progressXp: 3144,
      xpToNextLevel: 12280,
      streak: parseKickStreak(STREAK),
      dailyReward: { progressMinutes: 2, thresholdMinutes: 60, claimed: false },
    });
    expect(fake.fetchJson.mock.calls.map(([url]) => url)).toEqual([
      "https://web.kick.com/api/v1/gamification/user/level",
      "https://web.kick.com/api/v1/gamification/streak?window_size=7",
      "https://web.kick.com/api/v1/gamification/challenges",
    ]);
  });

  it("keeps the level when the streak or the daily reward cannot be read", async () => {
    const events: EngineEvent[] = [];
    const fake = fetcher({
      [KICK_LEVEL_URL]: LEVEL,
      [KICK_STREAK_URL]: new Error("streak down"),
      [KICK_CHALLENGES_URL]: new Error("challenges down"),
    });

    const progress = await fetchKickAccountProgress(fake, { emit: (e) => events.push(e) });
    expect(progress).toEqual({
      platform: "kick",
      level: 64,
      progressXp: 3144,
      xpToNextLevel: 12280,
    });
    expect(events).toContainEqual(
      expect.objectContaining({ level: "debug", message: "Kick streak read failed: streak down" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        level: "debug",
        message: "Kick daily reward read failed: challenges down",
      }),
    );
  });

  it("reads nothing more from an unreadable level", async () => {
    const unreadable = fetcher({ [KICK_LEVEL_URL]: { data: {} } });
    await expect(
      fetchKickAccountProgress(unreadable, { emit: () => undefined }),
    ).resolves.toBeUndefined();
    expect(unreadable.fetchJson).toHaveBeenCalledOnce();
  });

  it("lets a level failure reach the caller", async () => {
    const fake = fetcher({ [KICK_LEVEL_URL]: new Error("level down") });
    await expect(fetchKickAccountProgress(fake, { emit: () => undefined })).rejects.toThrow(
      "level down",
    );
  });
});
