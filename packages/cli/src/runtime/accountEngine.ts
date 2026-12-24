import { withTimeout } from "@lurkloot/core/abort";
import {
  CLI_CAPABILITIES,
  createBackgroundController,
  KICK_ALARM_NAME,
  TWITCH_ALARM_NAME,
  WATCH_ALARM_NAME,
  type CredentialAvailability,
} from "@lurkloot/core/controller";
import type { ActivityHistoryRepository } from "@lurkloot/shared/activityHistory";
import type { DiagnosticRecord, DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import { errorMessage } from "@lurkloot/shared/errors";
import type { CoreRuntimeMessage, RuntimeMessage } from "@lurkloot/shared/messages";
import type { EngineSettings, Platform, SchedulerState } from "@lurkloot/shared/models";
import {
  storedNotificationSecrets,
  withoutNotificationSecrets,
} from "@lurkloot/shared/notificationChannels";
import type { CliActivityHistory } from "../activityStore";
import { reportCliEvents } from "../events";
import type { Logger } from "../logger";
import type { TransportHandle } from "../transport";
import { createDiagnosticsHistory } from "./diagnostics";
import { createDisabledReason } from "./disabledReason";
import { createNodeJobScheduler } from "./jobs";
import type { AccountDocuments } from "../runtimeStorage";
import type { SettingsStore } from "./run";
import { subscriptionWaitKeys } from "./status";
import { createCliTwitchExtensionLane } from "./twitchExtensions";

// The controller an engine builds, as handed to a host started beside it.
type EngineController = ReturnType<typeof createBackgroundController<EngineSettings>>;
type ExtensionToggle = Extract<RuntimeMessage, { type: "setTwitchExtensionEnabled" }>;
export type FarmingController = Omit<EngineController, "handleMessage"> & {
  handleMessage(message: CoreRuntimeMessage | ExtensionToggle): Promise<unknown>;
};

export interface AccountEngineOptions {
  // Says in the log which engine wrote a line: it takes the platform's place as
  // a scope, and goes before the engine's own scopes, as in "twitch-2/tick".
  label?: string;
  accountName?(): string | undefined;
  // The ones it farms: whose first ticks `start` and `runOnce` run, and whose
  // events it reports.
  platforms: readonly Platform[];
  // The caller lays the environment's notification fields over it
  // (withNotificationEnvOverride).
  settings: SettingsStore;
  // The documents this engine reads and writes. Whoever opened the storage
  // behind them closes it, after `stop`. `activityHistory` belongs to this
  // engine alone, and `stop` closes it.
  storage: Pick<AccountDocuments, "state" | "diagnostics" | "lane"> & {
    activityHistory: CliActivityHistory;
  };
  // The engine's own: `stop` disposes it.
  transport: TransportHandle;
  logger: Logger;
  diagnosticSecrets?: () => DiagnosticSecrets;
  checkCredentialAvailability?: (platform: Platform) => Promise<CredentialAvailability>;
  // Runs `send`, the saveSettings message with which the Twitch Extension lane
  // saves a provider switch from inside a setTwitchExtensionEnabled message.
  // Engines that share settings pass SettingsHub.write here. They must not also
  // wrap setTwitchExtensionEnabled in it, which would wait for itself.
  saveExtensionSettings?: (send: () => Promise<void>) => Promise<void>;
}

// One background controller with everything it needs around it: jobs, the Twitch
// Extension lane, its histories and its transport. Several can run in one
// process, so whatever exists once per process (signals, the host, opening and
// closing storage) belongs to the caller (run.ts).
export interface AccountEngine {
  readonly controller: FarmingController;
  readonly activityHistory: ActivityHistoryRepository;
  recentDiagnostics(): readonly DiagnosticRecord[];
  // Restores diagnostics. Call it before a host starts.
  open(): Promise<void>;
  // Startup reconciliation, then the first jobs, which it does not wait for.
  // Runs once, however often it is called.
  start(): Promise<void>;
  // A single tick per platform, with no recurring jobs.
  runOnce(): Promise<void>;
  // Starts no job from now on, while messages are still answered. For a caller
  // that closes its host between this and `stop`.
  stopJobs(): void;
  // Safe at any point, and any number of times: the teardown runs once. After
  // it, the other methods do nothing.
  stop(): Promise<void>;
}

const SHUTDOWN_DRAIN_MS = 5_000;

const TICK_JOBS: Record<Platform, string> = { twitch: TWITCH_ALARM_NAME, kick: KICK_ALARM_NAME };

// Logs each campaign reward newly waiting on a subscription once, and forgets
// the ones that stopped waiting, so a reward that waits again is logged again.
export function createSubscriptionWaitReporter(
  logger: Logger,
  label?: string,
): (state: SchedulerState, settings: EngineSettings) => void {
  const seen = new Set<string>();
  return (state, settings) => {
    const waits = subscriptionWaitKeys(
      [...state.campaigns.twitch, ...state.campaigns.kick],
      settings,
    );
    for (const key of seen) {
      if (!waits.has(key)) seen.delete(key);
    }
    for (const [key, message] of waits) {
      if (seen.has(key)) continue;
      seen.add(key);
      logger.info(message, label ?? key.slice(0, key.indexOf(":")));
    }
  };
}

export function createAccountEngine(options: AccountEngineOptions): AccountEngine {
  const { settings: settingsStore, transport, logger } = options;
  const { state, activityHistory } = options.storage;
  const scoped = (scope: string) => (options.label ? `${options.label}/${scope}` : scope);
  const saveExtensionSettings = options.saveExtensionSettings ?? ((send) => send());
  let diagnostics: Awaited<ReturnType<typeof createDiagnosticsHistory>> | undefined;
  const disabledReason = createDisabledReason(options.platforms);
  const loadRuntimeState = async () => disabledReason.incoming(await state.load());
  const writeRuntimeState = (next: SchedulerState) => state.save(disabledReason.outgoing(next));
  const storageWrites = new Set<Promise<void>>();
  let storageClosed = false;
  const trackStorageWrite = async (save: () => Promise<void>): Promise<void> => {
    if (storageClosed) throw new Error("Farming storage is closed");
    const write = Promise.resolve().then(save);
    const forget = () => {
      storageWrites.delete(write);
    };
    // The controller gets the write itself, and with it any failure.
    write.then(forget, forget);
    storageWrites.add(write);
    return write;
  };

  // Timers fire into the controller once it exists.
  let dispatchJob: (name: string) => void = () => undefined;
  const jobs = createNodeJobScheduler((name) => dispatchJob(name));
  const firstTicks = new Set<Platform>();
  // The settings the controller last read, for the log line below.
  let lastSettings: EngineSettings | undefined;
  const controller = createBackgroundController({
    startingAccount: (platform) => firstTicks.has(platform),
    // No browser tabs or integrity capture.
    capabilities: CLI_CAPABILITIES,
    // Node's fetch, for the notification channels. Each channel's adapter
    // builds the URL and the request options (core/src/notifications/),
    // redirect: "manual" included.
    notifications: { fetch: (url, init) => fetch(url, init), accountName: options.accountName },
    storage: {
      loadSettings: async () => (lastSettings = await settingsStore.load()),
      saveSettings: (next) => trackStorageWrite(() => settingsStore.save(next)),
      ...(settingsStore.applyPatch
        ? { applySettingsPatch: settingsStore.applyPatch.bind(settingsStore) }
        : {}),
      loadState: loadRuntimeState,
      saveState: (state) => trackStorageWrite(() => writeRuntimeState(state)),
    },
    events: {
      report: async (all) => {
        // The controller also ticks the platform this engine does not farm,
        // switched off in its settings. Nothing about that is the account's.
        const events = all
          .filter(({ platform }) => platform === undefined || options.platforms.includes(platform))
          .map(disabledReason.event);
        if (events.length === 0) return;
        diagnostics?.append(events);
        await Promise.all([
          activityHistory.append(events),
          reportCliEvents(events, logger, options.label),
        ]);
      },
      notify: async ({ title, message, accountName }) =>
        logger.info(
          `${accountName ? `[${accountName}] ` : ""}${title}: ${message}`,
          scoped("notify"),
        ),
    },
    jobs,
    adapters: {
      createAdapter: (platform, emit, currentSettings) =>
        transport.createAdapter(platform, emit, currentSettings),
      createAdapters: (emit, currentSettings) => transport.createAdapters(emit, currentSettings),
    },
    ...(options.checkCredentialAvailability
      ? { credentials: { checkAvailability: options.checkCredentialAvailability } }
      : {}),
    twitch: {
      supplementalSources: {
        select: (state, settings, signal, source) =>
          extensionLane.select(state, settings, signal, source),
        refreshNow: (provider, channelId) => extensionLane.refreshNow(provider, channelId),
        broadcastToken: (provider, channelId) => extensionLane.broadcastToken(provider, channelId),
      },
    },
  });

  const extensionLane = createCliTwitchExtensionLane({
    memoryStore: options.storage.lane,
    transport,
    loadSettings: () => settingsStore.load(),
    loadState: loadRuntimeState,
    savePatch: async (settingsPatch) => {
      await saveExtensionSettings(async () => {
        await controller.handleMessage({ type: "saveSettings", settingsPatch });
      });
    },
    publish: (events) => {
      void controller.reportEvents(events);
    },
    requestTick: () => {
      void controller.tick(["twitch"], "tabless_fallback").catch(() => undefined);
    },
    onSessionReady: () => {
      void controller.reconcileTwitchObservers().catch(() => undefined);
    },
  });
  const stopExtensionCommits = controller.onCommit(extensionLane.onCommit);
  // Reconciliation retires the previous watch. Keep that pause in storage so
  // heartbeat recovery cannot reuse it while discovery selects a new channel.
  const farmingController: FarmingController = {
    ...controller,
    async handleMessage(message) {
      if (message.type === "setTwitchExtensionEnabled") {
        const result = await extensionLane.setEnabled(message.provider, message.enabled);
        void controller.tick(["twitch"], "manual_tick").catch(() => undefined);
        return result;
      }
      const result = await controller.handleMessage(message);
      if (result && "settings" in result && "state" in result) {
        const state = disabledReason.outgoing(result.state);
        const sessions = { ...state.sessions };
        for (const platform of firstTicks) {
          const session = sessions[platform];
          if (
            result.settings.platform[platform].enabled
            && session.status === "paused"
            && (session.reasonCode === "runtime_restart"
              || session.reasonCode === "platform_disabled")
          ) {
            sessions[platform] = {
              ...session,
              status: "starting",
              reasonCode: "no_existing_session",
              message: "Starting automation",
            };
          }
        }
        return {
          ...result,
          // Secret fields stay in the process, wherever they come from
          // (#1349): the answer names the ones that are set instead, and the
          // list of accounts the ones the environment sets.
          settings: {
            ...result.settings,
            notifications: withoutNotificationSecrets(result.settings.notifications),
          },
          storedNotificationSecrets: storedNotificationSecrets(result.settings.notifications),
          state: {
            ...state,
            sessions,
            twitchExtensions: extensionLane.snapshot(),
          },
        };
      }
      return result;
    },
  };

  const runningJobs = new Set<Promise<void>>();
  // Set by stopJobs. Nothing starts after it.
  let stopped = false;
  let opening: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let startupReconciliation: Promise<EngineSettings | void> | undefined;
  const stopJobs = () => {
    stopped = true;
    jobs.dispose();
  };
  const stopFarming = async () => {
    stopJobs();
    // Diagnostics still being restored have to be there to be closed. A failure
    // is for the caller of `open`.
    if (opening) await opening.catch(() => undefined);
    // Reconciliation can still start a save after a stop arrives. Join it before
    // shutting down the controller and draining writes, then dispose the transport.
    if (startupReconciliation) await startupReconciliation;
    try {
      await controller.shutdown();
      stopExtensionCommits();
      await extensionLane.close();
      // A job can report a successful claim after its state commit, even
      // after the controller aborts its tick. Keep the activity sink open
      // through that report, but do not wait indefinitely on an adapter.
      const settled = await withTimeout(
        (async () => {
          await Promise.allSettled(runningJobs);
          await controller.settleBackgroundWork();
          return true;
        })(),
        SHUTDOWN_DRAIN_MS,
      );
      if (!settled) logger.warn("Timed out waiting for farming work to settle", scoped("run"));
      // A stopped job can still be between its last abort check and its save.
      // Close admission before draining so it cannot start an untracked write;
      // writes accepted before this point still land.
      storageClosed = true;
      await Promise.allSettled([...storageWrites]);
      await transport.dispose();
    } finally {
      // Disposal can emit transport diagnostics that are still being reported.
      try {
        await withTimeout(controller.settleBackgroundWork(), SHUTDOWN_DRAIN_MS);
      } finally {
        await activityHistory.close().finally(() => diagnostics?.close());
      }
    }
  };

  // The CLI's own view of committed state: subscription waits it has not
  // logged yet. The engine decides everything else.
  const reportSubscriptionWaits = createSubscriptionWaitReporter(logger, options.label);
  controller.onCommit((change) => {
    if (change.kind === "state" && lastSettings)
      reportSubscriptionWaits(change.state, lastSettings);
  });

  const executeJob = async (name: string) => {
    try {
      await controller.runJob(name);
    } catch (error) {
      const scope =
        name === WATCH_ALARM_NAME
          ? "heartbeat"
          : name === TWITCH_ALARM_NAME || name === KICK_ALARM_NAME
            ? "tick"
            : "job";
      logger.error(errorMessage(error), scoped(scope));
    }
  };
  const runJob = (name: string): Promise<void> => {
    const run = executeJob(name);
    const forget = () => {
      runningJobs.delete(run);
    };
    run.then(forget, forget);
    runningJobs.add(run);
    return run;
  };
  // The engine's jobs, fired by the Node scheduler: the same jobs the
  // extension's alarms fire, tick jobs included (#591).
  dispatchJob = (name) => {
    void runJob(name);
  };

  // Waits already stored are logged once, even when no tick changes them.
  const reportStoredSubscriptionWaits = async () => {
    try {
      reportSubscriptionWaits(await loadRuntimeState(), await settingsStore.load());
    } catch (error) {
      logger.error(errorMessage(error), scoped("run"));
    }
  };

  const startFarming = async () => {
    if (stopped) return;
    // The restart reconciliation the extension runs on browser startup
    // (#593): register the jobs again (Node timers end with the process),
    // release heartbeat ownership held by the previous process, and pause
    // the sessions it left watching. The CLI's own ticks then resume them.
    startupReconciliation = controller.reconcileStartup().catch((error: unknown) => {
      logger.error(errorMessage(error), scoped("run"));
    });
    await startupReconciliation;
    startupReconciliation = undefined;
    if (stopped) return;
    await reportStoredSubscriptionWaits();
    if (stopped) return;
    // Recovery and shutdown must not wait for initial discovery. A persisted
    // cadence may already be due while the first campaign refresh is slow or
    // blocked, and a stop has to work for that entire interval.
    void runJob(WATCH_ALARM_NAME);
    for (const platform of options.platforms) {
      firstTicks.add(platform);
      void runJob(TICK_JOBS[platform]).finally(() => firstTicks.delete(platform));
    }
  };

  return {
    controller: farmingController,
    activityHistory,
    recentDiagnostics: () => diagnostics?.recent() ?? [],
    open: async () => {
      if (stopped) return;
      opening ??= (async () => {
        diagnostics = await createDiagnosticsHistory(
          options.storage.diagnostics,
          {
            ...logger,
            warn: (message, scope) => logger.warn(message, scope && scoped(scope)),
          },
          options.diagnosticSecrets,
        );
      })();
      await opening;
    },
    start: () => (starting ??= startFarming()),
    runOnce: async () => {
      if (stopped) return;
      jobs.dispose();
      await Promise.all(options.platforms.map((platform) => runJob(TICK_JOBS[platform])));
      await controller.settleBackgroundWork();
      // A tick that changed nothing commits nothing, so report stored waits too.
      await reportStoredSubscriptionWaits();
    },
    stopJobs,
    stop: () => (stopping ??= stopFarming()),
  };
}
