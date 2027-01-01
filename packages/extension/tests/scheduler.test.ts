import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelCandidate,
  DropCampaign,
  DropReward,
  ExtensionSettings,
  KickPlatformSettings,
  Platform,
  RewardFilter,
  SchedulerState,
  TwitchPlatformSettings,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { EngineEvent } from "@lurkloot/shared/events";
import { NO_CATEGORY_ID } from "@lurkloot/shared/categories";
import {
  campaignSearchFingerprint,
  chooseCampaignDecision,
  selectWatchTargetFromSnapshot,
  type StopPageContextTabs,
} from "@lurkloot/core/scheduler";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { farming, harness } from "./helpers/backgroundController";
import { runSchedulerTick, type SchedulerMockAdapter } from "./helpers/schedulerTick";
import type { ChannelCheckRequest, PlatformAdapter } from "@lurkloot/core/adapter";
import {
  createTabRegistry,
  forgetManagedPageContextTabs,
  managedTabBreakerOpen,
  type TabRegistry,
} from "@lurkloot/core/tabRegistry";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { DEFAULT_CRITICAL_HEALTH } from "@lurkloot/shared/criticalHealth";
import { TAB_CHURN_LIMIT, TAB_CHURN_WINDOW_MS } from "@lurkloot/core/criticalHealth";

const reward = (status: DropReward["status"] = "in_progress"): DropReward => ({
  id: `reward-${status}`,
  name: "Reward",
  requiredMinutes: 60,
  watchedMinutes: status === "locked" ? 0 : 20,
  status,
});

// Farming only pins (#932): the favourite and other groups farm no kinds.
const pinsOnly = (): RewardFilter => ({
  kinds: [],
  subscriptions: "include",
  pinnedKinds: ["item", "badge", "emote"],
  favouriteKinds: [],
});

const campaign = (id: string, patch: Partial<DropCampaign> = {}): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  status: "active",
  rewards: [reward()],
  endsAt: "2099-01-01T00:00:00.000Z",
  ...patch,
});

const channel = (username: string, patch: Partial<ChannelCandidate> = {}): ChannelCandidate => ({
  platform: "twitch",
  username,
  displayName: username,
  url: `https://www.twitch.tv/${username}`,
  ...patch,
});

type SettingsPatch = Partial<Omit<ExtensionSettings, "platform">> & {
  platform?: { twitch?: Partial<TwitchPlatformSettings>; kick?: Partial<KickPlatformSettings> };
};

function settings(patch: SettingsPatch = {}): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...patch,
    platform: {
      twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true, ...patch.platform?.twitch },
      kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: true, ...patch.platform?.kick },
    },
  };
}

function adapter(
  platform: Platform,
  campaigns: DropCampaign[],
  candidates: ChannelCandidate[],
): SchedulerMockAdapter {
  return {
    platform,
    checkAuthHealth: vi.fn(async () => ({ status: "checking" as const })),
    refreshCampaigns: vi.fn(async () => campaigns),
    listCandidateChannels: vi.fn(async () => candidates),
    checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    claimReward: vi.fn(async () => true),
    prepareWatchTab: vi.fn(async () => ({ tabId: 42, managedByExtension: true })),
    stopWatchTab: vi.fn(async () => undefined),
  };
}

const HEALTHY_AUTH: SchedulerState["authHealth"] = {
  twitch: { status: "healthy" },
  kick: { status: "healthy" },
};

describe("scheduler campaign selection", () => {
  function negativeSearchFixture(eligible: boolean | "unknown" = false) {
    const higher = campaign("higher");
    const current = campaign("current");
    const currentChannel = channel("current-channel");
    const snapshot = {
      platform: "twitch" as const,
      revision: 1,
      observedAt: Date.now(),
      complete: true as const,
      idleCandidates: [],
      followedChannels: [],
      metrics: {
        campaigns: 2,
        candidates: 2,
        cacheHits: 0,
        cacheMisses: 2,
        batchRequests: 1,
        singleFallbacks: 0,
      },
      campaigns: [
        {
          campaign: higher,
          candidates: [
            {
              candidate: channel("higher-channel"),
              live: true,
              categoryMatches: true,
              eligible,
              observedAt: Date.now(),
            },
          ],
        },
        {
          campaign: current,
          candidates: [
            {
              candidate: currentChannel,
              live: true,
              categoryMatches: true,
              eligible: true as const,
              observedAt: Date.now(),
            },
          ],
        },
      ],
    };
    const previous = {
      platform: "twitch" as const,
      status: "watching" as const,
      channel: currentChannel,
      campaignId: current.id,
      rewardId: current.rewards[0]?.id,
      offlineChecks: 0,
      playbackChecks: 0,
      watchMode: "tabless" as const,
      lastHeartbeatOk: true,
      lastHeartbeatAt: new Date().toISOString(),
    };
    return { higher, current, snapshot, previous };
  }

  it("does not back off a Twitch campaign with channels Twitch would not answer for", async () => {
    const { higher, current, snapshot, previous } = negativeSearchFixture();
    const [first, second] = snapshot.campaigns;
    const result = await selectWatchTargetFromSnapshot({
      snapshot: { ...snapshot, campaigns: [{ ...first!, unread: true }, second!] },
      previous,
      previousCampaigns: [higher, current],
      settings: settings({ platform: { twitch: { campaignPins: ["higher"] } } }),
    } as Parameters<typeof selectWatchTargetFromSnapshot>[0]);

    expect(result.decision.campaign?.id).toBe("current");
    expect(result.backoff).toBeUndefined();
  });

  it("records and reuses a bounded authoritative Twitch higher-priority miss", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-08T04:00:00.000Z");
    const fixture = negativeSearchFixture();
    const first = await selectWatchTargetFromSnapshot({
      snapshot: fixture.snapshot,
      previous: fixture.previous,
      previousCampaigns: [fixture.higher, fixture.current],
      settings: settings({ platform: { twitch: { campaignPins: ["higher"] } } }),
    } as Parameters<typeof selectWatchTargetFromSnapshot>[0]);

    expect(
      (first as unknown as { backoff?: { campaignId: string; retryAt: string } }).backoff,
    ).toMatchObject({
      campaignId: "higher",
      retryAt: "2026-09-08T04:05:00.000Z",
    });
    expect(first.candidatesChecked).toBe(2);

    const second = await selectWatchTargetFromSnapshot({
      snapshot: { ...fixture.snapshot, revision: 2 },
      previous: fixture.previous,
      previousCampaigns: [fixture.higher, fixture.current],
      settings: settings({ platform: { twitch: { campaignPins: ["higher"] } } }),
      previousBackoff: (first as unknown as { backoff: unknown }).backoff,
    } as Parameters<typeof selectWatchTargetFromSnapshot>[0]);

    expect(second.candidatesChecked).toBe(1);
    expect(second.decision.campaign?.id).toBe("current");
  });

  it("retries an authoritative Twitch miss after its deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-08T04:06:00.000Z");
    const fixture = negativeSearchFixture();
    const result = await selectWatchTargetFromSnapshot({
      snapshot: fixture.snapshot,
      previous: fixture.previous,
      previousCampaigns: [fixture.higher, fixture.current],
      settings: settings({ platform: { twitch: { campaignPins: ["higher"] } } }),
      previousBackoff: {
        campaignId: "higher",
        retryAt: "2026-09-08T04:05:00.000Z",
        fingerprint: "ignored-until-implemented",
      },
    } as Parameters<typeof selectWatchTargetFromSnapshot>[0]);

    expect(result.candidatesChecked).toBe(2);
    expect((result as unknown as { backoff?: { retryAt: string } }).backoff?.retryAt).toBe(
      "2026-09-08T04:11:00.000Z",
    );
  });

  it("invalidates a Twitch miss when settings, inventory, or current health changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-08T04:00:00.000Z");
    const fixture = negativeSearchFixture();
    const originalSettings = settings({ platform: { twitch: { campaignPins: ["higher"] } } });
    const first = await selectWatchTargetFromSnapshot({
      snapshot: fixture.snapshot,
      previous: fixture.previous,
      previousCampaigns: [fixture.higher, fixture.current],
      settings: originalSettings,
    });
    const previousBackoff = (
      first as unknown as { backoff: { campaignId: string; retryAt: string; fingerprint: string } }
    ).backoff;
    const cases = [
      {
        snapshot: fixture.snapshot,
        previous: fixture.previous,
        settings: settings({ platform: { twitch: { campaignPins: ["higher", "other"] } } }),
        expectedCandidates: 2,
      },
      {
        snapshot: fixture.snapshot,
        previous: fixture.previous,
        settings: { ...originalSettings, preferKnownChannels: false },
        expectedCandidates: 2,
      },
      {
        snapshot: {
          ...fixture.snapshot,
          campaigns: fixture.snapshot.campaigns.map((entry) =>
            entry.campaign.id === "higher"
              ? { ...entry, campaign: { ...entry.campaign, name: "Changed inventory" } }
              : entry,
          ),
        },
        previous: fixture.previous,
        settings: originalSettings,
        expectedCandidates: 2,
      },
      {
        snapshot: fixture.snapshot,
        previous: { ...fixture.previous, lastHeartbeatOk: false },
        settings: originalSettings,
        expectedCandidates: 2,
      },
      {
        snapshot: {
          ...fixture.snapshot,
          campaigns: fixture.snapshot.campaigns.map((entry) =>
            entry.campaign.id === "current"
              ? {
                  ...entry,
                  campaign: {
                    ...entry.campaign,
                    rewards: entry.campaign.rewards.map((item) => ({
                      ...item,
                      status: "claimed" as const,
                    })),
                  },
                }
              : entry,
          ),
        },
        previous: fixture.previous,
        settings: originalSettings,
        expectedCandidates: 1,
      },
    ];

    for (const input of cases) {
      const result = await selectWatchTargetFromSnapshot({
        ...input,
        previousCampaigns: [fixture.higher, fixture.current],
        previousBackoff,
      });
      expect(result.candidatesChecked).toBe(input.expectedCandidates);
      expect(result.backoffSkippedMs).toBeUndefined();
    }
  });

  it("does not back off an ambiguous Twitch miss or any Kick search", async () => {
    const ambiguous = negativeSearchFixture("unknown");
    const twitch = await selectWatchTargetFromSnapshot({
      snapshot: ambiguous.snapshot,
      previous: ambiguous.previous,
      previousCampaigns: [ambiguous.higher, ambiguous.current],
      settings: settings({ platform: { twitch: { campaignPins: ["higher"] } } }),
    });
    const kick = await selectWatchTargetFromSnapshot({
      snapshot: {
        ...ambiguous.snapshot,
        platform: "kick",
        campaigns: ambiguous.snapshot.campaigns.map(({ campaign: item, ...rest }) => ({
          ...rest,
          campaign: { ...item, platform: "kick" as const },
        })),
      },
      previous: { ...ambiguous.previous, platform: "kick" },
      previousCampaigns: [ambiguous.higher, ambiguous.current].map((item) => ({
        ...item,
        platform: "kick",
      })),
      settings: settings({ platform: { kick: { campaignPins: ["higher"] } } }),
    });

    expect((twitch as unknown as { backoff?: unknown }).backoff).toBeUndefined();
    expect((kick as unknown as { backoff?: unknown }).backoff).toBeUndefined();
  });

  it("selects from a named committed snapshot without provider discovery I/O", async () => {
    const selectedCampaign = campaign("snapshot-campaign");
    const selectedChannel = channel("snapshot-channel");
    const result = await selectWatchTargetFromSnapshot({
      snapshot: {
        platform: "twitch",
        revision: 7,
        observedAt: Date.now(),
        complete: true,
        idleCandidates: [],
        followedChannels: ["snapshot-channel"],
        metrics: {
          campaigns: 1,
          candidates: 1,
          cacheHits: 0,
          cacheMisses: 0,
          batchRequests: 0,
          singleFallbacks: 0,
        },
        campaigns: [
          {
            campaign: selectedCampaign,
            candidates: [
              {
                candidate: selectedChannel,
                live: true,
                categoryMatches: true,
                eligible: true,
                observedAt: Date.now(),
              },
            ],
          },
        ],
      },
      previous: {
        platform: "twitch",
        status: "idle",
        offlineChecks: 0,
        playbackChecks: 0,
        errorChecks: 0,
      },
      previousCampaigns: [],
      settings: settings(),
    });

    expect(result.decision).toMatchObject({
      action: "watch",
      campaign: { id: "snapshot-campaign" },
      channel: { username: "snapshot-channel" },
    });
  });

  it("selects an idle-watchlist fallback only from committed snapshot observations", async () => {
    const idleChannel = channel("snapshot-idle");
    const result = await selectWatchTargetFromSnapshot({
      snapshot: {
        platform: "twitch",
        revision: 9,
        observedAt: Date.now(),
        complete: true,
        campaigns: [],
        idleCandidates: [
          {
            candidate: idleChannel,
            live: true,
            categoryMatches: true,
            eligible: true,
            observedAt: Date.now(),
          },
        ],
        followedChannels: [],
        metrics: {
          campaigns: 0,
          candidates: 1,
          cacheHits: 0,
          cacheMisses: 1,
          batchRequests: 1,
          singleFallbacks: 0,
        },
      },
      previous: {
        platform: "twitch",
        status: "idle",
        offlineChecks: 0,
        playbackChecks: 0,
        errorChecks: 0,
      },
      previousCampaigns: [],
      settings: {
        ...settings(),
        platform: {
          ...settings().platform,
          twitch: { ...settings().platform.twitch, watchlistChannels: [idleChannel.username] },
        },
      },
    });

    expect(result.decision).toMatchObject({
      action: "fallback",
      channel: { username: "snapshot-idle" },
    });
  });

  it("rejects a current candidate with fresh explicit provider-negative evidence", async () => {
    const selectedCampaign = campaign("negative-campaign");
    const selectedChannel = channel("negative-channel");
    const result = await selectWatchTargetFromSnapshot({
      snapshot: {
        platform: "twitch",
        revision: 8,
        observedAt: Date.now(),
        complete: true,
        idleCandidates: [],
        followedChannels: [],
        metrics: {
          campaigns: 1,
          candidates: 1,
          cacheHits: 0,
          cacheMisses: 1,
          batchRequests: 1,
          singleFallbacks: 0,
        },
        campaigns: [
          {
            campaign: selectedCampaign,
            candidates: [
              {
                candidate: selectedChannel,
                live: true,
                categoryMatches: true,
                eligible: false,
                observedAt: Date.now(),
              },
            ],
          },
        ],
      },
      previous: {
        platform: "twitch",
        status: "watching",
        channel: selectedChannel,
        campaignId: selectedCampaign.id,
        rewardId: selectedCampaign.rewards[0]?.id,
        offlineChecks: 0,
        playbackChecks: 0,
      },
      previousCampaigns: [selectedCampaign],
      settings: settings(),
    });

    expect(result.retention).toMatchObject({ keep: false, reasonCode: "campaign_ineligible" });
    expect(result.decision.action).toBe("idle");
  });

  it("skips an infeasible in-progress reward for a feasible locked reward", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const inProgress = {
        ...reward("in_progress"),
        id: "long",
        requiredMinutes: 60,
        watchedMinutes: 10,
      };
      const locked = { ...reward("locked"), id: "short", requiredMinutes: 20, watchedMinutes: 0 };
      const decision = await chooseCampaignDecision(
        "twitch",
        [campaign("timed", { endsAt: "2026-07-19T12:40:00.000Z", rewards: [inProgress, locked] })],
        settings({ deadlineSafetyMarginMinutes: 5 }),
        {
          listCandidateChannels: vi.fn(async () => [channel("creator")]),
          checkChannel: vi.fn(async (candidate) => ({
            live: true,
            categoryMatches: true,
            candidate,
          })),
        },
      );
      expect(decision.action).toBe("watch");
      expect(decision.reward?.id).toBe("short");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a campaign when no watch reward can finish before its deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const listCandidateChannels = vi.fn(async () => [channel("creator")]);
      const decision = await chooseCampaignDecision(
        "twitch",
        [campaign("timed", { endsAt: "2026-07-19T12:44:59.999Z" })],
        settings({ deadlineSafetyMarginMinutes: 5 }),
        {
          listCandidateChannels,
          checkChannel: vi.fn(async (candidate) => ({
            live: true,
            categoryMatches: true,
            candidate,
          })),
        },
      );
      expect(decision.action).toBe("idle");
      expect(decision.reason).toContain("cannot be completed before their deadline");
      expect(listCandidateChannels).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves current selection behavior when deadline filtering is disabled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const decision = await chooseCampaignDecision(
        "twitch",
        [campaign("timed", { endsAt: "2026-07-19T12:01:00.000Z" })],
        settings({ skipUnfinishableRewards: false, deadlineSafetyMarginMinutes: 5 }),
        {
          listCandidateChannels: vi.fn(async () => [channel("creator")]),
          checkChannel: vi.fn(async (candidate) => ({
            live: true,
            categoryMatches: true,
            candidate,
          })),
        },
      );
      expect(decision.action).toBe("watch");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a pin before ending soonest", () => {
    const first = campaign("first", { endsAt: "2026-06-01T00:00:00.000Z" });
    const second = campaign("second", { endsAt: "2026-07-01T00:00:00.000Z" });

    const sorted = rankCampaigns(
      [first, second],
      settings({ platform: { twitch: { campaignPins: ["second"] } } }),
    );

    expect(sorted.map((item) => item.id)).toEqual(["second", "first"]);
  });

  it("uses favourite-game order after pins", () => {
    const first = campaign("first", { gameName: "First Game", endsAt: "2026-06-01T00:00:00.000Z" });
    const second = campaign("second", {
      gameName: "Second Game",
      endsAt: "2026-07-01T00:00:00.000Z",
    });

    const sorted = rankCampaigns(
      [first, second],
      settings({
        platform: {
          twitch: {
            favouriteCategories: [
              { id: "second game", name: "Second Game" },
              { id: "first game", name: "First Game" },
            ],
          },
        },
      }),
    );

    expect(sorted.map((item) => item.id)).toEqual(["second", "first"]);
  });

  it("does not use category-list order in all mode", () => {
    const first = campaign("first", { gameName: "First Game", endsAt: "2026-06-01T00:00:00.000Z" });
    const second = campaign("second", {
      gameName: "Second Game",
      endsAt: "2026-07-01T00:00:00.000Z",
    });

    // categoryMode stays "all" (default), so the list is inert: ends-soonest wins.
    const sorted = rankCampaigns([second, first], settings({}));

    expect(sorted.map((item) => item.id)).toEqual(["first", "second"]);
  });

  it("does not use the allowlist's order in include mode", () => {
    const first = campaign("first", { gameName: "First Game", endsAt: "2026-06-01T00:00:00.000Z" });
    const second = campaign("second", {
      gameName: "Second Game",
      endsAt: "2026-07-01T00:00:00.000Z",
    });

    // The allowlist decides WHETHER a campaign is farmed, never where it sits:
    // only a pin or a favourite ranks, so ends-soonest wins here (#352).
    const sorted = rankCampaigns(
      [second, first],
      settings({
        platform: {
          twitch: {
            categoryMode: "include",
            categories: [
              { id: "second game", name: "Second Game" },
              { id: "first game", name: "First Game" },
            ],
          },
        },
      }),
    );

    expect(sorted.map((item) => item.id)).toEqual(["first", "second"]);
  });

  it("category filter farms only listed categories and skips the rest", async () => {
    const listed = campaign("listed", { gameName: "Listed Game" });
    const unlisted = campaign("unlisted", { gameName: "Unlisted Game" });

    const decision = await chooseCampaignDecision(
      "twitch",
      [unlisted, listed],
      settings({
        platform: {
          twitch: {
            categoryMode: "include",
            categories: [{ id: "listed game", name: "Listed Game" }],
          },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("listed");
  });

  it("the No category selection farms only category-less drops and skips categorized ones", async () => {
    const categorized = campaign("categorized", { gameName: "Rust", categoryId: "13" });
    const uncategorized = campaign("uncategorized"); // no gameName, no categoryId

    const decision = await chooseCampaignDecision(
      "twitch",
      [categorized, uncategorized],
      settings({
        platform: {
          twitch: {
            categoryMode: "include",
            categories: [{ id: NO_CATEGORY_ID, name: "No category" }],
          },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("uncategorized");
  });

  it("farms every category except the blocked ones", async () => {
    const excluded = campaign("excluded", { gameName: "Excluded Game" });
    const other = campaign("other", { gameName: "Other Game" });

    const decision = await chooseCampaignDecision(
      "twitch",
      [excluded, other],
      settings({
        platform: {
          twitch: { blockedCategories: [{ id: "excluded game", name: "Excluded Game" }] },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("other");
  });

  it("farms everything with an empty block list", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any", { gameName: "Any Game" })],
      settings({ platform: { twitch: { blockedCategories: [] } } }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("any");
  });

  it("reports the shared categories-filter reason when every game is blocked", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any", { gameName: "Any Game" })],
      settings({
        platform: {
          twitch: { blockedCategories: [{ id: "any game", name: "Any Game" }] },
        },
      }),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("No campaigns match the categories filter");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("category filter with an empty include list farms nothing", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any", { gameName: "Any Game" })],
      settings({ platform: { twitch: { categoryMode: "include", categories: [] } } }),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("No campaigns match the categories filter");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  // Every campaign pinned is not "only pins farm": with the default filter, a
  // pinned campaign that cannot finish in time names the deadline.
  it("names the deadline, not pins, when every campaign is pinned but all kinds farm", async () => {
    const soon = new Date(Date.now() + 10 * 60_000).toISOString();
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("pinned", { endsAt: soon, rewards: [{ ...reward(), requiredMinutes: 600 }] })],
      settings({ platform: { twitch: { campaignPins: ["pinned"] } } }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );
    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("cannot be completed before their deadline");
    expect(decision.reason).not.toContain("No pinned campaigns are eligible");
  });

  it("farming only pins skips campaigns the user has not pinned", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("unlisted", { gameName: "Unlisted Game" })],
      settings({ platform: { twitch: { rewardFilter: pinsOnly() } } }),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("No pinned campaigns are eligible");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  describe("farming only picked campaigns", () => {
    const picked = (twitch: Partial<ExtensionSettings["platform"]["twitch"]> = {}) =>
      settings({ autoClaim: false, platform: { twitch: { campaignMode: "picked", ...twitch } } });
    const decide = async (campaigns: DropCampaign[], current: ExtensionSettings) => {
      const twitch = adapter("twitch", campaigns, [channel("creator")]);
      return {
        decision: await chooseCampaignDecision("twitch", campaigns, current, twitch),
        twitch,
      };
    };

    it("stays idle and looks for no channel while nothing is picked", async () => {
      const { decision, twitch } = await decide([campaign("new")], picked());
      expect(decision.action).toBe("idle");
      expect(decision.reason).toContain("No campaigns picked");
      expect(twitch.listCandidateChannels).not.toHaveBeenCalled();
    });

    it("says the picked campaigns are used up when only unpicked ones are left", async () => {
      const { decision } = await decide(
        [campaign("over", { status: "expired" }), campaign("new")],
        picked({ pickedCampaignIds: ["over"] }),
      );
      expect(decision.action).toBe("idle");
      expect(decision.reason).toContain("No picked campaigns are eligible");
    });

    it("names the missing pick when only pins farm and the pin is not picked", async () => {
      const { decision } = await decide(
        [campaign("pin")],
        picked({ rewardFilter: pinsOnly(), campaignPins: ["pin"] }),
      );
      expect(decision.reason).toContain("No campaigns picked");
    });

    it("farms the picked campaign over an unpicked one that ends sooner", async () => {
      const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
      const { decision } = await decide(
        [campaign("sooner", { endsAt: inHours(10) }), campaign("picked", { endsAt: inHours(90) })],
        picked({ pickedCampaignIds: ["picked"] }),
      );
      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("picked");
    });

    it("opens nothing for hours until a pick, and stops when it is withdrawn", async () => {
      const twitch = adapter("twitch", [campaign("only")], [channel("creator")]);
      let state: SchedulerState = {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      };
      const tick = async (current: ExtensionSettings) => {
        ({ state } = await runSchedulerTick(
          state,
          { ...current, tablessMode: false },
          { twitch, kick: adapter("kick", [], []) },
          { platforms: ["twitch"] },
        ));
      };
      for (let minute = 0; minute < 180; minute += 1) await tick(picked());
      expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
      expect(state.sessions.twitch.status).toBe("idle");

      await tick(picked({ pickedCampaignIds: ["only"] }));
      expect(state.sessions.twitch).toMatchObject({ status: "watching", campaignId: "only" });

      await tick(picked());
      expect(state.sessions.twitch.status).toBe("idle");
      expect(state.sessions.twitch.campaignId).toBeUndefined();
      expect(twitch.stopWatchTab).toHaveBeenCalled();
    });
  });

  it("farming only pins ignores the category list (decoupled)", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    // A campaign whose category is allowed but which was never pinned is NOT
    // farmed while only pins farm: the two are independent.
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("listed", { gameName: "Listed Game" })],
      settings({
        platform: {
          twitch: {
            rewardFilter: pinsOnly(),
            categoryMode: "include",
            categories: [{ id: "listed game", name: "Listed Game" }],
          },
        },
      }),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("farming only pins farms a pinned campaign", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("pinned"), campaign("unlisted")],
      settings({ platform: { twitch: { campaignPins: ["pinned"], rewardFilter: pinsOnly() } } }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("pinned");
  });

  it("fingerprints a campaign with its own platform's settings", () => {
    const kick = campaign("kick-campaign", { platform: "kick" });
    const base = settings();
    const unlinkedOff = settings({ platform: { kick: { unlinkedCampaigns: "skip" } } });
    const twitchChanged = settings({ platform: { twitch: { rewardFilter: pinsOnly() } } });

    expect(campaignSearchFingerprint(kick, unlinkedOff)).not.toBe(
      campaignSearchFingerprint(kick, base),
    );
    expect(campaignSearchFingerprint(kick, twitchChanged)).toBe(
      campaignSearchFingerprint(kick, base),
    );
  });

  it("farming only pins on Twitch leaves Kick's unpinned campaigns farmed", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [campaign("kick-unpinned", { platform: "kick" })],
      settings({ platform: { twitch: { rewardFilter: pinsOnly() } } }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator", { platform: "kick" })]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("kick-unpinned");
  });

  describe("rewardFilter", () => {
    const live = {
      listCandidateChannels: vi.fn(async () => [channel("creator")]),
      checkChannel: vi.fn(async (candidate: ChannelCandidate) => ({
        live: true,
        categoryMatches: true,
        candidate,
      })),
    };
    const item = (id: string, patch: Partial<DropReward> = {}): DropReward => ({
      ...reward("in_progress"),
      id,
      ...patch,
    });
    const badgesOnly = {
      kinds: ["badge" as const],
      subscriptions: "include" as const,
      pinnedKinds: ["badge" as const],
      favouriteKinds: ["badge" as const],
    };
    const badgeReward = (id: string, patch: Partial<DropReward> = {}): DropReward =>
      item(id, { benefits: [{ id: `${id}-benefit`, type: "badge" }], ...patch });

    // #917/#932: items are off for most campaigns but on for a starred game.
    it("farms a favourite game's item campaign while items are off for the rest", async () => {
      const starredItems = campaign("starred-items", {
        categoryId: "starred",
        gameName: "Starred",
        endsAt: "2099-06-01T00:00:00.000Z",
      });
      const plainItems = campaign("plain-items", { endsAt: "2098-01-01T00:00:00.000Z" });
      const configured = settings({
        platform: {
          twitch: {
            favouriteCategories: [{ id: "starred", name: "Starred" }],
            rewardFilter: { ...badgesOnly, favouriteKinds: ["item", "badge", "emote"] },
          },
        },
      });
      const decision = await chooseCampaignDecision(
        "twitch",
        [plainItems, starredItems],
        configured,
        live,
      );
      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("starred-items");
      // The same item campaign outside the starred game is not farmed.
      const rest = await chooseCampaignDecision("twitch", [plainItems], configured, live);
      expect(rest.action).not.toBe("watch");

      // Pinned with items off for pins, the same campaign is skipped.
      const pinned = settings({
        platform: {
          twitch: {
            campaignPins: ["starred-items"],
            favouriteCategories: [{ id: "starred", name: "Starred" }],
            rewardFilter: { ...badgesOnly, favouriteKinds: ["item", "badge", "emote"] },
          },
        },
      });
      const skipped = await chooseCampaignDecision("twitch", [starredItems], pinned, live);
      expect(skipped.action).not.toBe("watch");
    });

    it("farms only badge campaigns, and only toward their badges", async () => {
      // The item comes first and is shorter; the strategy would pick it.
      const mixed = campaign("mixed", {
        rewards: [item("item", { requiredMinutes: 15 }), badgeReward("badge")],
      });
      const decision = await chooseCampaignDecision(
        "twitch",
        [campaign("plain"), mixed],
        settings({ platform: { twitch: { rewardFilter: badgesOnly } } }),
        live,
      );

      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("mixed");
      expect(decision.reward?.id).toBe("badge");
    });

    it("farms a badge's prerequisite before the badge", async () => {
      const chained = campaign("chained", {
        rewards: [
          item("first"),
          badgeReward("badge", { preconditionRewardIds: ["first"], preconditionsMet: false }),
          item("unrelated", { requiredMinutes: 5 }),
        ],
      });
      const decision = await chooseCampaignDecision(
        "twitch",
        [chained],
        settings({ platform: { twitch: { rewardFilter: badgesOnly } } }),
        live,
      );

      expect(decision.reward?.id).toBe("first");
    });

    it("stops at a campaign whose badges are earned, items left or not", async () => {
      const earned = campaign("earned", {
        rewards: [badgeReward("badge", { status: "claimed", watchedMinutes: 60 }), item("item")],
      });
      const decision = await chooseCampaignDecision(
        "twitch",
        [earned],
        settings({ platform: { twitch: { rewardFilter: badgesOnly } } }),
        live,
      );

      expect(decision.action).toBe("idle");
    });

    it("leaves Kick's farming alone when Twitch farms badges", async () => {
      const decision = await chooseCampaignDecision(
        "kick",
        [campaign("kick-plain", { platform: "kick" })],
        settings({ platform: { twitch: { rewardFilter: badgesOnly } } }),
        live,
      );

      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("kick-plain");
    });

    it("says why it idles when no campaign is of the selected type", async () => {
      const decision = await chooseCampaignDecision(
        "twitch",
        [campaign("plain")],
        settings({ platform: { twitch: { rewardFilter: badgesOnly } } }),
        live,
      );

      expect(decision.action).toBe("idle");
      expect(decision.reason).toContain("No campaigns have rewards your reward filter allows");
    });
  });

  it("prefers an Watchlist channel over a bigger directory channel", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any")],
      settings({ platform: { twitch: { watchlistChannels: ["Watched"] } } }),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("popular", { viewerCount: 90_000 }),
          channel("watched", { viewerCount: 12 }),
        ]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("watched");
  });

  it("prefers a followed channel over a bigger directory channel", async () => {
    const decision = await chooseCampaignDecision("twitch", [campaign("any")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("popular", { viewerCount: 90_000 }),
        channel("friend", { viewerCount: 12 }),
      ]),
      listFollowedChannels: vi.fn(async () => ["Friend"]),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("friend");
  });

  it("ranks an Watchlist channel above a followed one", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any")],
      settings({ platform: { twitch: { watchlistChannels: ["watched"] } } }),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("friend", { viewerCount: 5_000 }),
          channel("watched", { viewerCount: 12 }),
        ]),
        listFollowedChannels: vi.fn(async () => ["friend"]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.channel?.username).toBe("watched");
  });

  it("keeps allow-listed channels ahead of a followed channel outside the allow list", async () => {
    const decision = await chooseCampaignDecision("twitch", [campaign("acl")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("friend", { viewerCount: 5_000, isAclMatch: false }),
        channel("allowed", { viewerCount: 12, isAclMatch: true }),
      ]),
      listFollowedChannels: vi.fn(async () => ["friend"]),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.channel?.username).toBe("allowed");
  });

  it("orders allow-listed channels by preference when none carry a viewer count", async () => {
    // Campaign allow lists come from `allow { channels }`, which has no viewer
    // count, so every candidate ties there and the preference is the only thing
    // that can reorder them.
    const decision = await chooseCampaignDecision("twitch", [campaign("acl")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("stranger", { isAclMatch: true }),
        channel("friend", { isAclMatch: true }),
      ]),
      listFollowedChannels: vi.fn(async () => ["friend"]),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.channel?.username).toBe("friend");
  });

  it("still excludes an excluded channel the user follows", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any")],
      settings({ platform: { twitch: { excludedChannels: ["friend"] } } }),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("popular", { viewerCount: 90_000 }),
          channel("friend", { viewerCount: 12 }),
        ]),
        listFollowedChannels: vi.fn(async () => ["friend"]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.channel?.username).toBe("popular");
  });

  it("looks up followed channels once per decision and skips it for a single candidate", async () => {
    const listFollowedChannels = vi.fn(async () => ["friend"]);

    const many = await chooseCampaignDecision(
      "twitch",
      [campaign("first", { gameName: "First" }), campaign("second", { gameName: "Second" })],
      settings(),
      {
        // Neither campaign's candidates are eligible, so both are listed before
        // the decision falls through to idle.
        listCandidateChannels: vi.fn(async () => [channel("popular"), channel("friend")]),
        listFollowedChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: false,
          categoryMatches: true,
          candidate,
        })),
      },
    );
    expect(many.action).toBe("idle");
    expect(listFollowedChannels).toHaveBeenCalledTimes(1);

    listFollowedChannels.mockClear();
    await chooseCampaignDecision("twitch", [campaign("solo")], settings(), {
      listCandidateChannels: vi.fn(async () => [channel("only")]),
      listFollowedChannels,
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });
    expect(listFollowedChannels).not.toHaveBeenCalled();
  });

  it("applies the preference through an adapter that batches its own selection", async () => {
    // Twitch selects candidates itself and answers with the first one that
    // passes, in the order the scheduler handed them over — mirror that here so
    // the ordering is proven on the path production actually takes.
    const selectCandidateChannel = vi.fn(async (candidates: ChannelCandidate[]) => ({
      checked: candidates.length,
      channel: candidates[0],
    }));

    const decision = await chooseCampaignDecision("twitch", [campaign("any")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("popular", { viewerCount: 90_000, live: true, isAclMatch: false }),
        channel("friend", { viewerCount: 12, live: true, isAclMatch: false }),
      ]),
      listFollowedChannels: vi.fn(async () => ["friend"]),
      selectCandidateChannel,
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.channel?.username).toBe("friend");
    expect(
      selectCandidateChannel.mock.calls[0]?.[0].map((candidate) => candidate.username),
    ).toEqual(["friend", "popular"]);
  });

  it("falls back to viewer count when the followed lookup fails", async () => {
    const decision = await chooseCampaignDecision("twitch", [campaign("any")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("small", { viewerCount: 12 }),
        channel("popular", { viewerCount: 90_000 }),
      ]),
      listFollowedChannels: vi.fn(async () => {
        throw new Error("gql unavailable");
      }),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("popular");
  });

  it("reverts to viewer-count ordering when preferKnownChannels is off", async () => {
    const listFollowedChannels = vi.fn(async () => ["friend"]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("any")],
      settings({
        preferKnownChannels: false,
        platform: { twitch: { watchlistChannels: ["watched"] } },
      }),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("popular", { viewerCount: 90_000 }),
          channel("friend", { viewerCount: 12 }),
          channel("watched", { viewerCount: 5 }),
        ]),
        listFollowedChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.channel?.username).toBe("popular");
    // Not just outranked: never asked at all, so a disabled preference costs no
    // extra request.
    expect(listFollowedChannels).not.toHaveBeenCalled();
  });

  it("does not select campaigns whose only unclaimed reward is outside its earn and claim windows", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [
        campaign("expired-reward", {
          rewards: [
            {
              ...reward("claimable"),
              claimUntil: "2020-01-01T00:00:00.000Z",
              availableUntil: "2020-01-01T00:00:00.000Z",
            },
          ],
        }),
      ],
      settings(),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
  });

  it("does not select an active campaign whose end date has already passed", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("ended", { status: "active", endsAt: "2020-01-01T00:00:00.000Z" })],
      settings(),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("does not watch campaigns whose only unclaimed rewards are already claimable", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("claim-only", { rewards: [reward("claimable")] })],
      settings(),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("farms unlinked watch campaigns on both platforms when enabled", async () => {
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));

    // Account linking controls delivery, not watch progress.
    const twitch = await chooseCampaignDecision(
      "twitch",
      [campaign("tw", { accountLinked: false, eligibility: "account_not_linked" })],
      settings(),
      { listCandidateChannels: vi.fn(async () => [channel("creator")]), checkChannel },
    );
    expect(twitch.action).toBe("watch");

    // Kick accrues progress before linking, so an unlinked campaign is still farmed.
    const kick = await chooseCampaignDecision(
      "kick",
      [campaign("kk", { platform: "kick", accountLinked: false })],
      settings(),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("creator", { platform: "kick", url: "https://kick.com/creator" }),
        ]),
        checkChannel,
      },
    );
    expect(kick.action).toBe("watch");
  });

  // The Kick parser keeps ended campaigns so the popup visibility filters can
  // show them; farming must still ignore them.
  it("never selects an expired or completed Kick campaign for farming", async () => {
    const listCandidateChannels = vi.fn(async () => [
      channel("creator", { platform: "kick", url: "https://kick.com/creator" }),
    ]);

    const decision = await chooseCampaignDecision(
      "kick",
      [
        campaign("expired", {
          platform: "kick",
          status: "expired",
          endsAt: "2000-01-01T00:00:00.000Z",
        }),
        campaign("completed", {
          platform: "kick",
          status: "completed",
          rewards: [reward("claimed")],
        }),
      ],
      settings(),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("keeps upcoming campaigns visible but does not select them for farming", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);

    const decision = await chooseCampaignDecision(
      "twitch",
      [
        campaign("future", {
          status: "upcoming",
          eligibility: "upcoming",
          startsAt: "2999-01-01T00:00:00.000Z",
          rewards: [
            {
              ...reward("locked"),
              availableFrom: "2999-01-01T00:00:00.000Z",
              availableUntil: "2999-01-02T00:00:00.000Z",
            },
          ],
        }),
      ],
      settings(),
      {
        listCandidateChannels,
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision).toMatchObject({
      action: "idle",
      reason: "Only upcoming campaigns are available and no Watchlist channels",
      reasonCode: "no_eligible_channel",
    });
    expect(listCandidateChannels).not.toHaveBeenCalled();
  });

  it("passes cancellation to Watchlist channel checks", async () => {
    const abort = new AbortController();
    const checkChannel = vi.fn(async (candidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));

    await chooseCampaignDecision(
      "twitch",
      [],
      settings({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, watchlistChannels: ["fallback"] },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => []),
        checkChannel,
      },
      abort.signal,
    );

    expect(checkChannel).toHaveBeenCalledWith(expect.objectContaining({ username: "fallback" }), {
      campaign: undefined,
      signal: abort.signal,
    });
  });

  it("prefers ACL candidates over general category streams", async () => {
    const decision = await chooseCampaignDecision("twitch", [campaign("drops")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        channel("general", { isAclMatch: false, viewerCount: 5000 }),
        channel("allowed", { isAclMatch: true, viewerCount: 1 }),
      ]),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.channel?.username).toBe("allowed");
  });

  it("skips offline and category-mismatched campaign candidates before watching", async () => {
    const offline = channel("offline", { isAclMatch: true });
    const wrongGame = channel("wrong-game", { isAclMatch: true });
    const valid = channel("valid", { isAclMatch: false });
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: candidate.username !== "offline",
      categoryMatches: candidate.username !== "wrong-game",
      candidate,
    }));

    const decision = await chooseCampaignDecision("twitch", [campaign("drops")], settings(), {
      listCandidateChannels: vi.fn(async () => [offline, wrongGame, valid]),
      checkChannel,
    });

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("valid");
    expect(checkChannel).toHaveBeenCalledTimes(3);
  });

  it("skips channels that do not offer the selected campaign", async () => {
    const unavailable = channel("unavailable", { isAclMatch: true });
    const valid = channel("valid", { isAclMatch: false });
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      campaignMatches: candidate.username !== "unavailable",
      candidate,
    }));

    const decision = await chooseCampaignDecision("twitch", [campaign("drops")], settings(), {
      listCandidateChannels: vi.fn(async () => [unavailable, valid]),
      checkChannel,
    });

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("valid");
    expect(checkChannel).toHaveBeenCalledTimes(2);
  });

  it("does not select candidates whose validation cannot prove live category match", async () => {
    const unverifiable = channel("unverifiable", { isAclMatch: true });
    const valid = channel("valid", { isAclMatch: false });
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: candidate.username === "valid",
      categoryMatches: candidate.username === "valid",
      reason: candidate.username === "valid" ? undefined : "validation failed",
      candidate,
    }));

    const decision = await chooseCampaignDecision("twitch", [campaign("drops")], settings(), {
      listCandidateChannels: vi.fn(async () => [unverifiable, valid]),
      checkChannel,
    });

    expect(decision.action).toBe("watch");
    expect(decision.channel?.username).toBe("valid");
    expect(checkChannel).toHaveBeenCalledTimes(2);
  });

  it("skips excluded campaign candidates for the selected platform only", async () => {
    const twitchDecision = await chooseCampaignDecision(
      "twitch",
      [campaign("twitch-drops")],
      settings({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, excludedChannels: ["blocked"] },
          kick: { ...DEFAULT_SETTINGS.platform.kick, excludedChannels: ["other"] },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => [channel("blocked"), channel("allowed")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    const kickDecision = await chooseCampaignDecision(
      "kick",
      [campaign("kick-drops", { platform: "kick" })],
      settings({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, excludedChannels: ["blocked"] },
          kick: { ...DEFAULT_SETTINGS.platform.kick, excludedChannels: ["other"] },
        },
      }),
      {
        listCandidateChannels: vi.fn(async () => [
          channel("blocked", { platform: "kick", url: "https://kick.com/blocked" }),
        ]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(twitchDecision.channel?.username).toBe("allowed");
    expect(kickDecision.channel?.username).toBe("blocked");
  });

  it("deduplicates candidate usernames before platform checks", async () => {
    const duplicate = channel("creator");
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));

    const decision = await chooseCampaignDecision("twitch", [campaign("drops")], settings(), {
      listCandidateChannels: vi.fn(async () => [
        duplicate,
        { ...duplicate, displayName: "CREATOR" },
      ]),
      checkChannel,
    });

    expect(decision.action).toBe("watch");
    expect(checkChannel).toHaveBeenCalledOnce();
  });

  it("reuses general directory candidates only within one selection pass", async () => {
    const listCandidateChannels = vi.fn(async () => [channel("creator")]);
    const checkChannel = vi.fn(
      async (candidate: ChannelCandidate, options?: { campaign?: DropCampaign }) => ({
        live: true,
        categoryMatches: true,
        campaignMatches: options?.campaign?.id === "second",
        candidate,
      }),
    );

    const decision = await chooseCampaignDecision(
      "twitch",
      [
        campaign("first", { categoryId: "game", slug: "game" }),
        campaign("second", { categoryId: "game", slug: "game" }),
      ],
      settings(),
      { listCandidateChannels, checkChannel },
    );

    expect(decision.campaign?.id).toBe("second");
    expect(listCandidateChannels).toHaveBeenCalledOnce();
    expect(checkChannel).toHaveBeenCalledTimes(2);
  });

  it("tries another campaign when all candidates for one campaign are excluded", async () => {
    const decision = await chooseCampaignDecision(
      "twitch",
      [campaign("first", { priority: 2 }), campaign("second", { priority: 1 })],
      settings({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, excludedChannels: ["blocked"] },
        },
      }),
      {
        listCandidateChannels: vi.fn(async (dropCampaign) =>
          dropCampaign.id === "first" ? [channel("blocked")] : [channel("allowed")],
        ),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.campaign?.id).toBe("second");
    expect(decision.channel?.username).toBe("allowed");
  });

  it("starts watchlist channel mode when campaigns are empty", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [],
      settings({
        platform: {
          kick: { enabled: true, watchlistChannels: ["fallback"] },
        } as ExtensionSettings["platform"],
      }),
      {
        listCandidateChannels: vi.fn(),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("fallback");
    expect(decision.channel?.url).toBe("https://kick.com/fallback");
  });

  it("skips a blocked Watchlist channel for the next live one", async () => {
    const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));
    const decision = await chooseCampaignDecision(
      "kick",
      [],
      settings({
        platform: {
          kick: { watchlistChannels: ["blocked", "fallback"], excludedChannels: ["Blocked"] },
        },
      }),
      { listCandidateChannels: vi.fn(), checkChannel },
    );

    expect(decision.action).toBe("fallback");
    expect(decision.channel?.username).toBe("fallback");
    // Never even checked, so nothing is sent to the blocked channel.
    expect(checkChannel.mock.calls.map(([candidate]) => candidate.username)).toEqual(["fallback"]);
  });

  it("watches no Watchlist channel when every one is blocked", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [],
      settings({
        platform: { kick: { watchlistChannels: ["fallback"], excludedChannels: ["fallback"] } },
      }),
      {
        listCandidateChannels: vi.fn(),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(decision.channel).toBeUndefined();
  });

  it("keeps live-check metadata on watchlist channel decisions", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [],
      settings({
        platform: {
          kick: { enabled: true, watchlistChannels: ["fallback"] },
        } as ExtensionSettings["platform"],
      }),
      {
        listCandidateChannels: vi.fn(),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate: {
            ...candidate,
            displayName: "Fallback",
            categoryName: "Game",
            viewerCount: 1234,
            title: "Live now",
          },
        })),
      },
    );

    expect(decision.action).toBe("fallback");
    expect(decision.channel).toMatchObject({
      username: "fallback",
      displayName: "Fallback",
      categoryName: "Game",
      viewerCount: 1234,
      title: "Live now",
    });
  });

  it("tries later watchlist channels when earlier fallback channels are offline", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [],
      settings({
        platform: {
          kick: { enabled: true, watchlistChannels: ["offline", "live"] },
        } as ExtensionSettings["platform"],
      }),
      {
        listCandidateChannels: vi.fn(),
        checkChannel: vi.fn(async (candidate) => ({
          live: candidate.username === "live",
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("fallback");
    expect(decision.channel?.username).toBe("live");
  });
});

describe("campaign filters gate farming", () => {
  const kickAdapter = () => ({
    listCandidateChannels: vi.fn(async () => [channel("creator", { platform: "kick" as const })]),
    checkChannel: vi.fn(async (candidate: ChannelCandidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    })),
  });

  const unlinkedKick = () => campaign("unlinked", { platform: "kick", accountLinked: false });

  it("skips an unlinked Kick campaign when unlinked campaigns are skipped", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [unlinkedKick()],
      settings({ platform: { kick: { unlinkedCampaigns: "skip" } } }),
      kickAdapter(),
    );

    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("farming eligibility");
  });

  it("still farms an unlinked Kick campaign when unlinked campaigns are included", async () => {
    const decision = await chooseCampaignDecision(
      "kick",
      [unlinkedKick()],
      settings(),
      kickAdapter(),
    );

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("unlinked");
  });

  const subscriptionCampaign = () =>
    campaign("mixed", {
      rewards: [
        reward("in_progress"),
        {
          id: "sub",
          name: "Sub reward",
          requiredMinutes: 0,
          watchedMinutes: 0,
          requiredSubs: 1,
          status: "locked",
        },
      ],
    });

  const skipSubscriptions = {
    kinds: ["item" as const],
    subscriptions: "skip" as const,
    pinnedKinds: ["item" as const],
    favouriteKinds: ["item" as const],
  };

  it("skips a campaign whose only reward needs a subscription under skip", async () => {
    const subscriptionOnly = campaign("sub-only", {
      rewards: [
        {
          id: "sub",
          name: "Sub reward",
          requiredMinutes: 0,
          watchedMinutes: 0,
          requiredSubs: 1,
          status: "locked",
        },
      ],
    });
    const decision = await chooseCampaignDecision(
      "twitch",
      [subscriptionOnly],
      settings({ platform: { twitch: { rewardFilter: skipSubscriptions } } }),
      {
        listCandidateChannels: vi.fn(async () => [channel("creator")]),
        checkChannel: vi.fn(async (candidate) => ({
          live: true,
          categoryMatches: true,
          candidate,
        })),
      },
    );

    expect(decision.action).toBe("idle");
    expect(decision.reason).toContain("No campaigns have rewards your reward filter allows");
  });

  it("still farms a mixed campaign's watch rewards, under include and under skip", async () => {
    for (const rewardFilter of [DEFAULT_SETTINGS.platform.twitch.rewardFilter, skipSubscriptions]) {
      const decision = await chooseCampaignDecision(
        "twitch",
        [subscriptionCampaign()],
        settings({ platform: { twitch: { rewardFilter } } }),
        {
          listCandidateChannels: vi.fn(async () => [channel("creator")]),
          checkChannel: vi.fn(async (candidate) => ({
            live: true,
            categoryMatches: true,
            candidate,
          })),
        },
      );

      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("mixed");
      expect(decision.reward?.id).not.toBe("sub");
    }
  });

  it("farms an ordinary active campaign under the default eligibility settings", async () => {
    // Nothing is turned off, so the default eligibility settings must be
    // behaviour-neutral for a linked, non-subscription campaign.
    const decision = await chooseCampaignDecision("twitch", [campaign("active")], settings(), {
      listCandidateChannels: vi.fn(async () => [channel("creator")]),
      checkChannel: vi.fn(async (candidate) => ({ live: true, categoryMatches: true, candidate })),
    });

    expect(decision.action).toBe("watch");
    expect(decision.campaign?.id).toBe("active");
  });
});

describe("scheduler tick", () => {
  const baseState: SchedulerState = {
    authHealth: HEALTHY_AUTH,
    sessions: {
      twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [], kick: [] },
  };

  it("retains a healthy current watch when committed discovery is incomplete", async () => {
    const activeCampaign = campaign("current");
    const activeChannel = channel("current");
    const twitch = adapter("twitch", [], []);
    twitch.checkChannel = vi.fn(async () => {
      throw new Error("selection must not validate through the provider");
    });
    const current: SchedulerState = {
      ...baseState,
      campaigns: { ...baseState.campaigns, twitch: [activeCampaign] },
      sessions: {
        ...baseState.sessions,
        twitch: {
          platform: "twitch",
          status: "watching",
          channel: activeChannel,
          campaignId: activeCampaign.id,
          rewardId: activeCampaign.rewards[0]?.id,
          offlineChecks: 0,
          playbackChecks: 0,
          watchMode: "tab",
          tabId: 42,
          playback: {
            platform: "twitch",
            checkedAt: new Date().toISOString(),
            videoCount: 1,
            playingVideoCount: 1,
            mutedVideoCount: 1,
            unmutedVideoCount: 0,
            blockedPlaybackCount: 0,
            documentHidden: true,
          },
        },
      },
    };

    const result = await runSchedulerTick(
      current,
      settings({ autoClaim: false }),
      {
        twitch,
        kick: adapter("kick", [], []),
      },
      {
        platforms: ["twitch"],
        discovery: { twitch: { campaigns: [activeCampaign], complete: false } },
      },
    );

    expect(result.state.sessions.twitch).toMatchObject({
      status: "watching",
      campaignId: activeCampaign.id,
      rewardId: activeCampaign.rewards[0]?.id,
      channel: { username: "current" },
    });
    expect(twitch.checkChannel).not.toHaveBeenCalled();
  });

  function realtimeCampaigns(): [DropCampaign, DropCampaign] {
    const ordinary = campaign("ordinary", {
      endsAt: "2026-08-12T13:00:00.000Z",
      rewards: [
        {
          ...reward("in_progress"),
          id: "ordinary-reward",
          requiredMinutes: 60,
          watchedMinutes: 20,
        },
      ],
    });
    const flash = campaign("flash", {
      endsAt: "2026-08-12T12:02:00.000Z",
      rewards: [
        {
          ...reward("in_progress"),
          id: "flash-reward",
          requiredMinutes: 1,
          watchedMinutes: 0,
        },
      ],
    });
    return [ordinary, flash];
  }

  it("ending_soonest selects an eligible newly refreshed flash campaign", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-08-12T12:00:00.000Z");
    try {
      const [ordinary, flash] = realtimeCampaigns();
      const twitch = adapter("twitch", [ordinary, flash], [channel("creator")]);

      const result = await runSchedulerTick(
        baseState,
        settings({
          priorityMode: "ending_soonest",
          deadlineSafetyMarginMinutes: 0,
          platform: { twitch: { enabled: true }, kick: { enabled: false } },
        }),
        { twitch, kick: adapter("kick", [], []) },
        { platforms: ["twitch"] },
      );

      expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
      expect(result.state.sessions.twitch).toMatchObject({
        status: "watching",
        campaignId: "flash",
        rewardId: "flash-reward",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit campaign priority can keep an ordinary campaign ahead of a flash campaign", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-08-12T12:00:00.000Z");
    try {
      const [ordinary, flash] = realtimeCampaigns();
      const watchedChannel = channel("creator");
      const twitch = adapter("twitch", [ordinary, flash], [watchedChannel]);
      const existingState: SchedulerState = {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            offlineChecks: 0,
            channel: watchedChannel,
            campaignId: "ordinary",
            rewardId: "ordinary-reward",
            tabId: 42,
            tabManagedByExtension: true,
            watchMode: "tab",
          },
        },
        campaigns: { ...baseState.campaigns, twitch: [ordinary] },
      };

      const result = await runSchedulerTick(
        existingState,
        settings({
          priorityMode: "ending_soonest",
          deadlineSafetyMarginMinutes: 0,
          platform: {
            twitch: { enabled: true, campaignPins: ["ordinary"] },
            kick: { enabled: false },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
        { platforms: ["twitch"] },
      );

      expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
      expect(result.state.sessions.twitch).toMatchObject({
        status: "watching",
        campaignId: "ordinary",
        rewardId: "ordinary-reward",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["checking", undefined],
    ["missing_credentials", "credentials_missing"],
    ["invalid_credentials", "credentials_rejected"],
    ["blocked", "security_policy_blocked"],
    ["unavailable", "platform_unavailable"],
  ] as const)("suspends account work while authentication is %s", async (status, reasonCode) => {
    const kick = {
      ...adapter(
        "kick",
        [campaign("public", { platform: "kick" })],
        [channel("creator", { platform: "kick" })],
      ),
      claimChallenges: vi.fn(async () => []),
      claimChannelPoints: vi.fn(async () => true),
    };
    const tabRegistry = createTabRegistry();
    const stopPageContextTabs = vi.fn<StopPageContextTabs>((contexts, options) =>
      forgetManagedPageContextTabs(tabRegistry, contexts, options),
    );
    const previous = {
      platform: "kick" as const,
      status: "watching" as const,
      offlineChecks: 0,
      errorChecks: 2,
      retryAfter: "2099-01-01T00:00:00.000Z",
      channel: channel("creator", { platform: "kick" }),
      campaignId: "stale",
      rewardId: "reward",
      tabId: 42,
      tabManagedByExtension: true,
    };

    const result = await runSchedulerTick(
      {
        ...baseState,
        authHealth: {
          ...HEALTHY_AUTH,
          kick: { status, ...(reasonCode ? { reasonCode } : {}) },
        },
        sessions: { ...baseState.sessions, kick: previous },
        campaigns: { ...baseState.campaigns, kick: [campaign("stale", { platform: "kick" })] },
        managedWatchTabs: {
          kick: {
            platform: "kick",
            tabId: 42,
            channelUrl: previous.channel.url,
            ownedByExtension: true,
          },
        },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
      { platforms: ["kick"], stopPageContextTabs, tabRegistry },
    );

    expect(kick.stopWatchTab).toHaveBeenCalledWith(previous, { signal: undefined });
    expect(kick.refreshCampaigns).not.toHaveBeenCalled();
    expect(kick.claimReward).not.toHaveBeenCalled();
    expect(kick.claimChallenges).not.toHaveBeenCalled();
    expect(kick.listCandidateChannels).not.toHaveBeenCalled();
    expect(kick.checkChannel).not.toHaveBeenCalled();
    expect(kick.prepareWatchTab).not.toHaveBeenCalled();
    expect(kick.claimChannelPoints).not.toHaveBeenCalled();
    expect(result.state.campaigns.kick).toEqual([]);
    expect(result.state.managedWatchTabs?.kick).toBeUndefined();
    expect(stopPageContextTabs).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ platforms: ["kick"], reason: "authentication_unhealthy" }),
    );
    expect(result.state.sessions.kick).toMatchObject({
      status: "paused",
      reasonCode: "authentication_unhealthy",
      errorChecks: 2,
      retryAfter: undefined,
      channel: undefined,
      campaignId: undefined,
      rewardId: undefined,
    });
  });

  it("returns claim activity in the event batch without mutating scheduler state", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const result = await runSchedulerTick(
      baseState,
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch: adapter("twitch", [ready], []), kick: adapter("kick", [], []) },
    );

    expect(result.state).not.toHaveProperty("events");
    expect(result.events).toContainEqual(
      expect.objectContaining({
        category: "activity",
        code: "reward_claimed",
        data: expect.objectContaining({ method: "automatic" }),
      }),
    );
  });

  // A selection that was prepared for an older state is dropped, and the tick
  // then selects without looking at the user's request (#1456).
  it("keeps a request to leave the channel that its selection did not evaluate", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const tickAdapters = { twitch, kick: adapter("kick", [], []) };
    const { state } = await runSchedulerTick(baseState, tickSettings, tickAdapters);
    const { campaignId, rewardId } = state.sessions.twitch;
    const request = { id: "press", from: "creator", campaignId: campaignId!, rewardId: rewardId! };
    const asked = {
      ...state,
      sessions: { ...state.sessions, twitch: { ...state.sessions.twitch, channelSwitch: request } },
    };
    const after = async (runningSwitchIds?: { twitch: string }) =>
      (await runSchedulerTick(asked, tickSettings, tickAdapters, { runningSwitchIds })).state
        .sessions.twitch;

    expect(await after({ twitch: "press" })).toMatchObject({
      status: "watching",
      channelSwitch: request,
    });
    // Nobody waits for it.
    expect((await after()).channelSwitch).toBeUndefined();
    expect((await after({ twitch: "another" })).channelSwitch).toBeUndefined();
  });

  it("does not repeat diagnostics for an unchanged healthy target", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const tickAdapters = { twitch, kick: adapter("kick", [], []) };
    const first = await runSchedulerTick(baseState, tickSettings, tickAdapters);
    const second = await runSchedulerTick(first.state, tickSettings, tickAdapters);

    expect(
      second.events.filter(
        (event) =>
          event.category === "diagnostic" && event.message.startsWith("Campaign decision:"),
      ),
    ).toEqual([]);
    expect(
      second.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("campaigns eligible"),
      ),
    ).toEqual([]);
  });

  it("reports aggregate and active campaign rejection reasons only when the snapshot changes", async () => {
    const rejected = [
      campaign("linked-required", { accountLinked: false }),
      campaign("finished", {
        status: "completed",
        rewards: [{ ...reward("claimed"), id: "done" }],
      }),
      campaign("farmable"),
    ];
    const twitch = adapter("twitch", rejected, [channel("creator")]);
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, unlinkedCampaigns: "skip" },
        kick: { enabled: false },
      },
    });
    const tickAdapters = { twitch, kick: adapter("kick", [], []) };
    const campaignEvaluationFingerprints = {};

    const first = await runSchedulerTick(baseState, tickSettings, tickAdapters, {
      campaignEvaluationFingerprints,
    });
    const aggregate = first.events.find(
      (event) =>
        event.category === "diagnostic" && event.message.startsWith("Campaign farming evaluation:"),
    );
    const details = first.events.filter(
      (event) => event.category === "diagnostic" && event.message.startsWith("Campaign rejected:"),
    );

    expect(aggregate).toMatchObject({
      platform: "twitch",
      message:
        "Campaign farming evaluation: 3 discovered, 1 farmable, 1 completed, 1 unlinked campaigns disabled",
    });
    expect(details).toEqual([
      expect.objectContaining({
        platform: "twitch",
        message:
          "Campaign rejected: linked-required (linked-required), reason=unlinked_campaigns_disabled",
      }),
    ]);

    const second = await runSchedulerTick(first.state, tickSettings, tickAdapters, {
      campaignEvaluationFingerprints,
    });
    expect(
      second.events.filter(
        (event) =>
          event.category === "diagnostic"
          && (event.message.startsWith("Campaign farming evaluation:")
            || event.message.startsWith("Campaign rejected:")),
      ),
    ).toEqual([]);

    vi.mocked(twitch.refreshCampaigns).mockResolvedValueOnce([
      ...rejected.slice(0, 2),
      campaign("farmable", { accountLinked: false }),
    ]);
    const third = await runSchedulerTick(second.state, tickSettings, tickAdapters, {
      campaignEvaluationFingerprints,
    });
    expect(third.events).toContainEqual(
      expect.objectContaining({
        message:
          "Campaign farming evaluation: 3 discovered, 0 farmable, 1 completed, 2 unlinked campaigns disabled",
      }),
    );
  });

  it("does not repeat insufficient-time diagnostics as available time decreases", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-08-15T12:00:00.000Z");
    try {
      const timed = campaign("timed", { endsAt: "2026-08-15T12:44:00.000Z" });
      const twitch = adapter("twitch", [timed], [channel("creator")]);
      const tickSettings = settings({
        deadlineSafetyMarginMinutes: 5,
        platform: { twitch: { enabled: true }, kick: { enabled: false } },
      });
      const tickAdapters = { twitch, kick: adapter("kick", [], []) };
      const campaignEvaluationFingerprints = {};

      const first = await runSchedulerTick(baseState, tickSettings, tickAdapters, {
        campaignEvaluationFingerprints,
      });
      expect(first.events).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining("reason=insufficient_time"),
        }),
      );

      vi.setSystemTime("2026-08-15T12:01:00.000Z");
      const second = await runSchedulerTick(first.state, tickSettings, tickAdapters, {
        campaignEvaluationFingerprints,
      });
      expect(
        second.events.filter(
          (event) =>
            event.category === "diagnostic"
            && (event.message.startsWith("Campaign farming evaluation:")
              || event.message.startsWith("Campaign rejected:")),
        ),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not emit inventory diagnostics when campaigns and rewards are reordered", async () => {
    const first = [
      campaign("first", {
        rewards: [
          { ...reward("in_progress"), id: "first-a" },
          { ...reward("locked"), id: "first-b" },
        ],
      }),
      campaign("second", {
        rewards: [
          { ...reward("in_progress"), id: "second-a" },
          { ...reward("locked"), id: "second-b" },
        ],
      }),
    ];
    const reordered = [
      { ...first[1], rewards: [...first[1].rewards].reverse() },
      { ...first[0], rewards: [...first[0].rewards].reverse() },
    ];
    const twitch = adapter("twitch", first, []);
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const tickAdapters = { twitch, kick: adapter("kick", [], []) };

    const initial = await runSchedulerTick(baseState, tickSettings, tickAdapters);
    vi.mocked(twitch.refreshCampaigns).mockResolvedValueOnce(reordered);
    const second = await runSchedulerTick(initial.state, tickSettings, tickAdapters);

    expect(
      second.events.filter(
        (event) =>
          event.category === "diagnostic"
          && (event.message.startsWith("Campaign inventory changed")
            || event.message.includes("campaigns eligible")),
      ),
    ).toEqual([]);
  });

  const inventoryChanges: Array<[string, DropCampaign[], DropCampaign[]]> = [
    ["campaign added", [campaign("drops")], [campaign("drops"), campaign("new-drops")]],
    ["campaign removed", [campaign("drops")], []],
    ["campaign status changed", [campaign("drops")], [campaign("drops", { status: "completed" })]],
    [
      "reward status changed",
      [campaign("drops", { rewards: [{ ...reward("in_progress"), id: "reward-a" }] })],
      [campaign("drops", { rewards: [{ ...reward("claimed"), id: "reward-a" }] })],
    ],
  ];

  it.each(inventoryChanges)(
    "emits both inventory diagnostics when %s",
    async (_change, previous, next) => {
      const twitch = adapter("twitch", previous, []);
      const tickSettings = settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      });
      const tickAdapters = { twitch, kick: adapter("kick", [], []) };

      const initial = await runSchedulerTick(baseState, tickSettings, tickAdapters);
      vi.mocked(twitch.refreshCampaigns).mockResolvedValueOnce(next);
      const second = await runSchedulerTick(initial.state, tickSettings, tickAdapters);
      const inventoryDiagnostics = second.events.filter(
        (event) =>
          event.category === "diagnostic"
          && (event.message.startsWith("Campaign inventory changed")
            || event.message.includes("campaigns eligible")),
      );

      expect(inventoryDiagnostics).toHaveLength(2);
      expect(inventoryDiagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining("Campaign inventory changed"),
          }),
          expect.objectContaining({ message: expect.stringContaining("campaigns eligible") }),
        ]),
      );
    },
  );

  it("does not rerun the eligibility predicate or emit inventory diagnostics for an identical discovery", async () => {
    const drops = campaign("drops");
    const twitch = adapter("twitch", [drops], []);
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const tickAdapters = { twitch, kick: adapter("kick", [], []) };

    const initial = await runSchedulerTick(baseState, tickSettings, tickAdapters);
    vi.mocked(twitch.refreshCampaigns).mockResolvedValueOnce([
      { ...drops, rewards: [...drops.rewards] },
    ]);
    const second = await runSchedulerTick(initial.state, tickSettings, tickAdapters);

    expect(
      second.events.filter(
        (event) =>
          event.category === "diagnostic"
          && (event.message.startsWith("Campaign inventory changed")
            || event.message.includes("campaigns eligible")),
      ),
    ).toEqual([]);
  });

  it("emits structured diagnostics for rewards excluded by deadline feasibility", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const timed = campaign("drops", { endsAt: "2026-07-19T12:44:59.999Z" });
      const result = await runSchedulerTick(
        baseState,
        settings({
          deadlineSafetyMarginMinutes: 5,
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch: adapter("twitch", [timed], []), kick: adapter("kick", [], []) },
      );

      expect(result.events).toContainEqual(
        expect.objectContaining({
          category: "diagnostic",
          code: "reward_insufficient_time",
          data: expect.objectContaining({
            campaignId: "drops",
            rewardId: "reward-in_progress",
            remainingMinutes: 40,
            marginMinutes: 5,
            deadline: "2026-07-19T12:44:59.999Z",
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits a deadline diagnostic once when unchanged campaigns become infeasible over time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const timed = campaign("drops", { endsAt: "2026-07-19T12:50:00.000Z" });
      const twitch = adapter("twitch", [timed], []);
      const tickSettings = settings({
        deadlineSafetyMarginMinutes: 5,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      });
      const tickAdapters = { twitch, kick: adapter("kick", [], []) };

      const first = await runSchedulerTick(baseState, tickSettings, tickAdapters);
      expect(first.events.filter((event) => event.code === "reward_insufficient_time")).toEqual([]);

      vi.setSystemTime("2026-07-19T12:06:00.000Z");
      const second = await runSchedulerTick(first.state, tickSettings, tickAdapters);
      expect(
        second.events.filter((event) => event.code === "reward_insufficient_time"),
      ).toHaveLength(1);

      const third = await runSchedulerTick(second.state, tickSettings, tickAdapters);
      expect(third.events.filter((event) => event.code === "reward_insufficient_time")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not classify a missing replacement reward as completed", async () => {
    const currentChannel = channel("creator");
    const twitch = adapter("twitch", [campaign("drops")], [currentChannel]);
    const result = await runSchedulerTick(
      {
        ...baseState,
        authHealth: HEALTHY_AUTH,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            campaignId: "drops",
            rewardId: "missing-reward",
            channel: currentChannel,
            offlineChecks: 0,
            playback: {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              playingVideoCount: 1,
              mutedVideoCount: 1,
              unmutedVideoCount: 0,
              blockedPlaybackCount: 0,
              documentHidden: false,
            },
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.reasonCode).not.toBe("watch_requirement_completed");
  });

  it("classifies a refreshed claimed reward as completed when the next decision is idle", async () => {
    const currentChannel = channel("creator");
    const completedReward = reward("claimed");
    const twitch = adapter("twitch", [campaign("drops", { rewards: [completedReward] })], []);
    const result = await runSchedulerTick(
      {
        ...baseState,
        authHealth: HEALTHY_AUTH,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            campaignId: "drops",
            rewardId: completedReward.id,
            channel: currentChannel,
            offlineChecks: 0,
          },
        },
      },
      settings({
        autoClaim: false,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.decisions[0].action).toBe("idle");
    expect(result.state.sessions.twitch.reasonCode).toBe("watch_requirement_completed");
  });

  it("classifies a refreshed claimable reward as completed when switching to Watchlist fallback", async () => {
    const currentChannel = channel("creator");
    const completedReward = reward("claimable");
    const twitch = adapter("twitch", [campaign("drops", { rewards: [completedReward] })], []);
    const result = await runSchedulerTick(
      {
        ...baseState,
        authHealth: HEALTHY_AUTH,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            campaignId: "drops",
            rewardId: completedReward.id,
            channel: currentChannel,
            offlineChecks: 0,
          },
        },
      },
      settings({
        autoClaim: false,
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.decisions[0].action).toBe("fallback");
    expect(result.state.sessions.twitch.reasonCode).toBe("watch_requirement_completed");
  });

  it("switches after offline retry threshold", async () => {
    const first = channel("old");
    const next = channel("new");
    const twitch = adapter("twitch", [campaign("drops")], [next]);
    vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
      live: candidate.username !== "old",
      categoryMatches: true,
      candidate,
    }));

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: first,
            offlineChecks: 2,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        offlineRetryLimit: 3,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("new");
    expect(result.state.sessions.twitch.offlineChecks).toBe(0);
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "new", live: true }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
    expect(twitch.refreshCampaigns).toHaveBeenCalledWith(
      expect.objectContaining({ channel: first }),
      { signal: undefined },
    );
  });

  it("pauses only the platform with recent manual watch activity", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const kick = adapter(
      "kick",
      [campaign("kick-drops", { platform: "kick" })],
      [channel("kick-creator", { platform: "kick", url: "https://kick.com/kick-creator" })],
    );

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("old"),
            offlineChecks: 0,
            tabId: 7,
            tabManagedByExtension: true,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        manualWatch: {
          twitch: {
            platform: "twitch",
            tabId: 99,
            active: true,
            checkedAt: new Date().toISOString(),
          },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: true, watchlistChannels: [] },
        },
      }),
      { twitch, kick },
    );

    expect(result.state.sessions.twitch).toMatchObject({
      status: "paused",
      message: "Manual watch detected",
      reasonCode: "manual_watch",
      tabId: undefined,
    });
    expect(twitch.stopWatchTab).toHaveBeenCalled();
    expect(twitch.refreshCampaigns).not.toHaveBeenCalled();
    expect(result.state.sessions.kick.status).toBe("watching");
    expect(kick.prepareWatchTab).toHaveBeenCalled();
  });

  it("ignores stale manual watch activity", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        manualWatch: {
          twitch: {
            platform: "twitch",
            tabId: 99,
            active: true,
            checkedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(twitch.prepareWatchTab).toHaveBeenCalled();
  });

  // A clock rollback can leave `checkedAt` in the future. Treating that as
  // "recently watched" would pause farming until the clock caught up, so a
  // future stamp counts as stale instead (mirrors the Kick challenge-poll fix).
  it("ignores manual watch activity stamped in the future", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        manualWatch: {
          twitch: {
            platform: "twitch",
            tabId: 99,
            active: true,
            checkedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(twitch.prepareWatchTab).toHaveBeenCalled();
  });

  it("returns diagnostics without host log filtering", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const adapters = () => ({ twitch, kick: adapter("kick", [], []) });

    const quiet = await runSchedulerTick(baseState, settings(), adapters());
    expect(
      quiet.events.some((event) => event.category === "diagnostic" && event.level === "debug"),
    ).toBe(true);
    expect(
      quiet.events.some(
        (event) =>
          event.category === "diagnostic" && event.message.startsWith("Campaign inventory changed"),
      ),
    ).toBe(true);
    expect(
      quiet.events.some(
        (event) => event.category === "diagnostic" && event.message.startsWith("Tick start"),
      ),
    ).toBe(false);
  });

  it("reports platform-scoped timings and candidate counts for scheduler phases", async () => {
    const first = channel("offline");
    const second = channel("creator");
    const twitch = adapter("twitch", [campaign("drops")], [first, second]);
    vi.mocked(twitch.checkChannel)
      .mockResolvedValueOnce({ live: false, categoryMatches: true, candidate: first })
      .mockResolvedValueOnce({ live: true, categoryMatches: true, candidate: second });

    const result = await runSchedulerTick(
      baseState,
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );
    const diagnostics = result.events.filter(
      (event): event is Extract<typeof event, { category: "diagnostic" }> =>
        event.category === "diagnostic",
    );

    expect(diagnostics).not.toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Campaign discovery finished"),
      }),
    );
    expect(diagnostics).not.toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Campaign progress refresh finished"),
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        platform: "twitch",
        message: expect.stringMatching(
          /^Campaign selection finished in \d+ms \(1 campaign checked, 2 candidates checked\)$/,
        ),
      }),
    );
    expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
    expect(twitch.refreshCampaigns).toHaveBeenCalledWith(
      baseState.sessions.twitch,
      expect.objectContaining({ signal: undefined }),
    );
  });

  it("retains the highest-priority current watch before listing replacement candidates", async () => {
    const current = channel("current");
    const twitch = adapter(
      "twitch",
      [campaign("drops")],
      Array.from({ length: 25 }, (_, index) => channel(`candidate-${index}`)),
    );
    vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
      live: true,
      categoryMatches: true,
      campaignMatches: true,
      candidate,
    }));

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(twitch.listCandidateChannels).not.toHaveBeenCalled();
    expect(twitch.checkChannel).toHaveBeenCalledOnce();
    expect(twitch.checkChannel).toHaveBeenCalledWith(current, {
      campaign: expect.objectContaining({ id: "drops" }),
      signal: undefined,
    });
    expect(result.state.sessions.twitch.reasonCode).toBe("keeping_current_watch");
    expect(result.events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        message: expect.stringMatching(
          /^Campaign selection fast path retained current watch in \d+ms \(1 candidate checked\)$/,
        ),
      }),
    );
  });

  describe("known channels take over the drop being farmed", () => {
    // "Prefer followed and Watchlist channels" must decide where a drop is farmed
    // for as long as it is farmed, not only where farming starts. The reported
    // case: Kick farming a drop on a directory channel while a Watchlist channel
    // streams the same game stayed on the directory channel indefinitely.
    const drops = campaign("drops", { platform: "kick", categoryId: "13155" });
    const kickChannel = (username: string, viewerCount: number): ChannelCandidate =>
      channel(username, {
        platform: "kick",
        url: `https://kick.com/${username}`,
        viewerCount,
        isAclMatch: false,
      });
    const directory = kickChannel("directory", 5_000);
    const known = kickChannel("known", 40);

    function watching(current: ChannelCandidate): SchedulerState {
      return {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          kick: {
            platform: "kick",
            status: "watching",
            channel: current,
            campaignId: drops.id,
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      };
    }

    async function tick(
      current: ChannelCandidate,
      candidates: ChannelCandidate[],
      options: {
        campaigns?: DropCampaign[];
        offline?: string[];
        followed?: string[];
        watchlistChannels?: string[];
        preferKnownChannels?: boolean;
      } = {},
    ) {
      const kick = adapter("kick", options.campaigns ?? [drops], candidates);
      vi.mocked(kick.checkChannel).mockImplementation(async (candidate, check) => ({
        live:
          !options.offline?.includes(`${check?.campaign?.id}:${candidate.username}`)
          && !options.offline?.includes(candidate.username),
        categoryMatches: true,
        campaignMatches: true,
        candidate,
      }));
      if (options.followed) {
        const followed = options.followed;
        kick.listFollowedChannels = vi.fn(async () => followed);
      }
      return await runSchedulerTick(
        watching(current),
        settings({
          preferKnownChannels: options.preferKnownChannels ?? true,
          platform: {
            twitch: { enabled: false, watchlistChannels: [] },
            kick: { enabled: true, watchlistChannels: options.watchlistChannels ?? ["known"] },
          },
        }),
        { twitch: adapter("twitch", [], []), kick },
        { platforms: ["kick"] },
      );
    }

    it("moves the drop to a live Watchlist channel streaming it", async () => {
      const result = await tick(directory, [directory, known]);

      expect(result.state.sessions.kick).toMatchObject({
        status: "watching",
        campaignId: "drops",
        rewardId: "reward-in_progress",
        channel: expect.objectContaining({ username: "known" }),
        reasonCode: "higher_priority_watchlist",
      });
    });

    it("stays when the Watchlist channel is not live", async () => {
      const result = await tick(directory, [directory, known], { offline: ["known"] });

      expect(result.state.sessions.kick.channel?.username).toBe("directory");
      expect(result.state.sessions.kick.reasonCode).toBe("keeping_current_watch");
    });

    it("stays when the setting is off", async () => {
      const result = await tick(directory, [directory, known], { preferKnownChannels: false });

      expect(result.state.sessions.kick.channel?.username).toBe("directory");
      expect(result.state.sessions.kick.reasonCode).toBe("keeping_current_watch");
    });

    it("moves the drop to a live followed channel streaming it", async () => {
      const result = await tick(directory, [directory, known], {
        watchlistChannels: [],
        followed: ["known"],
      });

      expect(result.state.sessions.kick.channel?.username).toBe("known");
      expect(result.state.sessions.kick.reasonCode).toBe("target_changed");
    });

    it("moves from a followed channel to a Watchlist channel", async () => {
      const followed = kickChannel("followed", 900);
      const result = await tick(followed, [followed, known], { followed: ["followed"] });

      expect(result.state.sessions.kick.channel?.username).toBe("known");
      expect(result.state.sessions.kick.reasonCode).toBe("higher_priority_watchlist");
    });

    it("does not trade one Watchlist channel for another", async () => {
      const bigger = kickChannel("bigger", 9_000);
      const result = await tick(known, [bigger, known], { watchlistChannels: ["known", "bigger"] });

      expect(result.state.sessions.kick.channel?.username).toBe("known");
      expect(result.state.sessions.kick.reasonCode).toBe("keeping_current_watch");
    });

    it("does not move to a Watchlist channel the user excluded from drops", async () => {
      const result = await runSchedulerTick(
        watching(directory),
        settings({
          platform: {
            twitch: { enabled: false, watchlistChannels: [] },
            kick: { enabled: true, watchlistChannels: ["known"], excludedChannels: ["known"] },
          },
        }),
        { twitch: adapter("twitch", [], []), kick: adapter("kick", [drops], [directory, known]) },
        { platforms: ["kick"] },
      );

      expect(result.state.sessions.kick.channel?.username).toBe("directory");
    });

    it("does not move from an allow-listed channel to a known one outside the allow list", async () => {
      // Selection ranks the allow list above preference, so it would never
      // pick the known channel; the fast path must not run it every tick.
      const allowed = { ...directory, isAclMatch: true };
      const result = await tick(allowed, [allowed, known]);

      expect(result.state.sessions.kick.channel?.username).toBe("directory");
      expect(result.state.sessions.kick.reasonCode).toBe("keeping_current_watch");
      expect(result.events).toContainEqual(
        expect.objectContaining({
          category: "diagnostic",
          message: expect.stringMatching(/^Campaign selection fast path retained current watch/),
        }),
      );
    });

    it("moves on the full selection path too, when a campaign above it has no channel", async () => {
      // The fast path only covers the top campaign. Here selection runs, settles
      // on the current campaign again, and must still hand it to the known channel.
      const top = campaign("top", {
        platform: "kick",
        categoryId: "13155",
        endsAt: "2098-01-01T00:00:00.000Z",
      });
      const campaigns = [top, drops];
      expect(rankCampaigns(campaigns, settings())[0]?.id).toBe("top");

      const result = await tick(directory, [directory, known], {
        campaigns,
        offline: ["top:directory", "top:known"],
      });

      expect(result.state.sessions.kick).toMatchObject({
        campaignId: "drops",
        channel: expect.objectContaining({ username: "known" }),
        reasonCode: "higher_priority_watchlist",
      });
    });

    describe("a known channel that earns nothing", () => {
      // The no-progress rotation moves a stalled channel's watch elsewhere. A
      // Watchlist channel must not take it straight back on the next tick, or
      // the watch cycles between earning and not earning. The hold expires,
      // though: platforms report progress late, so a channel that earns can be
      // marked too, and it must not lose the drop for the rest of the reward.
      const dropsAt = (watchedMinutes: number, rewardId = "reward-in_progress") =>
        campaign("drops", {
          platform: "kick",
          categoryId: "13155",
          rewards: [{ ...reward(), id: rewardId, watchedMinutes }],
        });

      async function step(
        state: SchedulerState,
        watchedMinutes: number,
        offline: string[] = [],
        rewardId?: string,
        options: { candidates?: ChannelCandidate[]; followed?: string[] } = {},
      ): Promise<SchedulerState> {
        const kick = adapter(
          "kick",
          [dropsAt(watchedMinutes, rewardId)],
          options.candidates ?? [directory, known],
        );
        vi.mocked(kick.checkChannel).mockImplementation(async (candidate) => ({
          live: !offline.includes(candidate.username),
          categoryMatches: true,
          campaignMatches: true,
          candidate,
        }));
        if (options.followed) {
          const followed = options.followed;
          kick.listFollowedChannels = vi.fn(async () => followed);
        }
        const result = await runSchedulerTick(
          state,
          settings({
            offlineRetryLimit: 3,
            platform: {
              twitch: { enabled: false, watchlistChannels: [] },
              kick: { enabled: true, watchlistChannels: ["known"] },
            },
          }),
          { twitch: adapter("twitch", [], []), kick },
          { platforms: ["kick"] },
        );
        return result.state;
      }

      const heldLogins = (state: SchedulerState) =>
        state.sessions.kick.noProgressChannels?.channels.map(({ login }) => login);

      const stalledOnKnown = (): SchedulerState => {
        const state = watching(known);
        state.sessions.kick = {
          ...state.sessions.kick,
          noProgressChecks: 2,
          lastWatchedMinutes: 20,
        };
        return state;
      };

      it("keeps the earning channel instead of handing the watch back", async () => {
        let state = await step(stalledOnKnown(), 20);
        expect(state.sessions.kick).toMatchObject({
          reasonCode: "no_progress",
          channel: expect.objectContaining({ username: "directory" }),
          noProgressChannels: {
            campaignId: "drops",
            rewardId: "reward-in_progress",
            channels: [{ login: "known", until: expect.any(String), stalls: 1 }],
          },
        });

        // The directory channel earns from here on, and the Watchlist channel
        // stays live the whole time.
        for (const minutes of [21, 22, 23, 24, 25]) {
          state = await step(state, minutes);
          expect(state.sessions.kick.channel?.username).toBe("directory");
          expect(heldLogins(state)).toEqual(["known"]);
        }
      });

      it("hands the watch back once the hold ends", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime("2026-12-01T12:00:00.000Z");
          let state = await step(stalledOnKnown(), 20);
          expect(state.sessions.kick.channel?.username).toBe("directory");

          vi.setSystemTime("2026-12-01T12:29:00.000Z");
          state = await step(state, 21);
          expect(state.sessions.kick.channel?.username).toBe("directory");

          // The reported case: the stall was the platform reporting progress
          // late, and the channel the user follows lost the drop for the whole
          // ten-hour reward.
          vi.setSystemTime("2026-12-01T12:31:00.000Z");
          state = await step(state, 22);
          expect(state.sessions.kick).toMatchObject({
            channel: expect.objectContaining({ username: "known" }),
            reasonCode: "higher_priority_watchlist",
          });
          // The stall count stays until the channel earns, so a second stall
          // would hold it longer.
          expect(state.sessions.kick.noProgressChannels?.channels).toEqual([
            { login: "known", until: "2026-12-01T12:30:00.000Z", stalls: 1 },
          ]);

          // It earns, so the record goes.
          for (const [time, minutes] of [
            ["2026-12-01T12:32:00.000Z", 23],
            ["2026-12-01T12:33:00.000Z", 24],
          ] as const) {
            vi.setSystemTime(time);
            state = await step(state, minutes);
            expect(state.sessions.kick.channel?.username).toBe("known");
          }
          expect(state.sessions.kick.noProgressChannels).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      });

      it("doubles the hold for a channel that stalls again", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime("2026-12-01T12:00:00.000Z");
          const first = await step(stalledOnKnown(), 20);

          // Later in the same reward the Watchlist channel has the watch again
          // and stalls again, with the first hold long expired.
          vi.setSystemTime("2026-12-01T12:40:00.000Z");
          const again = stalledOnKnown();
          again.sessions.kick.noProgressChannels = first.sessions.kick.noProgressChannels;
          const state = await step(again, 20);
          expect(state.sessions.kick).toMatchObject({
            channel: expect.objectContaining({ username: "directory" }),
            reasonCode: "no_progress",
            noProgressChannels: {
              channels: [{ login: "known", until: "2026-12-01T13:40:00.000Z", stalls: 2 }],
            },
          });
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([
        { stalls: 2, until: "2026-12-01T14:40:00.000Z" },
        { stalls: 5, until: "2026-12-01T16:40:00.000Z" },
      ])("holds a channel with $stalls earlier stalls until $until", async ({ stalls, until }) => {
        // A campaign that earns on one channel only, said only in its
        // description, keeps failing on the others: each retry holds them
        // longer, up to four hours.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime("2026-12-01T12:40:00.000Z");
          const again = stalledOnKnown();
          again.sessions.kick.noProgressChannels = {
            campaignId: "drops",
            rewardId: "reward-in_progress",
            channels: [{ login: "known", until: "2026-12-01T12:00:00.000Z", stalls }],
          };
          const state = await step(again, 20);
          expect(state.sessions.kick.channel?.username).toBe("directory");
          expect(state.sessions.kick.noProgressChannels?.channels).toEqual([
            { login: "known", until, stalls: stalls + 1 },
          ]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("still falls back to it when nothing else qualifies", async () => {
        let state = await step(stalledOnKnown(), 20);
        expect(state.sessions.kick.channel?.username).toBe("directory");

        for (let check = 0; check < 3; check += 1) {
          state = await step(state, 21 + check, ["directory"]);
        }
        expect(state.sessions.kick.channel?.username).toBe("known");
      });

      it("lets a live followed channel take over while the Watchlist channel is held", async () => {
        // Selection must rank the held channel last too. Otherwise it keeps
        // picking the held Watchlist channel, which may not take the watch, and
        // the followed channel never gets it.
        const fan = kickChannel("fan", 100);
        const candidates = [directory, known, fan];
        let state = await step(stalledOnKnown(), 20, ["fan"], undefined, { candidates });
        expect(state.sessions.kick.channel?.username).toBe("directory");

        state = await step(state, 21, [], undefined, { candidates, followed: ["fan"] });
        expect(state.sessions.kick).toMatchObject({
          channel: expect.objectContaining({ username: "fan" }),
          reasonCode: "target_changed",
        });
        expect(heldLogins(state)).toEqual(["known"]);
      });

      it("does not hand the watch to a held channel when the current one goes offline", async () => {
        const other = kickChannel("other", 10);
        const candidates = [directory, known, other];
        let state = await step(stalledOnKnown(), 20, [], undefined, { candidates });
        expect(state.sessions.kick.channel?.username).toBe("directory");

        for (let check = 0; check < 3; check += 1) {
          state = await step(state, 21, ["directory"], undefined, { candidates });
        }
        expect(state.sessions.kick.channel?.username).toBe("other");
        expect(heldLogins(state)).toEqual(["known"]);
      });

      it("does not hold a channel the watch never left", async () => {
        // The only candidate stalls: the rotation has nowhere to go and stays,
        // so there is nothing to hold it back from later.
        const state = await step(stalledOnKnown(), 20, [], undefined, { candidates: [known] });
        expect(state.sessions.kick.channel?.username).toBe("known");
        expect(state.sessions.kick.noProgressChannels).toBeUndefined();
      });

      it("clears a channel's stall count when it earns on the tick another takes over", async () => {
        const fan = kickChannel("fan", 100);
        const state = watching(fan);
        state.sessions.kick = {
          ...state.sessions.kick,
          lastWatchedMinutes: 20,
          noProgressChannels: {
            campaignId: "drops",
            rewardId: "reward-in_progress",
            channels: [{ login: "fan", until: "2000-01-01T00:00:00.000Z", stalls: 2 }],
          },
        };

        const next = await step(state, 21, [], undefined, {
          candidates: [fan, known],
          followed: ["fan"],
        });
        expect(next.sessions.kick).toMatchObject({
          channel: expect.objectContaining({ username: "known" }),
          reasonCode: "higher_priority_watchlist",
        });
        expect(next.sessions.kick.noProgressChannels).toBeUndefined();
      });

      it("keeps the hold while nothing can be farmed", async () => {
        // Both channels go offline and farming goes idle. When both come back
        // for the same reward, the held channel must still wait its turn.
        let state = await step(stalledOnKnown(), 20);
        expect(state.sessions.kick.channel?.username).toBe("directory");

        for (let check = 0; check < 4; check += 1) {
          state = await step(state, 21, ["directory", "known"]);
        }
        expect(state.sessions.kick.status).not.toBe("watching");
        expect(heldLogins(state)).toEqual(["known"]);

        state = await step(state, 21);
        expect(state.sessions.kick.channel?.username).toBe("directory");
        expect(heldLogins(state)).toEqual(["known"]);
      });

      it("forgets the record when the farmed reward changes", async () => {
        const state = await step(stalledOnKnown(), 20);
        expect(heldLogins(state)).toEqual(["known"]);

        // The campaign moves on to its next reward: the Watchlist channel may
        // earn that one, so it gets the watch back.
        const next = await step(state, 0, [], "next-reward");
        expect(next.sessions.kick.rewardId).toBe("next-reward");
        expect(next.sessions.kick.noProgressChannels).toBeUndefined();
        expect(next.sessions.kick.channel?.username).toBe("known");
      });
    });

    it("moves the drop once the Watchlist channel goes live, through Kick-style batched discovery", async () => {
      // End to end through the controller: discovery checks the Watchlist
      // channel for the campaign in a batch, as the Kick adapter does, and the
      // tick reads the result from the snapshot.
      const env = harness(
        farming({
          ...DEFAULT_SETTINGS,
          tablessMode: false,
          platform: {
            ...DEFAULT_SETTINGS.platform,
            twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: false },
            kick: {
              ...DEFAULT_SETTINGS.platform.kick,
              enabled: true,
              watchlistChannels: ["known"],
            },
          },
        }),
      );
      let knownLive = false;
      const check = async (candidate: ChannelCandidate) => ({
        live: candidate.username !== "known" || knownLive,
        categoryMatches: true,
        candidate,
      });
      env.kick.refreshCampaigns = vi.fn(async () => [drops]);
      env.kick.listCandidateChannels = vi.fn(async () => [directory]);
      env.kick.checkChannel = vi.fn(check);
      env.kick.checkChannels = vi.fn(async (requests: ChannelCheckRequest[]) => ({
        checks: await Promise.all(requests.map(({ channel: candidate }) => check(candidate))),
        uniqueChannelChecks: requests.length,
      }));

      await env.controller.tick(["kick"]);
      expect(env.state.sessions.kick).toMatchObject({
        status: "watching",
        campaignId: "drops",
        channel: { username: "directory" },
      });

      knownLive = true;
      await env.controller.tick(["kick"]);
      expect(env.state.sessions.kick).toMatchObject({
        status: "watching",
        campaignId: "drops",
        channel: { username: "known" },
      });
    });
  });

  it.each(["ending_soonest", "lowest_availability"] as const)(
    // The queue is the order farmed: a campaign ranked above the current one
    // takes over once it can be farmed, even partway through a reward. The
    // reward's minutes stay on the platform for when it is on top again.
    "switches from an in-progress Kick reward when %s ranks another campaign first",
    async (priorityMode) => {
      const currentChannel = channel("current", {
        platform: "kick",
        url: "https://kick.com/current",
      });
      const current = campaign("current", {
        platform: "kick",
        endsAt: "2099-02-01T00:00:00.000Z",
        allowedChannels: ["current", "other"],
      });
      const replacement = campaign("replacement", {
        platform: "kick",
        endsAt: "2099-01-01T00:00:00.000Z",
        allowedChannels: ["replacement"],
        rewards: [{ ...reward("locked"), id: "replacement-reward" }],
      });
      const kick = adapter(
        "kick",
        [current, replacement],
        [channel("replacement", { platform: "kick", url: "https://kick.com/replacement" })],
      );

      const result = await runSchedulerTick(
        {
          ...baseState,
          sessions: {
            ...baseState.sessions,
            kick: {
              platform: "kick",
              status: "watching",
              channel: currentChannel,
              campaignId: "current",
              rewardId: "reward-in_progress",
              offlineChecks: 0,
              playbackChecks: 0,
              watchMode: "tabless",
            },
          },
        },
        settings({
          priorityMode,
          platform: {
            twitch: { enabled: false, watchlistChannels: [] },
            kick: { enabled: true, watchlistChannels: [] },
          },
        }),
        { twitch: adapter("twitch", [], []), kick },
        { platforms: ["kick"] },
      );

      expect(result.state.sessions.kick).toMatchObject({
        status: "watching",
        campaignId: "replacement",
        channel: { username: "replacement" },
      });
      expect(result.events).toContainEqual(
        expect.objectContaining({
          message: expect.stringMatching(
            /^Switching watch target \(Higher priority eligible reward available\)/,
          ),
        }),
      );

      // And stays there: the next check on the same data does not switch back.
      const next = await runSchedulerTick(
        result.state,
        settings({
          priorityMode,
          platform: {
            twitch: { enabled: false, watchlistChannels: [] },
            kick: { enabled: true, watchlistChannels: [] },
          },
        }),
        { twitch: adapter("twitch", [], []), kick },
        { platforms: ["kick"] },
      );
      expect(next.state.sessions.kick).toMatchObject({
        campaignId: "replacement",
        reasonCode: "keeping_current_watch",
      });
    },
  );

  it("keeps the current watch and its counters when the campaign ranked above has no live channel", async () => {
    const current = channel("current");
    const twitch = adapter(
      "twitch",
      [
        campaign("current", { endsAt: "2099-02-01T00:00:00.000Z" }),
        campaign("sooner", { endsAt: "2099-01-01T00:00:00.000Z" }),
      ],
      [current],
    );
    // Only the current campaign has a channel to watch.
    vi.mocked(twitch.listCandidateChannels).mockImplementation(async (target) =>
      target.id === "current" ? [current] : [],
    );

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "current",
            rewardId: "reward-in_progress",
            offlineChecks: 1,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.sessions.twitch).toMatchObject({
      status: "watching",
      campaignId: "current",
      channel: { username: "current" },
    });
    expect(result.state.sessions.twitch.reasonCode).not.toBe("higher_priority_reward");
  });

  describe("unlinked campaigns farmed last", () => {
    const kickSettings = settings({
      tablessMode: true,
      platform: {
        twitch: { enabled: false, watchlistChannels: [] },
        kick: { enabled: true, watchlistChannels: [], unlinkedCampaigns: "last" },
      },
    });
    const kickChannel = (username: string) =>
      channel(username, { platform: "kick", url: `https://kick.com/${username}` });
    // The unlinked campaign ends first, so any other setting would farm it first.
    const unlinked = campaign("unlinked", {
      platform: "kick",
      accountLinked: false,
      endsAt: "2099-01-01T00:00:00.000Z",
    });
    const linked = campaign("linked", {
      platform: "kick",
      endsAt: "2099-02-01T00:00:00.000Z",
      rewards: [{ ...reward("locked"), id: "linked-reward" }],
    });
    const watchingUnlinked: SchedulerState = {
      ...baseState,
      sessions: {
        ...baseState.sessions,
        kick: {
          platform: "kick",
          status: "watching",
          channel: kickChannel("unlinked-channel"),
          campaignId: "unlinked",
          rewardId: "reward-in_progress",
          offlineChecks: 0,
          playbackChecks: 0,
          watchMode: "tabless",
        },
      },
    };

    it("farms a linked campaign before an unlinked one that ends sooner", async () => {
      const kick = adapter("kick", [unlinked, linked], [kickChannel("live")]);
      const decision = await chooseCampaignDecision("kick", [unlinked, linked], kickSettings, kick);

      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("linked");
    });

    it("farms the unlinked campaign when no linked one has a live channel", async () => {
      const kick = adapter("kick", [unlinked, linked], []);
      vi.mocked(kick.listCandidateChannels).mockImplementation(async (target) =>
        target.id === "unlinked" ? [kickChannel("unlinked-channel")] : [],
      );
      const decision = await chooseCampaignDecision("kick", [unlinked, linked], kickSettings, kick);

      expect(decision.action).toBe("watch");
      expect(decision.campaign?.id).toBe("unlinked");
    });

    it("switches from an in-progress unlinked reward as soon as a linked one can be farmed", async () => {
      const kick = adapter("kick", [unlinked, linked], [kickChannel("linked-channel")]);

      const result = await runSchedulerTick(
        watchingUnlinked,
        kickSettings,
        { twitch: adapter("twitch", [], []), kick },
        { platforms: ["kick"] },
      );

      expect(result.state.sessions.kick).toMatchObject({
        status: "watching",
        campaignId: "linked",
        channel: { username: "linked-channel" },
      });
    });

    it("keeps the unlinked watch for hours while no linked campaign has a live channel", async () => {
      const kick = adapter("kick", [unlinked, linked], []);
      vi.mocked(kick.listCandidateChannels).mockImplementation(async (target) =>
        target.id === "unlinked" ? [kickChannel("unlinked-channel")] : [],
      );

      let state = watchingUnlinked;
      // Three hours of one-minute ticks: the linked campaign is looked for on
      // every tick, and the unlinked watch is never dropped or reopened.
      for (let tick = 0; tick < 180; tick += 1) {
        const result = await runSchedulerTick(
          state,
          kickSettings,
          { twitch: adapter("twitch", [], []), kick },
          { platforms: ["kick"] },
        );
        state = result.state;
        expect(state.sessions.kick).toMatchObject({
          status: "watching",
          campaignId: "unlinked",
          channel: { username: "unlinked-channel" },
        });
      }
      // The tick re-asserts the same watch each time; it never stops it or
      // points it anywhere else.
      expect(
        vi
          .mocked(kick.prepareWatchTab)
          .mock.calls.every(([target]) => target.username === "unlinked-channel"),
      ).toBe(true);
      expect(kick.stopWatchTab).not.toHaveBeenCalled();
      // The re-assertions are not new opens: churn stays at the first one.
      expect(state.criticalHealth?.kick?.managedTabOpens.length ?? 0).toBeLessThanOrEqual(1);
    });

    it("keeps a pinned unlinked campaign ahead of linked ones", async () => {
      const kick = adapter("kick", [unlinked, linked], [kickChannel("live")]);
      const decision = await chooseCampaignDecision(
        "kick",
        [unlinked, linked],
        {
          ...kickSettings,
          platform: {
            ...kickSettings.platform,
            kick: { ...kickSettings.platform.kick, campaignPins: ["unlinked"] },
          },
        },
        kick,
      );

      expect(decision.campaign?.id).toBe("unlinked");
    });
  });

  it("bypasses current-watch retention when a higher-priority campaign is available", async () => {
    const current = channel("current");
    const replacement = channel("replacement");
    const twitch = adapter("twitch", [campaign("current"), campaign("urgent")], [replacement]);

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "current",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [], campaignPins: ["urgent"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(twitch.listCandidateChannels).toHaveBeenCalledOnce();
    expect(result.state.sessions.twitch.campaignId).toBe("urgent");
    expect(result.state.sessions.twitch.channel?.username).toBe("replacement");
    expect(result.state.sessions.twitch.reasonCode).toBe("higher_priority_reward");
  });

  it("switches when a favourite game's campaign outranks the current one", async () => {
    // Favourite games rank above the strategy in the queue, and the queue is
    // the order farmed, reward in progress or not.
    const current = channel("current");
    const replacement = channel("replacement");
    const twitch = adapter(
      "twitch",
      [campaign("current"), campaign("starred", { gameName: "Starred Game" })],
      [replacement],
    );

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "current",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: {
            enabled: true,
            watchlistChannels: [],
            favouriteCategories: [{ id: "starred game", name: "Starred Game" }],
          },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.sessions.twitch.campaignId).toBe("starred");
    expect(result.state.sessions.twitch.reasonCode).toBe("higher_priority_reward");
  });

  it("falls back to full selection when the current channel no longer offers the campaign", async () => {
    const current = channel("current");
    const replacement = channel("replacement");
    const twitch = adapter("twitch", [campaign("drops")], [replacement]);
    vi.mocked(twitch.checkChannel)
      .mockResolvedValueOnce({
        live: true,
        categoryMatches: true,
        campaignMatches: false,
        candidate: current,
      })
      .mockResolvedValue({
        live: true,
        categoryMatches: true,
        campaignMatches: true,
        candidate: replacement,
      });

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(twitch.listCandidateChannels).toHaveBeenCalledOnce();
    expect(result.state.sessions.twitch.channel?.username).toBe("replacement");
  });

  it("bypasses current-watch retention when the current reward completes", async () => {
    const current = channel("current");
    const replacement = channel("replacement");
    const completed = { ...reward("claimed"), id: "finished" };
    const next = { ...reward("locked"), id: "next" };
    const twitch = adapter(
      "twitch",
      [campaign("drops", { rewards: [completed, next] })],
      [replacement],
    );

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: current,
            campaignId: "drops",
            rewardId: "finished",
            offlineChecks: 0,
            playbackChecks: 0,
            watchMode: "tabless",
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(twitch.listCandidateChannels).toHaveBeenCalledOnce();
    expect(result.state.sessions.twitch.rewardId).toBe("next");
    expect(result.state.sessions.twitch.channel?.username).toBe("replacement");
    expect(result.state.sessions.twitch.reasonCode).toBe("watch_requirement_completed");
  });

  it("switches on category mismatch", async () => {
    const old = channel("old");
    const next = channel("new");
    const twitch = adapter("twitch", [campaign("drops")], [next]);
    vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
      live: true,
      categoryMatches: candidate.username !== "old",
      candidate,
    }));

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "watching", channel: old, offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("new");
  });

  it("switches to a higher-priority watchlist channel after the watchlist is reordered", async () => {
    const toonyx = channel("toonyx", { url: "https://www.twitch.tv/toonyx" });
    const twitch = adapter("twitch", [], []);
    // No campaigns -> fallback mode. Both fallbacks are live; "xqc" is now first.
    vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: toonyx,
            offlineChecks: 0,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["xqc", "toonyx"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("xqc");
  });

  it("keeps the current channel when the same campaign has another valid candidate", async () => {
    const old = channel("old");
    const next = channel("new");
    const twitch = adapter("twitch", [campaign("drops")], [next]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("old");
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "old" }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
  });

  it("switches away from the current campaign channel when it becomes excluded", async () => {
    const old = channel("old");
    const next = channel("new");
    const twitch = adapter("twitch", [campaign("drops")], [next]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: {
            ...DEFAULT_SETTINGS.platform.twitch,
            enabled: true,
            watchlistChannels: [],
            excludedChannels: ["old"],
          },
          kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("new");
    expect(result.state.sessions.twitch.message).toBe("Current channel is blocked");
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "new" }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
  });

  it("leaves a Watchlist channel that is blocked while it is watched", async () => {
    const twitch = adapter("twitch", [], []);
    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("old"),
            offlineChecks: 0,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { watchlistChannels: ["old", "next"], excludedChannels: ["old"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel?.username).toBe("next");
    expect(result.state.sessions.twitch.message).toBe("Current channel is blocked");
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "next" }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
  });

  it("keeps playback telemetry for healthy watch tabs", async () => {
    const old = channel("old");
    const twitch = adapter("twitch", [campaign("drops")], [channel("new")]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 2,
            tabId: 7,
            playback: {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              mutedVideoCount: 0,
              unmutedVideoCount: 1,
              playingVideoCount: 1,
              blockedPlaybackCount: 0,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.playbackChecks).toBe(0);
    expect(result.state.sessions.twitch.playback?.playingVideoCount).toBe(1);
  });

  // A clock rollback can leave `playback.checkedAt` in the future. Reading
  // that as "just checked" would let telemetry from before the rollback keep
  // counting as healthy indefinitely, so a future stamp counts as stale and
  // still accumulates toward the offline-retry limit.
  it("treats playback telemetry stamped in the future as stale", async () => {
    const old = channel("old");
    const twitch = adapter("twitch", [campaign("drops")], [old]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });
    vi.mocked(twitch.prepareWatchTab).mockResolvedValue({ tabId: 7, managedByExtension: true });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            tabId: 7,
            watchMode: "tab",
            watchTabOpenedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            playback: {
              platform: "twitch",
              checkedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
              videoCount: 1,
              mutedVideoCount: 0,
              unmutedVideoCount: 1,
              playingVideoCount: 1,
              blockedPlaybackCount: 0,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(result.state.sessions.twitch.tabId).toBe(7);
    expect(result.state.sessions.twitch.playbackChecks).toBe(1);
  });

  // An unparseable `checkedAt` must land on the same "stale" branch as a
  // future one — previously it fell through to the telemetry check instead
  // (NaN comparisons are always false), which happened to read as healthy.
  it("treats unparseable playback telemetry timestamps as stale", async () => {
    const old = channel("old");
    const twitch = adapter("twitch", [campaign("drops")], [old]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });
    vi.mocked(twitch.prepareWatchTab).mockResolvedValue({ tabId: 7, managedByExtension: true });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 0,
            tabId: 7,
            watchMode: "tab",
            watchTabOpenedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            playback: {
              platform: "twitch",
              checkedAt: "not-a-date",
              videoCount: 1,
              mutedVideoCount: 0,
              unmutedVideoCount: 1,
              playingVideoCount: 1,
              blockedPlaybackCount: 0,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(result.state.sessions.twitch.tabId).toBe(7);
    expect(result.state.sessions.twitch.playbackChecks).toBe(1);
  });

  it("treats a muted but playing watch tab as healthy", async () => {
    const old = channel("old");
    const twitch = adapter("twitch", [campaign("drops")], [channel("new")]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 2,
            tabId: 7,
            playback: {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              mutedVideoCount: 1,
              unmutedVideoCount: 0,
              playingVideoCount: 1,
              blockedPlaybackCount: 1,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.playbackChecks).toBe(0);
    expect(result.state.sessions.twitch.playback?.playingVideoCount).toBe(1);
  });

  it("refreshes viewer metadata while keeping the current watch tab", async () => {
    const old = channel("old", { viewerCount: 10, title: "Old title" });
    const twitch = adapter("twitch", [campaign("drops")], [channel("new")]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: {
        ...old,
        categoryName: "Updated game",
        viewerCount: 1234,
        title: "Updated title",
      },
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            tabId: 7,
            playback: {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              mutedVideoCount: 0,
              unmutedVideoCount: 1,
              playingVideoCount: 1,
              blockedPlaybackCount: 0,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.channel).toMatchObject({
      username: "old",
      categoryName: "Updated game",
      viewerCount: 1234,
      title: "Updated title",
    });
  });

  // #400: trusting Twitch's discovery sources removed the only check that ever
  // rejected a live, category-matching channel, so a healthy stream that never
  // pays out would otherwise be watched forever.
  describe("stalled progress rotation", () => {
    const watching = (patch: Partial<SchedulerState["sessions"]["twitch"]> = {}) => ({
      platform: "twitch" as const,
      status: "watching" as const,
      channel: channel("old"),
      campaignId: "drops",
      rewardId: "reward-in_progress",
      offlineChecks: 0,
      tabId: 7,
      ...patch,
    });

    const tick = async (
      session: Partial<SchedulerState["sessions"]["twitch"]>,
      campaigns: DropCampaign[],
    ) => {
      const twitch = adapter("twitch", campaigns, [channel("old"), channel("fresh")]);
      vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
        live: true,
        categoryMatches: true,
        candidate,
      }));
      return runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: watching(session),
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          offlineRetryLimit: 3,
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );
    };

    // #759: a check the platform's stream-down push agrees with ends the watch
    // at once; a plain offline check still waits for the retry limit.
    it.each([
      { confirmed: true, offlineChecks: 1, leaves: true },
      { confirmed: false, offlineChecks: 1, leaves: false },
    ])(
      "leaves an offline channel on its first check only when confirmed ($confirmed)",
      async ({ confirmed, offlineChecks, leaves }) => {
        const twitch = adapter("twitch", [campaign("drops")], [channel("old"), channel("fresh")]);
        vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) =>
          candidate.username === "old"
            ? {
                live: false,
                categoryMatches: true,
                candidate,
                reason: "Twitch channel is offline",
                ...(confirmed ? { offlineConfirmed: true } : {}),
              }
            : { live: true, categoryMatches: true, candidate },
        );
        const result = await runSchedulerTick(
          {
            authHealth: HEALTHY_AUTH,
            sessions: {
              twitch: watching({}),
              kick: { platform: "kick", status: "idle", offlineChecks: 0 },
            },
            campaigns: { twitch: [], kick: [] },
          },
          settings({
            offlineRetryLimit: 3,
            platform: {
              twitch: { enabled: true, watchlistChannels: [] },
              kick: { enabled: false, watchlistChannels: [] },
            },
          }),
          { twitch, kick: adapter("kick", [], []) },
        );
        if (leaves) {
          expect(result.state.sessions.twitch.reasonCode).toBe("channel_offline");
          expect(result.state.sessions.twitch.channel?.username).toBe("fresh");
        } else {
          expect(result.state.sessions.twitch.channel?.username).toBe("old");
          expect(result.state.sessions.twitch.offlineChecks).toBe(offlineChecks);
        }
      },
    );

    it("rotates away once a healthy channel stalls for the retry limit", async () => {
      const result = await tick({ noProgressChecks: 2, lastWatchedMinutes: 20 }, [
        campaign("drops"),
      ]);

      expect(result.state.sessions.twitch.reasonCode).toBe("no_progress");
      // Stopping the old session is not rotation: the tick has to land on a
      // different channel, or the stalled one is simply reselected and its
      // counter reset, looping forever.
      expect(result.state.sessions.twitch.channel?.username).toBe("fresh");
    });

    it("rotates away from a marked subscription plus watch reward that stops accruing", async () => {
      const combined: DropReward = {
        id: "combined",
        name: "Watch and Subscribe",
        requiredMinutes: 60,
        requiredSubs: 1,
        requirement: "subscription",
        isWatchBased: false,
        watchedMinutes: 20,
        status: "in_progress",
      };
      const twitch = adapter(
        "twitch",
        [campaign("drops", { rewards: [combined] })],
        [channel("old"), channel("fresh")],
      );

      const result = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: watching({ rewardId: "combined", noProgressChecks: 2, lastWatchedMinutes: 20 }),
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          offlineRetryLimit: 3,
          platform: {
            twitch: {
              enabled: true,
              watchlistChannels: [],
              subscribedRewardMarks: ["drops:combined"],
            },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(result.state.campaigns.twitch[0].rewards[0].subscriptionMarked).toBe(true);
      expect(result.state.sessions.twitch.reasonCode).toBe("no_progress");
    });

    // Skipping is a demotion, not an exclusion. If every other candidate fails
    // validation the stalled channel has to be reachable, or rotating costs the
    // campaign the whole tick.
    it("falls back to the stalled channel when the alternative is invalid", async () => {
      const twitch = adapter("twitch", [campaign("drops")], [channel("old"), channel("broken")]);
      vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
        live: candidate.username !== "broken",
        categoryMatches: true,
        candidate,
      }));
      // No selectCandidateChannel, so firstValidCandidate validates one by one.
      twitch.selectCandidateChannel = undefined;

      const result = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: watching({ noProgressChecks: 2, lastWatchedMinutes: 20 }),
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          offlineRetryLimit: 3,
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(result.state.sessions.twitch.channel?.username).toBe("old");
    });

    // Rotating to nothing would be worse than a slow channel, so the skip is
    // advisory: the stalled channel stays when it is the only one that can run
    // the campaign.
    it("keeps the stalled channel when it is the only candidate", async () => {
      const twitch = adapter("twitch", [campaign("drops")], [channel("old")]);
      vi.mocked(twitch.checkChannel).mockImplementation(async (candidate) => ({
        live: true,
        categoryMatches: true,
        candidate,
      }));

      const result = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: watching({ noProgressChecks: 2, lastWatchedMinutes: 20 }),
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          offlineRetryLimit: 3,
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(result.state.sessions.twitch.channel?.username).toBe("old");
    });

    it("keeps a stalling channel until the limit is reached", async () => {
      const result = await tick({ noProgressChecks: 1, lastWatchedMinutes: 20 }, [
        campaign("drops"),
      ]);

      expect(result.state.sessions.twitch.reasonCode).not.toBe("no_progress");
      expect(result.state.sessions.twitch.noProgressChecks).toBe(2);
    });

    it("resets the counter when the channel accrues a minute", async () => {
      const result = await tick({ noProgressChecks: 2, lastWatchedMinutes: 19 }, [
        campaign("drops"),
      ]);

      expect(result.state.sessions.twitch.reasonCode).not.toBe("no_progress");
      expect(result.state.sessions.twitch.noProgressChecks).toBe(0);
      expect(result.state.sessions.twitch.lastWatchedMinutes).toBe(20);
    });

    // Without a prior reading there is nothing to compare, so the first check on
    // a new channel seeds the baseline instead of counting as a stall.
    it("seeds the baseline without counting a stall", async () => {
      const result = await tick({}, [campaign("drops")]);

      expect(result.state.sessions.twitch.noProgressChecks).toBe(0);
      expect(result.state.sessions.twitch.lastWatchedMinutes).toBe(20);
    });

    // A reward whose progress the platform cannot report must never rotate:
    // "no evidence" is not "no progress".
    it("never rotates a reward whose progress is unreadable", async () => {
      const subscriptionCampaign = campaign("drops", {
        rewards: [
          {
            id: "reward-in_progress",
            name: "Reward",
            requiredMinutes: 60,
            watchedMinutes: 20,
            status: "in_progress",
            isWatchBased: false,
          },
        ],
      });

      const result = await tick({ noProgressChecks: 2, lastWatchedMinutes: 20 }, [
        subscriptionCampaign,
      ]);

      expect(result.state.sessions.twitch.reasonCode).not.toBe("no_progress");
    });
  });

  it("reloads the watch tab after repeated playback failures", async () => {
    const old = channel("old");
    const twitch = adapter("twitch", [campaign("drops")], [old]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: old,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            playbackChecks: 2,
            tabId: 7,
            playback: {
              platform: "twitch",
              checkedAt: new Date().toISOString(),
              videoCount: 1,
              mutedVideoCount: 0,
              unmutedVideoCount: 1,
              playingVideoCount: 0,
              blockedPlaybackCount: 1,
              documentHidden: true,
            },
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        offlineRetryLimit: 3,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.message).toBe("Watch tab playback did not become active");
    expect(result.state.sessions.twitch.reasonCode).toBe("watch_unhealthy");
    expect(result.state.sessions.twitch.playback).toBeUndefined();
    // The replacement tab starts with a clean counter and a fresh grace window.
    expect(result.state.sessions.twitch.playbackChecks).toBe(0);
    expect(result.state.sessions.twitch.watchTabOpenedAt).toBeDefined();
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "old" }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
    expect(
      result.events.some(
        (event) =>
          event.category === "diagnostic"
          && event.message === "Watch tab playback did not become active",
      ),
    ).toBe(true);
  });

  it("does not condemn a freshly opened watch tab whose player has not attached yet (#250)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const old = channel("old");
      const twitch = adapter("twitch", [campaign("drops")], [old]);
      vi.mocked(twitch.checkChannel).mockResolvedValue({
        live: true,
        categoryMatches: true,
        candidate: old,
      });
      vi.mocked(twitch.prepareWatchTab).mockResolvedValue({ tabId: 7, managedByExtension: true });
      // The user log: tab opens, reports "0/0 videos playing", and only reports
      // playback a couple of seconds later.
      const coldTab: SchedulerState["sessions"]["twitch"] = {
        platform: "twitch",
        status: "watching",
        channel: old,
        campaignId: "drops",
        rewardId: "reward-in_progress",
        offlineChecks: 0,
        playbackChecks: 0,
        tabId: 7,
        watchMode: "tab",
        watchTabOpenedAt: new Date().toISOString(),
        playback: {
          platform: "twitch",
          checkedAt: new Date().toISOString(),
          videoCount: 0,
          mutedVideoCount: 0,
          unmutedVideoCount: 0,
          playingVideoCount: 0,
          blockedPlaybackCount: 0,
          documentHidden: true,
        },
      };
      const engineSettings = settings({
        offlineRetryLimit: 3,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      });

      let session = coldTab;
      // Several off-cycle ticks inside the grace window must not accumulate.
      for (let tick = 0; tick < 4; tick += 1) {
        vi.setSystemTime(new Date(Date.parse("2026-07-19T12:00:00.000Z") + (tick + 1) * 2_000));
        const result = await runSchedulerTick(
          {
            authHealth: HEALTHY_AUTH,
            sessions: {
              twitch: session,
              kick: { platform: "kick", status: "idle", offlineChecks: 0 },
            },
            campaigns: { twitch: [], kick: [] },
          },
          engineSettings,
          { twitch, kick: adapter("kick", [], []) },
        );
        session = { ...result.state.sessions.twitch, playback: session.playback };
        expect(session.reasonCode).not.toBe("watch_unhealthy");
        expect(session.playbackChecks).toBe(0);
        expect(session.tabId).toBe(7);
      }

      // Telemetry finally reports playback; the tab is kept.
      session = {
        ...session,
        playback: {
          platform: "twitch",
          checkedAt: new Date().toISOString(),
          videoCount: 1,
          mutedVideoCount: 1,
          unmutedVideoCount: 0,
          playingVideoCount: 1,
          blockedPlaybackCount: 0,
          documentHidden: true,
        },
      };
      const settled = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: session,
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        engineSettings,
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(settled.state.sessions.twitch.reasonCode).toBe("keeping_current_watch");
      expect(settled.state.sessions.twitch.playbackChecks).toBe(0);
      expect(settled.state.sessions.twitch.tabId).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still replaces a watch tab that never plays once the grace period has elapsed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const old = channel("old");
      const twitch = adapter("twitch", [campaign("drops")], [old]);
      vi.mocked(twitch.checkChannel).mockResolvedValue({
        live: true,
        categoryMatches: true,
        candidate: old,
      });
      const deadPlayback = {
        platform: "twitch" as const,
        checkedAt: new Date().toISOString(),
        videoCount: 1,
        mutedVideoCount: 1,
        unmutedVideoCount: 0,
        playingVideoCount: 0,
        blockedPlaybackCount: 1,
        documentHidden: true,
      };
      const result = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: {
              platform: "twitch",
              status: "watching",
              channel: old,
              campaignId: "drops",
              rewardId: "reward-in_progress",
              offlineChecks: 0,
              playbackChecks: 2,
              tabId: 7,
              watchMode: "tab",
              // Opened well before the grace window closed.
              watchTabOpenedAt: "2026-07-19T11:50:00.000Z",
              playback: deadPlayback,
            },
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          offlineRetryLimit: 3,
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(result.state.sessions.twitch.reasonCode).toBe("watch_unhealthy");
      expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
        expect.objectContaining({ username: "old" }),
        expect.objectContaining({ tabId: 7 }),
        { signal: undefined },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps the watch tab open time on a new tab and keeps it while the tab survives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-07-19T12:00:00.000Z");
    try {
      const old = channel("old");
      const twitch = adapter("twitch", [campaign("drops")], [old]);
      vi.mocked(twitch.checkChannel).mockResolvedValue({
        live: true,
        categoryMatches: true,
        candidate: old,
      });
      vi.mocked(twitch.prepareWatchTab).mockResolvedValue({ tabId: 7, managedByExtension: true });

      const opened = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(opened.state.sessions.twitch.watchTabOpenedAt).toBe("2026-07-19T12:00:00.000Z");

      vi.setSystemTime("2026-07-19T12:05:00.000Z");
      const kept = await runSchedulerTick(
        {
          authHealth: HEALTHY_AUTH,
          sessions: {
            twitch: {
              ...opened.state.sessions.twitch,
              playback: {
                platform: "twitch",
                checkedAt: new Date().toISOString(),
                videoCount: 1,
                mutedVideoCount: 1,
                unmutedVideoCount: 0,
                playingVideoCount: 1,
                blockedPlaybackCount: 0,
                documentHidden: true,
              },
            },
            kick: { platform: "kick", status: "idle", offlineChecks: 0 },
          },
          campaigns: { twitch: [], kick: [] },
        },
        settings({
          platform: {
            twitch: { enabled: true, watchlistChannels: [] },
            kick: { enabled: false, watchlistChannels: [] },
          },
        }),
        { twitch, kick: adapter("kick", [], []) },
      );

      expect(kept.state.sessions.twitch.watchTabOpenedAt).toBe("2026-07-19T12:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches from a campaign watch tab to fallback when the campaign becomes ineligible", async () => {
    const old = channel("old");
    const fallback = channel("fallback", {
      platform: "twitch",
      url: "https://www.twitch.tv/fallback",
    });
    const twitch = adapter("twitch", [campaign("done", { status: "completed" })], []);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: fallback,
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: old,
            campaignId: "done",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            tabId: 7,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.campaignId).toBeUndefined();
    expect(result.state.sessions.twitch.channel?.username).toBe("fallback");
    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "fallback" }),
      expect.objectContaining({ tabId: 7 }),
      { signal: undefined },
    );
  });

  it("claims ready rewards before watching", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);

    await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.claimReward).toHaveBeenCalledWith(ready, ready.rewards[0], { signal: undefined });
  });

  it("claims an obtained non-watch reward without selecting it for farming", async () => {
    const actionReward = {
      ...reward("claimable"),
      requiredMinutes: 0,
      watchedMinutes: 0,
      isWatchBased: false,
      requirement: "subscription" as const,
      requiredSubs: 1,
      claimId: "subscription-instance",
    };
    const ready = campaign("subscription-drops", {
      eligibility: "waiting_for_subscription",
      rewards: [actionReward],
    });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.claimReward).toHaveBeenCalledWith(ready, actionReward, { signal: undefined });
    expect(twitch.listCandidateChannels).not.toHaveBeenCalled();
    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("idle");
  });

  it("keeps a locked subscription-only campaign idle", async () => {
    const subscriptionReward = {
      ...reward("locked"),
      requiredMinutes: 0,
      watchedMinutes: 0,
      isWatchBased: false,
      requirement: "subscription" as const,
      requiredSubs: 1,
    };
    const waiting = campaign("subscription-drops", {
      eligibility: "waiting_for_subscription",
      rewards: [subscriptionReward],
    });
    const twitch = adapter("twitch", [waiting], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.listCandidateChannels).not.toHaveBeenCalled();
    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("idle");
    expect(result.state.sessions.twitch.reasonCode).toBe("campaign_ineligible");
    expect(result.state.sessions.twitch.message).toContain("Waiting for a qualifying subscription");
  });

  it("does not start a live Watchlist fallback for subscription-only campaigns", async () => {
    const waiting = campaign("subscription-drops", {
      eligibility: "waiting_for_subscription",
      rewards: [
        {
          ...reward("locked"),
          requiredMinutes: 0,
          watchedMinutes: 0,
          requirement: "subscription",
          requiredSubs: 1,
          isWatchBased: false,
        },
      ],
    });
    const twitch = adapter("twitch", [waiting], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.checkChannel).not.toHaveBeenCalled();
    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch).toMatchObject({
      status: "idle",
      reasonCode: "campaign_ineligible",
    });
  });

  // A subscription the user marked is done, so a campaign whose only reward is
  // marked no longer holds the Watchlist back.
  it("starts the Watchlist fallback once every subscription reward is marked", async () => {
    const marked = campaign("subscription-drops", {
      eligibility: "waiting_for_subscription",
      rewards: [
        {
          ...reward("locked"),
          id: "sub",
          requiredMinutes: 0,
          watchedMinutes: 0,
          requirement: "subscription",
          requiredSubs: 1,
          isWatchBased: false,
        },
      ],
    });
    const twitch = adapter("twitch", [marked], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: {
            enabled: true,
            watchlistChannels: ["fallback"],
            subscribedRewardMarks: ["subscription-drops:sub"],
          },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.sessions.twitch.reasonCode).not.toBe("campaign_ineligible");
    expect(twitch.checkChannel).toHaveBeenCalled();
  });

  it.each(["claimed", "claimable"] as const)(
    "does not start Watchlist when a historical watch reward is %s and only a subscription reward remains",
    async (watchStatus) => {
      const waiting = campaign("mixed-drops", {
        eligibility: "waiting_for_subscription",
        rewards: [
          { ...reward(watchStatus), requirement: "watch" },
          {
            ...reward("locked"),
            id: "subscription-reward",
            requiredMinutes: 0,
            watchedMinutes: 0,
            requirement: "subscription",
            requiredSubs: 1,
            isWatchBased: false,
          },
        ],
      });
      const checkChannel = vi.fn(async (candidate: ChannelCandidate) => ({
        live: true,
        categoryMatches: true,
        candidate,
      }));

      const decision = await chooseCampaignDecision(
        "twitch",
        [waiting],
        settings({ platform: { twitch: { watchlistChannels: ["fallback"] } } }),
        {
          listCandidateChannels: vi.fn(async () => []),
          checkChannel,
        },
      );

      expect(checkChannel).not.toHaveBeenCalled();
      expect(decision).toMatchObject({
        action: "idle",
        reasonCode: "campaign_ineligible",
      });
    },
  );

  it("stops an existing Watchlist fallback when only subscription campaigns remain", async () => {
    const waiting = campaign("subscription-drops", {
      eligibility: "waiting_for_subscription",
      rewards: [
        {
          ...reward("locked"),
          requiredMinutes: 0,
          watchedMinutes: 0,
          requirement: "subscription",
          requiredSubs: 1,
          isWatchBased: false,
        },
      ],
    });
    const twitch = adapter("twitch", [waiting], []);
    const fallback = channel("fallback");

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: fallback,
            offlineChecks: 0,
            tabId: 7,
            tabManagedByExtension: true,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.stopWatchTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: 7 }), {
      signal: undefined,
    });
    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch).toMatchObject({
      status: "idle",
      reasonCode: "campaign_ineligible",
    });
    expect(result.state.sessions.twitch.channel).toBeUndefined();
  });

  it("unlocks and selects a chained watch reward after claiming its subscription prerequisite", async () => {
    const subscriptionReward: DropReward = {
      ...reward("claimable"),
      id: "subscription-reward",
      requiredMinutes: 0,
      watchedMinutes: 0,
      isWatchBased: false,
      requirement: "subscription",
      requiredSubs: 1,
      claimId: "subscription-instance",
    };
    const watchReward: DropReward = {
      ...reward("locked"),
      id: "watch-reward",
      requirement: "watch",
      preconditionRewardIds: [subscriptionReward.id],
      preconditionsMet: false,
    };
    const chained = campaign("chained-drops", {
      eligibility: "eligible",
      rewards: [subscriptionReward, watchReward],
    });
    const twitch = adapter("twitch", [chained], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.campaigns.twitch[0].rewards).toEqual([
      expect.objectContaining({ id: subscriptionReward.id, status: "claimed" }),
      expect.objectContaining({ id: watchReward.id, preconditionsMet: true }),
    ]);
    expect(result.state.sessions.twitch).toMatchObject({
      status: "watching",
      campaignId: chained.id,
      rewardId: watchReward.id,
    });
    expect(twitch.prepareWatchTab).toHaveBeenCalled();
  });

  it("defers claiming a ready reward until the adapter reports it is claim-ready", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = {
      ...adapter("twitch", [ready], [channel("allowed")]),
      isClaimReady: vi.fn(() => false),
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.isClaimReady).toHaveBeenCalledWith(
      expect.objectContaining({ id: ready.rewards[0]!.id }),
      expect.objectContaining({ id: ready.id }),
    );
    expect(twitch.claimReward).not.toHaveBeenCalled();
    expect(result.state.campaigns.twitch[0].rewards[0].status).toBe("claimable");
    const claimEvents = result.events.filter(
      (event) => event.category === "diagnostic" && event.message.includes("waiting for"),
    );
    expect(claimEvents).toHaveLength(1);
    expect(claimEvents[0].level).toBe("info");
    // No "Could not claim" warning or claim error is emitted while deferring.
    expect(
      result.events.some(
        (event) =>
          event.category === "diagnostic" && /claim/i.test(event.message) && event.level !== "info",
      ),
    ).toBe(false);
  });

  it("stays quiet on every tick for a claim the platform refused with link guidance", async () => {
    const ready = campaign("linked-drops", { platform: "kick", rewards: [reward("claimable")] });
    // Refreshed campaigns arrive as fresh objects without guidance; the
    // adapter stamps it on each refusal, as Kick does for a suppressed claim.
    const kick = adapter("kick", [], [channel("allowed", { platform: "kick" })]);
    kick.refreshCampaigns = vi.fn(async () => [structuredClone(ready)]);
    kick.claimReward = vi.fn(async (_campaign: DropCampaign, claimReward: DropReward) => {
      claimReward.claimGuidance = { kind: "link_required", url: "https://accounts.example/link" };
      return false;
    });
    const enabledSettings = settings({
      platform: {
        twitch: { enabled: false, watchlistChannels: [] },
        kick: { enabled: true, watchlistChannels: [] },
      },
    });
    let state: SchedulerState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };
    const events: EngineEvent[] = [];

    for (let tick = 0; tick < 5; tick += 1) {
      const result = await runSchedulerTick(state, enabledSettings, {
        twitch: adapter("twitch", [], []),
        kick,
      });
      state = result.state;
      events.push(...result.events);
    }

    expect(kick.claimReward).toHaveBeenCalled();
    expect(
      events.filter(
        (event) => event.category === "diagnostic" && event.message.startsWith("Could not claim"),
      ),
    ).toEqual([]);
  });

  it("still warns when a claim is refused without guidance", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);
    twitch.claimReward = vi.fn(async () => false);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(
      result.events.filter(
        (event) => event.category === "diagnostic" && event.message.startsWith("Could not claim"),
      ),
    ).toHaveLength(1);
  });

  it("reports an unreleased claim only when it first enters the waiting state", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = {
      ...adapter("twitch", [ready], [channel("allowed")]),
      isClaimReady: vi.fn(() => false),
    };
    const waitingClaimRewardIds = { twitch: new Set<string>(), kick: new Set<string>() };
    const options = { waitingClaimRewardIds };
    const initialState: SchedulerState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };
    const enabledSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });

    const first = await runSchedulerTick(
      initialState,
      enabledSettings,
      { twitch, kick: adapter("kick", [], []) },
      options,
    );
    const second = await runSchedulerTick(
      first.state,
      enabledSettings,
      { twitch, kick: adapter("kick", [], []) },
      options,
    );

    expect(
      first.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("waiting for"),
      ),
    ).toHaveLength(1);
    expect(
      second.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("waiting for"),
      ),
    ).toHaveLength(0);
    expect(second.state.campaigns.twitch[0].rewards[0].status).toBe("claimable");
    expect(twitch.claimReward).not.toHaveBeenCalled();
  });

  it("reports a reward again when it re-enters the unreleased-claim state", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const isClaimReady = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const twitch = { ...adapter("twitch", [ready], [channel("allowed")]), isClaimReady };
    const waitingClaimRewardIds = { twitch: new Set<string>(), kick: new Set<string>() };
    const options = { waitingClaimRewardIds };
    const initialState: SchedulerState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };
    const enabledSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const adapters = { twitch, kick: adapter("kick", [], []) };

    const first = await runSchedulerTick(initialState, enabledSettings, adapters, options);
    expect(waitingClaimRewardIds.twitch).toContain("reward-claimable");
    const released = await runSchedulerTick(first.state, enabledSettings, adapters, options);
    expect(waitingClaimRewardIds.twitch).not.toContain("reward-claimable");
    const reentered = await runSchedulerTick(released.state, enabledSettings, adapters, options);

    expect(
      first.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("waiting for"),
      ),
    ).toHaveLength(1);
    expect(
      reentered.events.filter(
        (event) => event.category === "diagnostic" && event.message.includes("waiting for"),
      ),
    ).toHaveLength(1);
  });

  it("claims a ready reward once the adapter reports it is claim-ready", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = {
      ...adapter("twitch", [ready], [channel("allowed")]),
      isClaimReady: vi.fn(() => true),
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.claimReward).toHaveBeenCalledWith(ready, ready.rewards[0], { signal: undefined });
    expect(result.state.campaigns.twitch[0].rewards[0].status).toBe("claimed");
  });

  it("does not reclaim the same reward while fresh inventory remains stale", async () => {
    const ready = campaign("drops", {
      rewards: [{ ...reward("claimable"), claimId: "user#drops#reward-claimable" }],
    });
    const twitch = {
      ...adapter("twitch", [ready], [channel("allowed")]),
      isClaimReady: vi.fn(() => true),
    };
    const enabledSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });
    const adapters = { twitch, kick: adapter("kick", [], []) };
    const initialState: SchedulerState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };

    const first = await runSchedulerTick(initialState, enabledSettings, adapters);
    const second = await runSchedulerTick(first.state, enabledSettings, adapters);

    expect(twitch.claimReward).toHaveBeenCalledTimes(1);
    expect(second.state.campaigns.twitch[0].rewards[0].status).toBe("claimed");
    expect(
      second.events.some(
        (event) => event.category === "activity" && event.code === "reward_claimed",
      ),
    ).toBe(false);
  });

  it("does not claim rewards after their claim window has expired", async () => {
    const ready = campaign("drops", {
      rewards: [{ ...reward("claimable"), claimUntil: "2020-01-01T00:00:00.000Z" }],
    });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);

    await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.claimReward).not.toHaveBeenCalled();
  });

  it("does not open a watch tab for claimable-only campaigns when auto-claim is disabled", async () => {
    const ready = campaign("drops", { rewards: [reward("claimable")] });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        autoClaim: false,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("idle");
  });

  it("opens no watch tab when automation is enabled without eligible campaigns or live fallback", async () => {
    const twitch = adapter("twitch", [], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("idle");
    expect(result.state.sessions.twitch.tabId).toBeUndefined();
    expect(result.state.managedWatchTabs?.twitch).toBeUndefined();
  });

  it("opens exactly one managed watch tab when only one platform has an eligible target", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("allowed")]);
    const kick = adapter("kick", [], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: true, watchlistChannels: [] },
        },
      }),
      { twitch, kick },
    );

    expect(twitch.prepareWatchTab).toHaveBeenCalledTimes(1);
    expect(kick.prepareWatchTab).not.toHaveBeenCalled();
    expect(Object.keys(result.state.managedWatchTabs ?? {})).toEqual(["twitch"]);
  });

  it("opens one managed watch tab per platform when both platforms have eligible targets", async () => {
    const twitch = adapter("twitch", [campaign("twitch-drops")], [channel("twitch-allowed")]);
    const kickCandidate = {
      ...channel("kick-allowed"),
      platform: "kick" as const,
      url: "https://kick.com/kick-allowed",
    };
    const kick = adapter("kick", [campaign("kick-drops", { platform: "kick" })], [kickCandidate]);
    vi.mocked(kick.prepareWatchTab).mockResolvedValue({ tabId: 84, managedByExtension: true });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: true, watchlistChannels: [] },
        },
      }),
      { twitch, kick },
    );

    expect(twitch.prepareWatchTab).toHaveBeenCalledTimes(1);
    expect(kick.prepareWatchTab).toHaveBeenCalledTimes(1);
    expect(result.state.managedWatchTabs).toMatchObject({
      twitch: { platform: "twitch", tabId: 42 },
      kick: { platform: "kick", tabId: 84 },
    });
  });

  it("retains a required Kick page context across ordinary watch preparation", async () => {
    const kickCandidate = {
      ...channel("kick-allowed"),
      platform: "kick" as const,
      url: "https://kick.com/kick-allowed",
    };
    const kick = adapter("kick", [campaign("kick-drops", { platform: "kick" })], [kickCandidate]);
    const tabRegistry = createTabRegistry();
    const stopPageContextTabs = vi.fn<StopPageContextTabs>((contexts, options) =>
      forgetManagedPageContextTabs(tabRegistry, contexts, options),
    );
    const managedContext = {
      platform: "kick" as const,
      tabId: 91,
      originUrl: "https://kick.com",
      origin: "https://kick.com",
      ownedByExtension: true as const,
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
        managedPageContextTabs: { kick: managedContext },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
      { platforms: ["kick"], stopPageContextTabs, tabRegistry },
    );

    expect(kick.prepareWatchTab).toHaveBeenCalledOnce();
    expect(stopPageContextTabs).not.toHaveBeenCalled();
    expect(result.state.managedPageContextTabs?.kick).toEqual(managedContext);
  });

  it("only evaluates requested platforms during a targeted tick", async () => {
    const twitch = adapter("twitch", [campaign("twitch-drops")], [channel("twitch-allowed")]);
    const kickCandidate = {
      ...channel("kick-allowed"),
      platform: "kick" as const,
      url: "https://kick.com/kick-allowed",
    };
    const kick = adapter("kick", [campaign("kick-drops", { platform: "kick" })], [kickCandidate]);
    vi.mocked(kick.prepareWatchTab).mockResolvedValue({ tabId: 84, managedByExtension: true });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("current"),
            offlineChecks: 0,
            tabId: 42,
            tabManagedByExtension: true,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [campaign("existing")], kick: [] },
        managedWatchTabs: {
          twitch: {
            platform: "twitch",
            tabId: 42,
            channelUrl: "https://www.twitch.tv/current",
            ownedByExtension: true,
          },
        },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: true, watchlistChannels: [] },
        },
      }),
      { twitch, kick },
      { platforms: ["kick"] },
    );

    expect(twitch.refreshCampaigns).not.toHaveBeenCalled();
    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(result.state.campaigns.twitch).toEqual([campaign("existing")]);
    expect(kick.prepareWatchTab).toHaveBeenCalledTimes(1);
    expect(result.state.sessions.kick.status).toBe("watching");
  });

  it("passes the existing managed tab into repeated ticks instead of creating an untracked tab", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("allowed")]);
    const initialState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch" as const, status: "idle" as const, offlineChecks: 0 },
        kick: { platform: "kick" as const, status: "idle" as const, offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };
    const tickSettings = settings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [] },
        kick: { enabled: false, watchlistChannels: [] },
      },
    });

    const first = await runSchedulerTick(initialState, tickSettings, {
      twitch,
      kick: adapter("kick", [], []),
    });
    await runSchedulerTick(first.state, tickSettings, { twitch, kick: adapter("kick", [], []) });

    expect(twitch.prepareWatchTab).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ username: "allowed" }),
      expect.objectContaining({ tabId: 42 }),
      expect.objectContaining({
        managedTab: expect.objectContaining({ platform: "twitch", tabId: 42 }),
        signal: undefined,
      }),
    );
  });

  it("stops the previous watch tab when automation is disabled", async () => {
    const twitch = adapter("twitch", [], []);
    const tabRegistry = createTabRegistry();
    const stopPageContextTabs = vi.fn<StopPageContextTabs>((contexts, options) =>
      forgetManagedPageContextTabs(tabRegistry, contexts, options),
    );

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("old"),
            offlineChecks: 0,
            tabId: 7,
            tabManagedByExtension: true,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        managedPageContextTabs: {
          twitch: {
            platform: "twitch",
            tabId: 9,
            originUrl: "https://www.twitch.tv/drops/inventory",
            origin: "https://www.twitch.tv",
            ownedByExtension: true,
          },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: false } } }),
      { twitch, kick: adapter("kick", [], []) },
      { stopPageContextTabs, tabRegistry },
    );

    expect(twitch.stopWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 7, tabManagedByExtension: true }),
      { signal: undefined },
    );
    expect(result.state.sessions.twitch.tabId).toBeUndefined();
    expect(result.state.sessions.twitch.channel).toBeUndefined();
    expect(result.state.managedPageContextTabs?.twitch).toBeUndefined();
    expect(stopPageContextTabs).toHaveBeenCalledWith(
      expect.objectContaining({ twitch: expect.objectContaining({ tabId: 9 }) }),
      expect.objectContaining({
        platforms: ["twitch"],
        reason: "automation_disabled",
        emit: expect.any(Function),
      }),
    );
  });

  it("stops the previous watch tab when no eligible campaigns or fallback remain", async () => {
    const twitch = adapter("twitch", [], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("old"),
            offlineChecks: 0,
            tabId: 7,
            tabManagedByExtension: true,
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.stopWatchTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: 7 }), {
      signal: undefined,
    });
    expect(result.state.sessions.twitch.status).toBe("idle");
    expect(result.state.sessions.twitch.tabId).toBeUndefined();
  });

  it("marks claimed rewards and emits scheduler events", async () => {
    const ready = campaign("drops", {
      url: "https://example.test/campaign",
      rewards: [{ ...reward("claimable"), imageUrl: "https://cdn.example.test/reward.png" }],
    });
    const twitch = adapter("twitch", [ready], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(result.state.campaigns.twitch[0].rewards[0].status).toBe("claimed");
    expect(result.events).toContainEqual(
      expect.objectContaining({
        category: "activity",
        code: "reward_claimed",
        data: expect.objectContaining({
          method: "automatic",
          rewardImageUrl: "https://cdn.example.test/reward.png",
          campaignUrl: "https://example.test/campaign",
        }),
      }),
    );
  });

  it("isolates adapter failures per platform", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    vi.mocked(twitch.prepareWatchTab).mockRejectedValue(new Error("Twitch unavailable"));
    const kickCandidate = {
      ...channel("kicklive"),
      platform: "kick" as const,
      url: "https://kick.com/kicklive",
    };
    const kick = adapter("kick", [campaign("kick-drops", { platform: "kick" })], [kickCandidate]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings(),
      { twitch, kick },
    );

    expect(result.state.sessions.twitch.status).toBe("error");
    expect(result.state.sessions.twitch.errorChecks).toBe(1);
    expect(result.state.sessions.twitch.retryAfter).toBeDefined();
    expect(result.state.sessions.kick.status).toBe("watching");
    expect(
      result.events.some((event) => event.platform === "twitch" && event.level === "error"),
    ).toBe(true);
  });

  it("uses Watchlist fallback when drop discovery is incomplete and watchlist channels exist", async () => {
    const twitch = adapter("twitch", [], []);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: channel("fallback"),
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { discovery: { twitch: { campaigns: [], complete: false } } },
    );

    expect(twitch.prepareWatchTab).toHaveBeenCalledWith(
      expect.objectContaining({ username: "fallback", live: true }),
      expect.any(Object),
      { signal: undefined },
    );
    expect(result.state.sessions.twitch).toMatchObject({
      status: "watching",
      channel: expect.objectContaining({ username: "fallback" }),
      errorChecks: 0,
      retryAfter: undefined,
    });
  });

  it("keeps previously discovered campaigns when discovery is incomplete and the Watchlist takes over", async () => {
    const known = campaign("known-drops");
    const twitch = adapter("twitch", [], []);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: channel("fallback"),
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [known], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: ["fallback"] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { discovery: { twitch: { campaigns: [], complete: false } } },
    );

    expect(result.state.campaigns.twitch).toEqual([known]);
    expect(result.state.sessions.twitch).toMatchObject({
      status: "watching",
      channel: expect.objectContaining({ username: "fallback" }),
      campaignId: undefined,
    });
  });

  it("keeps previously discovered campaigns when discovery is incomplete without watchlist channels", async () => {
    const known = campaign("known-drops");
    const twitch = adapter("twitch", [], []);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [known], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { discovery: { twitch: { campaigns: [], complete: false } } },
    );

    expect(result.state.campaigns.twitch).toEqual([known]);
  });

  it("backs off failed platforms until their retry time", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("allowed")]);
    const retryAfter = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "error",
            offlineChecks: 0,
            errorChecks: 2,
            retryAfter,
            message: "Twitch unavailable",
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.refreshCampaigns).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.retryAfter).toBe(retryAfter);
    expect(
      result.events.some(
        (event) => event.category === "diagnostic" && event.message.includes("Waiting until"),
      ),
    ).toBe(true);
  });

  it("clears platform backoff after a successful retry", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("allowed")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "error",
            offlineChecks: 0,
            errorChecks: 2,
            retryAfter: "2020-01-01T00:00:00.000Z",
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.refreshCampaigns).toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(result.state.sessions.twitch.errorChecks).toBe(0);
    expect(result.state.sessions.twitch.retryAfter).toBeUndefined();
  });

  it("claims channel points for active watch sessions when supported", async () => {
    const twitch = {
      ...adapter("twitch", [campaign("drops")], [channel("allowed")]),
      claimChannelPoints: vi.fn(async () => true),
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.claimChannelPoints).toHaveBeenCalledWith(
      expect.objectContaining({ username: "allowed" }),
      { signal: undefined },
    );
    expect(
      result.events.some(
        (event) =>
          event.category === "diagnostic" && event.message.includes("Claimed channel points"),
      ),
    ).toBe(true);
  });

  it("claims Kick challenges even when the platform never starts watching", async () => {
    const kick = {
      ...adapter("kick", [], []),
      claimChallenges: vi.fn(async () => [{ id: "daily", rarity: "epic", recurrence: "daily" }]),
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
    );

    expect(kick.claimChallenges).toHaveBeenCalled();
    expect(result.state.sessions.kick.status).toBe("idle");
    expect(result.state.gamification?.kick?.lastCheckedAt).toBeDefined();
    expect(
      result.events.some(
        (event) => event.category === "activity" && event.code === "reward_obtained",
      ),
    ).toBe(true);
  });

  it("skips the Kick challenge poll inside the throttle window", async () => {
    const kick = { ...adapter("kick", [], []), claimChallenges: vi.fn(async () => []) };
    const recent = new Date(Date.now() - 60_000).toISOString();

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
        gamification: { kick: { lastCheckedAt: recent } },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
    );

    expect(kick.claimChallenges).not.toHaveBeenCalled();
    expect(result.state.gamification?.kick?.lastCheckedAt).toBe(recent);
  });

  // A clock rollback (NTP correction, a suspended VM) can leave a stamp in the
  // future. Treating it as "recently polled" would suppress claiming until the
  // clock caught up, so a future stamp counts as stale instead.
  it("polls immediately when the stored Kick challenge timestamp is in the future", async () => {
    const kick = { ...adapter("kick", [], []), claimChallenges: vi.fn(async () => []) };
    const future = new Date(Date.now() + 60 * 60_000).toISOString();

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
        gamification: { kick: { lastCheckedAt: future } },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
    );

    expect(kick.claimChallenges).toHaveBeenCalled();
    expect(result.state.gamification?.kick?.lastCheckedAt).not.toBe(future);
  });

  it("does not claim Kick challenges when the setting is off", async () => {
    const kick = { ...adapter("kick", [], []), claimChallenges: vi.fn(async () => []) };

    await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        platform: {
          twitch: { enabled: false },
          kick: { enabled: true, autoClaimChallenges: false },
        },
      }),
      { twitch: adapter("twitch", [], []), kick },
    );

    expect(kick.claimChallenges).not.toHaveBeenCalled();
  });

  it("keeps the tick healthy when a Kick challenge poll throws", async () => {
    const kick = {
      ...adapter("kick", [], []),
      claimChallenges: vi.fn(async () => {
        throw new Error("gamification down");
      }),
    };

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
    );

    expect(result.state.sessions.kick.status).not.toBe("error");
    expect(result.state.sessions.kick.errorChecks).toBe(0);
    expect(
      result.events.some(
        (event) =>
          event.category === "diagnostic"
          && event.level === "warn"
          && event.message.includes("gamification down"),
      ),
    ).toBe(true);
  });

  it("suspends without backoff when a challenge reports an authentication failure", async () => {
    const kick = {
      ...adapter("kick", [], []),
      claimChallenges: vi.fn(async () => {
        throw new SafeFetchError({
          kind: "security_policy_blocked",
          status: 403,
          reference: "safe-ref",
        });
      }),
    };

    const result = await runSchedulerTick(
      {
        ...baseState,
        sessions: {
          ...baseState.sessions,
          kick: { platform: "kick", status: "idle", offlineChecks: 0, errorChecks: 2 },
        },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
      { platforms: ["kick"] },
    );

    expect(result.state.authHealth.kick).toMatchObject({
      status: "blocked",
      reasonCode: "security_policy_blocked",
      message: { values: { reference: "safe-ref" } },
    });
    expect(result.state.sessions.kick).toMatchObject({
      status: "paused",
      reasonCode: "authentication_unhealthy",
      errorChecks: 2,
      retryAfter: undefined,
    });
    expect(result.events).toContainEqual(
      expect.objectContaining({
        category: "activity",
        code: "auth_health_changed",
        data: expect.objectContaining({ to: "blocked" }),
      }),
    );
  });

  it("keeps transient platform failures on ordinary backoff", async () => {
    const kick = adapter(
      "kick",
      [campaign("kick-drops", { platform: "kick" })],
      [{ ...channel("kicklive"), platform: "kick", url: "https://kick.com/kicklive" }],
    );
    vi.mocked(kick.prepareWatchTab).mockRejectedValueOnce(
      new SafeFetchError({ kind: "http_error", status: 503 }),
    );

    const result = await runSchedulerTick(
      baseState,
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick },
      { platforms: ["kick"] },
    );

    expect(result.state.authHealth.kick.status).toBe("healthy");
    expect(result.state.sessions.kick).toMatchObject({
      status: "error",
      reasonCode: "platform_error",
      errorChecks: 1,
    });
    expect(result.state.sessions.kick.retryAfter).toBeDefined();
  });

  it("does not turn an authentication failure into an Watchlist session", async () => {
    const kick = adapter("kick", [], []);
    kick.claimChallenges = vi
      .fn()
      .mockRejectedValueOnce(new SafeFetchError({ kind: "authentication_rejected", status: 401 }));

    const result = await runSchedulerTick(
      baseState,
      settings({
        platform: {
          twitch: { enabled: false },
          kick: {
            enabled: true,
            watchlistChannels: ["public-creator"],
            autoClaimChallenges: true,
          },
        },
      }),
      { twitch: adapter("twitch", [], []), kick },
      { platforms: ["kick"] },
    );

    expect(kick.listCandidateChannels).not.toHaveBeenCalled();
    expect(kick.checkChannel).not.toHaveBeenCalled();
    expect(result.state.sessions.kick).toMatchObject({
      status: "paused",
      reasonCode: "authentication_unhealthy",
      retryAfter: undefined,
    });
  });

  it("forgets managed page-context state when authentication cleanup fails", async () => {
    const stopPageContextTabs = vi.fn(async () => {
      throw new Error("tab close failed");
    });
    const managedContext = {
      platform: "kick" as const,
      tabId: 91,
      originUrl: "https://kick.com/drops/inventory",
      origin: "https://kick.com",
      ownedByExtension: true as const,
      muteFarmingTabs: true,
      keepFarmingVideosUnmuted: false,
      autoCloseFinishedDrops: true,
      adFocusMode: "off" as const,
      languageOverride: "auto" as const,
    };

    const result = await runSchedulerTick(
      {
        ...baseState,
        authHealth: {
          ...HEALTHY_AUTH,
          kick: { status: "invalid_credentials", reasonCode: "credentials_rejected" },
        },
        managedPageContextTabs: { kick: managedContext },
      },
      settings({ platform: { twitch: { enabled: false }, kick: { enabled: true } } }),
      { twitch: adapter("twitch", [], []), kick: adapter("kick", [], []) },
      { platforms: ["kick"], stopPageContextTabs },
    );

    expect(result.state.managedPageContextTabs?.kick).toBeUndefined();
    expect(result.events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        level: "warn",
        message: "tab close failed",
      }),
    );
  });
});

describe("scheduler tabless mode", () => {
  function tablessAdapter(
    campaigns: DropCampaign[],
    candidates: ChannelCandidate[],
  ): SchedulerMockAdapter {
    return { ...adapter("twitch", campaigns, candidates), supportsTabless: true };
  }

  async function runTablessFallbackCase(
    heartbeatChecks: number,
    overrides: SettingsPatch,
    browserTabs = true,
  ) {
    const twitch = tablessAdapter([campaign("drops")], [channel("creator")]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: channel("creator"),
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            watchMode: "tabless",
            heartbeatChecks,
            lastHeartbeatOk: false,
            lastHeartbeatAt: new Date().toISOString(),
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [campaign("drops")], kick: [] },
      },
      settings({
        ...overrides,
        tablessMode: true,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
      { browserTabs },
    );

    return { result, twitch };
  }

  it("does not open a watch tab and marks the session tabless when tabless mode is on", async () => {
    const twitch = tablessAdapter([campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        tablessMode: true,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("watching");
    expect(result.state.sessions.twitch.watchMode).toBe("tabless");
    expect(result.state.sessions.twitch.tabId).toBeUndefined();
    expect(result.state.managedWatchTabs?.twitch).toBeUndefined();
  });

  it("stays tabless below its configured fallback threshold", async () => {
    const { result, twitch } = await runTablessFallbackCase(4, {
      offlineRetryLimit: 1,
      tablessFallbackFailureLimit: 5,
    });

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.watchMode).toBe("tabless");
  });

  it("falls back exactly at its configured fallback threshold", async () => {
    const { result, twitch } = await runTablessFallbackCase(5, {
      offlineRetryLimit: 10,
      tablessFallbackFailureLimit: 5,
    });

    expect(twitch.prepareWatchTab).toHaveBeenCalledOnce();
    expect(result.state.sessions.twitch).toMatchObject({
      watchMode: "tab",
      tablessFallback: true,
    });
  });

  it("keeps a headless host tabless after failed heartbeats", async () => {
    const { result, twitch } = await runTablessFallbackCase(
      5,
      {
        offlineRetryLimit: 10,
        tablessFallbackFailureLimit: 5,
      },
      false,
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.watchMode).toBe("tabless");
  });

  it("honors a non-default tabless fallback threshold", async () => {
    const { result } = await runTablessFallbackCase(2, {
      offlineRetryLimit: 9,
      tablessFallbackFailureLimit: 2,
    });

    expect(result.state.sessions.twitch.watchMode).toBe("tab");
  });

  it("stays tabless while heartbeats remain healthy on the same channel", async () => {
    const twitch = tablessAdapter([campaign("drops")], [channel("creator")]);
    vi.mocked(twitch.checkChannel).mockResolvedValue({
      live: true,
      categoryMatches: true,
      candidate: channel("creator"),
    });

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
            watchMode: "tabless",
            heartbeatChecks: 0,
            lastHeartbeatOk: true,
            lastHeartbeatAt: new Date().toISOString(),
          },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [campaign("drops")], kick: [] },
      },
      settings({
        tablessMode: true,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(result.state.sessions.twitch.watchMode).toBe("tabless");
  });

  it("uses a watch tab when tabless mode is off (default behavior)", async () => {
    const twitch = tablessAdapter([campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      settings({
        tablessMode: false,
        platform: {
          twitch: { enabled: true, watchlistChannels: [] },
          kick: { enabled: false, watchlistChannels: [] },
        },
      }),
      { twitch, kick: adapter("kick", [], []) },
    );

    expect(twitch.prepareWatchTab).toHaveBeenCalledTimes(1);
    expect(result.state.sessions.twitch.watchMode).toBe("tab");
  });
});

describe("scheduler critical health observations", () => {
  const healthState: SchedulerState = {
    authHealth: HEALTHY_AUTH,
    sessions: {
      twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [], kick: [] },
  };

  const healthSettings = (patch: SettingsPatch = {}): ExtensionSettings =>
    settings({
      ...patch,
      platform: {
        twitch: { enabled: true, watchlistChannels: ["fallback"], ...patch.platform?.twitch },
        kick: { enabled: false, watchlistChannels: [], ...patch.platform?.kick },
      },
    });

  function failingAdapter(): PlatformAdapter {
    const twitch = adapter("twitch", [], [channel("fallback")]);
    vi.mocked(twitch.prepareWatchTab).mockRejectedValue(
      new SafeFetchError({ kind: "http_error", status: 503 }),
    );
    return twitch;
  }

  it("records a failing tick when the platform fails", async () => {
    const twitch = failingAdapter();
    const result = await runSchedulerTick(
      healthState,
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(1);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)?.kind).toBe("api_error");
    expect(result.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      platform: "twitch",
      code: "http_error",
      status: 503,
    });
    expect(result.state.criticalHealth?.twitch?.lastObservedAt).toBeDefined();
  });

  it("does not track anything when the prompt is disabled", async () => {
    const twitch = failingAdapter();
    const result = await runSchedulerTick(
      healthState,
      healthSettings({ criticalFailurePromptEnabled: false }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.criticalHealth?.twitch).toBeUndefined();
  });

  it("clears the failing counters after a healthy tick", async () => {
    const tickSettings = healthSettings();
    const first = await runSchedulerTick(
      healthState,
      tickSettings,
      { twitch: failingAdapter(), kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );
    expect(first.state.criticalHealth?.twitch?.failingTicks).toBe(1);

    // The failure's retry backoff has elapsed.
    const second = await runSchedulerTick(
      {
        ...first.state,
        sessions: {
          ...first.state.sessions,
          twitch: { ...first.state.sessions.twitch, retryAfter: undefined },
        },
      },
      tickSettings,
      {
        twitch: adapter("twitch", [campaign("drops")], [channel("creator")]),
        kick: adapter("kick", [], []),
      },
      { platforms: ["twitch"] },
    );

    expect(second.state.criticalHealth?.twitch?.failingMs).toBe(0);
    expect(second.state.criticalHealth?.twitch?.failingTicks).toBe(0);
  });

  it("records the active reward's watched minutes on a healthy tick", async () => {
    const result = await runSchedulerTick(
      {
        ...healthState,
        sessions: {
          ...healthState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
          },
        },
      },
      healthSettings(),
      {
        twitch: adapter("twitch", [campaign("drops")], [channel("creator")]),
        kick: adapter("kick", [], []),
      },
      { platforms: ["twitch"] },
    );

    expect(result.state.criticalHealth?.twitch?.lastWatchedMinutes).toBe(20);
  });

  it("observes every platform on every tick, including early exits", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const result = await runSchedulerTick(
      {
        ...healthState,
        sessions: {
          ...healthState.sessions,
          twitch: {
            platform: "twitch",
            status: "error",
            offlineChecks: 0,
            errorChecks: 3,
            retryAfter: "2099-01-01T00:00:00.000Z",
          },
        },
      },
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    // The backoff branch exits the platform iteration early; the detector must
    // still see this tick, otherwise the churn window never drains.
    expect(twitch.refreshCampaigns).not.toHaveBeenCalled();
    expect(result.state.criticalHealth?.twitch?.lastObservedAt).toBeDefined();
    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(1);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      kind: "api_error",
      code: "platform_backoff",
    });
  });

  it("records a failing tick when the watch phase throws after a successful discovery", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    vi.mocked(twitch.checkChannel).mockRejectedValue(new Error("channel lookup exploded"));

    const result = await runSchedulerTick(
      {
        ...healthState,
        criticalHealth: {
          twitch: { ...DEFAULT_CRITICAL_HEALTH, failingMs: 2_000_000, failingTicks: 5 },
        },
      },
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(twitch.refreshCampaigns).toHaveBeenCalled();
    expect(result.state.sessions.twitch.reasonCode).toBe("platform_error");
    // The accrual observation set before the throw must not survive as a healthy tick.
    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(6);
    expect(result.state.criticalHealth?.twitch?.failingMs).toBeGreaterThanOrEqual(2_000_000);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      kind: "api_error",
      code: "unknown_error",
      detail: "channel lookup exploded",
    });
  });

  it.each([
    ["platform disabled", () => healthSettings({ platform: { twitch: { enabled: false } } })],
    [
      "automation stopped",
      () => healthSettings({ platform: { twitch: { enabled: false }, kick: { enabled: false } } }),
    ],
  ])("prunes the tab churn window on the %s early exit", async (_name, tickSettings) => {
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const result = await runSchedulerTick(
      {
        ...healthState,
        criticalHealth: {
          twitch: {
            ...DEFAULT_CRITICAL_HEALTH,
            managedTabOpens: [stale, stale, stale, stale, stale],
            breakerOpen: true,
          },
        },
      },
      tickSettings(),
      { twitch: adapter("twitch", [], []), kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.criticalHealth?.twitch?.managedTabOpens).toEqual([]);
    expect(result.state.criticalHealth?.twitch?.breakerOpen).toBe(false);
    // Previously asserted to be defined, on the old contract where every
    // observation advanced the clock. These early exits now report an
    // inconclusive observation, which clears the stamp instead: a tick that
    // reached no verdict is not a reading to measure the next failing gap from,
    // so resuming looks like a cold start and charges delta = 0. The pruning and
    // breaker release above are what these exits still have to do, and they are
    // unchanged.
    expect(result.state.criticalHealth?.twitch?.lastObservedAt).toBeUndefined();
  });

  it("prunes the tab churn window while authentication is unhealthy", async () => {
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const result = await runSchedulerTick(
      {
        ...healthState,
        authHealth: {
          ...HEALTHY_AUTH,
          twitch: { status: "invalid_credentials", reasonCode: "credentials_rejected" },
        },
        criticalHealth: {
          twitch: {
            ...DEFAULT_CRITICAL_HEALTH,
            managedTabOpens: [stale, stale, stale, stale, stale],
            breakerOpen: true,
          },
        },
      },
      healthSettings(),
      { twitch: adapter("twitch", [], []), kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.sessions.twitch.reasonCode).toBe("authentication_unhealthy");
    expect(result.state.criticalHealth?.twitch?.breakerOpen).toBe(false);
  });

  it("records a failing tick with the breadcrumb when discovery fails", async () => {
    const twitch = adapter("twitch", [], [channel("fallback")]);
    vi.mocked(twitch.refreshCampaigns).mockRejectedValue(
      new SafeFetchError({ kind: "http_error", status: 502 }),
    );
    const result = await runSchedulerTick(
      healthState,
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(1);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      kind: "api_error",
      code: "http_error",
      status: 502,
    });
  });

  it("records a failing tick when discovery fails while an older snapshot keeps the tick farming", async () => {
    const result = await runSchedulerTick(
      {
        ...healthState,
        criticalHealth: {
          twitch: { ...DEFAULT_CRITICAL_HEALTH, failingMs: 2_000_000, failingTicks: 5 },
        },
      },
      healthSettings(),
      {
        twitch: adapter("twitch", [campaign("drops")], [channel("creator")]),
        kick: adapter("kick", [], []),
      },
      {
        platforms: ["twitch"],
        discovery: {
          twitch: {
            campaigns: [campaign("drops")],
            complete: true,
            failure: new SafeFetchError({ kind: "http_error", status: 504 }),
          },
        },
      },
    );

    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(6);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      kind: "api_error",
      code: "http_error",
      status: 504,
    });
  });

  it("does not count a discarded discovery refresh as failing", async () => {
    const result = await runSchedulerTick(
      healthState,
      healthSettings(),
      { twitch: adapter("twitch", [], [channel("fallback")]), kick: adapter("kick", [], []) },
      {
        platforms: ["twitch"],
        discovery: { twitch: { campaigns: [], complete: false, discarded: true } },
      },
    );

    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(0);
    expect(result.state.criticalHealth?.twitch?.records ?? []).toEqual([]);
  });

  it("counts a discovery the platform rejected as signed out, leaving auth healthy (#1482)", async () => {
    const result = await runSchedulerTick(
      healthState,
      healthSettings(),
      { twitch: adapter("twitch", [], [channel("fallback")]), kick: adapter("kick", [], []) },
      {
        platforms: ["twitch"],
        discovery: {
          twitch: {
            campaigns: [],
            complete: false,
            failure: new SafeFetchError({ kind: "authentication_rejected", status: 401 }),
          },
        },
      },
    );

    expect(result.state.authHealth.twitch.status).toBe("healthy");
    expect(result.state.criticalHealth?.twitch).toMatchObject({
      failingTicks: 1,
      records: expect.arrayContaining([
        expect.objectContaining({ kind: "api_error", code: "authentication_rejected" }),
      ]),
    });
  });

  it("lets an accrual precondition break win over a failed discovery in the same tick", async () => {
    const twitch = adapter("twitch", [], [channel("fallback")]);
    const result = await runSchedulerTick(
      {
        ...healthState,
        sessions: {
          ...healthState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            offlineChecks: 0,
          },
        },
        criticalHealth: {
          twitch: { ...DEFAULT_CRITICAL_HEALTH, failingMs: 2_000_000, failingTicks: 5 },
        },
      },
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      {
        platforms: ["twitch"],
        discovery: {
          twitch: {
            campaigns: [],
            complete: false,
            failure: new SafeFetchError({ kind: "http_error", status: 503 }),
          },
        },
      },
    );

    expect(result.state.sessions.twitch.reasonCode).toBe("higher_priority_watchlist");
    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(0);
  });

  it("does not charge a failing tick for an outage that ends in an accrual precondition break", async () => {
    // Discovery is incomplete (no conclusion about accrual) and the tick then
    // finds the watchlist channel it was watching has been superseded — an
    // explainable stop, so the precondition arm must win and clear the counters.
    const twitch = adapter("twitch", [], [channel("fallback")]);
    const result = await runSchedulerTick(
      {
        ...healthState,
        sessions: {
          ...healthState.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            offlineChecks: 0,
          },
        },
        criticalHealth: {
          twitch: { ...DEFAULT_CRITICAL_HEALTH, failingMs: 2_000_000, failingTicks: 5 },
        },
      },
      healthSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], discovery: { twitch: { campaigns: [], complete: false } } },
    );

    expect(result.state.sessions.twitch.reasonCode).toBe("higher_priority_watchlist");
    expect(result.state.criticalHealth?.twitch?.failingTicks).toBe(0);
    expect(result.state.criticalHealth?.twitch?.failingMs).toBe(0);
  });

  it("resets the failing counters when an accrual precondition breaks", async () => {
    const tickSettings = healthSettings({ offlineRetryLimit: 1 });
    const first = await runSchedulerTick(
      healthState,
      tickSettings,
      { twitch: failingAdapter(), kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );
    expect(first.state.criticalHealth?.twitch?.failingTicks).toBe(1);

    const offline = adapter("twitch", [campaign("drops")], [channel("other")]);
    vi.mocked(offline.checkChannel).mockImplementation(async (candidate) => ({
      live: candidate.username !== "creator",
      categoryMatches: true,
      candidate,
    }));
    const second = await runSchedulerTick(
      {
        ...first.state,
        sessions: {
          ...first.state.sessions,
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: channel("creator"),
            campaignId: "drops",
            rewardId: "reward-in_progress",
            offlineChecks: 0,
          },
        },
      },
      tickSettings,
      { twitch: offline, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(second.state.sessions.twitch.reasonCode).toBe("channel_offline");
    expect(second.state.criticalHealth?.twitch?.failingTicks).toBe(0);
    expect(second.state.criticalHealth?.twitch?.failingMs).toBe(0);
  });
});

describe("scheduler managed tab circuit breaker", () => {
  const openBreakerHealth = () => ({
    ...DEFAULT_CRITICAL_HEALTH,
    breakerOpen: true,
    managedTabOpens: Array.from({ length: TAB_CHURN_LIMIT }, (_unused, index) =>
      new Date(Date.now() - index * 1000).toISOString(),
    ),
  });

  const breakerSettings = (patch: SettingsPatch = {}): ExtensionSettings =>
    settings({
      ...patch,
      platform: {
        twitch: { enabled: true, watchlistChannels: [], ...patch.platform?.twitch },
        kick: { enabled: false, watchlistChannels: [], ...patch.platform?.kick },
      },
    });

  const watchingState = (): SchedulerState => ({
    authHealth: HEALTHY_AUTH,
    sessions: {
      twitch: {
        platform: "twitch",
        status: "watching",
        channel: channel("creator"),
        campaignId: "drops",
        rewardId: "reward-in_progress",
        offlineChecks: 0,
        tabId: 42,
        tabManagedByExtension: true,
      },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [campaign("drops")], kick: [] },
    managedWatchTabs: {
      twitch: {
        platform: "twitch",
        tabId: 42,
        channelUrl: channel("creator").url,
        ownedByExtension: true,
      },
    },
  });

  let tabRegistry: TabRegistry;
  beforeEach(() => {
    tabRegistry = createTabRegistry();
  });

  it("does not open a watch tab while the breaker is open", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      { ...watchingState(), criticalHealth: { twitch: openBreakerHealth() } },
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], tabRegistry },
    );

    expect(twitch.prepareWatchTab).not.toHaveBeenCalled();
    expect(twitch.stopWatchTab).toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).not.toBe("watching");
    expect(result.state.sessions.twitch.reasonCode).toBe("critical_failure");
    expect(result.state.managedWatchTabs?.twitch).toBeUndefined();
    expect(managedTabBreakerOpen(tabRegistry, "twitch")).toBe(true);
  });

  it("keeps ticking a breaker-paused platform so the breaker can release", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      { ...watchingState(), criticalHealth: { twitch: openBreakerHealth() } },
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], tabRegistry },
    );

    // Without this observation the churn window never prunes and an unflagged
    // breaker would never close: farming would stall permanently.
    expect(result.state.criticalHealth?.twitch?.lastObservedAt).toBeDefined();
  });

  it("releases the breaker once the churn evidence ages out", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const stale = new Date(Date.now() - TAB_CHURN_WINDOW_MS - 60_000).toISOString();

    const result = await runSchedulerTick(
      {
        ...watchingState(),
        criticalHealth: {
          twitch: {
            ...DEFAULT_CRITICAL_HEALTH,
            breakerOpen: true,
            managedTabOpens: [stale, stale],
          },
        },
      },
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], tabRegistry },
    );

    expect(result.state.criticalHealth?.twitch?.breakerOpen).toBe(false);
  });

  it("does not gate anything when the prompt is disabled", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      { ...watchingState(), criticalHealth: { twitch: openBreakerHealth() } },
      breakerSettings({ criticalFailurePromptEnabled: false }),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], tabRegistry },
    );

    expect(twitch.prepareWatchTab).toHaveBeenCalled();
    expect(result.state.sessions.twitch.status).toBe("watching");
  });

  it("records each newly created managed watch tab", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);

    const result = await runSchedulerTick(
      {
        authHealth: HEALTHY_AUTH,
        sessions: {
          twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
          kick: { platform: "kick", status: "idle", offlineChecks: 0 },
        },
        campaigns: { twitch: [], kick: [] },
      },
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"], tabRegistry },
    );

    expect(result.state.criticalHealth?.twitch?.managedTabOpens).toHaveLength(1);
    expect(result.state.criticalHealth?.twitch?.records.at(-1)?.kind).toBe("watch_tab_open");
  });

  it("does not record a reused managed watch tab", async () => {
    const twitch = adapter("twitch", [campaign("drops")], [channel("creator")]);
    const initial: SchedulerState = {
      authHealth: HEALTHY_AUTH,
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
    };

    const first = await runSchedulerTick(
      initial,
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );
    expect(first.state.criticalHealth?.twitch?.managedTabOpens).toHaveLength(1);

    const second = await runSchedulerTick(
      first.state,
      breakerSettings(),
      { twitch, kick: adapter("kick", [], []) },
      { platforms: ["twitch"] },
    );

    expect(second.state.criticalHealth?.twitch?.managedTabOpens).toHaveLength(1);
  });
});

// #591: both hosts tick a disabled platform on every poll, so it says so once.
describe("disabled platform diagnostics", () => {
  it("logs that a platform is disabled once, when it becomes disabled", async () => {
    const { runSchedulerTick } = await import("./helpers/schedulerTick");
    const { DEFAULT_STATE } = await import("@lurkloot/core/defaults");
    const { DEFAULT_SETTINGS } = await import("@lurkloot/shared/settings");
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.platform.twitch.enabled = true;
    settings.platform.kick.enabled = false;
    const adapter = (platform: "twitch" | "kick") => ({
      platform,
      checkAuthHealth: async () => ({ status: "healthy" as const }),
      refreshCampaigns: async () => [],
      listCandidateChannels: async () => [],
      checkChannel: async (candidate: never) => ({ live: true, categoryMatches: true, candidate }),
      claimReward: async () => true,
    });
    const adapters = { twitch: adapter("twitch"), kick: adapter("kick") } as never;
    const disabledLogs = (events: readonly { category: string; message?: string }[]) =>
      events.filter(
        (event) => event.category === "diagnostic" && event.message === "Platform disabled",
      );

    const first = await runSchedulerTick(structuredClone(DEFAULT_STATE), settings, adapters, {
      platforms: ["kick"],
    });
    const second = await runSchedulerTick(first.state, settings, adapters, { platforms: ["kick"] });

    expect(disabledLogs(first.events)).toHaveLength(1);
    expect(disabledLogs(second.events)).toHaveLength(0);
    expect(second.state.sessions.kick).toMatchObject({
      status: "paused",
      reasonCode: "platform_disabled",
    });
  });
});

describe.each(["twitch", "kick"] as const)("%s completed goal priority", (platform) => {
  async function pick(
    points: number,
    options: {
      offline?: boolean;
      enabled?: boolean;
      owner?: string;
      drops?: boolean;
      allDone?: boolean;
      dropsFirst?: boolean;
    } = {},
  ) {
    const state: SchedulerState = {
      authHealth: { ...HEALTHY_AUTH, [platform]: { status: "healthy", accountId: "me" } },
      sessions: {
        twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
        kick: { platform: "kick", status: "idle", offlineChecks: 0 },
      },
      campaigns: { twitch: [], kick: [] },
      channelPointsBalances: {
        [platform]: {
          accountId: options.owner ?? "me",
          channels: {
            alpha: { points, checkedAt: new Date().toISOString() },
            beta: { points: 100, checkedAt: new Date().toISOString() },
          },
        },
      },
    };
    const source = adapter(platform, options.drops ? [campaign("drop", { platform })] : [], [
      channel("earner", { platform }),
    ]);
    vi.mocked(source.checkChannel).mockImplementation(async (candidate) => ({
      candidate,
      live: !(options.offline && candidate.username === "beta"),
      categoryMatches: true,
    }));
    const result = await runSchedulerTick(
      state,
      settings({
        platform: {
          [platform]: {
            watchSourcePriority: options.dropsFirst
              ? ["drops", "watchlist"]
              : ["watchlist", "drops"],
            watchlistChannels: ["alpha", "beta"],
            channelPointGoals: options.allDone ? { alpha: 100, beta: 100 } : { alpha: 100 },
            ...(options.enabled === undefined
              ? {}
              : { deprioritizeCompletedGoals: options.enabled }),
          },
        },
      }),
      { twitch: adapter("twitch", [], []), kick: adapter("kick", [], []), [platform]: source },
      { platforms: [platform] },
    );
    return result.state.sessions[platform].channel?.username;
  }
  it("uses a reached channel only as a last resort and restores order after spending", async () => {
    expect(await pick(100)).toBe("beta");
    expect(await pick(100, { dropsFirst: true })).toBe("beta");
    expect(await pick(100, { dropsFirst: true, offline: true })).toBe("alpha");
    expect(await pick(150, { offline: true })).toBe("alpha");
    expect(await pick(150, { allDone: true })).toBe("alpha");
    expect(await pick(99)).toBe("alpha");
    expect(await pick(100, { owner: "other" })).toBe("alpha");
    expect(await pick(100, { enabled: false })).toBe("alpha");
  });
  it("lets a drop take the place even when Watchlist comes first", async () => {
    expect(await pick(100, { offline: true, drops: true })).toBe("earner");
  });
});
