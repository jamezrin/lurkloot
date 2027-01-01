import { accountFile, accountsOn, loopStorage } from "./helpers/fakeFarming";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as scheduler from "@lurkloot/core/scheduler";
import type { CredentialAvailability } from "@lurkloot/core/controller";
import { resolveCompatibility } from "@lurkloot/core";
import { heartbeatContextKey } from "@lurkloot/core/heartbeatCadence";
import {
  PLATFORMS,
  type ChannelCandidate,
  type ChannelCheck,
  type DropCampaign,
  type EngineSettings,
  type Platform,
  type PlatformAuthHealth,
  type SchedulerState,
  type WatchSession,
  type WatchStreakEntry,
} from "@lurkloot/shared/models";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import type { HeartbeatResult, TablessWatchController } from "@lurkloot/core/tablessWatch";
import type { EventEmitter } from "@lurkloot/shared/events";
import { createTransport } from "../src/transport";
import type { TransportHandle } from "../src/transport";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import { createSubscriptionWaitReporter } from "../src/runtime/accountEngine";
import { runLoop } from "../src/runtime/run";
import { createLogger } from "../src/logger";
import type { Logger } from "../src/logger";
import { deferred } from "./helpers/deferred";
import { runCliBaselineCell } from "./helpers/tickBaseline";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { saveState } from "../src/storage";
import { DEFAULT_ENGINE_SETTINGS, overlaySettingsPatch } from "@lurkloot/shared/settings";
import { settingsDocument } from "./helpers/settings";

function reportBaseline(result: unknown): void {
  if (process.env.LURKLOOT_TICK_BASELINE === "1") {
    console.log(`TICK_BASELINE ${JSON.stringify(result)}`);
  }
}

// A benign adapter whose only interesting behaviour is checkAuthHealth. Every
// data method returns an empty result so an unhealthy (suspended) tick never
// throws while we assert on the persisted auth health.
function fakeAdapter(platform: Platform, health: PlatformAuthHealth): PlatformAdapter {
  return {
    platform,
    checkAuthHealth: async () => health,
    refreshCampaigns: async () => [],
    listCandidateChannels: async () => [],
    checkChannel: async (candidate: ChannelCandidate): Promise<ChannelCheck> => ({
      live: false,
      categoryMatches: false,
      candidate,
    }),
    claimReward: async () => false,
  };
}

// Reuses a real HTTP transport purely for its resolved compatibility (a
// synchronous construction, no network), then swaps in fake adapters so ticks
// stay deterministic and offline.
async function fakeTransport(
  health: Record<Platform, PlatformAuthHealth>,
): Promise<TransportHandle> {
  const real = await createTransport(
    "http",
    {},
    {
      twitch: true,
      kick: true,
    },
  );
  const build = (_emit: EventEmitter, settings: EngineSettings) => {
    const { compatibility, warnings } = real.createAdapters(() => {}, settings);
    return {
      adapters: {
        twitch: fakeAdapter("twitch", health.twitch),
        kick: fakeAdapter("kick", health.kick),
      } as Record<Platform, PlatformAdapter>,
      compatibility,
      warnings,
    };
  };
  const buildOne = (platform: Platform, emit: EventEmitter, settings: EngineSettings) => {
    const { adapters, ...resolution } = build(emit, settings);
    return { adapter: adapters[platform], ...resolution };
  };
  const initial = build(() => {}, DEFAULT_CLI_SETTINGS as unknown as EngineSettings);
  return {
    adapters: initial.adapters,
    createAdapter: buildOne,
    createAdapters: build,
    dispose: async () => {
      await real.dispose();
    },
  };
}

const HEALTHY: PlatformAuthHealth = { status: "healthy", message: { key: "authHealthy" } };

async function readAuthHealth(statePath: string): Promise<SchedulerState["authHealth"]> {
  const health = async (platform: Platform) => {
    const text = await readFile(accountFile(statePath, platform, "state"), "utf8");
    return (JSON.parse(text) as SchedulerState).authHealth[platform];
  };
  return { twitch: await health("twitch"), kick: await health("kick") };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-run-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function runOnce(
  health: Record<Platform, PlatformAuthHealth>,
  availability: (platform: Platform) => CredentialAvailability,
): Promise<string> {
  const statePath = join(dir, "state.json");
  await runLoop({
    settings: settingsDocument(DEFAULT_CLI_SETTINGS),
    statePath,
    ...accountsOn(await fakeTransport(health), PLATFORMS),
    logger: createLogger("error"),
    once: true,
    checkCredentialAvailability: async ({ platform }) => availability(platform),
  });
  return statePath;
}

const SETTINGS = DEFAULT_ENGINE_SETTINGS;

function stateWithSubscriptionWait(id: string): SchedulerState {
  return {
    ...structuredClone(DEFAULT_STATE),
    campaigns: {
      ...DEFAULT_STATE.campaigns,
      twitch: [
        {
          id: `campaign-${id}`,
          platform: "twitch",
          name: `Campaign ${id}`,
          status: "active",
          eligibility: "waiting_for_subscription",
          rewards: [
            {
              id: `reward-${id}`,
              name: `Reward ${id}`,
              requirement: "subscription",
              requiredSubs: 1,
              requiredMinutes: 0,
              watchedMinutes: 0,
              status: "in_progress",
            },
          ],
        },
      ],
    },
  };
}

// #591: the CLI logs subscription waits from committed state (a commit hook),
// not from a tick driver of its own.
describe("CLI subscription wait reporting", () => {
  it("logs each newly waiting reward once", () => {
    const logger = createLogger("error");
    logger.info = vi.fn();
    const report = createSubscriptionWaitReporter(logger);

    report(stateWithSubscriptionWait("first"), SETTINGS);
    report(stateWithSubscriptionWait("first"), SETTINGS);

    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("Reward first"), "twitch");
  });

  it("does not log a wait for a skipped reward, and does again once it is undone", () => {
    const logger = createLogger("error");
    logger.info = vi.fn();
    const report = createSubscriptionWaitReporter(logger);
    const skippedRewards = [{ campaignId: "campaign-first", rewardId: "reward-first" }];
    const skipped = overlaySettingsPatch(SETTINGS, { platform: { twitch: { skippedRewards } } });

    report(stateWithSubscriptionWait("first"), skipped);
    expect(logger.info).not.toHaveBeenCalled();
    report(stateWithSubscriptionWait("first"), SETTINGS);
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("logs a stored wait in a one-shot run whose ticks commit nothing", async () => {
    const logger = createLogger("error");
    logger.info = vi.fn();
    await runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: join(dir, "state.json"),
      ...accountsOn(
        await fakeTransport({
          twitch: { status: "healthy", checkedAt: "2026-09-01T20:00:00.000Z" },
          kick: { status: "healthy", checkedAt: "2026-09-01T20:00:00.000Z" },
        }),
      ),
      logger,
      once: true,
      // Storage refuses every write, so no tick commits and no commit hook
      // runs; only the run's own report can log the stored wait.
      storage: loopStorage({
        state: {
          load: async () => stateWithSubscriptionWait("stored"),
          save: async () => {
            throw new Error("read-only storage");
          },
        },
      }),
    });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("Reward stored"), "twitch");
  });

  it("logs a reward again after it stopped waiting and waits again", () => {
    const logger = createLogger("error");
    logger.info = vi.fn();
    const report = createSubscriptionWaitReporter(logger);

    report(stateWithSubscriptionWait("again"), SETTINGS);
    report(structuredClone(DEFAULT_STATE), SETTINGS);
    report(stateWithSubscriptionWait("again"), SETTINGS);

    expect(logger.info).toHaveBeenCalledTimes(2);
  });
});

describe("runLoop authentication health reporting", () => {
  it("records missing credentials without invoking the live probe", async () => {
    // If the probe ran it would report the adapter's healthy status; the missing
    // gate must win, proving credential availability precedes the probe.
    const statePath = await runOnce({ twitch: HEALTHY, kick: HEALTHY }, (platform) =>
      platform === "twitch" ? { status: "missing" } : { status: "available" },
    );
    const authHealth = await readAuthHealth(statePath);
    expect(authHealth.twitch).toMatchObject({
      status: "missing_credentials",
      reasonCode: "credentials_missing",
    });
    expect(authHealth.kick.status).toBe("healthy");
  });

  it("reports rejected credentials from the live probe when a credential is available", async () => {
    const rejected: PlatformAuthHealth = {
      status: "invalid_credentials",
      reasonCode: "credentials_rejected",
      message: { key: "authInvalidCredentials" },
    };
    const statePath = await runOnce({ twitch: rejected, kick: HEALTHY }, () => ({
      status: "available",
    }));
    const authHealth = await readAuthHealth(statePath);
    expect(authHealth.twitch).toMatchObject({
      status: "invalid_credentials",
      reasonCode: "credentials_rejected",
    });
  });

  it("reports a transient probe failure as unavailable", async () => {
    const transient: PlatformAuthHealth = {
      status: "unavailable",
      reasonCode: "network_unavailable",
      message: { key: "authNetworkUnavailable" },
    };
    const statePath = await runOnce({ twitch: HEALTHY, kick: transient }, () => ({
      status: "available",
    }));
    const authHealth = await readAuthHealth(statePath);
    expect(authHealth.kick).toMatchObject({
      status: "unavailable",
      reasonCode: "network_unavailable",
    });
  });

  it("surfaces an unavailable credential lookup ahead of the probe", async () => {
    const statePath = await runOnce({ twitch: HEALTHY, kick: HEALTHY }, (platform) =>
      platform === "kick" ? { status: "unavailable" } : { status: "available" },
    );
    const authHealth = await readAuthHealth(statePath);
    expect(authHealth.kick).toMatchObject({
      status: "unavailable",
      reasonCode: "credential_lookup_failed",
    });
  });
});

describe("CLI scheduler tick baseline", () => {
  it.each(PLATFORMS)("measures isolated %s heartbeat/discovery overlap", async (platform) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");
    const existingListener = vi.fn();
    process.on("SIGINT", existingListener);
    const sigintListenersBefore = process.listeners("SIGINT");

    try {
      const result = await runCliBaselineCell(dir, platform, "heartbeatOverlap");
      reportBaseline(result);

      expect(result.counts).toEqual({
        adapterOperations: 8,
        campaignDiscovery: 2,
        candidateListings: 2,
        channelChecks: 2,
        heartbeatAttempts: 1,
        heartbeatBlockedByDiscovery: 0,
        discoveryBlockedByHeartbeat: 0,
        // The non-once loop now performs one recovery pass for both providers
        // at startup before the first discovery completes.
        // Tick-owned adapters survive auth, discovery, and commit. Startup
        // recovery and the independent heartbeat path retain their own bundles.
        // Since #593 the startup reconciliation also checks the Twitch
        // channel-points observer, as the extension's startup does. Since #590
        // the one-minute channel-points job fires in this window too. Since
        // #591 the CLI runs both tick jobs, like the extension, so the disabled
        // platform's ticks construct its adapter as well, except for the first
        // one: an account starts with its own platform's only. This watcher has no
        // poll between health commits, so the watch job keeps its one-minute
        // period and adds no wake of its own. The account-progress job builds
        // the enabled platform's adapter once to learn whether it reads any.
        adapterConstructions: platform === "twitch" ? 10 : 8,
        watcherReconciliations: 1,
      });
      expect(result.durationsMs).toEqual({
        discovery: 60,
        selection: 40,
        watcher: 5,
        persistence: 0,
        total: 105,
      });
      expect(JSON.stringify(result)).not.toMatch(/credential|cookie|token|authorization|payload/i);
      expect(process.listeners("SIGINT")).toEqual(sigintListenersBefore);
    } finally {
      process.removeListener("SIGINT", existingListener);
    }
  });

  it.each(PLATFORMS)("measures an idle %s one-shot tick", async (platform) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");
    const result = await runCliBaselineCell(dir, platform, "idle");
    reportBaseline(result);

    // The stacked controller performs five shared-engine loads in both hosts.
    // An account's one-shot run ticks its own platform only, and reads the
    // state once more to report stored subscription waits. The first reported
    // batch also reads the state once to learn the open farming sessions it
    // stamps (farmingSessions.ts).
    expect(result).toEqual({
      host: "cli",
      platform,
      scenario: "idle",
      stateLoads: 7,
      stateSaves: 2,
      counts: {
        adapterOperations: 2,
        campaignDiscovery: 1,
        candidateListings: 0,
        channelChecks: 0,
        heartbeatAttempts: 0,
        heartbeatBlockedByDiscovery: 0,
        discoveryBlockedByHeartbeat: 0,
        // One per tick job, and an account has one.
        adapterConstructions: 1,
        watcherReconciliations: 0,
      },
      durationsMs: {
        discovery: 30,
        selection: 0,
        watcher: 0,
        persistence: 0,
        total: 30,
      },
      outcomeCampaignId: undefined,
    });
  });

  it.each(PLATFORMS)("uses the shared snapshot-driven %s selection lifecycle", async (platform) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");

    const result = await runCliBaselineCell(dir, platform, "stable");
    reportBaseline(result);

    expect(result.counts).toMatchObject({
      // Candidate listing and validation happen once while building the
      // committed discovery snapshot. Core selection adds no provider calls.
      adapterOperations: 4,
      campaignDiscovery: 1,
      candidateListings: 1,
      channelChecks: 1,
      // One per tick job, and an account has one.
      adapterConstructions: 1,
      watcherReconciliations: 1,
    });
    expect(result.outcomeCampaignId).toBe(`${platform}-campaign`);
    expect(result.durationsMs).toEqual({
      discovery: 30,
      selection: 20,
      watcher: 5,
      persistence: 0,
      total: 55,
    });
  });

  it.each(PLATFORMS)("attributes slow %s work with the same controlled clock", async (platform) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");

    const result = await runCliBaselineCell(dir, platform, "slow");
    reportBaseline(result);

    expect(result.durationsMs).toEqual({
      discovery: 300,
      selection: 200,
      watcher: 5,
      persistence: 0,
      total: 505,
    });
  });

  it.each([
    ["twitch", "switch"],
    ["kick", "switch"],
    ["twitch", "higherPriorityUnavailable"],
    ["kick", "higherPriorityUnavailable"],
  ] as const)("measures %s/%s selection work", async (platform, scenario) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");

    const result = await runCliBaselineCell(dir, platform, scenario);
    reportBaseline(result);

    expect(result.outcomeCampaignId).toBe(`${platform}-campaign`);

    expect(result.counts).toMatchObject({
      adapterOperations: scenario === "higherPriorityUnavailable" ? 6 : 4,
      campaignDiscovery: 1,
      candidateListings: scenario === "higherPriorityUnavailable" ? 2 : 1,
      channelChecks: scenario === "higherPriorityUnavailable" ? 2 : 1,
      // One per tick job, and an account has one.
      adapterConstructions: 1,
      watcherReconciliations: 1,
    });
    expect(result.durationsMs).toEqual({
      discovery: 30,
      selection: scenario === "higherPriorityUnavailable" ? 40 : 20,
      watcher: 5,
      persistence: 0,
      total: scenario === "higherPriorityUnavailable" ? 75 : 55,
    });
  });

  it.each(PLATFORMS)("measures a failed %s response", async (platform) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-01T20:00:00.000Z");

    const result = await runCliBaselineCell(dir, platform, "failed");
    reportBaseline(result);

    expect(result.counts).toMatchObject({
      adapterOperations: 2,
      campaignDiscovery: 1,
      candidateListings: 0,
      channelChecks: 0,
    });
    expect(result.durationsMs).toEqual({
      discovery: 30,
      selection: 0,
      watcher: 0,
      persistence: 0,
      total: 30,
    });
  });
});

describe("runLoop disabled platform cleanup", () => {
  it("clears a persisted watch when its platform was disabled between runs", async () => {
    const statePath = join(dir, "state.json");
    await saveState(statePath, {
      ...structuredClone(DEFAULT_STATE),
      campaigns: {
        ...DEFAULT_STATE.campaigns,
        kick: [
          {
            id: "stale-kick-campaign",
            platform: "kick",
            name: "Stale Kick campaign",
            status: "active",
            rewards: [
              {
                id: "stale-kick-reward",
                name: "Stale reward",
                requiredMinutes: 60,
                watchedMinutes: 10,
                status: "in_progress",
              },
            ],
          },
        ],
      },
      sessions: {
        ...DEFAULT_STATE.sessions,
        kick: {
          platform: "kick",
          status: "watching",
          offlineChecks: 0,
          campaignId: "stale-kick-campaign",
          rewardId: "stale-kick-reward",
          channel: { platform: "kick", username: "stale", url: "https://kick.com/stale" },
          watchMode: "tabless",
        },
      },
    });
    const settings = {
      ...DEFAULT_CLI_SETTINGS,
      platform: {
        twitch: { ...DEFAULT_CLI_SETTINGS.platform.twitch, enabled: true },
        kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: false },
      },
    };

    await runLoop({
      settings: settingsDocument(settings),
      statePath,
      ...accountsOn(await fakeTransport({ twitch: HEALTHY, kick: HEALTHY }), PLATFORMS),
      logger: createLogger("error"),
      once: true,
      checkCredentialAvailability: async () => ({ status: "available" }),
    });

    const state = JSON.parse(
      await readFile(accountFile(statePath, "kick", "state"), "utf8"),
    ) as SchedulerState;
    expect(state.campaigns.kick).toEqual([]);
    expect(state.sessions.kick).toMatchObject({
      status: "paused",
      reasonCode: "platform_disabled",
    });
    expect(state.sessions.kick.channel).toBeUndefined();
  });
});

describe("runLoop interval baseline", () => {
  it("cleans persisted sessions when both CLI platforms are disabled", async () => {
    let state = structuredClone(DEFAULT_STATE);
    state.sessions.twitch = {
      ...state.sessions.twitch,
      status: "watching",
      channel: { platform: "twitch", username: "old", url: "https://twitch.tv/old" },
    };
    const transport = await fakeTransport({ twitch: HEALTHY, kick: HEALTHY });
    const running = runLoop({
      settings: settingsDocument({
        ...DEFAULT_CLI_SETTINGS,
        platform: {
          twitch: { ...DEFAULT_CLI_SETTINGS.platform.twitch, enabled: false },
          kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: false },
        },
      }),
      statePath: join(dir, "disabled-state.json"),
      ...accountsOn(transport),
      logger: createLogger("error"),
      storage: loopStorage({
        state: {
          load: async () => state,
          save: async (next) => {
            state = next;
          },
        },
      }),
    });
    try {
      await vi.waitFor(() => expect(state.sessions.twitch.status).toBe("paused"));
      expect(state.sessions.twitch.channel).toBeUndefined();
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("bounds alarm ticks across multiple intervals while the other platform progresses", async () => {
    vi.useFakeTimers();
    let state = structuredClone(DEFAULT_STATE);
    const pendingRefresh = deferred<DropCampaign[]>();
    let refreshCalls = 0;
    const twitch = fakeAdapter("twitch", HEALTHY);
    twitch.refreshCampaigns = vi.fn(async () => {
      refreshCalls += 1;
      return refreshCalls === 1 ? [] : pendingRefresh.promise;
    });
    const kick = fakeAdapter("kick", HEALTHY);
    kick.refreshCampaigns = vi.fn(kick.refreshCampaigns);
    const logger = createLogger("error");
    logger.log = vi.fn();
    const transport: TransportHandle = {
      adapters: { twitch, kick },
      createAdapter: (platform) => ({
        adapter: platform === "twitch" ? twitch : kick,
        ...resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility, {
          host: "cli",
          twitchIdentity: "web",
        }),
      }),
      createAdapters: () => ({
        adapters: { twitch, kick },
        ...resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility, {
          host: "cli",
          twitchIdentity: "web",
        }),
      }),
      dispose: vi.fn(async () => undefined),
    };
    const settings = {
      ...DEFAULT_CLI_SETTINGS,
      pollIntervalMinutes: 1,
      platform: {
        twitch: { ...DEFAULT_CLI_SETTINGS.platform.twitch, enabled: true },
        kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: true },
      },
    };

    const running = runLoop({
      settings: settingsDocument(settings),
      statePath: join(dir, "interval-state.json"),
      storage: loopStorage({
        state: {
          load: async () => state,
          save: async (next) => {
            state = next;
          },
        },
      }),
      ...accountsOn(transport, PLATFORMS),
      logger,
      checkCredentialAvailability: async () => ({ status: "available" }),
    });
    await vi.waitFor(() => expect(refreshCalls).toBe(1));

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(refreshCalls).toBe(2));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(refreshCalls).toBe(2);
    await vi.waitFor(() => expect(kick.refreshCampaigns).toHaveBeenCalledTimes(6));

    pendingRefresh.resolve([]);
    await vi.waitFor(() => expect(refreshCalls).toBe(3));
    await vi.waitFor(() =>
      expect(logger.log).toHaveBeenCalledWith(
        "debug",
        expect.stringMatching(/Tick #3 finished/),
        "twitch",
      ),
    );
    const starts = vi
      .mocked(logger.log)
      .mock.calls.filter(
        ([, message, platform]) => platform === "twitch" && /Tick #\d+ started/.test(message),
      );
    expect(starts).toHaveLength(3);
    expect(starts.every(([, message]) => message.includes("trigger=alarm"))).toBe(true);
    process.emit("SIGTERM");
    await running;
  });
});

const HEARTBEAT_TEST_START = new Date("2026-09-02T12:00:00.000Z");
const HEARTBEAT_TEST_CHANNEL: ChannelCandidate = {
  platform: "twitch",
  username: "heartbeat-creator",
  url: "https://www.twitch.tv/heartbeat-creator",
  broadcastId: "heartbeat-broadcast",
};
const HEARTBEAT_TEST_CAMPAIGN: DropCampaign = {
  id: "heartbeat-campaign",
  platform: "twitch",
  name: "Heartbeat campaign",
  status: "active",
  rewards: [
    {
      id: "heartbeat-reward",
      name: "Heartbeat reward",
      requiredMinutes: 60,
      watchedMinutes: 10,
      status: "in_progress",
    },
  ],
};

function fakeHeartbeatWatcher(
  tick: () => Promise<HeartbeatResult> = async () => ({ ok: true, live: true }),
): TablessWatchController & { tick: ReturnType<typeof vi.fn> } {
  const watcher = {
    platform: "twitch" as const,
    channelUrl: undefined as string | undefined,
    start: vi.fn(async (channel: ChannelCandidate) => {
      watcher.channelUrl = channel.url;
    }),
    tick: vi.fn(tick),
    drainEvents: vi.fn(() => []),
    stop: vi.fn(async () => {
      watcher.channelUrl = undefined;
    }),
  };
  return watcher;
}

interface HeartbeatDriverHarnessOptions {
  campaignSearchBackoffs?: SchedulerState["campaignSearchBackoffs"];
  selectCandidates?: PlatformAdapter["selectCandidateChannel"];
  listCandidates?: PlatformAdapter["listCandidateChannels"];
  checkAuthHealth?: PlatformAdapter["checkAuthHealth"];
  onStateSave?: (statePath: string, state: SchedulerState) => Promise<void>;
  refreshCampaigns?: (call: number) => Promise<DropCampaign[]>;
  heartbeat?: () => Promise<HeartbeatResult>;
  beforeLoadState?: () => Promise<void> | undefined;
  dispose?: () => Promise<void>;
  beforeCreateAdapter?: (platform: Platform) => void;
  logger?: Logger;
  once?: boolean;
  stopSignal?: AbortSignal;
  claimChannelPoints?: PlatformAdapter["claimChannelPoints"];
  watchStreaks?: PlatformAdapter["watchStreaks"];
  twitchSettings?: Partial<typeof DEFAULT_CLI_SETTINGS.platform.twitch>;
}

async function startHeartbeatDriver(options: HeartbeatDriverHarnessOptions = {}) {
  const statePath = join(dir, "heartbeat-driver-state.json");
  const session: WatchSession = {
    platform: "twitch",
    status: "watching",
    offlineChecks: 0,
    watchMode: "tabless",
    channel: HEARTBEAT_TEST_CHANNEL,
    campaignId: HEARTBEAT_TEST_CAMPAIGN.id,
    rewardId: HEARTBEAT_TEST_CAMPAIGN.rewards[0]!.id,
  };
  const contextKey = heartbeatContextKey(session);
  if (!contextKey) throw new Error("Expected a complete heartbeat test session");
  session.tablessHeartbeat = {
    generation: 1,
    contextKey,
    nextDueAt: new Date(HEARTBEAT_TEST_START.getTime() + 60_000).toISOString(),
  };
  // Keep storage on the promise queue so advancing the fake clock also lets
  // these jobs commit. File I/O would require a separate completion barrier.
  let state: SchedulerState = {
    ...structuredClone(DEFAULT_STATE),
    campaignSearchBackoffs: options.campaignSearchBackoffs,
    authHealth: {
      ...DEFAULT_STATE.authHealth,
      twitch: HEALTHY,
    },
    campaigns: {
      ...DEFAULT_STATE.campaigns,
      twitch: [HEARTBEAT_TEST_CAMPAIGN],
    },
    sessions: {
      ...DEFAULT_STATE.sessions,
      twitch: session,
    },
  };

  let refreshCalls = 0;
  const discoveryStarted = deferred<void>();
  const watcher = fakeHeartbeatWatcher(options.heartbeat);
  const twitch = fakeAdapter("twitch", HEALTHY);
  twitch.supportsTabless = true;
  twitch.createTablessWatcher = () => watcher;
  if (options.checkAuthHealth) twitch.checkAuthHealth = options.checkAuthHealth;
  if (options.claimChannelPoints) twitch.claimChannelPoints = options.claimChannelPoints;
  if (options.watchStreaks) {
    Object.assign(twitch, { watchStreaks: options.watchStreaks });
    twitch.checkAuthHealth = async () => ({ ...HEALTHY, accountId: "42" });
  }
  twitch.refreshCampaigns = vi.fn(async () => {
    refreshCalls += 1;
    discoveryStarted.resolve();
    return options.refreshCampaigns?.(refreshCalls) ?? [HEARTBEAT_TEST_CAMPAIGN];
  });
  // The restart reconciliation pauses the seeded watch (#593), so the first
  // tick selects it again from discovery.
  if (options.selectCandidates) twitch.selectCandidateChannel = options.selectCandidates;
  twitch.listCandidateChannels =
    options.listCandidates ?? vi.fn(async () => [HEARTBEAT_TEST_CHANNEL]);
  twitch.checkChannel = vi.fn(
    async (candidate: ChannelCandidate): Promise<ChannelCheck> => ({
      live: true,
      categoryMatches: true,
      campaignMatches: true,
      candidate,
    }),
  );
  const kick = fakeAdapter("kick", HEALTHY);
  const compatibility = resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility, {
    host: "cli",
    twitchIdentity: "web",
  });
  const adapterFor = (platform: Platform): PlatformAdapter =>
    platform === "twitch" ? twitch : kick;
  const transport: TransportHandle = {
    adapters: { twitch, kick },
    createAdapter: (platform) => {
      options.beforeCreateAdapter?.(platform);
      return { adapter: adapterFor(platform), ...compatibility };
    },
    createAdapters: () => ({ adapters: { twitch, kick }, ...compatibility }),
    dispose: vi.fn(options.dispose ?? (async () => undefined)),
  };
  const settings = {
    ...DEFAULT_CLI_SETTINGS,
    pollIntervalMinutes: 7,
    platform: {
      twitch: {
        ...DEFAULT_CLI_SETTINGS.platform.twitch,
        ...options.twitchSettings,
        enabled: true,
      },
      kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: false },
    },
  };
  const running = runLoop({
    settings: settingsDocument(settings),
    statePath,
    storage: loopStorage({
      state: {
        load: async () => {
          await options.beforeLoadState?.();
          return state;
        },
        save: async (next) => {
          await options.onStateSave?.(statePath, next);
          state = next;
        },
      },
    }),
    ...accountsOn(transport),
    logger: options.logger ?? createLogger("error"),
    checkCredentialAvailability: async () => ({ status: "available" }),
    ...(options.once ? { once: true } : {}),
    ...(options.stopSignal ? { stopSignal: options.stopSignal } : {}),
  });
  // Diagnostics restoration still uses real I/O before the first job starts.
  await discoveryStarted.promise;
  await vi.advanceTimersByTimeAsync(0);
  return { running, statePath, readState: () => state, transport, twitch, watcher };
}

describe("runLoop heartbeat driver", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(HEARTBEAT_TEST_START);
  });

  it.each([false, true])(
    "starts the pinned watch without looking up lower-ranked campaigns (saved backoff: %s)",
    async (saved) => {
      const calls: string[] = [];
      const { running, readState, watcher } = await startHeartbeatDriver({
        campaignSearchBackoffs: saved
          ? {
              twitch: {
                campaignId: "pinned",
                retryAt: new Date(Date.now() + 300_000).toISOString(),
                fingerprint: "old",
              },
            }
          : undefined,
        twitchSettings: { campaignPins: ["pinned"] },
        selectCandidates: async (channels) => ({ channel: channels[0], checked: channels.length }),
        refreshCampaigns: async () => [
          HEARTBEAT_TEST_CAMPAIGN,
          { ...HEARTBEAT_TEST_CAMPAIGN, id: "pinned" },
        ],
        listCandidates: async ({ id }) => {
          calls.push(id);
          return [HEARTBEAT_TEST_CHANNEL];
        },
      });
      try {
        expect(calls).toEqual(["pinned"]);
        expect(readState().sessions.twitch.campaignId).toBe("pinned");
        expect(readState().campaigns.twitch).toHaveLength(2);
        expect(watcher.start).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(7 * 60_000);
        expect(calls).toEqual(["pinned", "pinned"]);
        expect(watcher.start).toHaveBeenCalledOnce();
      } finally {
        process.emit("SIGTERM");
        await running;
      }
    },
  );

  it.each([
    { expiring: ["first"], refreshes: 2 },
    { expiring: ["first", "second"], refreshes: 3 },
  ])("reads on when the choices $expiring expire before the tick makes them", async (test) => {
    const { expiring, refreshes } = test;
    const hours = (count: number) => HEARTBEAT_TEST_START.getTime() + count * 3_600_000;
    const select = scheduler.selectWatchTargetFromSnapshot;
    const spy = vi
      .spyOn(scheduler, "selectWatchTargetFromSnapshot")
      .mockImplementation(async (input) => {
        const result = await select(input);
        const { action, campaign } = result.decision;
        const chosen = expiring.indexOf(campaign?.id ?? "");
        // Each ends two hours after the one before it, and here once it is chosen.
        if (action === "watch" && chosen >= 0) vi.setSystemTime(hours(2 * chosen + 2.5));
        return result;
      });
    const { running, readState, watcher, twitch } = await startHeartbeatDriver({
      twitchSettings: { campaignPins: expiring },
      refreshCampaigns: async () => [
        ...expiring.map((id, index) => ({
          ...HEARTBEAT_TEST_CAMPAIGN,
          id,
          endsAt: new Date(hours(2 * index + 2)).toISOString(),
        })),
        HEARTBEAT_TEST_CAMPAIGN,
      ],
    });
    try {
      expect(spy).toHaveBeenCalled();
      expect(readState().sessions.twitch.campaignId).toBe(HEARTBEAT_TEST_CAMPAIGN.id);
      expect(watcher.start).toHaveBeenCalledOnce();
      // All in the same tick.
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(refreshes);
    } finally {
      spy.mockRestore();
      process.emit("SIGTERM");
      await running;
    }
  });

  it("waits for a higher priority repeat window opening during a directory read", async () => {
    const calls: string[] = [];
    const { running, readState, watcher } = await startHeartbeatDriver({
      refreshCampaigns: async () => [
        { ...HEARTBEAT_TEST_CAMPAIGN, endsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
        {
          ...HEARTBEAT_TEST_CAMPAIGN,
          id: "daily",
          endsAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
          rewards: [
            ...HEARTBEAT_TEST_CAMPAIGN.rewards,
            {
              ...HEARTBEAT_TEST_CAMPAIGN.rewards[0]!,
              id: "repeat",
              repeat: { times: 6, grantCount: 1 },
              availableFrom: new Date(Date.now() + 30_000).toISOString(),
            },
          ],
        },
      ],
      listCandidates: async ({ id }) => {
        calls.push(id);
        if (calls.length === 1) vi.setSystemTime(Date.now() + 40_000);
        return [HEARTBEAT_TEST_CHANNEL];
      },
    });
    try {
      expect(calls).toEqual([HEARTBEAT_TEST_CAMPAIGN.id, "daily"]);
      expect(readState().sessions.twitch.campaignId).toBe("daily");
      expect(watcher.start).toHaveBeenCalledOnce();
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("passes over an offline pin to the first live one, whatever is wrong below it", async () => {
    const calls: string[] = [];
    const { running, readState, watcher } = await startHeartbeatDriver({
      twitchSettings: { campaignPins: ["offline", "live", "later"] },
      refreshCampaigns: async () =>
        ["later", "live", "offline"].map((id) => ({
          ...HEARTBEAT_TEST_CAMPAIGN,
          id,
        })),
      listCandidates: async ({ id }) => {
        calls.push(id);
        if (id === "later") throw new Error("Directory unavailable");
        return id === "live" ? [HEARTBEAT_TEST_CHANNEL] : [];
      },
    });
    try {
      expect(calls).toEqual(["offline", "live"]);
      expect(readState().sessions.twitch.campaignId).toBe("live");
      expect(watcher.start).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.tick).toHaveBeenCalledOnce();
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("waits for Watchlist discovery when the user ranks it before Drops", async () => {
    const slow = deferred<ChannelCandidate[]>();
    const { running, watcher } = await startHeartbeatDriver({
      twitchSettings: {
        watchSourcePriority: ["watchlist", "drops"],
        watchlistChannels: ["preferred"],
      },
      refreshCampaigns: async () => [
        HEARTBEAT_TEST_CAMPAIGN,
        { ...HEARTBEAT_TEST_CAMPAIGN, id: "later" },
      ],
      listCandidates: async ({ id }) => (id === "later" ? slow.promise : [HEARTBEAT_TEST_CHANNEL]),
    });
    try {
      expect(watcher.start).not.toHaveBeenCalled();
      slow.resolve([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(watcher.channelUrl).toContain("preferred");
    } finally {
      slow.resolve([]);
      process.emit("SIGTERM");
      await running;
    }
  });

  it("cancels the channel scan on shutdown without starting a watch", async () => {
    const slow = deferred<ChannelCandidate[]>();
    let scan: AbortSignal | undefined;
    const { running, watcher } = await startHeartbeatDriver({
      twitchSettings: { campaignPins: ["first"] },
      refreshCampaigns: async () => [
        { ...HEARTBEAT_TEST_CAMPAIGN, id: "first" },
        HEARTBEAT_TEST_CAMPAIGN,
      ],
      listCandidates: async ({ id }, options) => {
        if (id === "first") return [];
        scan = options?.signal;
        scan?.addEventListener("abort", () => slow.resolve([]), { once: true });
        return slow.promise;
      },
    });
    try {
      expect(watcher.start).not.toHaveBeenCalled();
      expect(scan?.aborted).toBe(false);
    } finally {
      process.emit("SIGTERM");
      await vi.advanceTimersByTimeAsync(0);
      slow.resolve([]);
      await running;
    }
    expect(scan?.aborted).toBe(true);
    expect(watcher.start).not.toHaveBeenCalled();
  });

  it("attempts heartbeats every minute independently of the seven-minute discovery period", async () => {
    const { running, readState, twitch, watcher } = await startHeartbeatDriver();
    try {
      expect(watcher.start).toHaveBeenCalledOnce();
      expect(watcher.tick).not.toHaveBeenCalled();
      expect(readState().sessions.twitch.lastCheckedAt).toBe(HEARTBEAT_TEST_START.toISOString());

      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.tick).toHaveBeenCalledTimes(1);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(1);
      expect(readState().sessions.twitch.lastHeartbeatOk).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.tick).toHaveBeenCalledTimes(2);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(1);
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  // Behavior change (#593): a CLI start runs the shared restart
  // reconciliation, so the previous process's watch is paused rather than
  // recovered from its persisted heartbeat cadence.
  it("pauses the previous process's watch at startup and sends it no heartbeat before discovery re-selects it", async () => {
    const blockedDiscovery = deferred<DropCampaign[]>();
    vi.setSystemTime(new Date("2026-09-02T12:01:00.000Z"));
    const { running, readState, transport, twitch, watcher } = await startHeartbeatDriver({
      refreshCampaigns: async () => blockedDiscovery.promise,
    });

    try {
      const state = readState();
      expect(state.sessions.twitch).toMatchObject({
        status: "paused",
        reasonCode: "runtime_restart",
      });
      expect(state.sessions.twitch.channel).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
      expect(watcher.start).not.toHaveBeenCalled();
      expect(watcher.tick).not.toHaveBeenCalled();
    } finally {
      process.emit("SIGTERM");
      try {
        // The blocked discovery holds the shutdown drain until its timeout.
        await vi.advanceTimersByTimeAsync(5_000);
        await running;
      } finally {
        blockedDiscovery.resolve([HEARTBEAT_TEST_CAMPAIGN]);
      }
    }
    expect(transport.dispose).toHaveBeenCalledOnce();
  });

  // Behavior change (#590): the CLI runs the one-minute channel-points job, like
  // the extension. It used to claim channel points only as a side effect of a
  // tick, at the seven-minute poll interval.
  it("claims channel points every minute, independently of the seven-minute discovery period", async () => {
    const claimChannelPoints = vi.fn(async () => false);
    const { running, twitch } = await startHeartbeatDriver({ claimChannelPoints });
    try {
      // The first tick claims as part of its watch.
      expect(claimChannelPoints).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(claimChannelPoints).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(claimChannelPoints).toHaveBeenCalledTimes(3);
      expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
      expect(claimChannelPoints).toHaveBeenLastCalledWith(
        expect.objectContaining({ username: "heartbeat-creator" }),
        { signal: expect.any(AbortSignal), onBalance: expect.any(Function) },
      );
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("sends no second channel-points request while one is still running", async () => {
    const pending = deferred<boolean>();
    let calls = 0;
    const claimChannelPoints = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? false : await pending.promise;
    });
    const { running, twitch } = await startHeartbeatDriver({ claimChannelPoints });
    try {
      expect(claimChannelPoints).toHaveBeenCalledOnce();
      // The job's claim is held open, so later job fires and the next tick
      // find it running and send nothing.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(claimChannelPoints).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(2);
      expect(claimChannelPoints).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(false);
      process.emit("SIGTERM");
      await running;
    }
  });

  it("attempts a due heartbeat while discovery is blocked", async () => {
    const blockedDiscovery = deferred<DropCampaign[]>();
    const { running, readState, twitch, watcher } = await startHeartbeatDriver({
      refreshCampaigns: async (call) =>
        call === 1 ? [HEARTBEAT_TEST_CAMPAIGN] : blockedDiscovery.promise,
    });
    try {
      for (let minute = 1; minute <= 7; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(watcher.tick).toHaveBeenCalledTimes(minute);
        expect(readState().sessions.twitch.tablessHeartbeat?.nextDueAt).toBe(
          new Date(HEARTBEAT_TEST_START.getTime() + (minute + 1) * 60_000).toISOString(),
        );
      }

      const seventhMinute = new Date(HEARTBEAT_TEST_START.getTime() + 7 * 60_000).toISOString();
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(2);
      expect(readState().sessions.twitch.lastHeartbeatAt).toBe(seventhMinute);
      expect(readState().sessions.twitch.lastCheckedAt).toBe(HEARTBEAT_TEST_START.toISOString());
      blockedDiscovery.resolve([HEARTBEAT_TEST_CAMPAIGN]);
      await vi.advanceTimersByTimeAsync(0);
      expect(readState().sessions.twitch.lastCheckedAt).toBe(seventhMinute);
      expect(readState().sessions.twitch.tablessHeartbeat?.nextDueAt).toBe(
        new Date(HEARTBEAT_TEST_START.getTime() + 8 * 60_000).toISOString(),
      );
    } finally {
      blockedDiscovery.resolve([HEARTBEAT_TEST_CAMPAIGN]);
      process.emit("SIGTERM");
      await running;
    }
  });

  it("runs seven-minute discovery while a heartbeat is blocked", async () => {
    const blockedHeartbeat = deferred<HeartbeatResult>();
    const { running, readState, twitch, watcher } = await startHeartbeatDriver({
      heartbeat: () => blockedHeartbeat.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.tick).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(2);
      expect(watcher.tick).toHaveBeenCalledOnce();
      expect(readState().sessions.twitch.lastCheckedAt).toBe(
        new Date(HEARTBEAT_TEST_START.getTime() + 7 * 60_000).toISOString(),
      );
      blockedHeartbeat.resolve({ ok: true, live: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(readState().sessions.twitch.lastHeartbeatOk).toBe(true);
    } finally {
      blockedHeartbeat.resolve({ ok: true, live: true });
      process.emit("SIGTERM");
      await running;
    }
  });

  it("logs heartbeat driver errors independently and continues discovery", async () => {
    let failAdapterCreation = false;
    const logger: Logger = {
      level: "debug",
      log: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { running, twitch, watcher } = await startHeartbeatDriver({
      logger,
      beforeCreateAdapter: (platform) => {
        if (failAdapterCreation && platform === "twitch") {
          throw new Error("heartbeat adapter failed");
        }
      },
    });
    try {
      failAdapterCreation = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(logger.error).toHaveBeenCalledWith("heartbeat adapter failed", "twitch/heartbeat");
      expect(watcher.tick).not.toHaveBeenCalled();

      failAdapterCreation = false;
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(2);
      expect(logger.error).not.toHaveBeenCalledWith(expect.any(String), "twitch/tick");
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("drains a reserved heartbeat commit before disposing the transport", async () => {
    const stop = new AbortController();
    const heartbeat = deferred<HeartbeatResult>();
    const finishRead = deferred<void>();
    const beforeLoadState = vi.fn<() => Promise<void> | undefined>();
    let writeFinished = false;
    const { running, readState, statePath, transport, watcher } = await startHeartbeatDriver({
      heartbeat: () => heartbeat.promise,
      beforeLoadState,
      onStateSave: async (path, state) => {
        if (!state.sessions.twitch.lastHeartbeatAt) return;
        await saveState(path, state);
        writeFinished = true;
      },
      dispose: async () => {
        expect(writeFinished).toBe(true);
      },
      stopSignal: stop.signal,
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.tick).toHaveBeenCalledOnce();
      // The other minute jobs have finished. Hold the heartbeat transaction's
      // read, after it reserves the result commit but before it starts a save.
      beforeLoadState.mockClear().mockReturnValueOnce(finishRead.promise);
      heartbeat.resolve({ ok: true, live: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(beforeLoadState).toHaveBeenCalledOnce();
      expect(readState().sessions.twitch.lastHeartbeatAt).toBeUndefined();

      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.dispose).not.toHaveBeenCalled();
    } finally {
      heartbeat.resolve({ ok: true, live: true });
      stop.abort();
      finishRead.resolve();
      await running;
    }

    expect(transport.dispose).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(statePath, "utf8"))).toMatchObject({
      sessions: { twitch: { lastHeartbeatOk: true } },
    });
  });

  it("does not start a state write from an alarm tick after shutdown", async () => {
    const stop = new AbortController();
    const authProbe = deferred<PlatformAuthHealth>();
    const finishRead = deferred<void>();
    const beforeLoadState = vi.fn<() => Promise<void> | undefined>();
    const checkAuthHealth = vi
      .fn(async () => HEALTHY)
      .mockImplementationOnce(async () => HEALTHY)
      .mockImplementationOnce(() => authProbe.promise);
    const onStateSave = vi.fn(async () => {});
    const { running } = await startHeartbeatDriver({
      beforeLoadState,
      checkAuthHealth,
      onStateSave,
      stopSignal: stop.signal,
    });

    try {
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(checkAuthHealth).toHaveBeenCalledTimes(2);
      // The tick passed its abort check by the time the commit reads storage.
      beforeLoadState.mockClear().mockReturnValueOnce(finishRead.promise);
      authProbe.resolve(HEALTHY);
      await vi.advanceTimersByTimeAsync(0);
      expect(beforeLoadState).toHaveBeenCalledOnce();

      stop.abort();
      // The blocked tick holds the bounded shutdown drain until it times out.
      await vi.advanceTimersByTimeAsync(5_000);
      await running;
      const savesAtShutdown = onStateSave.mock.calls.length;
      finishRead.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(onStateSave).toHaveBeenCalledTimes(savesAtShutdown);
    } finally {
      authProbe.resolve(HEALTHY);
      stop.abort();
      finishRead.resolve();
      await running;
    }
  });

  it("clears both recurring drivers before transport disposal on SIGTERM", async () => {
    const disposeStarted = deferred<void>();
    const finishDispose = deferred<void>();
    const { running, twitch, watcher } = await startHeartbeatDriver({
      dispose: async () => {
        disposeStarted.resolve();
        await finishDispose.promise;
      },
    });

    process.emit("SIGTERM");
    await disposeStarted.promise;
    try {
      // The diagnostics writer may have one pending flush during disposal.
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(twitch.refreshCampaigns).toHaveBeenCalledTimes(1);
      expect(watcher.tick).not.toHaveBeenCalled();
    } finally {
      finishDispose.resolve();
      await running;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes only its own SIGINT and SIGTERM listeners after shutdown", async () => {
    const existingSigint = vi.fn();
    const existingSigterm = vi.fn();
    process.on("SIGINT", existingSigint);
    process.on("SIGTERM", existingSigterm);
    const sigintListenersBefore = process.listeners("SIGINT");
    const sigtermListenersBefore = process.listeners("SIGTERM");
    const removeRunListeners = () => {
      for (const listener of process.listeners("SIGINT")) {
        if (!sigintListenersBefore.includes(listener)) process.removeListener("SIGINT", listener);
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigtermListenersBefore.includes(listener)) process.removeListener("SIGTERM", listener);
      }
    };

    try {
      const { running } = await startHeartbeatDriver();
      process.emit("SIGTERM");
      await running;

      expect(process.listeners("SIGINT")).toEqual(sigintListenersBefore);
      expect(process.listeners("SIGTERM")).toEqual(sigtermListenersBefore);
      expect(existingSigterm).toHaveBeenCalledOnce();
      expect(existingSigint).not.toHaveBeenCalled();
    } finally {
      removeRunListeners();
      process.removeListener("SIGINT", existingSigint);
      process.removeListener("SIGTERM", existingSigterm);
    }
  });

  it("removes only its own signal listeners when shutdown disposal rejects", async () => {
    const existingSigint = vi.fn();
    const existingSigterm = vi.fn();
    process.on("SIGINT", existingSigint);
    process.on("SIGTERM", existingSigterm);
    const sigintListenersBefore = process.listeners("SIGINT");
    const sigtermListenersBefore = process.listeners("SIGTERM");
    const removeRunListeners = () => {
      for (const listener of process.listeners("SIGINT")) {
        if (!sigintListenersBefore.includes(listener)) process.removeListener("SIGINT", listener);
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigtermListenersBefore.includes(listener)) process.removeListener("SIGTERM", listener);
      }
    };

    try {
      const { running } = await startHeartbeatDriver({
        dispose: async () => {
          throw new Error("transport disposal failed");
        },
      });
      const rejected = expect(running).rejects.toThrow("transport disposal failed");

      process.emit("SIGTERM");
      await rejected;
      expect(process.listeners("SIGINT")).toEqual(sigintListenersBefore);
      expect(process.listeners("SIGTERM")).toEqual(sigtermListenersBefore);
      expect(existingSigterm).toHaveBeenCalledOnce();
      expect(existingSigint).not.toHaveBeenCalled();
    } finally {
      removeRunListeners();
      process.removeListener("SIGINT", existingSigint);
      process.removeListener("SIGTERM", existingSigterm);
    }
  });

  const streakSource = (read: () => Promise<WatchStreakEntry[]>) => ({
    limits: { creditedChannels: 2, confirmAfterEvents: 4 },
    read: vi.fn(async () => ({ accountId: "42", entries: await read() })),
    findStreams: vi.fn(async () => []),
    sendEvent: vi.fn(async () => undefined),
  });
  const DUE_STREAK: WatchStreakEntry = {
    channelId: "900",
    login: "creator",
    count: 4,
    due: true,
    stream: { broadcastId: "b1" },
  };

  it("keeps a watch streak while farming, beside the heartbeat", async () => {
    const watchStreaks = streakSource(async () => [DUE_STREAK]);
    const { running, watcher } = await startHeartbeatDriver({
      watchStreaks,
      twitchSettings: { watchStreakChannels: ["creator"] },
    });
    try {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(watchStreaks.read).toHaveBeenCalledTimes(1);
      expect(watchStreaks.sendEvent).toHaveBeenCalledTimes(3);
      expect(watcher.tick).toHaveBeenCalledTimes(3);
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("says nothing above debug when the streak list cannot be read", async () => {
    const watchStreaks = streakSource(async () => {
      throw new Error("no list");
    });
    const logger = createLogger("error");
    const loud = [vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
    const { running, readState } = await startHeartbeatDriver({ watchStreaks, logger });
    try {
      await vi.advanceTimersByTimeAsync(12 * 60_000);
      expect(watchStreaks.read.mock.calls.length).toBeGreaterThan(1);
      for (const spy of loud) expect(spy).not.toHaveBeenCalled();
      expect(readState().authHealth.twitch.status).toBe("healthy");
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("keeps no watch streaks in once mode", async () => {
    const watchStreaks = streakSource(async () => [DUE_STREAK]);
    const { running } = await startHeartbeatDriver({
      watchStreaks,
      twitchSettings: { watchStreakChannels: ["creator"] },
      once: true,
    });
    await running;
    expect(watchStreaks.read).not.toHaveBeenCalled();
    expect(watchStreaks.sendEvent).not.toHaveBeenCalled();
  });

  it("runs one discovery tick without starting recurring drivers in once mode", async () => {
    const { running, transport, twitch, watcher } = await startHeartbeatDriver({ once: true });
    await running;

    expect(twitch.refreshCampaigns).toHaveBeenCalledOnce();
    expect(watcher.tick).not.toHaveBeenCalled();
    expect(transport.dispose).toHaveBeenCalledOnce();
    // The tick started a tabless watcher (a Kick one holds its own WebSocket
    // and handshake timer), so the run stops it before releasing the transport.
    expect(watcher.stop).toHaveBeenCalledOnce();
    expect(vi.mocked(watcher.stop).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(transport.dispose).mock.invocationCallOrder[0]!,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
