import { afterEach, describe, expect, it, vi } from "vitest";
import { TWITCH_ALARM_NAME, TWITCH_CHANNEL_POINTS_ALARM_NAME } from "@lurkloot/core/controller";
import { ChannelPointsClaimGate } from "@lurkloot/core/background/channelPoints";
import type {
  ChannelCandidate,
  ExtensionSettings,
  PlatformAuthHealth,
} from "@lurkloot/shared/models";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import { RaidJoinUnsupportedError } from "@lurkloot/core/channelPointsPush";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  allDiagnostics,
  channel,
  deferred,
  farming,
  harness,
} from "../helpers/backgroundController";

// Twitch channel points: the job, claim-only runs and the push observer.

describe("the claim gate", () => {
  // The check and the admission are one step: a pause between them would let a
  // job or a tick in, and two claims would run together.
  it("admits a push claim at once, so a job started in the same moment skips", async () => {
    const gate = new ChannelPointsClaimGate();
    const push = deferred<boolean>();
    const job = vi.fn(async () => true);
    const pushed = gate.afterRunning(() => push.promise);
    await expect(gate.unlessRunning(job)).resolves.toBe(false);
    expect(job).not.toHaveBeenCalled();
    push.resolve(true);
    await expect(pushed).resolves.toBe(true);
  });

  it("lets no job in between the end of a claim and the push claim waiting for it", async () => {
    const gate = new ChannelPointsClaimGate();
    const first = deferred<boolean>();
    let running = 0;
    let most = 0;
    const claim = async () => {
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      running -= 1;
      return true;
    };
    const tick = gate.unlessRunning(() => first.promise);
    const pushed = gate.afterRunning(claim);
    first.resolve(true);
    // A job at every step of the handover.
    const jobs: Promise<boolean>[] = [];
    for (let step = 0; step < 20; step += 1) {
      jobs.push(gate.unlessRunning(claim));
      await Promise.resolve();
    }
    await Promise.all([tick, pushed, ...jobs]);
    expect(most).toBe(1);
  });
});

describe("background controller", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("Twitch channel points alarm lifecycle", () => {
    it("creates a fixed one-minute alarm independently of the scheduler interval", async () => {
      const env = harness(farming({ ...DEFAULT_SETTINGS, pollIntervalMinutes: 60 }));

      await env.controller.ensureAlarm();

      expect(env.deps.createAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME, {
        periodInMinutes: 1,
      });
      expect(env.deps.createAlarm).toHaveBeenCalledWith(TWITCH_ALARM_NAME, { periodInMinutes: 60 });
    });

    it.each([
      { twitchEnabled: false, autoClaimChannelPoints: true },
      { twitchEnabled: true, autoClaimChannelPoints: false },
    ])(
      "clears the alarm when a prerequisite is disabled",
      async ({ twitchEnabled, autoClaimChannelPoints }) => {
        const enabledSettings = farming(DEFAULT_SETTINGS);
        const env = harness({
          ...enabledSettings,
          platform: {
            ...enabledSettings.platform,
            twitch: {
              ...enabledSettings.platform.twitch,
              enabled: twitchEnabled,
              autoClaimChannelPoints,
            },
          },
        });

        await env.controller.ensureAlarm();

        expect(env.deps.clearAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME);
        expect(env.deps.createAlarm).not.toHaveBeenCalledWith(
          TWITCH_CHANNEL_POINTS_ALARM_NAME,
          expect.anything(),
        );
      },
    );

    it("reconciles the alarm after settings changes", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));

      await env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { twitch: { autoClaimChannelPoints: false } } },
      });

      expect(env.deps.clearAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME);
    });

    it("clears the alarm when startup normalization disables Twitch", async () => {
      const env = harness(farming({ ...DEFAULT_SETTINGS, autoStartDropFarming: false }));

      await env.controller.handleStartup();

      expect(env.settings.platform.twitch.enabled).toBe(false);
      expect(env.deps.clearAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME);
    });

    it("clears the alarm during reset and shutdown", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));

      await env.controller.prepareForHostReset();
      env.controller.shutdown();

      expect(env.deps.clearAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME);
    });

    it("continues host reset when clearing the alarm fails", async () => {
      const resetHostStorage = vi.fn(async () => undefined);
      const env = harness(farming(DEFAULT_SETTINGS), {
        clearAlarm: async (name) => {
          if (name === TWITCH_CHANNEL_POINTS_ALARM_NAME) {
            throw new Error("alarm storage unavailable");
          }
          return true;
        },
      });

      await expect(env.controller.prepareForHostReset(resetHostStorage)).resolves.toBeUndefined();

      expect(resetHostStorage).toHaveBeenCalledOnce();
      expect(allDiagnostics(env)).toContainEqual(
        expect.objectContaining({
          platform: "twitch",
          level: "warn",
          message: "Could not clear the Twitch channel-points alarm",
        }),
      );
    });

    it("contains alarm cleanup failures during shutdown", async () => {
      const env = harness(farming(DEFAULT_SETTINGS), {
        clearAlarm: async (name) => {
          if (name === TWITCH_CHANNEL_POINTS_ALARM_NAME) {
            throw new Error("alarm storage unavailable");
          }
          return true;
        },
      });

      env.controller.shutdown();

      await vi.waitFor(() =>
        expect(allDiagnostics(env)).toContainEqual(
          expect.objectContaining({
            platform: "twitch",
            level: "warn",
            message: "Could not clear the Twitch channel-points alarm",
          }),
        ),
      );
    });
  });

  describe("Twitch channel points claim-only operation", () => {
    it("claims for a recent manual channel without changing the paused session", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      const manualChannel = channel("twitch", {
        username: "manual-creator",
        url: "https://www.twitch.tv/manual-creator",
      });
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "paused",
        channel: channel("twitch", { username: "old-managed" }),
        offlineChecks: 0,
        reasonCode: "manual_watch",
        message: "Manual watch detected",
      };
      env.state.manualWatch = {
        twitch: {
          platform: "twitch",
          tabId: 91,
          checkedAt: new Date().toISOString(),
          active: true,
          channel: manualChannel,
        },
      };
      const beforeSession = structuredClone(env.state.sessions.twitch);
      env.twitch.claimChannelPoints = vi.fn(async () => true);

      await env.controller.runTwitchChannelPointsClaim();

      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledWith(manualChannel, {
        signal: expect.any(AbortSignal),
        onBalance: expect.any(Function),
      });
      expect(env.state.sessions.twitch).toEqual(beforeSession);
      expect(allDiagnostics(env)).toContainEqual(
        expect.objectContaining({
          platform: "twitch",
          level: "info",
          message: "Claimed channel points for manual-creator",
        }),
      );
    });

    it.each(["tab", "tabless"] as const)(
      "claims for a managed %s watch session",
      async (watchMode) => {
        const env = harness(farming(DEFAULT_SETTINGS));
        const managedChannel = channel("twitch");
        env.state.authHealth = {
          ...env.state.authHealth,
          twitch: { status: "healthy", checkedAt: new Date().toISOString() },
        };
        env.state.sessions.twitch = {
          platform: "twitch",
          status: "watching",
          channel: managedChannel,
          offlineChecks: 0,
          watchMode,
        };
        env.twitch.claimChannelPoints = vi.fn(async () => false);

        await env.controller.runTwitchChannelPointsClaim();

        expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
        expect(env.twitch.claimChannelPoints).toHaveBeenCalledWith(managedChannel, {
          signal: expect.any(AbortSignal),
          onBalance: expect.any(Function),
        });
        expect(
          allDiagnostics(env).some((event) => event.message.includes("Claimed channel points")),
        ).toBe(false);
      },
    );

    it.each([
      {
        name: "Twitch is disabled",
        enabled: false,
        autoClaim: true,
        authStatus: "healthy",
        manual: "recent",
      },
      {
        name: "auto-claim is disabled",
        enabled: true,
        autoClaim: false,
        authStatus: "healthy",
        manual: "recent",
      },
      {
        name: "authentication is unknown",
        enabled: true,
        autoClaim: true,
        authStatus: "unknown",
        manual: "recent",
      },
      {
        name: "authentication is unhealthy",
        enabled: true,
        autoClaim: true,
        authStatus: "unhealthy",
        manual: "recent",
      },
      {
        name: "manual telemetry is stale",
        enabled: true,
        autoClaim: true,
        authStatus: "healthy",
        manual: "stale",
      },
      {
        name: "manual telemetry is inactive",
        enabled: true,
        autoClaim: true,
        authStatus: "healthy",
        manual: "inactive",
      },
      {
        name: "the manual channel is unidentified",
        enabled: true,
        autoClaim: true,
        authStatus: "healthy",
        manual: "unidentified",
      },
    ] as const)(
      "makes no request when $name",
      async ({ enabled, autoClaim, authStatus, manual }) => {
        const enabledSettings = farming(DEFAULT_SETTINGS);
        const env = harness({
          ...enabledSettings,
          platform: {
            ...enabledSettings.platform,
            twitch: {
              ...enabledSettings.platform.twitch,
              enabled,
              autoClaimChannelPoints: autoClaim,
            },
          },
        });
        env.state.authHealth = {
          ...env.state.authHealth,
          twitch: {
            status: authStatus,
            checkedAt: new Date().toISOString(),
            ...(authStatus === "unhealthy" ? { reason: "signed out" } : {}),
          } as PlatformAuthHealth,
        };
        env.state.sessions.twitch = {
          platform: "twitch",
          status: "paused",
          offlineChecks: 0,
          reasonCode: "manual_watch",
        };
        env.state.manualWatch = {
          twitch: {
            platform: "twitch",
            tabId: 91,
            checkedAt: new Date(
              manual === "stale" ? Date.now() - 120_000 : Date.now(),
            ).toISOString(),
            active: manual !== "inactive",
            ...(manual === "unidentified" ? {} : { channel: channel("twitch") }),
          },
        };
        env.twitch.claimChannelPoints = vi.fn(async () => true);

        await env.controller.runTwitchChannelPointsClaim();

        expect(env.twitch.claimChannelPoints).not.toHaveBeenCalled();
        expect(env.twitch.refreshCampaigns).not.toHaveBeenCalled();
        expect(env.watchTabs.twitch.open).not.toHaveBeenCalled();
        expect(env.watchTabs.twitch.stop).not.toHaveBeenCalled();
      },
    );

    it("reports claim failures without changing scheduler state or starting other work", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "watching",
        channel: channel("twitch"),
        offlineChecks: 2,
        errorChecks: 3,
        retryAfter: "2026-12-09T23:59:00.000Z",
        heartbeatChecks: 4,
        lastHeartbeatOk: false,
        tablessFallback: true,
        watchMode: "tabless",
      };
      const before = structuredClone(env.state);
      env.twitch.claimChannelPoints = vi.fn(async () => {
        throw new Error("Channel points lookup failed");
      });

      await env.controller.runTwitchChannelPointsClaim();

      expect(env.state).toEqual(before);
      expect(env.deps.saveState).not.toHaveBeenCalled();
      expect(env.twitch.refreshCampaigns).not.toHaveBeenCalled();
      expect(env.watchTabs.twitch.open).not.toHaveBeenCalled();
      expect(env.watchTabs.twitch.stop).not.toHaveBeenCalled();
      expect(allDiagnostics(env)).toContainEqual(
        expect.objectContaining({
          platform: "twitch",
          level: "warn",
          message: "Channel points lookup failed",
        }),
      );
    });

    it("does not fall back to a managed channel during unidentified active manual playback", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "watching",
        channel: channel("twitch", { username: "stale-managed" }),
        offlineChecks: 0,
        watchMode: "tab",
      };
      env.state.manualWatch = {
        twitch: {
          platform: "twitch",
          tabId: 91,
          checkedAt: new Date().toISOString(),
          active: true,
        },
      };
      env.twitch.claimChannelPoints = vi.fn(async () => true);

      await env.controller.runTwitchChannelPointsClaim();

      expect(env.twitch.claimChannelPoints).not.toHaveBeenCalled();
    });

    function watchingTwitch(env: ReturnType<typeof harness>): void {
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "watching",
        channel: channel("twitch"),
        offlineChecks: 0,
        watchMode: "tab",
      };
    }

    // The job used to claim under the Twitch platform lock, so a tick waited
    // for it. It holds no lock now (#590): the tick runs, and its own claim
    // skips while the job's request is still running.
    it("sends one claim at a time without holding Twitch scheduler work behind it", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      watchingTwitch(env);
      const firstClaim = deferred<boolean>();
      let concurrentClaims = 0;
      let maxConcurrentClaims = 0;
      env.twitch.claimChannelPoints = vi.fn(async () => {
        concurrentClaims += 1;
        maxConcurrentClaims = Math.max(maxConcurrentClaims, concurrentClaims);
        const result = await firstClaim.promise;
        concurrentClaims -= 1;
        return result;
      });

      const first = env.controller.runTwitchChannelPointsClaim();
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      const second = env.controller.runTwitchChannelPointsClaim();
      await env.controller.tick(["twitch"]);
      await second;

      expect(env.twitch.refreshCampaigns).toHaveBeenCalledOnce();
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
      firstClaim.resolve(false);
      await first;

      expect(maxConcurrentClaims).toBe(1);
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
    });

    it("sends one request when the job fires during the tick's claim", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      watchingTwitch(env);
      const tickClaim = deferred<boolean>();
      env.twitch.claimChannelPoints = vi.fn(async () => await tickClaim.promise);

      const tick = env.controller.tick(["twitch"]);
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      await env.controller.runTwitchChannelPointsClaim();
      tickClaim.resolve(true);
      await tick;

      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
    });
  });

  // Behavior change (#590): the job's and the push's claims no longer run on
  // after Twitch is disabled, its auth is lost, or the host resets or shuts
  // down. They used to finish, since only the tick's claim had a signal.
  describe("Twitch channel points claim aborts", () => {
    function watchingTwitch(env: ReturnType<typeof harness>): void {
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "watching",
        channel: channel("twitch"),
        offlineChecks: 0,
        watchMode: "tab",
      };
    }

    // A claim request that only ends when it is aborted.
    function hangingClaim(env: ReturnType<typeof harness>): {
      signal: () => AbortSignal | undefined;
    } {
      let signal: AbortSignal | undefined;
      env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
        signal = options?.signal;
        return await new Promise<boolean>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), {
            once: true,
          });
        });
      });
      return { signal: () => signal };
    }

    const claimFailures = (env: ReturnType<typeof harness>) =>
      allDiagnostics(env).filter((event) => event.platform === "twitch" && event.level === "warn");

    it.each([
      {
        name: "Twitch is disabled",
        reason: "Channel points claiming disabled",
        trigger: async (env: ReturnType<typeof harness>) => {
          await env.controller.handleMessage({
            type: "saveSettings",
            settingsPatch: { platform: { twitch: { enabled: false } } },
          });
        },
      },
      {
        name: "channel points claiming is turned off",
        reason: "Channel points claiming disabled",
        trigger: async (env: ReturnType<typeof harness>) => {
          await env.controller.handleMessage({
            type: "saveSettings",
            settingsPatch: { platform: { twitch: { autoClaimChannelPoints: false } } },
          });
        },
      },
      {
        name: "Twitch auth is invalidated",
        reason: "Twitch authentication lost",
        trigger: async (env: ReturnType<typeof harness>) => {
          await env.controller.invalidateAuthHealth("twitch");
        },
      },
      {
        name: "the host resets",
        reason: "Host reset",
        trigger: async (env: ReturnType<typeof harness>) => {
          await env.controller.prepareForHostReset();
        },
      },
      {
        name: "the controller shuts down",
        reason: "Controller shutdown",
        trigger: async (env: ReturnType<typeof harness>) => {
          env.controller.shutdown();
        },
      },
    ])(
      "aborts the job's claim when $name, without reporting a failure",
      async ({ reason, trigger }) => {
        const env = harness(farming(DEFAULT_SETTINGS));
        watchingTwitch(env);
        const claim = hangingClaim(env);

        const job = env.controller.runTwitchChannelPointsClaim();
        await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
        await trigger(env);
        await job;

        expect(claim.signal()?.aborted).toBe(true);
        expect((claim.signal()?.reason as Error).message).toBe(reason);
        expect(claimFailures(env)).toEqual([]);
      },
    );

    // An account change: the invalidation's hook can run after the recheck has
    // already committed "healthy" for the new viewer. The hook still acts on
    // the transition it observes, so the old viewer's claim is aborted (#595).
    it("aborts the job's claim when the invalidation's hook runs after auth was rechecked healthy", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      watchingTwitch(env);
      const claim = hangingClaim(env);
      const holding = deferred<void>();
      const held = deferred<void>();
      let blocked = false;
      env.rawController.onCommit(async (change) => {
        if (blocked || change.kind !== "state" || !change.platforms.includes("twitch")) return;
        blocked = true;
        holding.resolve();
        await held.promise;
      });

      const job = env.controller.runTwitchChannelPointsClaim();
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      const firstCheck = env.controller.checkAuthHealth("twitch");
      await holding.promise;
      const invalidating = env.controller.invalidateAuthHealth("twitch");
      await vi.waitFor(() => expect(env.state.authHealth.twitch.status).toBe("checking"));
      const secondCheck = env.controller.checkAuthHealth("twitch");
      await vi.waitFor(() => expect(env.state.authHealth.twitch.status).toBe("healthy"));
      held.resolve();
      await Promise.all([firstCheck, invalidating, secondCheck, job]);

      expect(claim.signal()?.aborted).toBe(true);
      expect((claim.signal()?.reason as Error).message).toBe("Twitch authentication lost");
      expect(claimFailures(env)).toEqual([]);
    });

    it("keeps the job's claim running through a save that leaves claiming on", async () => {
      const env = harness(farming(DEFAULT_SETTINGS));
      watchingTwitch(env);
      const claim = hangingClaim(env);

      void env.controller.runTwitchChannelPointsClaim();
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      await env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { pollIntervalMinutes: 12 },
      });

      expect(claim.signal()?.aborted).toBe(false);
      env.controller.shutdown();
    });
  });

  describe("Twitch channel points push observer", () => {
    function pushSettings(
      patch: Partial<ExtensionSettings["platform"]["twitch"]> = {},
    ): ExtensionSettings {
      const enabled = farming({ ...DEFAULT_SETTINGS, autoStartDropFarming: false });
      return {
        ...enabled,
        platform: {
          ...enabled.platform,
          twitch: {
            ...enabled.platform.twitch,
            ...patch,
          },
        },
      };
    }

    function configureEligibleChannel(
      env: ReturnType<typeof harness>,
      patch: Partial<ChannelCandidate> = { channelId: "channel-1" },
    ): ChannelCandidate {
      const eligible = channel("twitch", patch);
      env.state.authHealth = {
        ...env.state.authHealth,
        twitch: { status: "healthy", checkedAt: new Date().toISOString() },
      };
      env.state.sessions.twitch = {
        platform: "twitch",
        status: "watching",
        channel: eligible,
        offlineChecks: 0,
        watchMode: "tab",
      };
      return eligible;
    }

    async function startObserver(
      env: ReturnType<typeof harness>,
      patch?: Partial<ChannelCandidate>,
    ): Promise<void> {
      configureEligibleChannel(env, patch);
      env.twitch.claimChannelPoints = vi.fn(async () => true);
      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();
      expect(env.channelPointsPushController.starts).toBe(1);
      expect(env.channelPointsPushController.stops).toBe(0);
    }

    it("starts the observer once and does not stop on a second reconcile", async () => {
      const env = harness(pushSettings());
      await startObserver(env);

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushFactory).toHaveBeenCalledOnce();
      expect(env.channelPointsPushController.stops).toBe(0);
    });

    it("recreates the observer after a start failure", async () => {
      const env = harness(pushSettings());
      configureEligibleChannel(env);
      env.channelPointsPushController.startError = new Error("start failed");

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();
      expect(env.channelPointsPushFactory).toHaveBeenCalledOnce();
      expect(env.channelPointsPushController.starts).toBe(1);

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();
      expect(env.channelPointsPushFactory).toHaveBeenCalledTimes(2);
      expect(env.channelPointsPushController.starts).toBe(2);
    });

    // The save opens a Twitch farming session, whose points summary keeps the
    // push up; claim delivery is what these settings turn off.
    it.each([
      { name: "the live-event setting is off", patch: { channelPointsPushClaim: false } },
      { name: "auto-claim is off", patch: { autoClaimChannelPoints: false } },
    ])("stops following claims but keeps counting points when $name", async ({ patch }) => {
      const env = harness(pushSettings());
      await startObserver(env);

      await env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { twitch: patch } },
      });
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushController.claimsFollowed).toBe(false);
      expect(env.channelPointsPushController.onPointsEarned).toBeDefined();
    });

    it.each([
      {
        name: "Twitch is disabled",
        apply: async (env: ReturnType<typeof harness>) => {
          await env.controller.handleMessage({
            type: "setPlatformEnabled",
            platform: "twitch",
            enabled: false,
          });
        },
      },
      {
        name: "authentication is unhealthy",
        apply: async (env: ReturnType<typeof harness>) => {
          env.state.authHealth = {
            ...env.state.authHealth,
            twitch: {
              status: "invalid_credentials",
              checkedAt: new Date().toISOString(),
              reasonCode: "credentials_rejected",
              message: { key: "authInvalidCredentials" },
            },
          };
          await env.controller.ensureAlarm();
        },
      },
    ])("stops the observer when $name", async ({ apply }) => {
      const env = harness(pushSettings());
      await startObserver(env);

      await apply(env);
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushController.stops).toBe(1);
    });

    it("stops following claims, but keeps counting points, when no eligible channel remains", async () => {
      const env = harness(pushSettings());
      await startObserver(env);

      env.state.sessions.twitch = { platform: "twitch", status: "idle", offlineChecks: 0 };
      env.state.manualWatch = undefined;
      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushController.claimsFollowed).toBe(false);
      expect(env.channelPointsPushController.onPointsEarned).toBeDefined();
    });

    it.each(["reset", "shutdown"] as const)(
      "stops the observer during host %s",
      async (cleanup) => {
        const env = harness(pushSettings());
        await startObserver(env);

        if (cleanup === "reset") {
          await env.controller.prepareForHostReset();
        } else {
          env.controller.shutdown();
        }
        await env.rawController.settleBackgroundWork();

        expect(env.channelPointsPushController.stops).toBe(1);
      },
    );

    it("stops the observer when Twitch is disabled even if rescheduling the tick jobs fails", async () => {
      let alarmsFail = false;
      const env = harness(pushSettings(), {
        createAlarm: async (name) => {
          if (alarmsFail && name === TWITCH_ALARM_NAME) throw new Error("alarms unavailable");
        },
      });
      await startObserver(env);
      alarmsFail = true;

      await expect(
        env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { enabled: false } } },
        }),
      ).rejects.toThrow("alarms unavailable");
      await env.rawController.settleBackgroundWork();

      expect(env.settings.platform.twitch.enabled).toBe(false);
      expect(env.deps.clearAlarm).toHaveBeenCalledWith(TWITCH_CHANNEL_POINTS_ALARM_NAME);
      expect(env.channelPointsPushController.stops).toBe(1);
    });

    it("starts or stops from a live-event setting toggle without waiting for the alarm, with no playback topic to follow", async () => {
      const env = harness(pushSettings({ channelPointsPushClaim: false }));
      configureEligibleChannel(env);
      env.twitch.claimChannelPoints = vi.fn(async () => true);

      await env.controller.ensureAlarm();
      // Up for the farming session's points, but not following claims.
      expect(env.channelPointsPushController.claimsFollowed).toBe(false);

      env.deps.createAlarm.mockClear();
      await env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { twitch: { channelPointsPushClaim: true } } },
      });

      expect(env.channelPointsPushController.claimsFollowed).toBe(true);
      expect(env.channelPointsPushController.stops).toBe(0);

      await env.controller.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { twitch: { channelPointsPushClaim: false } } },
      });

      // The farming session the first save opened keeps the push up for points.
      expect(env.channelPointsPushController.claimsFollowed).toBe(false);
      expect(env.channelPointsPushController.onPointsEarned).toBeDefined();
    });

    it("saveSettings that enables live-event claiming resolves while start is blocked", async () => {
      const env = harness(pushSettings({ channelPointsPushClaim: false }));
      configureEligibleChannel(env);
      const blocked = deferred<void>();
      env.channelPointsPushController.startBarrier = blocked.promise;

      const save = env.rawController.handleMessage({
        type: "saveSettings",
        settingsPatch: { platform: { twitch: { channelPointsPushClaim: true } } },
      });
      const outcome = await Promise.race([
        save.then(() => "saved" as const),
        new Promise<"blocked">((resolve) => {
          setTimeout(() => resolve("blocked"), 50);
        }),
      ]);

      expect(outcome).toBe("saved");
      expect(env.settings.platform.twitch.channelPointsPushClaim).toBe(true);

      blocked.resolve();
      await env.rawController.settleBackgroundWork();
      expect(env.channelPointsPushController.starts).toBe(1);
    });

    it("skips the alarm lookup while the observer is subscribed", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      env.channelPointsPushController.claimsSubscribed = true;
      env.twitch.claimChannelPoints = vi.fn(async () => true);

      await env.controller.runTwitchChannelPointsClaim();

      expect(env.twitch.claimChannelPoints).not.toHaveBeenCalled();
    });

    it("still looks up channel points when the observer is not subscribed", async () => {
      const env = harness(pushSettings());
      const eligible = configureEligibleChannel(env);
      env.twitch.claimChannelPoints = vi.fn(async () => true);
      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();
      env.channelPointsPushController.claimsSubscribed = false;

      await env.controller.runTwitchChannelPointsClaim();

      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledWith(eligible, {
        signal: expect.any(AbortSignal),
        onBalance: expect.any(Function),
      });
    });

    // #897: the same topic carries watch-streak payouts, followed on its own.
    describe("watch-streak observation", () => {
      const ACCOUNT = "78020132";

      function streakSettings(
        patch: Partial<ExtensionSettings["platform"]["twitch"]> = {},
      ): ExtensionSettings {
        return pushSettings({
          watchlistChannels: ["twitch-creator"],
          watchStreakChannels: ["twitch-creator"],
          ...patch,
        });
      }

      async function observingStreaks(settings: ExtensionSettings) {
        const env = harness(settings);
        const eligible = configureEligibleChannel(env, {
          channelId: "119415848",
          broadcastId: "b1",
        });
        env.state.authHealth = {
          ...env.state.authHealth,
          twitch: { status: "healthy", checkedAt: new Date().toISOString(), accountId: ACCOUNT },
        };
        env.twitch.claimChannelPoints = vi.fn(async () => true);
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        return { env, eligible };
      }

      it.each([
        { autoClaimChannelPoints: true, channelPointsPushClaim: true, polls: false },
        { autoClaimChannelPoints: true, channelPointsPushClaim: false, polls: true },
        { autoClaimChannelPoints: false, channelPointsPushClaim: true, polls: false },
        { autoClaimChannelPoints: false, channelPointsPushClaim: false, polls: false },
      ])(
        "observes streaks independently of claiming (claims $autoClaimChannelPoints, push $channelPointsPushClaim)",
        async ({ autoClaimChannelPoints, channelPointsPushClaim, polls }) => {
          const { env } = await observingStreaks(
            streakSettings({ autoClaimChannelPoints, channelPointsPushClaim }),
          );
          const push = env.channelPointsPushController;
          expect(push.starts).toBe(1);
          expect(push.onWatchStreakEarned).toBeDefined();
          // Observing never turns claim delivery on.
          expect(push.claimsFollowed).toBe(autoClaimChannelPoints && channelPointsPushClaim);
          push.claimsSubscribed = push.claimsFollowed;

          await env.controller.runTwitchChannelPointsClaim();

          if (polls) expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
          else expect(env.twitch.claimChannelPoints).not.toHaveBeenCalled();
        },
      );

      it("does not follow streaks when no channel's streak is kept", async () => {
        const { env } = await observingStreaks(
          streakSettings({ watchStreakChannels: [], channelPointsPushClaim: false }),
        );
        expect(env.channelPointsPushController.onWatchStreakEarned).toBeUndefined();
      });

      function pendingAttempt(env: ReturnType<typeof harness>) {
        const now = new Date().toISOString();
        // What the auth probe records for the signed-in viewer.
        env.state.authHealth = {
          ...env.state.authHealth,
          twitch: { status: "healthy", checkedAt: now, accountId: ACCOUNT },
        };
        env.state.watchStreaks = {
          twitch: {
            attempts: [
              {
                accountId: ACCOUNT,
                channelId: "119415848",
                broadcastId: "b1",
                username: "twitch-creator",
                outcome: "pending",
                startCount: 3,
                sent: 4,
                lastSentAt: now,
                startedAt: now,
                updatedAt: now,
              },
            ],
          },
        };
      }

      it("records a payout for the signed-in account and reports it", async () => {
        const { env } = await observingStreaks(streakSettings());
        pendingAttempt(env);

        env.channelPointsPushController.onWatchStreakEarned?.({
          userId: ACCOUNT,
          channelId: "119415848",
          at: Date.now(),
        });
        await env.rawController.settleBackgroundWork();

        expect(env.state.watchStreaks?.twitch?.attempts[0]?.outcome).toBe("credited");
        const reported = env.reportEvents.mock.calls.flatMap(([events]) => events);
        expect(reported).toContainEqual(
          expect.objectContaining({
            code: "watch_streak_ended",
            data: { channel: "twitch-creator", outcome: "credited" },
          }),
        );
      });

      it("ignores a payout for another account or an unknown channel", async () => {
        const { env } = await observingStreaks(streakSettings());
        pendingAttempt(env);

        env.channelPointsPushController.onWatchStreakEarned?.({
          userId: "1",
          channelId: "119415848",
          at: Date.now(),
        });
        env.channelPointsPushController.onWatchStreakEarned?.({
          userId: ACCOUNT,
          channelId: "999",
          at: Date.now(),
        });
        await env.rawController.settleBackgroundWork();

        expect(env.state.watchStreaks?.twitch?.attempts[0]?.outcome).toBe("pending");
      });
    });

    // Kick's probe reports an account id too, but only Twitch has a push observer.
    it("starts no push observer for a healthy Kick account with an id", async () => {
      const env = harness(pushSettings());
      env.state.authHealth = {
        twitch: { status: "missing_credentials" },
        kick: {
          status: "healthy",
          checkedAt: new Date().toISOString(),
          accountId: "7",
          login: "NightOwl",
        },
      };

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushFactory).not.toHaveBeenCalled();
    });

    // #1457: joining the raids of the watched channel.
    describe("raids", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      const save = (env: ReturnType<typeof harness>, twitch: Record<string, unknown>) =>
        env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch } },
        });

      async function watchingRaids(
        settings = pushSettings({ joinRaids: true }),
        joinRaid: NonNullable<PlatformAdapter["joinRaid"]> = async () => undefined,
      ) {
        const env = harness(settings);
        configureEligibleChannel(env, { channelId: "123" });
        const join = vi.fn(joinRaid);
        env.twitch.joinRaid = join;
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        return { env, join, push: env.channelPointsPushController };
      }

      it("is off by default and follows no raid topic", async () => {
        const { join, push } = await watchingRaids(pushSettings());
        expect(DEFAULT_SETTINGS.platform.twitch.joinRaids).toBe(false);
        expect(push.playback?.channelId).toBe("123");
        expect(push.raid).toBeUndefined();
        expect(join).not.toHaveBeenCalled();
      });

      it("joins on the first update and only once, however often it repeats", async () => {
        const { env, join, push } = await watchingRaids();
        for (let update = 0; update < 5; update += 1) push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        push.emitRaid("raid-1");
        push.emitRaid("raid-1", "raid-over");
        await env.rawController.settleBackgroundWork();
        expect(join).toHaveBeenCalledOnce();
        expect(join).toHaveBeenCalledWith("raid-1", { signal: expect.any(AbortSignal) });
        // It stays on the source: only the offline check may end the watch.
        expect(env.state.sessions.twitch).toMatchObject({
          status: "watching",
          channel: { channelId: "123" },
        });
      });

      it("records the raid before it asks Twitch, so a restart does not join again", async () => {
        let recorded: unknown;
        const first = await watchingRaids(undefined, async () => {
          recorded = first.env.state.raidJoins?.twitch;
        });
        first.push.emitRaid("raid-1");
        await first.env.rawController.settleBackgroundWork();
        expect(recorded).toEqual(["raid-1"]);

        const restarted = await watchingRaids();
        restarted.env.state.raidJoins = structuredClone(first.env.state.raidJoins);
        restarted.push.emitRaid("raid-1");
        await restarted.env.rawController.settleBackgroundWork();
        expect(restarted.join).not.toHaveBeenCalled();
        restarted.push.emitRaid("raid-2");
        await restarted.env.rawController.settleBackgroundWork();
        expect(restarted.join).toHaveBeenCalledOnce();
      });

      it("remembers a raid it joined before another channel's", async () => {
        const { env, join, push } = await watchingRaids();
        for (const raidId of ["raid-1", "raid-2", "raid-1"]) {
          push.emitRaid(raidId);
          await env.rawController.settleBackgroundWork();
        }
        expect(join.mock.calls.map(([raidId]) => raidId)).toEqual(["raid-1", "raid-2"]);
      });

      it("keeps a short record", async () => {
        const { env, push } = await watchingRaids();
        for (let raid = 0; raid < 30; raid += 1) {
          push.emitRaid(`raid-${raid}`);
          await env.rawController.settleBackgroundWork();
        }
        expect(env.state.raidJoins?.twitch).toHaveLength(10);
        expect(env.state.raidJoins?.twitch?.at(-1)).toBe("raid-29");
      });

      it("sends nothing when the record cannot be saved", async () => {
        const { env, join, push } = await watchingRaids();
        const saveState = env.deps.saveState.getMockImplementation()!;
        let failures = 0;
        env.deps.saveState.mockImplementation(async (state, ...rest) => {
          // Only the first save of a raid fails: others can come before it.
          if (state.raidJoins && failures++ === 0) throw new Error("disk full");
          await saveState(state, ...rest);
        });
        push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        expect(failures).toBe(1);
        expect(join).not.toHaveBeenCalled();
      });

      it("sends nothing when the watch moves between the check and the record", async () => {
        const { env, join, push } = await watchingRaids();
        let reads = 0;
        const load = env.deps.loadState.getMockImplementation()!;
        env.deps.loadState.mockImplementation(async () => {
          reads += 1;
          const state = await load();
          // The commit's own read follows the check's.
          if (reads === 2) state.sessions.twitch.channel!.channelId = "456";
          return state;
        });
        push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(join).not.toHaveBeenCalled();
        expect(env.state.raidJoins).toBeUndefined();
      });

      it.each<[string, (env: ReturnType<typeof harness>) => void]>([
        [
          "raids are switched off",
          (env) => {
            env.settings.platform.twitch.joinRaids = false;
          },
        ],
        [
          "the daily pause begins",
          (env) => {
            const at = (offsetMs: number) =>
              new Date(Date.now() + offsetMs).toISOString().slice(11, 16);
            env.settings.watchPauseSchedule = {
              enabled: true,
              start: at(-60 * 60_000),
              end: at(60 * 60_000),
              timeZone: "UTC",
            };
          },
        ],
      ])("sends nothing when %s while the raid is recorded", async (_name, change) => {
        const { env, join, push } = await watchingRaids();
        const saveState = env.deps.saveState.getMockImplementation()!;
        env.deps.saveState.mockImplementation(async (state, ...rest) => {
          await saveState(state, ...rest);
          if (state.raidJoins) change(env);
        });
        push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        expect(env.state.raidJoins?.twitch).toEqual(["raid-1"]);
        expect(join).not.toHaveBeenCalled();
      });

      it("warns once and stops when Twitch no longer knows the request", async () => {
        const { env, join, push } = await watchingRaids(undefined, async () => {
          throw new RaidJoinUnsupportedError("Twitch no longer knows the JoinRaid request");
        });
        for (let raid = 0; raid < 5; raid += 1) {
          push.emitRaid(`raid-${raid}`);
          await env.rawController.settleBackgroundWork();
        }
        expect(join).toHaveBeenCalledOnce();
        expect(allDiagnostics(env).filter(({ message }) => /JoinRaid/.test(message))).toHaveLength(
          1,
        );
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        expect(push.raid).toBeUndefined();
        expect(push.playback?.channelId).toBe("123");
      });

      it("follows the setting without a restart", async () => {
        const { env, join, push } = await watchingRaids(pushSettings());
        await save(env, { joinRaids: true });
        await env.rawController.settleBackgroundWork();
        expect(push.raid?.channelId).toBe("123");
        const stale = push.raid!;
        await save(env, { joinRaids: false });
        await env.rawController.settleBackgroundWork();
        expect(push.raid).toBeUndefined();
        // An update that was already on its way.
        stale.onNotice({ type: "raid-update", raidId: "raid-1", channelId: "123" });
        await env.rawController.settleBackgroundWork();
        expect(join).not.toHaveBeenCalled();
        expect(push.stops).toBe(0);
      });

      it("warns once when a host that suspends its live connection (the CLI) reports it down", async () => {
        const { env, push } = await watchingRaids();
        push.pointsAvailable = false;
        for (let run = 0; run < 3; run += 1) {
          await env.controller.ensureAlarm();
          await env.rawController.settleBackgroundWork();
        }
        expect(
          allDiagnostics(env).filter(({ message }) =>
            message.includes("Raids cannot be joined meanwhile."),
          ),
        ).toEqual([expect.objectContaining({ level: "warn" })]);
      });

      it("does not need channel-points claiming", async () => {
        const { env, join, push } = await watchingRaids(
          pushSettings({
            joinRaids: true,
            autoClaimChannelPoints: false,
            channelPointsPushClaim: false,
          }),
        );
        push.emitRaid("raid-1");
        await env.rawController.settleBackgroundWork();
        expect(join).toHaveBeenCalledOnce();
      });

      it.each<[string, (env: ReturnType<typeof harness>) => void]>([
        [
          "another channel is watched",
          (env) => configureEligibleChannel(env, { channelId: "456" }),
        ],
        [
          "nothing is watched",
          (env) => {
            env.state.sessions.twitch = { platform: "twitch", status: "idle", offlineChecks: 0 };
          },
        ],
        [
          "the account is signed out",
          (env) => {
            env.state.authHealth = {
              ...env.state.authHealth,
              twitch: { status: "missing_credentials" },
            };
          },
        ],
        [
          "the user is watching by themselves",
          (env) => {
            env.state.manualWatch = {
              twitch: {
                platform: "twitch",
                active: true,
                tabId: 9,
                checkedAt: new Date().toISOString(),
              },
            };
          },
        ],
        [
          "the daily pause has begun",
          (env) => {
            const at = (offsetMs: number) =>
              new Date(Date.now() + offsetMs).toISOString().slice(11, 16);
            env.settings.watchPauseSchedule = {
              enabled: true,
              start: at(-60 * 60_000),
              end: at(60 * 60_000),
              timeZone: "UTC",
            };
          },
        ],
        [
          "the platform is off",
          (env) => {
            env.settings.platform.twitch.enabled = false;
          },
        ],
      ])("does nothing when %s", async (_name, change) => {
        const { env, join, push } = await watchingRaids();
        const raid = push.raid!;
        change(env);
        raid.onNotice({ type: "raid-update", raidId: "raid-1", channelId: "123" });
        await env.rawController.settleBackgroundWork();
        expect(join).not.toHaveBeenCalled();
        expect(env.state.raidJoins).toBeUndefined();
        // The topic goes with the next reconcile.
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        expect(push.raid?.channelId).not.toBe("123");
      });

      it.each(["cancelled", "switched off", "signed out", "shut down"])(
        "ends a join still on its way when it is %s",
        async (how) => {
          let signal: AbortSignal | undefined;
          const { env, push } = await watchingRaids(
            undefined,
            (_raidId, options) =>
              new Promise((_resolve, reject) => {
                signal = options?.signal;
                signal?.addEventListener("abort", () => reject(signal?.reason));
              }),
          );
          push.emitRaid("raid-1");
          await vi.waitFor(() => expect(signal).toBeDefined());
          if (how === "cancelled") push.emitRaid("raid-1", "raid-over");
          else if (how === "switched off") await save(env, { joinRaids: false });
          else if (how === "signed out") await env.controller.invalidateAuthHealth("twitch");
          else env.controller.shutdown();
          await vi.waitFor(() => expect(signal?.aborted).toBe(true));
          await env.rawController.settleBackgroundWork();
          expect(
            allDiagnostics(env).filter(
              (event) => event.level === "warn" && /raid/i.test(event.message),
            ),
          ).toEqual([]);
        },
      );

      it("reports a refusal once and never retries it, through hours of ticks", async () => {
        const { env, join, push } = await watchingRaids(undefined, async () => {
          throw new Error("Twitch refused the raid: NOT_ELIGIBLE");
        });
        vi.useFakeTimers({ toFake: ["Date"] });
        for (let minute = 0; minute < 3 * 60; minute += 1) {
          push.emitRaid("raid-1");
          await env.controller.ensureAlarm();
          await env.rawController.settleBackgroundWork();
          vi.setSystemTime(Date.now() + 60_000);
        }
        expect(join).toHaveBeenCalledOnce();
        expect(
          allDiagnostics(env).filter(({ message }) => message.includes("NOT_ELIGIBLE")),
        ).toHaveLength(1);
        const session = env.state.sessions.twitch;
        expect(session.status).toBe("watching");
        expect(session.errorChecks ?? 0).toBe(0);
        expect(session.retryAfter).toBeUndefined();
        expect(env.state.authHealth.twitch.status).toBe("healthy");
        expect(push.stops).toBe(0);
      });
    });

    // #759: the same observer follows the watched channel's playback topic.
    describe("playback topic", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      async function watchingPlayback(settings = pushSettings({ channelPointsPushClaim: false })) {
        const env = harness(settings);
        configureEligibleChannel(env, { channelId: "123" });
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        return env;
      }

      it("follows the watched channel even with live-event claiming off", async () => {
        const env = await watchingPlayback();
        expect(env.channelPointsPushController.starts).toBe(1);
        expect(env.channelPointsPushController.claimsFollowed).toBe(false);
        expect(env.channelPointsPushController.playback?.channelId).toBe("123");
      });

      it("keeps following playback when live-event claiming is turned off", async () => {
        const env = await watchingPlayback(pushSettings());
        await env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { channelPointsPushClaim: false } } },
        });
        await env.rawController.settleBackgroundWork();
        expect(env.channelPointsPushController.stops).toBe(0);
        expect(env.channelPointsPushController.claimsFollowed).toBe(false);
        expect(env.channelPointsPushController.playback?.channelId).toBe("123");
      });

      it("drops the check when the watched channel changes", async () => {
        const env = await watchingPlayback();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        env.channelPointsPushController.emitPlayback("stream-down");
        configureEligibleChannel(env, { channelId: "456" });
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        expect(env.channelPointsPushController.playback?.channelId).toBe("456");
        const ticks = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        await vi.advanceTimersByTimeAsync(120_000);
        vi.useRealTimers();
        await env.rawController.settleBackgroundWork();
        expect(env.twitch.refreshCampaigns).toHaveBeenCalledTimes(ticks);
      });

      it("follows both topics when live-event claiming is on", async () => {
        const env = await watchingPlayback(pushSettings());
        expect(env.channelPointsPushController.claimsFollowed).toBe(true);
        expect(env.channelPointsPushController.playback?.channelId).toBe("123");
      });

      it("checks the channel a minute after a stream-down push", async () => {
        const env = await watchingPlayback();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const ticks = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        env.channelPointsPushController.emitPlayback("stream-down");
        await vi.advanceTimersByTimeAsync(59_000);
        expect(env.twitch.refreshCampaigns).toHaveBeenCalledTimes(ticks);
        await vi.advanceTimersByTimeAsync(1_000);
        vi.useRealTimers();
        await vi.waitFor(() =>
          expect(vi.mocked(env.twitch.refreshCampaigns).mock.calls.length).toBeGreaterThan(ticks),
        );
        await vi.waitFor(() =>
          expect(allDiagnostics(env)).toContainEqual(
            expect.objectContaining({
              message: "Twitch reported the watched stream ended; checking it in 60 s",
            }),
          ),
        );
      });

      it("drops the check when a stream-up follows", async () => {
        const env = await watchingPlayback();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const ticks = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        env.channelPointsPushController.emitPlayback("stream-down");
        env.channelPointsPushController.emitPlayback("stream-up");
        await vi.advanceTimersByTimeAsync(120_000);
        vi.useRealTimers();
        await env.rawController.settleBackgroundWork();
        expect(env.twitch.refreshCampaigns).toHaveBeenCalledTimes(ticks);
      });

      it("drops the check when the observer stops", async () => {
        const env = await watchingPlayback();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const ticks = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        env.channelPointsPushController.emitPlayback("stream-down");
        await env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { enabled: false } } },
        });
        await env.rawController.settleBackgroundWork();
        expect(env.channelPointsPushController.stops).toBe(1);
        // Re-enabled, so a tick that still fired would reach the adapter.
        await env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { enabled: true } } },
        });
        await env.rawController.settleBackgroundWork();
        const afterToggle = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        await vi.advanceTimersByTimeAsync(120_000);
        vi.useRealTimers();
        await env.rawController.settleBackgroundWork();
        expect(env.twitch.refreshCampaigns).toHaveBeenCalledTimes(afterToggle);
        void ticks;
      });

      it("does not follow playback while nothing is watched", async () => {
        const env = harness(pushSettings({ channelPointsPushClaim: false }));
        configureEligibleChannel(env, { channelId: "123" });
        env.state.sessions.twitch = { platform: "twitch", status: "idle", offlineChecks: 0 };
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        // The push may be up for the farming session's points; it follows no
        // playback topic.
        expect(env.channelPointsPushController.playback).toBeUndefined();
      });
    });

    // #757: while NoPixelV is the tabless watch source, the same observer
    // follows its broadcast topic and refreshes it on a giveaway message.
    describe("extension broadcast topic", () => {
      async function watchingNoPixel(
        watchMode: "tabless" | "tab" = "tabless",
        hook = true,
        token: string | null = "extension-jwt",
      ) {
        const refreshSupplementalSource = vi.fn();
        const env = harness(pushSettings({ channelPointsPushClaim: false }), {
          selectSupplementalWatchTarget: async () => undefined,
          supplementalBroadcastToken: () => token ?? undefined,
          ...(hook ? { refreshSupplementalSource } : {}),
        });
        configureEligibleChannel(env, { channelId: "123" });
        env.state.sessions.twitch = {
          ...env.state.sessions.twitch,
          watchMode,
          supplementalWatch: { id: "nopixel", tablessOnly: true },
        };
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        return { env, refreshSupplementalSource };
      }

      it("follows NoPixelV's topic and refreshes it on a giveaway message only", async () => {
        const { env, refreshSupplementalSource } = await watchingNoPixel();
        const owner = env.channelPointsPushController.extensionBroadcast;
        expect(owner).toMatchObject({
          channelId: "123",
          extensionId: "nstuq90nghenyqwqme61jgvmtp253a",
          token: "extension-jwt",
        });
        owner!.onEvent("news.posts.created");
        expect(refreshSupplementalSource).not.toHaveBeenCalled();
        owner!.onEvent("cards.giveaway.started");
        owner!.onEvent("cards.giveaway.ended");
        expect(refreshSupplementalSource.mock.calls).toEqual([
          ["nopixel", "123"],
          ["nopixel", "123"],
        ]);
      });

      it("follows the topic as soon as the provider session's token appears, without waiting for a tick", async () => {
        let token: string | undefined;
        const env = harness(pushSettings({ channelPointsPushClaim: false }), {
          selectSupplementalWatchTarget: async () => undefined,
          supplementalBroadcastToken: () => token,
          refreshSupplementalSource: () => undefined,
        });
        configureEligibleChannel(env, { channelId: "123" });
        env.state.sessions.twitch = {
          ...env.state.sessions.twitch,
          watchMode: "tabless",
          supplementalWatch: { id: "nopixel", tablessOnly: true },
        };
        await env.controller.ensureAlarm();
        await env.rawController.settleBackgroundWork();
        expect(env.channelPointsPushController.extensionBroadcast).toBeUndefined();
        token = "extension-jwt";
        const ticks = vi.mocked(env.twitch.refreshCampaigns).mock.calls.length;
        await env.controller.reconcileTwitchObservers();
        await env.rawController.settleBackgroundWork();
        expect(env.channelPointsPushController.extensionBroadcast).toMatchObject({
          channelId: "123",
          token: "extension-jwt",
        });
        expect(env.twitch.refreshCampaigns).toHaveBeenCalledTimes(ticks);
      });

      it("does not follow it for a tab watch or a host without the refresh hook", async () => {
        expect(
          (await watchingNoPixel("tab")).env.channelPointsPushController.extensionBroadcast,
        ).toBeUndefined();
        expect(
          (await watchingNoPixel("tabless", false)).env.channelPointsPushController
            .extensionBroadcast,
        ).toBeUndefined();
        // No session JWT yet: the next reconcile picks it up.
        expect(
          (await watchingNoPixel("tabless", true, null)).env.channelPointsPushController
            .extensionBroadcast,
        ).toBeUndefined();
      });
    });

    it("claims from a live-event notice for the eligible channel", async () => {
      const env = harness(pushSettings());
      await startObserver(env);

      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      await vi.waitFor(() =>
        expect(env.twitch.claimChannelPoints).toHaveBeenCalledWith(
          expect.objectContaining({ channelId: "channel-1" }),
          expect.objectContaining({ claimId: "claim-1", channelId: "channel-1" }),
        ),
      );
      expect(allDiagnostics(env)).toContainEqual(
        expect.objectContaining({
          platform: "twitch",
          level: "info",
          message: "Claimed channel points for twitch-creator",
        }),
      );
    });

    it("drops a live-event notice whose channel id does not match the eligible channel", async () => {
      const env = harness(pushSettings());
      await startObserver(env, { channelId: "a" });

      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "b" });
      await env.controller.settleBackgroundWork();

      expect(env.twitch.claimChannelPoints).not.toHaveBeenCalled();
    });

    it("claims a live-event notice when the eligible channel has no channel id", async () => {
      const env = harness(pushSettings());
      await startObserver(env, { username: "manual-creator" });

      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      await vi.waitFor(() =>
        expect(env.twitch.claimChannelPoints).toHaveBeenCalledWith(
          expect.objectContaining({ username: "manual-creator" }),
          expect.objectContaining({ claimId: "claim-1", channelId: "channel-1" }),
        ),
      );
    });

    it("dedupes an in-flight live-event claim id to a single mutation", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      const firstClaim = deferred<boolean>();
      env.twitch.claimChannelPoints = vi.fn(async () => firstClaim.promise);

      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
      firstClaim.resolve(true);
      await env.controller.settleBackgroundWork();
      expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce();
    });

    it("runs live-event claims one at a time, each once, behind a running job claim", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      const jobClaim = deferred<boolean>();
      let concurrentClaims = 0;
      let maxConcurrentClaims = 0;
      const claimIds: Array<string | undefined> = [];
      env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
        claimIds.push(options?.claimId);
        concurrentClaims += 1;
        maxConcurrentClaims = Math.max(maxConcurrentClaims, concurrentClaims);
        if (!options?.claimId) await jobClaim.promise;
        await Promise.resolve();
        concurrentClaims -= 1;
        return true;
      });

      const job = env.controller.runTwitchChannelPointsClaim();
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      env.channelPointsPushController.emitClaim({ claimId: "claim-2", channelId: "channel-1" });
      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      jobClaim.resolve(true);
      await job;
      await env.controller.settleBackgroundWork();

      expect(claimIds).toEqual([undefined, "claim-1", "claim-2"]);
      expect(maxConcurrentClaims).toBe(1);
    });

    it("does not start the observer when auth was invalidated between a tick's commit and its reconcile", async () => {
      const env = harness(pushSettings());
      configureEligibleChannel(env);
      env.twitch.claimChannelPoints = vi.fn(async () => false);
      // Ad focus follows the committed sessions before the push is reconciled;
      // hold it there.
      const focusing = deferred<void>();
      env.deps.applyAdFocus.mockImplementationOnce(async () => await focusing.promise);

      const tick = env.controller.tick(["twitch"], "manual_tick");
      await vi.waitFor(() => expect(env.deps.applyAdFocus).toHaveBeenCalledOnce());
      expect(env.state.sessions.twitch.status).toBe("watching");
      await env.controller.invalidateAuthHealth("twitch");
      focusing.resolve();
      await tick;
      await env.rawController.settleBackgroundWork();

      expect(env.channelPointsPushFactory).not.toHaveBeenCalled();
      expect(env.channelPointsPushController.starts).toBe(0);
    });

    // Auth transitions reach the push through its after-commit hook (#595).
    // A hook acts on the commit it observes, so one that runs late may stop a
    // push restarted after auth recovered; the next reconcile starts it again.
    it("restarts an observer that an older auth commit's late hook stopped", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      const stopping = deferred<void>();
      const stop = vi
        .spyOn(env.channelPointsPushController, "stop")
        .mockImplementationOnce(() => stopping.promise);

      const first = env.controller.invalidateAuthHealth("twitch");
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      const saves = env.deps.saveState.mock.calls.length;
      const second = env.controller.invalidateAuthHealth("twitch");
      await vi.waitFor(() => expect(env.deps.saveState.mock.calls.length).toBeGreaterThan(saves));
      const checking = env.controller.checkAuthHealth("twitch");
      await vi.waitFor(() => expect(env.state.authHealth.twitch.status).toBe("healthy"));
      await env.controller.ensureAlarm();
      await vi.waitFor(() => expect(env.channelPointsPushController.starts).toBe(2));

      stopping.resolve();
      await Promise.all([first, second, checking]);
      await env.rawController.settleBackgroundWork();
      expect(stop).toHaveBeenCalledTimes(2);

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();
      expect(env.channelPointsPushController.starts).toBe(3);
      expect(stop).toHaveBeenCalledTimes(2);
    });

    it("does not hold a Kick auth transition behind a Twitch observer that is still stopping", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      const stopping = deferred<void>();
      vi.spyOn(env.channelPointsPushController, "stop").mockImplementationOnce(
        () => stopping.promise,
      );

      const twitch = env.controller.invalidateAuthHealth("twitch");
      await vi.waitFor(() => expect(env.channelPointsPushController.stop).toHaveBeenCalledOnce());
      try {
        await env.controller.invalidateAuthHealth("kick");
        expect(env.state.authHealth.kick.status).toBe("checking");
      } finally {
        stopping.resolve();
        await twitch;
      }
      expect(env.state.authHealth.twitch.status).toBe("checking");
    });

    it("starts the observer from the state a tick commits", async () => {
      const env = harness(pushSettings());
      configureEligibleChannel(env);
      env.twitch.claimChannelPoints = vi.fn(async () => false);

      await env.controller.tick(["twitch"], "manual_tick");

      expect(env.channelPointsPushController.starts).toBe(1);
    });

    it("aborts a live-event claim on shutdown, without reporting a failure", async () => {
      const env = harness(pushSettings());
      await startObserver(env);
      let signal: AbortSignal | undefined;
      env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
        signal = options?.signal;
        return await new Promise<boolean>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), {
            once: true,
          });
        });
      });

      env.channelPointsPushController.emitClaim({ claimId: "claim-1", channelId: "channel-1" });
      await vi.waitFor(() => expect(env.twitch.claimChannelPoints).toHaveBeenCalledOnce());
      env.controller.shutdown();
      await env.rawController.settleBackgroundWork();

      expect(signal?.aborted).toBe(true);
      expect(allDiagnostics(env)).not.toContainEqual(
        expect.objectContaining({ level: "warn", message: "Controller shutdown" }),
      );
    });

    it("does not mutate session error or heartbeat state when the observer reports a failure", async () => {
      const env = harness(pushSettings());
      configureEligibleChannel(env);
      env.state.sessions.twitch = {
        ...env.state.sessions.twitch,
        errorChecks: 3,
        heartbeatChecks: 4,
        lastHeartbeatOk: false,
        tablessFallback: true,
        watchMode: "tabless",
      };
      const beforeSession = structuredClone(env.state.sessions.twitch);
      env.channelPointsPushController.pushDiagnostic("Hermes reconnect failed");

      await env.controller.ensureAlarm();
      await env.rawController.settleBackgroundWork();

      expect(env.state.sessions.twitch).toEqual(beforeSession);
      expect(allDiagnostics(env)).toContainEqual(
        expect.objectContaining({
          platform: "twitch",
          level: "warn",
          message: "Hermes reconnect failed",
        }),
      );
    });
  });
});
