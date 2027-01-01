import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import {
  PLATFORMS,
  type EngineSettings,
  type ManagedWatchTab,
  type Platform,
  type SchedulerState,
  type WatchSession,
} from "@lurkloot/shared/models";
import { isFarmingActive } from "@lurkloot/shared/settings";
import { registerManagedPageContextTabs } from "../core/tabRegistry";
import { ALARM_NAME, KICK_ALARM_NAME, TWITCH_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import { emitHostCallbackError, farmingLifecycleEvents } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type { ControllerCalls } from "./types";

function staleStartupCleanup(
  state: SchedulerState,
  preservePageContexts = false,
): {
  hasStaleSession: boolean;
  managedTabs: ManagedWatchTab[];
  state: SchedulerState;
} {
  let hasStaleSession = false;
  const managedTabs = new Map<number, ManagedWatchTab>();
  const sessions = { ...state.sessions };

  for (const platform of PLATFORMS) {
    const session = state.sessions[platform];
    const managedTab = state.managedWatchTabs?.[platform];
    const managedPageContextTab = state.managedPageContextTabs?.[platform];
    if (managedTab?.ownedByExtension) managedTabs.set(managedTab.tabId, managedTab);

    if (
      session.status === "watching"
      || session.tabId != null
      || managedTab
      || (!preservePageContexts && managedPageContextTab)
    ) {
      hasStaleSession = true;
      sessions[platform] = pausedStartupSession(session);
    }
  }

  return {
    hasStaleSession,
    managedTabs: [...managedTabs.values()],
    state: {
      ...state,
      sessions,
      managedWatchTabs: {},
      managedPageContextTabs: preservePageContexts ? state.managedPageContextTabs : {},
    },
  };
}

function pausedStartupSession(session: WatchSession): WatchSession {
  return {
    ...session,
    status: "paused",
    channel: undefined,
    campaignId: undefined,
    rewardId: undefined,
    channelSwitch: undefined,
    tabId: undefined,
    tabManagedByExtension: undefined,
    playback: undefined,
    playbackChecks: 0,
    errorChecks: 0,
    retryAfter: undefined,
    message: "Browser restarted; farming paused",
    reasonCode: "runtime_restart",
  };
}

// Startup, jobs, snapshot, shutdown and host reset.
export function createLifecycle<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice, tabRegistry }: Pick<ControllerSlices<S>, "tabRegistry" | "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "resetTwitchIntegrity"
    | "abortActiveTicks"
    | "abortClaimHandoffs"
    | "abortClaimOnlyOperations"
    | "abortAccountProgressPolls"
    | "abortNotificationDeliveries"
    | "abortChannelPointsBalanceReads"
    | "abortWatchlistStatusPolls"
    | "abortWatchStreaks"
    | "abortRewardCodes"
    | "abortKickChallengeClaims"
    | "abortTwitchChannelPointsClaims"
    | "reconcileFarmingSessions"
    | "cancelHeartbeatPublicationLeases"
    | "ensureAccountProgressJob"
    | "ensureChannelPointsBalanceJob"
    | "ensureWatchlistStatusJob"
    | "ensureWatchStreakJob"
    | "ensureRewardCodesJob"
    | "ensureHeartbeatJob"
    | "clearHeartbeatOwnership"
    | "clearHeartbeatOwnershipInBackground"
    | "clearKickChallengeJobBestEffort"
    | "clearDropClaimJobsBestEffort"
    | "clearTwitchChannelPointsAlarmBestEffort"
    | "clearTwitchIntegrityAlarmBestEffort"
    | "closeTwitchIntegrityLifecycle"
    | "invalidateDiscoverySignalAdmission"
    | "invalidateSelection"
    | "markPlatformsStarting"
    | "normalizeStartupSettings"
    | "commitState"
    | "reconcileKickChallengeJob"
    | "reconcileDropClaimJobs"
    | "reconcileWatchPauseJob"
    | "reconcileTwitchChannelPointsAlarm"
    | "refreshAuthHealth"
    | "reportBestEffort"
    | "stopDiscoverySignalControllersAndReport"
    | "stopDiscoverySignalControllersInBackground"
    | "stopTwitchChannelPointsPushAndReport"
    | "stopTwitchChannelPointsPushInBackground"
    | "chatPresenceStatuses"
    | "withListedCampaigns"
    | "stopChatPresenceAndReport"
    | "stopChatPresenceInBackground"
    | "tick"
    | "withEventCollector"
    | "withSettingsLock"
    | "withStateLock"
    | "invalidateDiscoveryLane"
    | "invalidateTwitchSettingsTransitions"
    | "resumeTickAdmission"
    | "stopDiscoveryLane"
    | "suspendTickAdmission"
  >,
): Pick<
  ControllerCalls<S>,
  | "ensureAlarm"
  | "ensureCadenceJobs"
  | "rescheduleTickJobs"
  | "ensureInstalledAt"
  | "reconcileStartup"
  | "handleStartup"
  | "snapshot"
  | "shutdown"
  | "prepareForHostReset"
> {
  const {
    resetTwitchIntegrity,
    abortActiveTicks,
    abortClaimHandoffs,
    abortClaimOnlyOperations,
    abortAccountProgressPolls,
    abortNotificationDeliveries,
    abortChannelPointsBalanceReads,
    abortWatchlistStatusPolls,
    abortWatchStreaks,
    abortRewardCodes,
    abortKickChallengeClaims,
    abortTwitchChannelPointsClaims,
    cancelHeartbeatPublicationLeases,
    ensureAccountProgressJob,
    ensureChannelPointsBalanceJob,
    ensureWatchlistStatusJob,
    ensureWatchStreakJob,
    ensureRewardCodesJob,
    ensureHeartbeatJob,
    clearHeartbeatOwnership,
    clearHeartbeatOwnershipInBackground,
    clearKickChallengeJobBestEffort,
    clearDropClaimJobsBestEffort,
    clearTwitchChannelPointsAlarmBestEffort,
    clearTwitchIntegrityAlarmBestEffort,
    closeTwitchIntegrityLifecycle,
    invalidateDiscoverySignalAdmission,
    invalidateSelection,
    markPlatformsStarting,
    normalizeStartupSettings,
    commitState,
    reconcileKickChallengeJob,
    reconcileDropClaimJobs,
    reconcileWatchPauseJob,
    reconcileTwitchChannelPointsAlarm,
    refreshAuthHealth,
    reportBestEffort,
    stopDiscoverySignalControllersAndReport,
    stopDiscoverySignalControllersInBackground,
    stopTwitchChannelPointsPushAndReport,
    stopTwitchChannelPointsPushInBackground,
    chatPresenceStatuses,
    withListedCampaigns,
    stopChatPresenceAndReport,
    stopChatPresenceInBackground,
    tick,
    withEventCollector,
    withSettingsLock,
    withStateLock,
    invalidateDiscoveryLane,
    invalidateTwitchSettingsTransitions,
    resumeTickAdmission,
    stopDiscoveryLane,
    suspendTickAdmission,
    reconcileFarmingSessions,
  } = lateBound(calls);

  async function ensureAlarm(): Promise<void> {
    // On install and update: a platform already farming gets its session, which
    // a version without sessions never opened.
    await reconcileFarmingSessions();
    const settings = await ports.storage.loadSettings();
    await ensureCadenceJobs(settings);
    await reconcileTwitchChannelPointsAlarm(settings);
    await reconcileDropClaimJobs(settings);
    await reconcileKickChallengeJob(settings);
    await reconcileWatchPauseJob(settings);
    if (settings.autoStartDropFarming && isFarmingActive(settings)) {
      await tick(undefined, "install");
    } else {
      await refreshAuthHealth(PLATFORMS, settings);
    }
  }

  async function ensureSchedulerAlarms(periodInMinutes: number): Promise<void> {
    await ports.jobs.cancel(ALARM_NAME);
    await Promise.all([
      ports.jobs.ensure(TWITCH_ALARM_NAME, { periodInMinutes }),
      ports.jobs.ensure(KICK_ALARM_NAME, { periodInMinutes }),
    ]);
  }

  // The per-platform tick jobs at the poll interval and the 1-minute watch
  // heartbeat job: the cadence every host runs.
  async function ensureCadenceJobs(settings?: S): Promise<void> {
    const { pollIntervalMinutes } = settings ?? (await ports.storage.loadSettings());
    await ensureSchedulerAlarms(pollIntervalMinutes);
    await ensureHeartbeatJob();
    await ensureAccountProgressJob();
    await ensureWatchlistStatusJob();
    await ensureChannelPointsBalanceJob();
    await ensureWatchStreakJob();
    await ensureRewardCodesJob();
  }

  // Re-anchors the tick jobs after a settings commit, with no lock held.
  // Reschedules queue behind each other and each reads the settings when it
  // runs, so the last one applies the latest poll interval even when commits
  // finish out of order.
  let tickJobsReschedule: Promise<void> = Promise.resolve();
  function rescheduleTickJobs(): Promise<void> {
    const run = tickJobsReschedule.then(async () => {
      const { pollIntervalMinutes } = await ports.storage.loadSettings();
      await ensureSchedulerAlarms(pollIntervalMinutes);
    });
    tickJobsReschedule = run.catch(() => undefined);
    return run;
  }

  async function ensureInstalledAt(installedAt = new Date().toISOString()): Promise<void> {
    await withStateLock(async () => {
      await commitState(PLATFORMS, undefined, (state) =>
        state.installedAt ? undefined : { ...state, installedAt },
      );
    });
  }

  // A leftover watch tab the browser would not close stays owned, so the next
  // tick reuses it or closes it instead of opening a second one beside it. The
  // cleanup above has already forgotten every tab, and only the ones confirmed
  // open come back: a tab id from before a browser restart may now belong to a
  // tab of the user's. A failed save is reported and does not stop the rest of
  // the reconciliation.
  async function keepOwningLeftoverTabs(stillOpen: readonly ManagedWatchTab[]): Promise<void> {
    await withStateLock(() =>
      withEventCollector(async (emit, events) => {
        try {
          const kept = new Set<number>();
          await commitState(PLATFORMS, undefined, (state) => {
            const sessions = { ...state.sessions };
            const managedWatchTabs = { ...state.managedWatchTabs };
            for (const tab of stillOpen) {
              const session = sessions[tab.platform];
              // Another tick may have taken a tab since; it owns that one.
              if (managedWatchTabs[tab.platform] || session.tabId !== undefined) continue;
              kept.add(tab.tabId);
              managedWatchTabs[tab.platform] = tab;
              sessions[tab.platform] = {
                ...session,
                tabId: tab.tabId,
                tabManagedByExtension: true,
              };
            }
            return kept.size > 0 ? { ...state, sessions, managedWatchTabs } : undefined;
          });
          for (const { platform, tabId } of stillOpen) {
            emit({
              category: "diagnostic",
              platform,
              level: "warn",
              message: kept.has(tabId)
                ? `Could not close watch tab ${tabId}; still managing it`
                : `Could not close watch tab ${tabId}, and another watch tab is already open`,
            });
          }
        } catch (error) {
          for (const { platform } of stillOpen)
            emitHostCallbackError(emit, platform, error, "Could not keep managing a watch tab");
        }
        await reportBestEffort(events);
      }),
    );
  }

  // The restart reconciliation every host runs when its process starts
  // (#593): the extension on browser startup, the CLI on every process start.
  // It re-ensures the jobs, releases heartbeat ownership held by the previous
  // process, pauses sessions it left watching, releases its tabs, and returns
  // the normalized settings. It does not resume farming.
  async function reconcileStartup(): Promise<S> {
    // A restart kills the watchers a handoff would transmit through, so leave
    // no loop running against them.
    abortClaimHandoffs();
    const settings = await ports.storage.loadSettings();
    await ensureCadenceJobs(settings);
    await reconcileTwitchChannelPointsAlarm(settings);
    await reconcileDropClaimJobs(settings);
    await reconcileKickChallengeJob(settings);
    await reconcileWatchPauseJob(settings);
    // A restart kills any in-memory watchers; atomically release their lane
    // ownership before host cleanup, then let tick() rebuild fresh instances.
    await clearHeartbeatOwnership(PLATFORMS);

    const preservePageContexts = isFarmingActive(settings) && settings.autoStartDropFarming;
    const { state, cleanup } = await withStateLock(async () => {
      let read: { state: SchedulerState; cleanup: ReturnType<typeof staleStartupCleanup> };
      await commitState(PLATFORMS, undefined, (state) => {
        registerManagedPageContextTabs(
          tabRegistry,
          preservePageContexts ? (state.managedPageContextTabs ?? {}) : {},
        );
        const cleanup = staleStartupCleanup(state, preservePageContexts);
        read = { state, cleanup };
        return cleanup.hasStaleSession ? cleanup.state : undefined;
      });
      const { state, cleanup } = read!;
      if (cleanup.hasStaleSession)
        await reportBestEffort(farmingLifecycleEvents(state, cleanup.state));
      return { state, cleanup };
    });
    if (!cleanup.hasStaleSession) return normalizeStartupSettings();

    const { tabs } = ports;
    if (tabs && cleanup.managedTabs.length > 0) {
      // Tabs left over from before the host restarted.
      const stillOpen = await tabs.watch.closeManaged(cleanup.managedTabs, "host-restart");
      if (stillOpen.length > 0) await keepOwningLeftoverTabs(stillOpen);
    }
    if (
      !preservePageContexts
      && tabs
      && Object.keys(state.managedPageContextTabs ?? {}).length > 0
    ) {
      await withEventCollector(async (emit, events) => {
        await tabs.pageContexts.release(state.managedPageContextTabs ?? {}, {
          platforms: PLATFORMS,
          reason: "runtime_restart",
          emit,
        });
        await reportBestEffort(events);
      });
    }

    return normalizeStartupSettings();
  }

  // The extension's startup: reconcile, then resume farming when the settings
  // ask for it. The CLI resumes through its own tick driver instead.
  async function handleStartup(): Promise<void> {
    const settings = await reconcileStartup();
    if (settings.autoStartDropFarming && isFarmingActive(settings)) {
      const resuming = PLATFORMS.filter((platform) => settings.platform[platform].enabled);
      await markPlatformsStarting(resuming);
      await tick(undefined, "startup");
    } else {
      await refreshAuthHealth(PLATFORMS, settings, true);
    }
  }

  async function snapshot(): Promise<RuntimeSnapshot<S>> {
    const stored = await ports.storage.loadState();
    const settings = await ports.storage.loadSettings();
    const state = withListedCampaigns(settings, stored);
    const chatPresence = chatPresenceStatuses();
    return {
      settings,
      state: Object.keys(chatPresence).length > 0 ? { ...state, chatPresence } : state,
    };
  }

  function shutdown(): Promise<void> {
    lifecycleSlice.controllerShutdown = true;
    for (const platform of PLATFORMS) {
      stopDiscoveryLane(platform);
      invalidateSelection(platform);
    }
    lifecycleSlice.observersOpen = false;
    for (const platform of PLATFORMS) invalidateDiscoverySignalAdmission(platform);
    invalidateTwitchSettingsTransitions();
    abortActiveTicks("Controller shutdown");
    closeTwitchIntegrityLifecycle("Controller shutdown");
    abortClaimOnlyOperations("Controller shutdown");
    abortKickChallengeClaims("Controller shutdown");
    abortAccountProgressPolls("Controller shutdown");
    abortWatchlistStatusPolls("Controller shutdown");
    abortChannelPointsBalanceReads("Controller shutdown");
    abortWatchStreaks("Controller shutdown");
    abortRewardCodes("Controller shutdown");
    abortTwitchChannelPointsClaims("Controller shutdown");
    abortNotificationDeliveries("Controller shutdown");
    void clearTwitchIntegrityAlarmBestEffort();
    void clearTwitchChannelPointsAlarmBestEffort();
    void clearDropClaimJobsBestEffort();
    void clearKickChallengeJobBestEffort();
    abortClaimHandoffs();
    void cancelHeartbeatPublicationLeases(PLATFORMS);
    clearHeartbeatOwnershipInBackground(PLATFORMS);
    stopDiscoverySignalControllersInBackground(PLATFORMS);
    stopChatPresenceInBackground(PLATFORMS);
    return stopTwitchChannelPointsPushInBackground();
  }

  async function prepareForHostReset(resetHostStorage?: () => Promise<void>): Promise<void> {
    suspendTickAdmission();
    lifecycleSlice.observersOpen = false;
    try {
      for (const platform of PLATFORMS) invalidateDiscoverySignalAdmission(platform);
      invalidateTwitchSettingsTransitions();
      for (const platform of PLATFORMS) {
        invalidateDiscoveryLane(platform);
        invalidateSelection(platform);
      }
      abortActiveTicks("Host reset");
      abortNotificationDeliveries("Host reset");
      closeTwitchIntegrityLifecycle("Host reset");
      abortClaimOnlyOperations("Host reset");
      abortKickChallengeClaims("Host reset");
      abortAccountProgressPolls("Host reset");
      abortWatchlistStatusPolls("Host reset");
      abortChannelPointsBalanceReads("Host reset");
      abortWatchStreaks("Host reset");
      abortRewardCodes("Host reset");
      abortTwitchChannelPointsClaims("Host reset");
      await stopDiscoverySignalControllersAndReport(PLATFORMS);
      await stopTwitchChannelPointsPushAndReport();
      await stopChatPresenceAndReport(PLATFORMS);
      await clearTwitchIntegrityAlarmBestEffort();
      await clearTwitchChannelPointsAlarmBestEffort();
      await clearDropClaimJobsBestEffort();
      await clearKickChallengeJobBestEffort();
      abortClaimHandoffs();
      await clearHeartbeatOwnership(PLATFORMS);
      // The locks cover only the reset itself. The tabs the reset state no
      // longer holds are closed afterwards, with no lock held (#598): tick
      // admission stays suspended until then, so nothing can reopen them.
      const state = await withSettingsLock(() =>
        withStateLock(async () => {
          const previous = await ports.storage.loadState();
          registerManagedPageContextTabs(tabRegistry, {});
          resetTwitchIntegrity();
          await resetHostStorage?.();
          return previous;
        }),
      );
      const { tabs } = ports;
      if (tabs) {
        // The reset has already committed, so a tab the host cannot close is
        // reported and skipped rather than failing the reset.
        await withEventCollector(async (emit, events) => {
          const attempt = async (
            platforms: readonly Platform[],
            message: string,
            operation: () => unknown,
          ) => {
            try {
              await operation();
            } catch (error) {
              for (const platform of platforms)
                emitHostCallbackError(emit, platform, error, message);
            }
          };
          const stillOpen: ManagedWatchTab[] = [];
          for (const platform of PLATFORMS) {
            const session = state.sessions[platform];
            const managed = state.managedWatchTabs?.[platform];
            await attempt([platform], "Could not release ad focus", () =>
              tabs.watch.applyAdFocus(platform, session.tabId, false, emit),
            );
            if (managed && managed.tabId !== session.tabId) {
              await attempt([platform], "Could not close managed watch tabs", async () => {
                stillOpen.push(...(await tabs.watch.closeManaged([managed], "extension-cleanup")));
              });
            }
            await attempt([platform], "Could not stop watch tab", async () => {
              const outcome = await tabs.watch.stop(session, { closeManagedTabs: true }, emit);
              if (
                outcome !== "still_open"
                || !session.tabManagedByExtension
                || session.tabId === undefined
              )
                return;
              if (managed?.tabId === session.tabId) stillOpen.push(managed);
              else if (session.channel)
                stillOpen.push({
                  platform,
                  tabId: session.tabId,
                  channelUrl: session.channel.url,
                  ownedByExtension: true,
                });
            });
          }
          if (stillOpen.length) await keepOwningLeftoverTabs(stillOpen);
          await attempt(PLATFORMS, "Could not stop page contexts", () =>
            tabs.pageContexts.release(state.managedPageContextTabs ?? {}, {
              platforms: PLATFORMS,
              reason: "automation_disabled",
              emit,
            }),
          );
          await reportBestEffort(events);
        });
      }
    } finally {
      if (!lifecycleSlice.controllerShutdown) {
        lifecycleSlice.observersOpen = true;
        resumeTickAdmission();
      }
    }
  }

  return {
    ensureAlarm,
    ensureCadenceJobs,
    rescheduleTickJobs,
    ensureInstalledAt,
    reconcileStartup,
    handleStartup,
    snapshot,
    shutdown,
    prepareForHostReset,
  };
}
