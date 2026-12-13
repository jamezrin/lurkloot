import type { CredentialAvailability } from "@lurkloot/core/controller";
import type { ActivityHistoryRepository } from "@lurkloot/shared/activityHistory";
import type { DiagnosticRecord, DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import { errorMessage } from "@lurkloot/shared/errors";
import { type EngineSettings, type Platform, PLATFORMS } from "@lurkloot/shared/models";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { createActivityHistory, type CliActivityHistory } from "../activityStore";
import type { Logger } from "../logger";
import { type NotificationEnvValue, withNotificationEnvOverride } from "../notificationEnv";
import {
  openRuntimeStorage,
  type DocumentStore,
  type RuntimeStorage,
  type StorageBackend,
} from "../runtimeStorage";
import { toEngineSettings, type CliSettings } from "../settings";
import type { TransportHandle } from "../transport";
import { createAccountEngine, type FarmingController } from "./accountEngine";

export { createSubscriptionWaitReporter, type FarmingController } from "./accountEngine";

// Something long-lived that runs beside the farming loop, such as the `serve`
// control plane. The loop starts it before the first tick and closes it first
// on shutdown, before the controller and transport go.
export interface FarmingHost {
  close(): Promise<void>;
  // Called once the loop has taken the host and yielded to pending I/O, if
  // shutdown has not begun. `serve --ready-json` prints its ready line here.
  ready?(): void;
}

// Where the controller reads and writes the engine settings. The default reads
// the config file's settings once, drops every save and applies no patch, so
// settings messages fail: what `run` has always done. `serve` passes the
// config-file store (settingsStore.ts, #1000), which validates a patch against
// the CLI schema, keeps the headless invariants and saves to config.json.
export interface SettingsStore {
  load(): Promise<EngineSettings>;
  save(settings: EngineSettings): Promise<void>;
  applyPatch?(current: EngineSettings, patch: SettingsPatch): EngineSettings;
}

export type LoopStorage = Pick<
  RuntimeStorage,
  "state" | "diagnostics" | "preferences" | "lane" | "close"
> & {
  activityHistory: CliActivityHistory;
};

export interface RunOptions {
  settings: CliSettings;
  statePath: string;
  storage?: StorageBackend | LoopStorage;
  // The JSON adapter keeps UI preferences beside the editable config.
  configPath?: string;
  transport: TransportHandle;
  logger: Logger;
  // Run a single tick and return (used by smoke checks); otherwise loop until a
  // termination signal.
  once?: boolean;
  // Reports whether a platform has a credential available before each live probe,
  // so the shared engine can distinguish missing_credentials from a rejected or
  // transiently unavailable one. Stays independent of any browser cookie
  // observation — it reads only the CLI's file/env credential store.
  checkCredentialAvailability?: (platform: Platform) => Promise<CredentialAvailability>;
  settingsStore?: SettingsStore;
  // Started once the controller exists, before startup reconciliation and the
  // first ticks. `run` passes none, so it starts no server. Ignored with `once`.
  startHost?: (
    controller: FarmingController,
    diagnostics: { recent(): readonly DiagnosticRecord[] },
    activityHistory: ActivityHistoryRepository,
    preferences: DocumentStore,
  ) => Promise<FarmingHost>;
  diagnosticSecrets?: () => DiagnosticSecrets;
  // The notification channel fields the environment sets, such as
  // LURKLOOT_DISCORD_WEBHOOK_URL, already validated (notificationEnv.ts). They
  // override the config's, are never saved, and are left out of the settings
  // the control plane answers with.
  notificationEnv?: readonly NotificationEnvValue[];
  // Aborting it stops the loop through the same shutdown as SIGINT/SIGTERM.
  // `serve --exit-with-stdin` aborts it when stdin ends. Ignored with `once`.
  stopSignal?: AbortSignal;
}

const nextTurn = () => new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

// The persisted activity history, with its failures reported to the log:
// farming goes on without it.
function createCliActivityHistory(store: DocumentStore, logger: Logger): CliActivityHistory {
  return createActivityHistory(store, {
    onLoadError: () => logger.warn("Could not load the saved activity history", "activity"),
    onSaveError: (error) =>
      logger.warn(`Could not save the activity history: ${errorMessage(error)}`, "activity"),
  });
}

// Headless farming loop. Reuses the engine's background controller — the same
// tick (discovery → watch decisions → claims → state persistence) the extension
// runs — backed by the selected runtime store and Node timers instead of the extension's
// alarms (runtime/jobs.ts). Persists scheduler state every tick and shuts down cleanly on
// SIGINT/SIGTERM, disposing the transport.
export async function runLoop(options: RunOptions): Promise<void> {
  let storage: LoopStorage;
  try {
    if (typeof options.storage === "object") {
      storage = options.storage;
    } else {
      const backend = await openRuntimeStorage(
        options.storage ?? "json",
        options.statePath,
        options.configPath ?? options.statePath,
      );
      storage = {
        ...backend,
        activityHistory: createCliActivityHistory(backend.activity, options.logger),
      };
    }
  } catch (error) {
    await options.transport.dispose();
    throw error;
  }
  try {
    await runWithStorage(options, storage);
  } finally {
    await storage.close();
  }
}

async function runWithStorage(options: RunOptions, storage: LoopStorage): Promise<void> {
  const { settings, logger } = options;
  // The shared engine works on the EngineSettings contract; expand the CLI's
  // schema once, pinning the headless invariants (always running, always tabless).
  const engineSettings = toEngineSettings(settings);
  const configStore: SettingsStore = options.settingsStore ?? {
    load: async () => engineSettings,
    // Settings come from the config file; the run loop never mutates them.
    save: async () => {},
  };
  const notificationEnv = options.notificationEnv ?? [];
  const engine = createAccountEngine({
    platforms: PLATFORMS,
    settings: withNotificationEnvOverride(configStore, notificationEnv),
    storage,
    transport: options.transport,
    logger,
    notificationEnv,
    diagnosticSecrets: options.diagnosticSecrets,
    checkCredentialAvailability: options.checkCredentialAvailability,
  });

  logger.info("Starting farming loop", "run");
  if (options.once) {
    try {
      await engine.open();
      await engine.runOnce();
    } finally {
      await engine.stop();
    }
    return;
  }

  await new Promise<void>((resolveLoop, rejectLoop) => {
    let stopped = false;
    let host: FarmingHost | undefined;
    // Shutdown joins diagnostics restoration and any host bind in progress.
    let startingHost: Promise<FarmingHost | undefined> | undefined;
    const handleSigint = () => void shutdown("Received SIGINT");
    const handleSigterm = () => void shutdown("Received SIGTERM");
    const stopSignal = options.stopSignal;
    const handleStop = () =>
      void shutdown(typeof stopSignal?.reason === "string" ? stopSignal.reason : "Stop requested");
    // No timer fires while the host closes.
    const stopJobs = () => {
      engine.stopJobs();
      process.removeListener("SIGINT", handleSigint);
      process.removeListener("SIGTERM", handleSigterm);
      stopSignal?.removeEventListener("abort", handleStop);
    };
    const shutdown = async (reason: string) => {
      if (stopped) return;
      stopped = true;
      logger.info(`${reason}; shutting down`, "run");
      stopJobs();
      // The host goes first, so nothing reaches the controller while it stops.
      const current =
        host ?? (startingHost ? await startingHost.catch(() => undefined) : undefined);
      if (current) {
        try {
          await current.close();
        } catch (error) {
          logger.error(errorMessage(error), "run");
        }
      }
      try {
        await engine.stop();
        resolveLoop();
      } catch (error) {
        rejectLoop(error);
      }
    };
    process.once("SIGINT", handleSigint);
    process.once("SIGTERM", handleSigterm);
    if (stopSignal?.aborted) {
      handleStop();
      return;
    }
    stopSignal?.addEventListener("abort", handleStop, { once: true });
    void (async () => {
      let started: FarmingHost | undefined;
      try {
        // Record the promise before running host code, with signal handlers
        // already installed while the sidecar loads.
        startingHost = engine.open().then(() => {
          if (!stopped)
            return options.startHost?.(
              engine.controller,
              { recent: engine.recentDiagnostics },
              engine.activityHistory,
              storage.preferences,
            );
        });
        started = await startingHost;
      } catch (error) {
        if (stopped) return;
        stopped = true;
        stopJobs();
        try {
          await engine.stop();
        } catch (teardownError) {
          logger.error(errorMessage(teardownError), "run");
        }
        rejectLoop(error);
        return;
      }
      // A stop during startup closes the host itself, after waiting for it.
      if (stopped) return;
      if (started) {
        host = started;
        // Give a pending pipe EOF a chance to arrive before announcing ready.
        // Two turns allow a full I/O poll. Later EOF still shuts down normally.
        await nextTurn();
        await nextTurn();
        if (stopped) return;
        started.ready?.();
      }
      await engine.start();
    })();
  });
}
