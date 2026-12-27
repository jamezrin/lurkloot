import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { withAbortSignal, withTimeout } from "@lurkloot/core/abort";
import { errorMessage } from "@lurkloot/shared/errors";
import { notificationSecrets } from "@lurkloot/shared/notificationChannels";
import { type Account, type LocalCredentialHealth, platformOf } from "../accountRegistry";
import { deleteConfigSettings, describeOldDocuments } from "../accountRemoval";
import { environmentManagedFields } from "../notificationEnv";
import type { DocumentStore } from "../runtimeStorage";
import { toEngineSettings } from "../settings";
import { type AccountRef, composeAccountSettings } from "../settingsDocument";
import { createAccountsConfigStore, describeConversion } from "../settingsStore";
import { accountRoutes, type AccountRoutesOptions } from "./accountRoutes";
import { defaultAppRoot } from "./appAssets";
import { startControlPlane, type ControlPlane, type ServeBinding } from "./controlPlane";
import { createAuthFlows, type AuthFlowsOptions } from "./authFlows";
import { createAuthRoutes } from "./controlPlaneAuth";
import { preferenceRoutes } from "./preferences";
import { runLoop, type FarmingHost, type RunOptions } from "./run";
import type { Supervisor } from "./supervisor";
import { createWebLogin } from "./webLogin";

export interface ServeOptions extends Omit<RunOptions, "once" | "startHost"> {
  binding: ServeBinding;
  // The shell needs server preferences even when storage is implicit.
  serverPreferences?: boolean;
  // The network-free credential reading `auth status` reports. Presence and
  // source only; never a credential value.
  describeCredentials: (account: Account) => LocalCredentialHealth;
  // See AccountRoutesOptions.
  registryAccounts?: () => readonly Account[];
  // Called with the bound address once the control plane listens (port 0 in tests).
  onListening?: (address: { host: string; port: number }) => void;
  // Enables the sign-in routes (controlPlaneAuth.ts) against this auth store.
  auth?: Omit<
    AuthFlowsOptions,
    "logger" | "onCredentialsChanged" | "updateSettings" | "deleteData" | "deleteSettings"
  >;
  // The app UI bundle to serve at `/` (appAssets.ts). Defaults to the one the
  // CLI build put beside it; null serves the control plane alone.
  appRoot?: string | null;
  // Launcher options (`--ready-json`, `--exit-with-stdin`), for a parent
  // process such as the desktop app. With readyOutput, one JSON line
  // `{"event":"ready","url":…}` is written to it once the control plane
  // listens. With exitWithInput, the loop shuts down as on SIGTERM once that
  // stream ends, closes or fails; what it carries is read and discarded.
  readyOutput?: NodeJS.WritableStream;
  exitWithInput?: NodeJS.ReadableStream;
}

// The line `--ready-json` prints. One line, so a launcher reading stdout line
// by line can match it; the URL never carries the token.
export function readyLine(url: string): string {
  return `${JSON.stringify({ event: "ready", url })}\n`;
}

// Calls onEnd once the stream ends, closes or fails, and keeps it flowing so
// the end is seen. A stream already over sends none of those events again, so
// onEnd runs at once. The returned release stops reading, so a stream still
// open after the loop stops does not hold the process. An error listener
// stays, so a late pipe error cannot crash the exit.
function watchStreamEnd(stream: NodeJS.ReadableStream, onEnd: () => void): () => void {
  const state = stream as Partial<Pick<Readable, "readableEnded" | "destroyed" | "closed">>;
  // Node exposes a live stdin pipe or terminal as a Socket. File-backed stdin
  // (including the null device) cannot track a launcher, and its async EOF can
  // arrive after the server listens. Treat it as ended before starting the host.
  const noLauncherInput = !(stream instanceof Socket) && stream === process.stdin;
  if (noLauncherInput || state.readableEnded || state.destroyed || state.closed) {
    stream.on("error", () => {});
    onEnd();
    return () => {};
  }
  const discard = () => {};
  stream.on("data", discard);
  stream.once("end", onEnd);
  stream.once("close", onEnd);
  stream.on("error", onEnd);
  stream.resume();
  return () => {
    stream.removeListener("data", discard);
    stream.removeListener("end", onEnd);
    stream.removeListener("close", onEnd);
    stream.pause();
  };
}

// How long the removal of an account waits for its engine to stop and its
// documents to be deleted. Both go on after that.
export const REMOVAL_WAIT_MS = 30_000;

// The control plane for the accounts of a supervisor: accountRoutes.ts lists
// them and takes their messages, controlPlaneAuth.ts signs them in and out.
export async function startAccountControlPlane(
  supervisor: Pick<Supervisor, "accounts" | "send" | "reconcile" | "remove">,
  options: Pick<
    ServeOptions,
    | "binding"
    | "describeCredentials"
    | "registryAccounts"
    | "logger"
    | "onListening"
    | "auth"
    | "appRoot"
    | "readyOutput"
    | "diagnosticSecrets"
  > &
    Pick<AccountRoutesOptions, "loadSettings" | "pauseAll" | "availableUpdate"> &
    Pick<AuthFlowsOptions, "updateSettings"> &
    Partial<Pick<AuthFlowsOptions, "deleteSettings">> & {
      // What nothing deletes of an account that is removed.
      describeLeftovers?: (accountId: string) => Promise<string | undefined>;
    } & Partial<
      Pick<AccountRoutesOptions, "settingsWritable" | "notificationEnvironmentFields">
    > & {
      // Shares the UI preferences through this document.
      preferences?: DocumentStore;
    },
): Promise<FarmingHost & Omit<ControlPlane, "close">> {
  // The list first, so a new account has an engine, and then a tick of that
  // account, so the auth probe, which owns auth health, reports the changed
  // credential without waiting. The sign-in is stored by now, so a failure here
  // is not one of the sign-in.
  //
  // A platform's first account takes over the engine of its signed-out stand-in.
  // What reacts to the platform switch there runs only for a message, not for
  // settings that changed in the file. A new engine starts with them.
  const followChange = async (accountId: string, switchedOn: boolean): Promise<void> => {
    const runs = supervisor
      .accounts()
      .some(({ account, engine }) => account.id === accountId && engine !== undefined);
    try {
      await Promise.all([
        supervisor.reconcile(),
        // Now, so that it cannot undo a switch the user makes next.
        switchedOn && runs
          ? supervisor.send(accountId, {
              type: "setPlatformEnabled",
              platform: platformOf(accountId),
              enabled: true,
            })
          : undefined,
      ]);
      await supervisor.send(accountId, { type: "tickNow" });
    } catch (error) {
      options.logger.warn(errorMessage(error), "serve");
    }
  };
  const flows = options.auth
    ? createAuthFlows({
        ...options.auth,
        logger: options.logger,
        onCredentialsChanged: (accountId, switchedOn) => void followChange(accountId, switchedOn),
        updateSettings: options.updateSettings,
        deleteData: async (accountId, signal) => {
          const removing = supervisor.remove(accountId).then(() => true);
          // The supervisor logs a failure that comes after the wait.
          removing.catch(() => undefined);
          const removed = await withTimeout(withAbortSignal(removing, signal), REMOVAL_WAIT_MS);
          if (!removed)
            return [
              {
                level: "warn",
                message: `Removed the account ${accountId}, but its engine has not stopped after ${REMOVAL_WAIT_MS / 1_000} s. Its stored data is deleted once it has`,
              },
            ];
          const leftovers = await options.describeLeftovers?.(accountId);
          // Not a failure: it stays for the earlier version that wrote it.
          if (leftovers !== undefined) options.logger.warn(leftovers, "serve");
          return [
            { level: "info", message: `Removed the account ${accountId} and its stored data` },
          ];
        },
        deleteSettings: options.deleteSettings ?? (async () => []),
      })
    : undefined;
  const appRoot = options.appRoot === undefined ? defaultAppRoot() : options.appRoot;
  let plane: Awaited<ReturnType<typeof startControlPlane>>;
  try {
    plane = await startControlPlane({
      ...options.binding,
      logger: options.logger,
      routes: [
        // A fixed path goes before one with an account id in the same place: these
        // before the sign-in routes, and there `sign-in` before the rest.
        ...accountRoutes({
          supervisor,
          pauseAll: options.pauseAll,
          availableUpdate: options.availableUpdate,
          loadSettings: options.loadSettings,
          describeCredentials: options.describeCredentials,
          registryAccounts: options.registryAccounts,
          deviceLogin: (target) =>
            flows?.deviceLogin(
              "add" in target
                ? { kind: "add", platform: target.add }
                : { kind: "account", id: target.id, platform: platformOf(target.id) },
            ) ?? null,
          settingsWritable: options.settingsWritable ?? false,
          serverPreferences: options.preferences !== undefined,
          notificationEnvironmentFields: options.notificationEnvironmentFields ?? {},
          diagnosticSecrets: options.diagnosticSecrets,
        }),
        ...(flows ? createAuthRoutes(flows, supervisor) : []),
        ...(options.preferences ? preferenceRoutes(options.preferences) : []),
      ],
      ...(appRoot ? { appRoot } : {}),
      // The password lives beside the CLI's own sign-ins, in its private store.
      ...(options.auth && options.binding.token
        ? {
            webLogin: createWebLogin({ authDir: options.auth.authDir }),
          }
        : {}),
    });
  } catch (error) {
    await flows?.close();
    throw error;
  }
  options.onListening?.({ host: plane.host, port: plane.port });
  const readyOutput = options.readyOutput;
  return {
    host: plane.host,
    port: plane.port,
    localUrl: plane.localUrl,
    ...(readyOutput
      ? {
          // A launcher that stopped reading must not crash serve: a failed
          // write (EPIPE) is logged, and farming goes on.
          ready: () => {
            readyOutput.on("error", (error: unknown) =>
              options.logger.warn(
                `Could not write the ready line: ${errorMessage(error)}`,
                "serve",
              ),
            );
            readyOutput.write(readyLine(plane.localUrl));
          },
        }
      : {}),
    // The server first, so no request starts a flow; then the flows, which
    // stops their polling and releases what they hold.
    close: async () => {
      await plane.close();
      await flows?.close();
    },
    settled: plane.settled,
  };
}

// `lurkloot serve`: the `run` farming loop, plus the control plane started
// beside it and closed first on shutdown. Unlike `run`, it saves the settings
// the control plane changes to the config file.
export async function serveLoop(options: ServeOptions): Promise<void> {
  const {
    binding,
    configPath,
    serverPreferences,
    describeCredentials,
    registryAccounts,
    onListening,
    auth,
    appRoot,
    readyOutput,
    exitWithInput,
    ...rest
  } = options;
  const configStore =
    rest.settingsStore
    ?? (configPath
      ? createAccountsConfigStore(configPath, {
          onConverted: (backup) => rest.logger.info(describeConversion(backup), "config"),
          onUnreadable: (error) =>
            rest.logger.warn(
              `${error.message}; keeping the settings last read until it loads again`,
              "config",
            ),
        })
      : undefined);
  // The caller knows the config as it was at the start. A notification secret
  // saved since then has to stay out of the diagnostics as well.
  const savedSecrets = new Set<string>();
  const settingsStore = configStore && {
    ...configStore,
    load: async (account: AccountRef) => {
      const settings = await configStore.load(account);
      for (const secret of notificationSecrets(settings.notifications)) savedSecrets.add(secret);
      return settings;
    },
  };
  const updateSettings = settingsStore?.update?.bind(settingsStore);
  const runOptions = { ...rest, ...(settingsStore ? { settingsStore } : {}) };
  const diagnosticSecrets = () => [
    binding.token,
    ...(rest.diagnosticSecrets?.() ?? []),
    ...savedSecrets,
  ];
  const stop = exitWithInput ? new AbortController() : undefined;
  const release = exitWithInput
    ? watchStreamEnd(exitWithInput, () => stop?.abort("Input closed (--exit-with-stdin)"))
    : undefined;
  try {
    await runLoop({
      ...runOptions,
      configPath,
      diagnosticSecrets,
      // A caller's own stop signal still stops the loop alongside the input one.
      ...(stop
        ? {
            stopSignal: rest.stopSignal
              ? AbortSignal.any([rest.stopSignal, stop.signal])
              : stop.signal,
          }
        : {}),
      startHost: (supervisor, preferences, pauseAll, updates) =>
        startAccountControlPlane(supervisor, {
          binding,
          pauseAll,
          availableUpdate: updates?.available,
          describeCredentials,
          registryAccounts,
          logger: runOptions.logger,
          ...(serverPreferences && configPath ? { preferences } : {}),
          settingsWritable: Boolean(runOptions.settingsStore?.applyPatch),
          notificationEnvironmentFields: environmentManagedFields(runOptions.notificationEnv ?? []),
          loadSettings: async (account) =>
            settingsStore
              ? settingsStore.load(account)
              : toEngineSettings(composeAccountSettings(rest.settings, account)),
          diagnosticSecrets,
          ...(auth ? { auth } : {}),
          ...(updateSettings && configPath
            ? {
                updateSettings,
                deleteSettings: (id) =>
                  deleteConfigSettings({ configPath, document: rest.settings }, id, updateSettings),
              }
            : {}),
          describeLeftovers: async (id) =>
            typeof rest.storage === "object"
              ? undefined
              : describeOldDocuments(
                  rest.storage ?? "json",
                  rest.statePath,
                  configPath ?? rest.statePath,
                  id,
                ),
          ...(onListening ? { onListening } : {}),
          ...(appRoot !== undefined ? { appRoot } : {}),
          ...(readyOutput ? { readyOutput } : {}),
        }),
    });
  } finally {
    release?.();
  }
}
