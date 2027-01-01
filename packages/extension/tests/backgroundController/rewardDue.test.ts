import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KICK_ALARM_NAME,
  KICK_REWARD_DUE_ALARM_NAME,
  TWITCH_ALARM_NAME,
  TWITCH_REWARD_DUE_ALARM_NAME,
} from "@lurkloot/core/controller";
import type {
  DropCampaign,
  ExtensionSettings,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { allDiagnostics, deferred, harness } from "../helpers/backgroundController";

// The reads of a watched reward that is about to be full, and the one tick they
// ask for. Every clock here is fake: a simulated day takes a second or two.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP = 5_000;
const POLL_JOB = { twitch: TWITCH_ALARM_NAME, kick: KICK_ALARM_NAME };
const DUE_JOB = { twitch: TWITCH_REWARD_DUE_ALARM_NAME, kick: KICK_REWARD_DUE_ALARM_NAME };

interface WorldOptions {
  platform?: Platform;
  settings?: Partial<ExtensionSettings>;
  enabled?: boolean;
  // Minutes of watching each reward of the campaign takes. Twitch counts them
  // from the claim of the one before. Kick has one counter for the campaign,
  // which goes on while a full reward waits.
  rewards?: number[];
  // The platform reports minutes this late.
  lagMs?: number;
  // The platform stops counting at this many minutes of a reward.
  stopsAt?: number;
  // The platform refuses a claim until the reward has been full this long.
  refuseForMs?: number;
  // Where the first reward stands when the world starts.
  watchedMinutes?: number;
  initialState?: SchedulerState;
  // The browser runs the job this late.
  jobDelayMs?: number;
}

// A platform that counts watch time, and a host that runs its two timers.
function world({
  platform = "twitch",
  settings = {},
  enabled = true,
  rewards = [30, 30],
  lagMs = 0,
  stopsAt = Number.POSITIVE_INFINITY,
  refuseForMs = 0,
  watchedMinutes = 0,
  initialState,
  jobDelayMs = 0,
}: WorldOptions = {}) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const armed: string[] = [];
  const env = harness(
    {
      ...DEFAULT_SETTINGS,
      ...settings,
      platform: {
        ...DEFAULT_SETTINGS.platform,
        twitch: {
          ...DEFAULT_SETTINGS.platform.twitch,
          enabled: enabled && platform === "twitch",
        },
        kick: {
          ...DEFAULT_SETTINGS.platform.kick,
          enabled: enabled && platform === "kick",
          watchlistChannels: [],
        },
      },
    },
    {
      initialState,
      createAlarm: async (name, schedule) => {
        if (name !== DUE_JOB[platform] || !("when" in schedule)) return;
        armed.push(name);
        clearTimeout(timers.get(name));
        timers.set(
          name,
          setTimeout(
            () => void env.controller.runJob(name),
            schedule.when + jobDelayMs - Date.now(),
          ),
        );
      },
      clearAlarm: async (name) => {
        clearTimeout(timers.get(name));
        return timers.delete(name);
      },
    },
  );
  const adapter = env[platform];
  const pollMs = env.settings.pollIntervalMinutes * MINUTE;
  const oneCounter = platform === "kick";
  // What the platform says each reward requires.
  const required = rewards.map((minutes, position) =>
    oneCounter ? rewards.slice(0, position + 1).reduce((sum, each) => sum + each) : minutes,
  );
  // Watched milliseconds on the counter, as they stood at each moment.
  const history: Array<{ at: number; index: number; ms: number }> = [];
  let index = 0;
  let watchedMs = watchedMinutes * MINUTE;
  let fullSince: number | undefined;
  let fullMs = 0;
  const claims: Array<{ at: number; granted: boolean }> = [];
  const ticks: number[] = [];

  const reported = (reward: number) => {
    if (reward < index) return required[reward]!;
    const seen = history.filter(({ at }) => at <= Date.now() - lagMs).at(-1);
    const ms = lagMs === 0 ? watchedMs : oneCounter || seen?.index === index ? (seen?.ms ?? 0) : 0;
    return oneCounter || reward === index
      ? Math.min(required[reward]!, Math.floor(ms / MINUTE))
      : 0;
  };
  const campaigns = (): DropCampaign[] => [
    {
      id: "campaign",
      platform,
      name: "Campaign",
      status: "active",
      rewards: required.map((requiredMinutes, position) => ({
        id: `reward-${position}`,
        name: `Reward ${position}`,
        requiredMinutes,
        watchedMinutes: reported(position),
        status:
          position < index
            ? ("claimed" as const)
            : reported(position) >= requiredMinutes
              ? ("claimable" as const)
              : ("in_progress" as const),
      })),
    },
  ];
  const refreshCampaigns = vi.fn(async () => {
    ticks.push(Date.now());
    return campaigns();
  });
  const claimReward = vi.fn(async () => {
    const granted = fullSince !== undefined && Date.now() - fullSince >= refuseForMs;
    claims.push({ at: Date.now(), granted });
    if (!granted) return false;
    index += 1;
    if (!oneCounter) watchedMs = 0;
    fullSince = undefined;
    return true;
  });
  const readWatchedMinutes = vi.fn(
    async (_session: unknown, _campaign: unknown, _options?: { signal?: AbortSignal }) =>
      campaigns()[0]!.rewards.find(({ id }) => id === env.state.sessions[platform].rewardId)
        ?.watchedMinutes as number | undefined,
  );
  adapter.refreshCampaigns = refreshCampaigns;
  adapter.claimReward = claimReward;
  adapter.readWatchedMinutes = readWatchedMinutes;

  const counting = setInterval(() => {
    if (env.state.sessions[platform].status !== "watching" || index >= rewards.length) return;
    const fullAt = required[index]! * MINUTE;
    if (watchedMs >= fullAt) fullMs += STEP;
    const limit = oneCounter ? required.at(-1)! * MINUTE : fullAt;
    watchedMs = Math.min(watchedMs + STEP, limit, stopsAt * MINUTE);
    if (watchedMs >= fullAt) fullSince ??= Date.now();
    history.push({ at: Date.now(), index, ms: watchedMs });
  }, STEP);
  // The watch tab's player, which plays all along.
  const playing = setInterval(() => {
    const { tabId } = env.state.sessions[platform];
    if (tabId === undefined) return;
    const url = `https://${platform}.example/stream`;
    void env.rawController.handleMessage(
      {
        type: "playbackTelemetry",
        platform,
        telemetry: { href: url, videoCount: 1, playingVideoCount: 1, mutedVideoCount: 1 },
      } as never,
      { tab: { id: tabId, url } } as never,
    );
  }, MINUTE);
  const polling = setInterval(() => void env.controller.runJob(POLL_JOB[platform]), pollMs);

  return {
    env,
    adapter,
    refreshCampaigns,
    readWatchedMinutes,
    claims,
    armed,
    // The first poll, which starts the watch.
    start: async () => {
      void env.controller.runJob(POLL_JOB[platform]);
      await vi.advanceTimersByTimeAsync(10);
    },
    run: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    // The browser stops the worker: its timers are gone, what it stored is not.
    die: () => {
      clearInterval(counting);
      clearInterval(polling);
      clearInterval(playing);
      for (const timer of timers.values()) clearTimeout(timer);
      env.controller.abortClaimHandoffs();
    },
    ticks: () => ticks.length,
    // Ticks beyond the ones the poll ran.
    extraTicks: (ranMs: number) => ticks.length - (1 + Math.floor(ranMs / pollMs)),
    // Minutes a full reward waited for its claim while the watch went on.
    waitedMinutes: () => fullMs / MINUTE,
    // The minutes the platform reports for each reward.
    reported: () => campaigns()[0]!.rewards.map(({ watchedMinutes }) => watchedMinutes),
    // Minutes the platform counted that the polls have not seen yet.
    watch: (minutes: number) => {
      watchedMs += minutes * MINUTE;
    },
  };
}

describe("a watched reward that is about to be full", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-09-02T12:00:00.000Z") });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // The guard for the whole feature: how long a full reward waits over a day,
  // and over six hours where the polls are a minute apart.
  it.each([
    ["twitch", 1, 6],
    ["twitch", 5, 24],
    ["twitch", 15, 24],
    ["kick", 1, 6],
    ["kick", 5, 24],
    ["kick", 15, 24],
  ] as const)(
    "claims each %s reward within seconds at a %d-minute interval for %d hours",
    async (platform, pollIntervalMinutes, hours) => {
      const rewards = Array.from({ length: 24 }, (_, position) => 31 + (position % 7) * 4);
      const watch = async (postClaimHandoff: boolean) => {
        const run = world({
          platform,
          rewards,
          settings: { pollIntervalMinutes, postClaimHandoff },
        });
        await run.start();
        await run.run(hours * HOUR);
        run.die();
        return run;
      };
      const now = await watch(true);
      const before = await watch(false);

      expect(now.claims.length).toBeGreaterThanOrEqual(before.claims.length);
      expect(now.waitedMinutes() / now.claims.length).toBeLessThan(0.25);
      expect(before.waitedMinutes()).toBeGreaterThan(now.waitedMinutes());
      // One tick per reward at most, and a handful of small reads for each.
      expect(now.extraTicks(hours * HOUR)).toBeLessThanOrEqual(now.claims.length);
      expect(now.readWatchedMinutes.mock.calls.length).toBeLessThanOrEqual(
        21 * (now.claims.length + 1),
      );
      expect(before.extraTicks(hours * HOUR)).toBe(0);
      expect(before.readWatchedMinutes).not.toHaveBeenCalled();
    },
    60_000,
  );

  it("counts Kick's minutes on one counter and Twitch's from each claim", async () => {
    const watched = async (platform: Platform) => {
      const run = world({ platform, rewards: [12, 12], settings: { postClaimHandoff: false } });
      await run.start();
      await run.run(15 * MINUTE);
      run.die();
      expect(run.claims).toHaveLength(1);
      return run.reported();
    };
    expect(await watched("kick")).toEqual([12, 15]);
    expect(await watched("twitch")).toEqual([12, 2]);
  });

  it("never arms a job at the default interval, where the poll is never far", async () => {
    const run = world({ rewards: [30, 30] });
    await run.start();
    await run.run(3 * HOUR);

    expect(run.claims).toHaveLength(2);
    expect(run.armed).toEqual([]);
  });

  it("asks for one tick when the platform counts the last minute late", async () => {
    const run = world({ rewards: [13], lagMs: MINUTE, settings: { pollIntervalMinutes: 5 } });
    await run.start();
    await run.run(20 * MINUTE);

    expect(run.claims).toHaveLength(1);
    expect(run.extraTicks(20 * MINUTE)).toBe(1);
  });

  it("stops asking about a reward the platform never fills", async () => {
    const options = {
      rewards: [30],
      stopsAt: 29,
      settings: { pollIntervalMinutes: 5, offlineRetryLimit: 10 },
    };
    const run = world(options);
    await run.start();
    await run.run(8 * HOUR);

    // 105 seconds of reads, five seconds apart, and not one tick or tab more
    // than the same hours without the feature.
    expect(run.readWatchedMinutes.mock.calls.length).toBeGreaterThan(0);
    expect(run.readWatchedMinutes.mock.calls.length).toBeLessThanOrEqual(21);
    expect(run.extraTicks(8 * HOUR)).toBe(0);
    run.die();
    const without = world({
      ...options,
      settings: { ...options.settings, postClaimHandoff: false },
    });
    await without.start();
    await without.run(8 * HOUR);
    expect(run.env.deps.openWatchTab.mock.calls.length).toBe(
      without.env.deps.openWatchTab.mock.calls.length,
    );
  }, 30_000);

  it.each([1, 5])(
    "keeps to that when the worker restarts for hours at a %d-minute interval",
    async (pollIntervalMinutes) => {
      const options = {
        rewards: [30],
        stopsAt: 29,
        watchedMinutes: 27,
        settings: { pollIntervalMinutes },
      };
      let run = world(options);
      await run.start();
      await run.run(3 * MINUTE + 30_000);
      let reads = run.readWatchedMinutes.mock.calls.length;
      for (let restart = 0; restart < 60; restart += 1) {
        run.die();
        run = world({ ...options, watchedMinutes: 29, initialState: run.env.state });
        await run.start();
        await run.run(2 * pollIntervalMinutes * MINUTE - 30_000);
        reads += run.readWatchedMinutes.mock.calls.length;
        expect(run.extraTicks(2 * pollIntervalMinutes * MINUTE - 30_000)).toBe(0);
      }

      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(42);
    },
    30_000,
  );

  // The poll at minute 10 reads 9 of 12 minutes. So the reward can be full from
  // minute 12 on and is at minute 13 at the latest. The reads end 45 seconds later.
  it.each([
    { late: 30_000, reads: 15, extraTicks: 1 },
    { late: 150_000, reads: 0, extraTicks: 0 },
  ])("gives a job that runs $late ms late no more time", async (test) => {
    const { late, reads, extraTicks } = test;
    const run = world({
      rewards: [12, 12],
      jobDelayMs: late,
      settings: { pollIntervalMinutes: 5 },
    });
    await run.start();
    const beforePoll = 14 * MINUTE + 55_000;
    await run.run(beforePoll);
    expect(run.readWatchedMinutes.mock.calls.length).toBeLessThanOrEqual(reads);
    expect(run.readWatchedMinutes.mock.calls.length > 0).toBe(reads > 0);
    expect(run.extraTicks(beforePoll)).toBe(extraTicks);
    await run.run(2 * MINUTE);
    expect(run.claims).toHaveLength(1);
  });

  it("gives up a read without an answer at the limit, and reads for the next reward", async () => {
    const run = world({ rewards: [12, 12], settings: { pollIntervalMinutes: 5 } });
    const signals: AbortSignal[] = [];
    run.readWatchedMinutes.mockImplementation(
      (_session, _campaign, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          signals.push(signal!);
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        }),
    );
    await run.start();
    await run.run(13 * MINUTE + 40_000);
    expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
    await run.run(10_000);
    expect(signals.map(({ aborted }) => aborted)).toEqual([true]);

    await run.run(16 * MINUTE);
    expect(run.claims.length).toBeGreaterThan(0);
    expect(signals).toHaveLength(2);
    expect(run.extraTicks(30 * MINUTE - 10_000)).toBe(0);
    // A read given up is no failure to report.
    expect(
      allDiagnostics(run.env).filter(({ message }) => message.startsWith("Could not read whether")),
    ).toEqual([]);
  });

  it("leaves a claim the platform refuses to the polls", async () => {
    const options = {
      rewards: [12],
      refuseForMs: 12 * MINUTE,
      settings: { pollIntervalMinutes: 5 },
    };
    const run = world(options);
    await run.start();
    await run.run(40 * MINUTE);

    expect(run.extraTicks(40 * MINUTE)).toBe(1);
    expect(run.claims.filter(({ granted }) => granted)).toHaveLength(1);
    // One refusal at the extra tick, then one try per poll until it is granted.
    expect(run.claims.length).toBeLessThanOrEqual(4);
  });

  it("reads once when the platform fails, and not at all while it backs off", async () => {
    const failing = world({ rewards: [12], settings: { pollIntervalMinutes: 5 } });
    failing.readWatchedMinutes.mockRejectedValue(new Error("HTTP 503"));
    await failing.start();
    await failing.run(14 * MINUTE);

    expect(failing.readWatchedMinutes).toHaveBeenCalledOnce();
    expect(failing.extraTicks(14 * MINUTE)).toBe(0);
    expect(
      allDiagnostics(failing.env).filter(({ message }) => message.includes("HTTP 503")),
    ).toEqual([expect.objectContaining({ level: "debug", platform: "twitch" })]);
    failing.die();

    const backedOff = world({ rewards: [12], settings: { pollIntervalMinutes: 5 } });
    await backedOff.start();
    await backedOff.run(6 * MINUTE);
    backedOff.env.watchTabs.twitch.open.mockRejectedValue(new Error("HTTP 429"));
    await backedOff.run(HOUR);

    expect(backedOff.env.state.sessions.twitch.status).toBe("error");
    expect(backedOff.readWatchedMinutes).not.toHaveBeenCalled();
    expect(backedOff.extraTicks(66 * MINUTE)).toBe(0);
  });

  it("adds one request to an outage that covers the reward's last minute", async () => {
    const run = world({ rewards: [12, 12], settings: { pollIntervalMinutes: 5 } });
    await run.start();
    await run.run(6 * MINUTE);
    const refresh = run.refreshCampaigns.getMockImplementation()!;
    const read = run.readWatchedMinutes.getMockImplementation()!;
    run.refreshCampaigns.mockRejectedValue(new Error("HTTP 429"));
    run.readWatchedMinutes.mockRejectedValue(new Error("HTTP 429"));
    await run.run(2 * HOUR);
    expect(run.readWatchedMinutes.mock.calls.length).toBeLessThanOrEqual(1);

    // Once it is over, the poll claims, and the next reward gets its reads.
    run.refreshCampaigns.mockImplementation(refresh);
    run.readWatchedMinutes.mockImplementation(read);
    await run.run(HOUR);
    expect(run.claims).toHaveLength(2);
  });

  it("ends the reads when the answer names another reward", async () => {
    const run = world({ rewards: [12], settings: { pollIntervalMinutes: 5 } });
    run.readWatchedMinutes.mockResolvedValue(undefined);
    await run.start();
    await run.run(14 * MINUTE);

    expect(run.readWatchedMinutes).toHaveBeenCalledOnce();
    expect(run.extraTicks(14 * MINUTE)).toBe(0);
  });

  it("does not read while a tick runs, and never runs two at once", async () => {
    const run = world({ rewards: [12], settings: { pollIntervalMinutes: 5 } });
    await run.start();
    await run.run(10 * MINUTE + 30_000);
    const gate = deferred<void>();
    const refresh = run.refreshCampaigns.getMockImplementation()!;
    let running = 0;
    let most = 0;
    run.refreshCampaigns.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await gate.promise;
      running -= 1;
      return refresh();
    });
    const tick = run.env.controller.tick(["twitch"]);
    await run.run(MINUTE);
    expect(run.readWatchedMinutes).not.toHaveBeenCalled();

    gate.resolve();
    await tick;
    await run.run(2 * MINUTE);
    expect(run.readWatchedMinutes).toHaveBeenCalled();
    expect(run.claims).toHaveLength(1);
    expect(most).toBe(1);
  });

  it.each([
    ["the fast handoff is off", { postClaimHandoff: false }, true],
    ["auto-claim is off", { autoClaim: false }, true],
    ["the platform is off", {}, false],
  ] as const)("reads nothing while %s", async (_case, settings, enabled) => {
    const run = world({
      rewards: [12],
      enabled,
      settings: { pollIntervalMinutes: 5, ...settings },
    });
    await run.start();
    await run.run(30 * MINUTE);

    expect(run.readWatchedMinutes).not.toHaveBeenCalled();
    expect(run.armed).toEqual([]);
  });

  it("does nothing for a platform that cannot read its minutes", async () => {
    const run = world({ rewards: [12], settings: { pollIntervalMinutes: 5 } });
    run.adapter.readWatchedMinutes = undefined;
    await run.start();
    await run.run(14 * MINUTE);

    expect(run.extraTicks(14 * MINUTE)).toBe(0);
  });

  it.each<[string, (run: ReturnType<typeof world>) => unknown]>([
    ["shuts down", ({ env }) => env.controller.shutdown()],
    ["is reset", ({ env }) => env.controller.prepareForHostReset()],
    [
      "has the platform switched off",
      ({ env }) =>
        env.rawController.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { enabled: false } } },
        }),
    ],
    [
      "has auto-claim switched off",
      ({ env }) =>
        env.rawController.handleMessage({
          type: "saveSettings",
          settingsPatch: { autoClaim: false },
        }),
    ],
    [
      "has the fast handoff switched off",
      ({ env }) =>
        env.rawController.handleMessage({
          type: "saveSettings",
          settingsPatch: { postClaimHandoff: false },
        }),
    ],
    [
      "stops watching for a pause or a manual watch",
      ({ env }) =>
        env.deps.saveState({
          ...env.state,
          sessions: {
            ...env.state.sessions,
            twitch: { ...env.state.sessions.twitch, status: "paused" },
          },
        }),
    ],
    [
      "has the reward claimed elsewhere",
      ({ env }) =>
        env.deps.saveState({
          ...env.state,
          campaigns: {
            ...env.state.campaigns,
            twitch: env.state.campaigns.twitch.map((campaign) => ({
              ...campaign,
              rewards: campaign.rewards.map((reward) => ({
                ...reward,
                status: "claimed" as const,
              })),
            })),
          },
        }),
    ],
  ])("ends the reads when the engine %s", async (_case, act) => {
    const run = world({ rewards: [13], stopsAt: 12, settings: { pollIntervalMinutes: 15 } });
    await run.start();
    await run.run(12 * MINUTE + 12_000);
    const reads = run.readWatchedMinutes.mock.calls.length;
    expect(reads).toBe(2);

    void act(run);
    await run.run(90_000);
    expect(run.readWatchedMinutes).toHaveBeenCalledTimes(reads);
  });

  it("wakes up from a long sleep with one look at what is stored", async () => {
    const run = world({ rewards: [13], settings: { pollIntervalMinutes: 15 } });
    await run.start();
    expect(run.armed).toHaveLength(1);
    // The machine slept through the job's moment and the next poll claimed.
    await run.run(40 * MINUTE);
    const reads = run.readWatchedMinutes.mock.calls.length;
    await run.env.controller.runJob(DUE_JOB.twitch);
    await run.run(2 * MINUTE);

    expect(run.claims).toHaveLength(1);
    expect(run.readWatchedMinutes).toHaveBeenCalledTimes(reads);
  });

  // The tick comes seconds after another reading of the same minutes, so it
  // must not count them as a channel that stalled, whatever the limit is.
  it("lets its tick change nothing when it comes too early", async () => {
    const run = world({
      rewards: [30],
      settings: { offlineRetryLimit: 1, postClaimHandoff: false },
    });
    await run.start();
    await run.run(10 * MINUTE + 5_000);
    const before = run.env.state.sessions.twitch;
    for (let early = 0; early < 5; early += 1)
      await run.env.controller.tick(["twitch"], "reward_due");

    expect(run.env.state.sessions.twitch).toMatchObject({
      status: "watching",
      channel: { username: before.channel!.username },
      rewardId: before.rewardId,
      tabId: before.tabId,
      reasonCode: "keeping_current_watch",
      noProgressChecks: 0,
    });
    expect(run.claims).toHaveLength(0);

    // The same reading at a poll does count, and ends the watch at this limit.
    await run.env.controller.tick(["twitch"], "alarm");
    expect(run.env.state.sessions.twitch.reasonCode).toBe("no_progress");
  });

  it("counts minutes that rose, also when its tick is the one to see them", async () => {
    const run = world({
      rewards: [30],
      settings: { offlineRetryLimit: 3, postClaimHandoff: false },
    });
    await run.start();
    await run.run(10 * MINUTE + 5_000);
    await run.env.controller.tick(["twitch"], "alarm");
    await run.env.controller.tick(["twitch"], "alarm");
    expect(run.env.state.sessions.twitch).toMatchObject({
      noProgressChecks: 1,
      lastWatchedMinutes: 10,
    });

    run.watch(1);
    await run.env.controller.tick(["twitch"], "reward_due");
    expect(run.env.state.sessions.twitch).toMatchObject({
      noProgressChecks: 0,
      lastWatchedMinutes: 11,
    });
  });
});
