import { describe, expect, it, vi } from "vitest";
import type { ActivityEvent, EngineEvent, FarmingStopReason } from "@lurkloot/shared/events";
import type { DropCampaign, DropReward } from "@lurkloot/shared/models";
import type { Logger } from "../src/logger";
import { chooseCampaignDecision } from "@lurkloot/core/scheduler";
import { activityDiagnostic } from "@lurkloot/core/activityDiagnostics";
import { formatCliEvent, reportCliEvents } from "../src/events";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { createLogger } from "../src/logger";
import { formatDiscoveredCampaign, subscriptionWaitKeys } from "../src/runtime/status";
import { DEFAULT_ENGINE_SETTINGS } from "@lurkloot/shared/settings";
import { applySubscriptionMarks } from "@lurkloot/shared/rewards";

function dropReward(overrides: Partial<DropReward>): DropReward {
  return {
    id: "reward",
    name: "Reward",
    requiredMinutes: 0,
    watchedMinutes: 0,
    status: "locked",
    ...overrides,
  };
}

function dropCampaign(overrides: Partial<DropCampaign> = {}): DropCampaign {
  return {
    id: "arc-raiders-summer",
    platform: "twitch",
    name: "ARC Raiders Summer Drops",
    status: "active",
    rewards: [],
    ...overrides,
  };
}

function rewardEvent(
  code: "farming_started" | "farming_stopped" | "reward_claimed",
  rewardName: string,
  extra: Record<string, unknown> = {},
): EngineEvent {
  return {
    category: "activity",
    code,
    level: "info",
    platform: "twitch",
    data: {
      campaignId: "campaign-id",
      campaignName: "Campaign",
      rewardId: "reward-id",
      rewardName,
      ...extra,
    },
  } as EngineEvent;
}

function recordingLogger(lines: string[]): Logger {
  const log = (level: Logger["level"], message: string, scope?: string) => {
    lines.push(`${level.toUpperCase()}${scope ? ` [${scope}]` : ""} ${message}`);
  };
  return {
    level: "debug",
    log,
    debug: (message, scope) => log("debug", message, scope),
    info: (message, scope) => log("info", message, scope),
    warn: (message, scope) => log("warn", message, scope),
    error: (message, scope) => log("error", message, scope),
  };
}

describe("CLI engine event reporting", () => {
  it("logs an event batch in causal order through the logger", async () => {
    const lines: string[] = [];
    await reportCliEvents(
      [
        rewardEvent("farming_started", "Reward A"),
        rewardEvent("farming_stopped", "Reward A", { reason: "target_changed" }),
        rewardEvent("farming_started", "Reward B"),
      ],
      recordingLogger(lines),
    );

    expect(lines).toEqual([
      "INFO [twitch] Started farming Reward A from Campaign",
      "INFO [twitch] Stopped farming Reward A from Campaign: target changed",
      "INFO [twitch] Started farming Reward B from Campaign",
    ]);
  });

  it("surfaces the scheduler's campaign-filter idle reason as a warning", async () => {
    // Drives the real scheduler rather than asserting a hand-written string: a
    // headless user's only signal that their campaign filters left nothing to
    // farm is this log line, and the reason text lives in the scheduler.
    const decision = await chooseCampaignDecision(
      "twitch",
      [
        dropCampaign({
          accountLinked: false,
          rewards: [dropReward({ requiredMinutes: 60 })],
        }),
      ],
      // unlinkedCampaigns set to "skip" is what makes the eligibility check reject it.
      toEngineSettings({
        ...DEFAULT_CLI_SETTINGS,
        platform: {
          ...DEFAULT_CLI_SETTINGS.platform,
          twitch: { ...DEFAULT_CLI_SETTINGS.platform.twitch, unlinkedCampaigns: "skip" },
        },
      }),
      {
        listCandidateChannels: async () => [],
        checkChannel: async (candidate) => ({ live: false, categoryMatches: false, candidate }),
      },
    );
    expect(decision.action).toBe("idle");

    // Mirrors the scheduler's own idle-decision emit: warn level, reason
    // verbatim. The reason comes from the scheduler, but "warn" is asserted
    // rather than derived — chooseCampaignDecision returns a decision, not
    // events, so the decisionLevel mapping (idle → warn) is not covered here.
    // Deliberate seam: it is exercised by the scheduler tick tests instead.
    const lines: string[] = [];
    await reportCliEvents(
      [{ category: "diagnostic", level: "warn", platform: "twitch", message: decision.reason }],
      recordingLogger(lines),
    );

    expect(lines).toEqual([
      "WARN [twitch] All campaigns are skipped by your farming eligibility settings and no Watchlist channels",
    ]);
  });

  it.each([
    ["warn", ["WARN [kick] Farming interrupted: platform error (HTTP 503)"]],
    ["error", []],
  ] as const)(
    "suppresses debug and info engine events at the %s logger threshold",
    async (level, expected) => {
      const write = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((() => true) as typeof process.stderr.write);
      try {
        await reportCliEvents(
          [
            {
              category: "diagnostic",
              code: "request",
              level: "debug",
              platform: "twitch",
              message: "request detail",
            },
            rewardEvent("farming_started", "Reward A"),
            {
              category: "activity",
              code: "interruption",
              level: "warn",
              platform: "kick",
              data: { reason: "platform_error", detail: "HTTP 503" },
            },
          ],
          createLogger(level),
        );

        const lines = write.mock.calls.map(([line]) => String(line).replace(/^\S+ /, "").trim());
        expect(lines).toEqual(expected);
      } finally {
        write.mockRestore();
      }
    },
  );

  it("formats every activity variant and passes diagnostic prose through", () => {
    expect(formatCliEvent(rewardEvent("reward_claimed", "Reward", { method: "automatic" }))).toBe(
      "Claimed Reward from Campaign automatically",
    );
    expect(
      formatCliEvent({
        category: "activity",
        code: "campaign_set_aside",
        level: "warn",
        platform: "twitch",
        data: {
          campaignId: "campaign",
          campaignName: "Campaign",
          rewardId: "reward",
          rewardName: "Reward",
          until: "2026-12-24T12:30:00.000Z",
          minutes: 16,
        },
      }),
    ).toBe(
      "Set aside Campaign until 2026-12-24T12:30:00.000Z: watching it earned no drop progress",
    );
    expect(
      formatCliEvent({
        category: "activity",
        code: "interruption",
        level: "warn",
        platform: "kick",
        data: { reason: "platform_error", detail: "HTTP 503" },
      }),
    ).toBe("Farming interrupted: platform error (HTTP 503)");
    expect(
      formatCliEvent({
        category: "diagnostic",
        level: "debug",
        platform: "twitch",
        message: "request detail",
        code: "request",
        data: { status: 200 },
      }),
    ).toBe("request detail");
  });

  it("formats reward, points and session activity, with points only at debug", async () => {
    const lines: string[] = [];
    await reportCliEvents(
      [
        {
          category: "activity",
          code: "reward_obtained",
          level: "info",
          platform: "kick",
          data: { kind: "challenge_card", source: { platform: "kick" }, rarity: "legendary" },
        },
        {
          category: "activity",
          code: "points_earned",
          level: "info",
          platform: "twitch",
          data: { channelId: "77", channelLogin: "shroud", reason: "WATCH_STREAK", amount: 450 },
        },
        {
          category: "activity",
          code: "session_started",
          level: "info",
          platform: "twitch",
          data: { sessionId: "s1", startedAt: "2026-10-30T10:00:00.000Z" },
        },
      ],
      recordingLogger(lines),
    );

    expect(lines).toEqual([
      "INFO [kick] Obtained a legendary challenge card",
      "DEBUG [twitch] +450 points (WATCH_STREAK) on shroud",
      "INFO [twitch] twitch farming session started",
    ]);
  });

  it("demotes mirrored activity diagnostics so CLI output never says it twice", async () => {
    const lines: string[] = [];
    const started = rewardEvent("farming_started", "Reward A") as ActivityEvent;
    await reportCliEvents(
      [
        started,
        activityDiagnostic(started),
        { category: "diagnostic", level: "info", platform: "twitch", message: "unmirrored detail" },
      ],
      recordingLogger(lines),
    );

    // The activity line keeps its level; the English mirror drops to debug, where
    // its ids and raw reason codes are available under `--log debug`.
    expect(lines).toEqual([
      "INFO [twitch] Started farming Reward A from Campaign",
      'DEBUG [twitch] Started farming "Reward A" from campaign "Campaign" (campaign campaign-id, reward reward-id)',
      "INFO [twitch] unmirrored detail",
    ]);
  });

  it("formats every stable stop reason", () => {
    const reasons: FarmingStopReason[] = [
      "automation_disabled",
      "platform_disabled",
      "authentication_unhealthy",
      "platform_backoff",
      "platform_error",
      "campaign_ineligible",
      "channel_excluded",
      "channel_offline",
      "channel_mismatch",
      "watch_unhealthy",
      "higher_priority_reward",
      "higher_priority_watchlist",
      "watch_requirement_completed",
      "runtime_restart",
      "target_changed",
      "manual_watch",
    ];
    for (const reason of reasons) {
      expect(formatCliEvent(rewardEvent("farming_stopped", "Reward", { reason }))).toContain(
        reason.replaceAll("_", " "),
      );
    }
  });

  it("formats managed page-context lifecycle activity", () => {
    expect(
      formatCliEvent({
        category: "activity",
        code: "page_context_opened",
        level: "info",
        platform: "kick",
        data: { host: "kick.com", reason: "background_rejected" },
      }),
    ).toBe("Opened background context on kick.com: background request rejected");
    expect(
      formatCliEvent({
        category: "activity",
        code: "page_context_closed",
        level: "info",
        platform: "kick",
        data: { host: "kick.com", reason: "background_recovered" },
      }),
    ).toBe("Closed background context on kick.com: background requests recovered");
    expect(
      formatCliEvent({
        category: "activity",
        code: "page_context_closed",
        level: "info",
        platform: "kick",
        data: { host: "kick.com", reason: "runtime_restart" },
      }),
    ).toBe("Closed background context on kick.com: extension runtime restarted");
  });
});

describe("CLI campaign status reporting", () => {
  it("applies the config's subscription marks to raw adapter output", () => {
    const campaign = dropCampaign({
      eligibility: "waiting_for_subscription",
      rewards: [
        dropReward({
          id: "duffel",
          name: "Purple Duffel Bag",
          requirement: "subscription",
          requiredSubs: 1,
        }),
      ],
    });

    expect(formatDiscoveredCampaign(campaign, ["arc-raiders-summer:duffel"])).toEqual([
      "• ARC Raiders Summer Drops",
      "  ◦ Purple Duffel Bag — subscription marked",
    ]);
  });

  it("shows a marked subscription reward and stops calling its campaign waiting", () => {
    const campaign = dropCampaign({
      eligibility: "waiting_for_subscription",
      rewards: [
        dropReward({
          id: "duffel",
          name: "Purple Duffel Bag",
          requirement: "subscription",
          requiredSubs: 1,
        }),
        dropReward({
          id: "combo",
          name: "Combo Crate",
          requirement: "subscription",
          requiredSubs: 1,
          requiredMinutes: 60,
          watchedMinutes: 15,
          status: "in_progress",
        }),
      ],
    });
    const marks = ["arc-raiders-summer:duffel", "arc-raiders-summer:combo"];

    // Marking the subscription makes the Combo Crate a watch tier, ahead of the pure subscription.
    expect(formatDiscoveredCampaign(campaign, marks)).toEqual([
      "• ARC Raiders Summer Drops",
      "  ◦ Combo Crate — requires 60 minutes watched (subscription marked); progress 15/60 minutes",
      "  ◦ Purple Duffel Bag — subscription marked",
    ]);
    expect([
      ...subscriptionWaitKeys([applySubscriptionMarks(campaign, marks)], DEFAULT_ENGINE_SETTINGS),
    ]).toEqual([]);
  });

  it("formats subscription requirements without inventing partial progress", () => {
    const campaign = dropCampaign({
      eligibility: "waiting_for_subscription",
      rewards: [
        dropReward({
          id: "duffel",
          name: "Purple Duffel Bag",
          requirement: "subscription",
          requiredSubs: 1,
        }),
        dropReward({
          id: "mace",
          name: "Bastion Mace",
          requirement: "subscription",
          requiredSubs: 3,
        }),
      ],
    });

    expect(formatDiscoveredCampaign(campaign)).toEqual([
      "• ARC Raiders Summer Drops — waiting for subscription",
      "  ◦ Purple Duffel Bag — requires 1 qualifying subscription; progress unavailable",
      "  ◦ Bastion Mace — requires 3 qualifying subscriptions; progress unavailable",
    ]);
  });

  it("labels claimed rewards as earned and preserves both requirement types in mixed campaigns", () => {
    const campaign = dropCampaign({
      name: "Mixed Drops",
      rewards: [
        dropReward({
          id: "watch",
          name: "Watch Crown",
          requirement: "watch",
          requiredMinutes: 60,
          watchedMinutes: 30,
        }),
        dropReward({
          id: "sub",
          name: "Subscriber Cape",
          requirement: "subscription",
          requiredSubs: 2,
        }),
        dropReward({
          id: "earned",
          name: "Earned Badge",
          requirement: "subscription",
          requiredSubs: 1,
          status: "claimed",
        }),
      ],
    });

    expect(formatDiscoveredCampaign(campaign)).toEqual([
      "• Mixed Drops",
      "  ◦ Watch Crown — requires 60 minutes watched; progress 30/60 minutes",
      "  ◦ Subscriber Cape — requires 2 qualifying subscriptions; progress unavailable",
      "  ◦ Earned Badge — earned",
    ]);
  });

  it("returns stable message keys for active subscription rewards that are genuinely waiting", () => {
    const campaign = dropCampaign({
      eligibility: "waiting_for_subscription",
      rewards: [
        dropReward({ id: "duffel", name: "Purple Duffel Bag", requiredSubs: 1 }),
        dropReward({
          id: "mace",
          name: "Bastion Mace",
          requirement: "subscription",
          requiredSubs: 3,
          status: "in_progress",
        }),
        dropReward({ id: "watch", name: "Watch Crown", requirement: "watch", requiredMinutes: 60 }),
        dropReward({
          id: "earned",
          name: "Earned Badge",
          requirement: "subscription",
          requiredSubs: 1,
          status: "claimed",
        }),
      ],
    });

    expect([...subscriptionWaitKeys([campaign], DEFAULT_ENGINE_SETTINGS)]).toEqual([
      [
        "twitch:arc-raiders-summer:duffel",
        "Waiting for 1 qualifying subscription: Purple Duffel Bag from ARC Raiders Summer Drops",
      ],
      [
        "twitch:arc-raiders-summer:mace",
        "Waiting for 3 qualifying subscriptions: Bastion Mace from ARC Raiders Summer Drops",
      ],
    ]);
  });

  it("excludes subscription rewards that are not currently waiting for the user", () => {
    const waiting = dropCampaign({
      eligibility: "waiting_for_subscription",
      rewards: [
        dropReward({
          id: "claimable",
          requirement: "subscription",
          requiredSubs: 1,
          status: "claimable",
        }),
        dropReward({
          id: "claimed",
          requirement: "subscription",
          requiredSubs: 1,
          status: "claimed",
        }),
        dropReward({
          id: "future",
          requirement: "subscription",
          requiredSubs: 1,
          availableFrom: "2999-01-01T00:00:00.000Z",
        }),
        dropReward({
          id: "ended",
          requirement: "subscription",
          requiredSubs: 1,
          availableUntil: "2000-01-01T00:00:00.000Z",
        }),
        dropReward({
          id: "prerequisite",
          requirement: "subscription",
          requiredSubs: 1,
          preconditionsMet: false,
        }),
      ],
    });
    const mixed = dropCampaign({
      id: "mixed",
      eligibility: "eligible",
      rewards: [
        dropReward({ id: "watch", requirement: "watch", requiredMinutes: 60 }),
        dropReward({
          id: "mixed-sub",
          name: "Mixed Subscription",
          requirement: "subscription",
          requiredSubs: 2,
        }),
      ],
    });
    const upcoming = dropCampaign({
      id: "upcoming",
      status: "upcoming",
      eligibility: "upcoming",
      rewards: [dropReward({ id: "upcoming-sub", requirement: "subscription", requiredSubs: 1 })],
    });
    const expired = dropCampaign({
      id: "expired",
      status: "expired",
      eligibility: "expired",
      rewards: [dropReward({ id: "expired-sub", requirement: "subscription", requiredSubs: 1 })],
    });
    const unlinked = dropCampaign({
      id: "unlinked",
      eligibility: "account_not_linked",
      accountLinked: false,
      rewards: [dropReward({ id: "unlinked-sub", requirement: "subscription", requiredSubs: 1 })],
    });
    const eligibleSubscriptionOnly = dropCampaign({
      id: "eligible-subscription-only",
      eligibility: "eligible",
      rewards: [
        dropReward({ id: "not-genuinely-waiting", requirement: "subscription", requiredSubs: 1 }),
      ],
    });

    expect([
      ...subscriptionWaitKeys(
        [waiting, mixed, upcoming, expired, unlinked, eligibleSubscriptionOnly],
        DEFAULT_ENGINE_SETTINGS,
      ),
    ]).toEqual([
      [
        "twitch:mixed:mixed-sub",
        "Waiting for 2 qualifying subscriptions: Mixed Subscription from ARC Raiders Summer Drops",
      ],
    ]);
  });
});
