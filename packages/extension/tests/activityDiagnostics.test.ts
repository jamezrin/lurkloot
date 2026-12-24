import { describe, expect, it } from "vitest";
import type { ActivityEvent, EngineEvent } from "@lurkloot/shared/events";
import { activityDiagnostic, withActivityDiagnostics } from "@lurkloot/core/activityDiagnostics";

const TARGET = {
  campaignId: "campaign-1",
  campaignName: "Summer Campaign",
  rewardId: "reward-1",
  rewardName: "Golden Hat",
  rewardImageUrl: "https://cdn.example.test/reward.png",
  campaignUrl: "https://example.test/campaign",
};

const EVENTS = {
  twitch_extension_action: {
    category: "activity",
    code: "twitch_extension_action",
    level: "info",
    platform: "twitch",
    data: { provider: "nopixel", action: "giveaway_joined", channel: "buddha" },
  },
  farming_started: {
    category: "activity",
    code: "farming_started",
    level: "info",
    platform: "twitch",
    data: { ...TARGET, channel: "SomeStreamer" },
  },
  farming_stopped: {
    category: "activity",
    code: "farming_stopped",
    level: "warn",
    platform: "twitch",
    data: { ...TARGET, reason: "channel_offline" },
  },
  campaign_set_aside: {
    category: "activity",
    code: "campaign_set_aside",
    level: "warn",
    platform: "twitch",
    data: { ...TARGET, until: "2026-12-24T12:30:00.000Z", minutes: 16 },
  },
  reward_claimed: {
    category: "activity",
    code: "reward_claimed",
    level: "info",
    platform: "kick",
    data: { ...TARGET, method: "manual" },
  },
  interruption: {
    category: "activity",
    code: "interruption",
    level: "error",
    data: { reason: "platform_error", detail: "HTTP 503 from the drops endpoint" },
  },
  challenge_claimed: {
    category: "activity",
    code: "challenge_claimed",
    level: "info",
    platform: "kick",
    data: { challengeId: "challenge-7", rarity: "rare", recurrence: "daily" },
  },
  watch_streak_ended: {
    category: "activity",
    code: "watch_streak_ended",
    level: "info",
    platform: "twitch",
    data: { channel: "streamer", outcome: "credited" },
  },
  page_context_opened: {
    category: "activity",
    code: "page_context_opened",
    level: "info",
    platform: "kick",
    data: { host: "kick.com", reason: "background_rejected" },
  },
  page_context_closed: {
    category: "activity",
    code: "page_context_closed",
    level: "info",
    platform: "kick",
    data: { host: "kick.com", reason: "user_tab_available" },
  },
  auth_health_changed: {
    category: "activity",
    code: "auth_health_changed",
    level: "error",
    platform: "twitch",
    data: { from: "healthy", to: "blocked", reason: "security_policy_blocked" },
  },
  critical_failure_detected: {
    category: "activity",
    code: "critical_failure_detected",
    level: "error",
    platform: "kick",
    data: { reason: "page_context_churn" },
  },
  critical_failure_cleared: {
    category: "activity",
    code: "critical_failure_cleared",
    level: "info",
    platform: "kick",
    data: { reason: "page_context_churn" },
  },
  reward_obtained: {
    category: "activity",
    code: "reward_obtained",
    level: "info",
    platform: "kick",
    data: {
      kind: "challenge_card",
      source: { platform: "kick" },
      rarity: "legendary",
      details: [{ key: "recurrence", value: "daily" }],
    },
  },
  points_earned: {
    category: "activity",
    code: "points_earned",
    level: "info",
    platform: "twitch",
    data: { channelId: "77", channelLogin: "shroud", reason: "WATCH", amount: 50 },
  },
  session_started: {
    category: "activity",
    code: "session_started",
    level: "info",
    platform: "twitch",
    data: { sessionId: "s1", startedAt: "2026-10-30T10:00:00.000Z" },
  },
  session_ended: {
    category: "activity",
    code: "session_ended",
    level: "info",
    platform: "twitch",
    data: {
      sessionId: "s1",
      startedAt: "2026-10-30T10:00:00.000Z",
      endedAt: "2026-10-30T12:00:00.000Z",
      reason: "disabled",
    },
  },
  // `satisfies` keeps each entry's literal type while still failing the build if
  // a new activity code is added without a sample here.
} satisfies Record<ActivityEvent["code"], ActivityEvent>;

describe("activity diagnostics", () => {
  it("describes every activity code in English", () => {
    expect(activityDiagnostic(EVENTS.farming_started).message).toBe(
      'Started farming "Golden Hat" from campaign "Summer Campaign" (campaign campaign-1, reward reward-1) on channel SomeStreamer',
    );
    expect(activityDiagnostic(EVENTS.farming_stopped).message).toBe(
      'Stopped farming "Golden Hat" from campaign "Summer Campaign" (campaign campaign-1, reward reward-1): reason=channel_offline',
    );
    expect(activityDiagnostic(EVENTS.campaign_set_aside).message).toBe(
      'Set aside "Golden Hat" from campaign "Summer Campaign" (campaign campaign-1, reward reward-1) until 2026-12-24T12:30:00.000Z: 16 minutes of watching credited nothing',
    );
    expect(activityDiagnostic(EVENTS.reward_claimed).message).toBe(
      'Claimed "Golden Hat" from campaign "Summer Campaign" (campaign campaign-1, reward reward-1) via manual claim',
    );
    expect(activityDiagnostic(EVENTS.interruption).message).toBe(
      "Farming interrupted: reason=platform_error (HTTP 503 from the drops endpoint)",
    );
    expect(activityDiagnostic(EVENTS.challenge_claimed).message).toBe(
      "Claimed rare daily challenge challenge-7",
    );
    expect(activityDiagnostic(EVENTS.watch_streak_ended).message).toBe(
      "Watch streak on streamer counted",
    );
    expect(
      activityDiagnostic({
        ...EVENTS.watch_streak_ended,
        data: { channel: "streamer", outcome: "not_confirmed" },
      } as ActivityEvent).message,
    ).toBe("Watch streak on streamer not confirmed after every try");
    expect(
      activityDiagnostic({
        ...EVENTS.watch_streak_ended,
        data: { channel: "streamer", outcome: "playback_failed" },
      } as ActivityEvent).message,
    ).toBe("Watch streak on streamer could not be watched: playback kept failing; moving on");
    expect(activityDiagnostic(EVENTS.page_context_opened).message).toBe(
      "Opened managed page context on kick.com: reason=background_rejected",
    );
    expect(activityDiagnostic(EVENTS.page_context_closed).message).toBe(
      "Closed managed page context on kick.com: reason=user_tab_available",
    );
    expect(activityDiagnostic(EVENTS.auth_health_changed).message).toBe(
      "twitch authentication health changed from healthy to blocked: reason=security_policy_blocked",
    );
    expect(activityDiagnostic(EVENTS.critical_failure_detected).message).toBe(
      "kick flagged as critically failing: reason=page_context_churn",
    );
    expect(activityDiagnostic(EVENTS.critical_failure_cleared).message).toBe(
      "kick critical failure dismissed by the user, retrying: reason=page_context_churn",
    );
  });

  it("never leaves an activity code without a description", () => {
    for (const event of Object.values(EVENTS)) {
      const mirrored = activityDiagnostic(event);
      expect(mirrored.message).not.toBe("");
      expect(mirrored.message).not.toContain("undefined");
      expect(mirrored.code).toBe(event.code);
    }
  });

  it("carries the activity level, platform and structured data onto the mirror", () => {
    expect(activityDiagnostic(EVENTS.farming_stopped)).toEqual({
      category: "diagnostic",
      level: "warn",
      platform: "twitch",
      code: "farming_stopped",
      mirroredActivity: true,
      message:
        'Stopped farming "Golden Hat" from campaign "Summer Campaign" (campaign campaign-1, reward reward-1): reason=channel_offline',
      data: { ...TARGET, reason: "channel_offline" },
    });
  });

  it("omits the platform when the activity event has none", () => {
    expect(activityDiagnostic(EVENTS.interruption).platform).toBeUndefined();
    expect(activityDiagnostic(EVENTS.interruption)).not.toHaveProperty("platform");
  });

  it("keeps optional fields out of the message when absent", () => {
    expect(
      activityDiagnostic({
        ...EVENTS.farming_started,
        data: { ...TARGET },
      }).message,
    ).not.toContain("on channel");
    expect(
      activityDiagnostic({
        category: "activity",
        code: "interruption",
        level: "warn",
        data: { reason: "runtime_restart" },
      }).message,
    ).toBe("Farming interrupted: reason=runtime_restart");
    expect(
      activityDiagnostic({
        category: "activity",
        code: "auth_health_changed",
        level: "info",
        platform: "kick",
        data: { from: "checking", to: "healthy" },
      }).message,
    ).toBe("kick authentication health changed from checking to healthy");
  });

  it("mirrors activity events through the wrapped emitter and leaves diagnostics alone", () => {
    const events: EngineEvent[] = [];
    const emit = withActivityDiagnostics((event) => events.push(event));

    emit(EVENTS.reward_claimed);
    emit({ category: "diagnostic", level: "debug", message: "Kick fetch kick.com 200" });

    expect(events.map(({ emittedAt, ...event }) => event)).toEqual([
      EVENTS.reward_claimed,
      activityDiagnostic(EVENTS.reward_claimed),
      { category: "diagnostic", level: "debug", message: "Kick fetch kick.com 200" },
    ]);
  });

  it("does not mirror tallied points into diagnostics", () => {
    const events: EngineEvent[] = [];
    const emit = withActivityDiagnostics((event) => events.push(event));

    emit(EVENTS.points_earned);
    emit(EVENTS.reward_obtained);

    expect(events.map(({ emittedAt, ...event }) => event)).toEqual([
      EVENTS.points_earned,
      EVENTS.reward_obtained,
      activityDiagnostic(EVENTS.reward_obtained),
    ]);
  });

  it("flattens a reward's source and details into the diagnostic data", () => {
    expect(activityDiagnostic(EVENTS.reward_obtained).data).toMatchObject({
      kind: "challenge_card",
      sourcePlatform: "kick",
      rarity: "legendary",
      detail_recurrence: "daily",
    });
  });

  it("stamps every emitted event with the time it was emitted", () => {
    const events: EngineEvent[] = [];
    const emit = withActivityDiagnostics((event) => events.push(event));

    emit(EVENTS.reward_claimed);

    // An activity event and its mirror describe one moment, so they share it.
    const [activity, mirror] = events;
    expect(activity.emittedAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(mirror.emittedAt).toBe(activity.emittedAt);
  });

  it("keeps an emittedAt the caller already set", () => {
    const events: EngineEvent[] = [];
    const emit = withActivityDiagnostics((event) => events.push(event));

    emit({ ...EVENTS.reward_claimed, emittedAt: "2020-01-01T00:00:00.000Z" });

    expect(events.map((event) => event.emittedAt)).toEqual([
      "2020-01-01T00:00:00.000Z",
      "2020-01-01T00:00:00.000Z",
    ]);
  });

  it("emits the mirror right after its activity event so the log stays ordered", () => {
    const events: EngineEvent[] = [];
    const emit = withActivityDiagnostics((event) => events.push(event));

    emit(EVENTS.farming_stopped);
    emit(EVENTS.farming_started);

    expect(events.map((event) => `${event.category}:${event.code ?? ""}`)).toEqual([
      "activity:farming_stopped",
      "diagnostic:farming_stopped",
      "activity:farming_started",
      "diagnostic:farming_started",
    ]);
  });
});
