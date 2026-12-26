import { withTimeout } from "@lurkloot/core/abort";
import type { CredentialAvailability } from "@lurkloot/core/controller";
import type { DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import { errorMessage } from "@lurkloot/shared/errors";
import type { EngineSettings, Platform } from "@lurkloot/shared/models";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import type { Account, AccountsReading, CheckedIdentity } from "../accountRegistry";
import { createActivityHistory, type CliActivityHistory } from "../activityStore";
import type { Logger } from "../logger";
import { type NotificationEnvValue, withNotificationEnvOverride } from "../notificationEnv";
import {
  openRuntimeStorage,
  type AccountDocuments,
  type DocumentStore,
  type RuntimeStorage,
  type StorageBackend,
} from "../runtimeStorage";
import { toEngineSettings } from "../settings";
import {
  composeAccountSettings,
  type AccountsSettingsStore,
  type CliSettingsDocument,
} from "../settingsDocument";
import type { TransportHandle } from "../transport";
import { type AccountEngine, createAccountEngine } from "./accountEngine";
import { createPauseAll, type PauseAll } from "./pauseAll";
import { createSettingsHub, type SettingsHub } from "./settingsHub";
import { createSupervisor, type Supervisor } from "./supervisor";
import { startUpdateCheck, type UpdateCheck, type UpdateCheckOptions } from "./updateCheck";

// A request that takes longer is most likely waiting for a platform.
const HOST_SETTLE_MS = 5_000;

// Something long-lived that runs beside the farming loop, such as the `serve`
// control plane. The loop starts it before the first tick and closes it first
// on shutdown, before the engines and their transports go.
export interface FarmingHost {
  close(): Promise<void>;
  // What the host still had to finish when it closed. Awaited once the engines have
  // stopped, which ends whatever waits for one, and before the storage closes.
  settled?(): Promise<void>;
  // Called once the loop has taken the host and yielded to pending I/O, if
  // shutdown has not begun. `serve --ready-json` prints its ready line here.
  ready?(): void;
}

// Where one account's controller reads and writes its engine settings: its view
// in the settings hub (settingsHub.ts).
export interface SettingsStore {
  load(): Promise<EngineSettings>;
  save(settings: EngineSettings): Promise<void>;
  applyPatch?(current: EngineSettings, patch: SettingsPatch): EngineSettings;
}

export interface RunOptions {
  // The settings of every account, as the config file had them at the start.
  settings: CliSettingsDocument;
  statePath: string;
  storage?: StorageBackend | RuntimeStorage;
  // The JSON adapter keeps UI preferences beside the editable config.
  configPath?: string;
  // The accounts to farm, read again while the loop runs, and what the
  // supervisor asks and tells the registry about them (accountRegistry.ts).
  readAccounts(): AccountsReading;
  removedAt(id: string): string | undefined;
  recordIdentity(id: string, identity: CheckedIdentity): void;
  // A transport with the account's credentials and platform only. Its engine
  // disposes it.
  createTransport(account: Account): Promise<TransportHandle>;
  logger: Logger;
  // Run a single tick and return (used by smoke checks); otherwise loop until a
  // termination signal.
  once?: boolean;
  // Reports whether an account has a credential available before each live probe,
  // so the shared engine can distinguish missing_credentials from a rejected or
  // transiently unavailable one. Stays independent of any browser cookie
  // observation — it reads only the CLI's file/env credential store.
  checkCredentialAvailability?: (account: Account) => Promise<CredentialAvailability>;
  // Where the settings of every account are read and written. The default is
  // `settings`: it drops every save and applies no patch, so settings messages
  // fail, which is what `run` has always done. `serve` passes the config-file
  // store (settingsStore.ts, #1000), which validates a patch against the CLI
  // schema, keeps the headless invariants and saves to config.json.
  settingsStore?: AccountsSettingsStore;
  // Started once every account has an engine or failed to get one, before
  // startup reconciliation and the first ticks. `run` passes none, so it starts
  // no server. Ignored with `once`.
  startHost?: (
    supervisor: Supervisor,
    preferences: DocumentStore,
    pauseAll: PauseAll,
    updates: UpdateCheck | undefined,
  ) => Promise<FarmingHost>;
  diagnosticSecrets?: () => DiagnosticSecrets;
  // Checks GitHub now and then for a newer version of the one given
  // (updateCheck.ts). Without it, or with `once`, no such request is made.
  updateCheck?: UpdateCheckOptions;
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
function createCliActivityHistory(
  store: DocumentStore,
  logger: Logger,
  accountId: string,
): CliActivityHistory {
  const scope = `${accountId}/activity`;
  return createActivityHistory(store, {
    onLoadError: () => logger.warn("Could not load the saved activity history", scope),
    onSaveError: (error) =>
      logger.warn(`Could not save the activity history: ${errorMessage(error)}`, scope),
  });
}

// Headless farming loop. Reuses the engine's background controller — the same
// tick (discovery → watch decisions → claims → state persistence) the extension
// runs — once per account, backed by the selected runtime store and Node timers
// instead of the extension's alarms (runtime/jobs.ts). The supervisor owns the
// engines; this owns what exists once per process. Shuts down cleanly on
// SIGINT/SIGTERM, disposing every transport.
export async function runLoop(options: RunOptions): Promise<void> {
  const storage =
    typeof options.storage === "object"
      ? options.storage
      : await openRuntimeStorage(
          options.storage ?? "json",
          options.statePath,
          options.configPath ?? options.statePath,
        );
  try {
    await runWithStorage(options, storage);
  } finally {
    await storage.close();
  }
}

// Builds an account's engine and everything that belongs to it. What was built
// is released when the engine cannot be.
async function createEngine(
  options: RunOptions,
  account: Account,
  settings: SettingsStore,
  documents: AccountDocuments,
  hub: SettingsHub,
  accountName: () => string | undefined,
): Promise<AccountEngine> {
  const { logger } = options;
  const { id, platform } = account;
  const transport = await options.createTransport(account);
  const activityHistory = createCliActivityHistory(documents.activity, logger, id);
  const checkAvailability = options.checkCredentialAvailability;
  try {
    return createAccountEngine({
      label: id,
      accountName,
      platforms: [platform],
      settings,
      storage: { ...documents, activityHistory },
      transport,
      logger,
      diagnosticSecrets: options.diagnosticSecrets,
      ...(checkAvailability
        ? {
            // The account has no credentials for the other platform.
            checkCredentialAvailability: async (asked: Platform) =>
              asked === platform ? checkAvailability(account) : { status: "missing" },
          }
        : {}),
      saveExtensionSettings: (send) => hub.write(id, send),
    });
  } catch (error) {
    await Promise.allSettled([transport.dispose(), activityHistory.close()]);
    throw error;
  }
}

// One tick per account. An engine that cannot be created is not retried here,
// so it fails the run, once the others are done.
async function runOnce(supervisor: Supervisor): Promise<void> {
  let failed: string[];
  try {
    await supervisor.open();
    failed = await supervisor.runOnce();
  } finally {
    await supervisor.stop();
  }
  if (failed.length > 0) throw new Error(`Could not start ${failed.join(", ")}`);
}

async function runWithStorage(options: RunOptions, storage: RuntimeStorage): Promise<void> {
  const { settings, logger } = options;
  const configStore: AccountsSettingsStore = options.settingsStore ?? {
    // The engine works on the EngineSettings contract, with the headless
    // invariants pinned (always running, always tabless).
    load: async (account) => toEngineSettings(composeAccountSettings(settings, account)),
    // Settings come from the config file; the run loop never mutates them.
    save: async () => {},
  };
  const hub = createSettingsHub(
    withNotificationEnvOverride(configStore, options.notificationEnv ?? []),
    logger,
    // Nothing uses the hub before the supervisor opens.
    (id) => pauseAll.accountResumed(id),
  );
  const supervisor = createSupervisor({
    readAccounts: options.readAccounts,
    removedAt: options.removedAt,
    recordIdentity: options.recordIdentity,
    storage,
    settings: hub,
    createEngine: (account, view, documents, accountName) =>
      createEngine(options, account, view, documents, hub, accountName),
    logger,
  });
  const pauseAll = await createPauseAll({
    supervisor,
    isEnabled: async (account) =>
      (await configStore.load(account)).platform[account.platform].enabled,
    document: storage.pausedAccounts,
    logger,
  });
  const updates =
    options.updateCheck && !options.once
      ? startUpdateCheck({ ...options.updateCheck, document: storage.updateCheck, logger })
      : undefined;
  try {
    await farm(options, supervisor, () =>
      options.startHost?.(supervisor, storage.preferences, pauseAll, updates),
    );
  } finally {
    // Their last writes, before the storage closes.
    await updates?.close();
    await pauseAll.settled();
  }
}

// Runs the engines until a stop is asked for, or once.
async function farm(
  options: RunOptions,
  supervisor: Supervisor,
  startHost: () => Promise<FarmingHost> | undefined,
): Promise<void> {
  const { logger } = options;
  logger.info("Starting farming loop", "run");
  if (options.once) {
    await runOnce(supervisor);
    return;
  }

  await new Promise<void>((resolveLoop, rejectLoop) => {
    let stopped = false;
    let host: FarmingHost | undefined;
    // Shutdown joins any host bind in progress.
    let startingHost: Promise<FarmingHost | undefined> | undefined;
    const handleSigint = () => void shutdown("Received SIGINT");
    const handleSigterm = () => void shutdown("Received SIGTERM");
    const stopSignal = options.stopSignal;
    const handleStop = () =>
      void shutdown(typeof stopSignal?.reason === "string" ? stopSignal.reason : "Stop requested");
    // No timer fires while the host closes.
    const stopJobs = () => {
      supervisor.stopJobs();
      process.removeListener("SIGINT", handleSigint);
      process.removeListener("SIGTERM", handleSigterm);
      stopSignal?.removeEventListener("abort", handleStop);
    };
    const shutdown = async (reason: string) => {
      if (stopped) return;
      stopped = true;
      logger.info(`${reason}; shutting down`, "run");
      stopJobs();
      // The host goes first, so nothing reaches an engine while it stops.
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
        await supervisor.stop();
        const settled = current?.settled?.().then(() => true);
        if (settled && !(await withTimeout(settled, HOST_SETTLE_MS)))
          logger.warn("Timed out waiting for requests to finish", "run");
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
        // The signal handlers are already installed while the engines come up.
        await supervisor.open();
        if (stopped) return;
        // Record the promise before running host code.
        startingHost = Promise.resolve().then(startHost);
        started = await startingHost;
      } catch (error) {
        if (stopped) return;
        stopped = true;
        stopJobs();
        try {
          await supervisor.stop();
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
      await supervisor.start();
    })();
  });
}
