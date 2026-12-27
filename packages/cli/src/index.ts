#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import yargs, { type Argv, type ArgumentsCamelCase, type CommandModule, type Options } from "yargs";
import { hideBin } from "yargs/helpers";
import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import {
  assertExportOutputPath,
  formatSettingsDiagnostic,
  loadConfig,
  TRANSPORTS,
  type CliConfig,
  type Transport,
} from "./config";
import { redactCliSettingsForDisplay, type CliSettingsDiagnostic } from "./settings";
import {
  accountEntry,
  PLATFORM_LABELS,
  platformOfAccountId,
  type CliSettingsDocument,
} from "./settingsDocument";
import { createAccountsConfigStore, describeConversion } from "./settingsStore";
import { exportSettings, importSettings, unknownAccountWarnings } from "./settingsTransfer";
import {
  type NotificationEnvValue,
  notificationConfigWarnings,
  NotificationEnvError,
  notificationEnvSecrets,
  resolveNotificationEnv,
  withNotificationEnv,
} from "./notificationEnv";
import { notificationSecrets } from "@lurkloot/shared/notificationChannels";
import { deleteConfigSettings, deleteStoredData, removeAccountEverywhere } from "./accountRemoval";
import {
  accountCredentialHealth,
  assertAccountsReadable,
  byPlatformAndNumber,
  createAvailabilityCheck,
  farmAccounts,
  hasKickAuth,
  hasTwitchAuth,
  loadAccountCredentials,
  readAccounts,
  recordIdentity,
  removedAt,
  repeatedAccounts,
  retryWhileLocked,
  signOutAccount,
  unknownAccountMessage,
  withoutSuppliedUsers,
  type Account,
  type AccountsReading,
  type PlatformCredentials,
} from "./accountRegistry";
import { assertTransportLoads, createAccountTransport, signInBackendOf } from "./transport";
import { discoverAccounts } from "./runtime/discover";
import { runLoop, type RunOptions } from "./runtime/run";
import { diagnosticCredentialValues } from "./runtime/diagnostics";
import {
  exportAccountDiagnostics,
  UnknownDiagnosticsAccountError,
} from "./runtime/diagnosticsExport";
import { openRuntimeReader } from "./runtimeStorage";
import { serveLoop } from "./runtime/serve";
import { updateCheckEnabled } from "./runtime/updateCheck";
import { CLI_VERSION } from "./version";
import {
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  resolveServeBinding,
  SERVE_TOKEN_ENV,
  ServeConfigError,
} from "./runtime/controlPlane";
import { importCredentials } from "./auth/importCredentials";
import { createIdentifyUser, describeSignIn, type SignInTarget } from "./auth/signIn";
import { twitchBrowserLogin } from "./auth/twitchBrowserLogin";
import { twitchDeviceLogin } from "./auth/twitchDeviceFlow";
import { kickDeviceLogin } from "./auth/kickDeviceFlow";
import { endProcessWhenDone } from "./endProcess";
import { androidHttp } from "./transport/kick";
import { createLogger, tolerateClosedReader, type Logger } from "./logger";
import type { LogLevel } from "@lurkloot/shared/logging";
import { errorMessage } from "@lurkloot/shared/errors";

// Global options carried by every command (yargs makes them inheritable), so the
// handlers below read them straight off argv.
function loggerOf(argv: ArgumentsCamelCase): ReturnType<typeof createLogger> {
  return createLogger((argv.log as LogLevel | undefined) ?? "info");
}
function configOf(argv: ArgumentsCamelCase, logger: ReturnType<typeof createLogger>): CliConfig {
  const config = loadConfig((argv.config as string | undefined) ?? "config.json");
  for (const warning of config.warnings) logger.warn(warning, "config");
  return config;
}

function warnAboutUnknownAccounts(
  document: CliSettingsDocument,
  { accounts, lookupFailed, failure }: AccountsReading,
  logger: Logger,
): void {
  // Without the list, every entry would look unknown.
  const warnings = lookupFailed
    ? [
        `${failure ?? "The accounts cannot be read"}, so the accounts in the config were not checked`,
      ]
    : unknownAccountWarnings(document, accounts);
  for (const warning of warnings) logger.warn(warning, "config");
}

function resolveTransport(config: CliConfig, override?: string): Transport {
  // yargs `choices` already rejects bad values, but discover/run can also fall
  // back to the configured transport when none is passed.
  return (override as Transport | undefined) ?? config.transport;
}

// The notification channel fields the environment sets (such as
// LURKLOOT_DISCORD_WEBHOOK_URL), validated; null after printing why one is not
// usable, so the command stops with exit code 1 before it starts anything.
function notificationEnvOrExit(): NotificationEnvValue[] | null {
  try {
    return resolveNotificationEnv();
  } catch (error) {
    if (!(error instanceof NotificationEnvError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    return null;
  }
}

function warnAboutNotifications(
  { shared }: CliSettingsDocument,
  environment: readonly NotificationEnvValue[],
  logger: Logger,
): void {
  for (const warning of notificationConfigWarnings(shared.notifications, environment))
    logger.warn(warning, "config");
}

// What `run` and `serve` check for a newer version with: nothing when that is
// off, or null after printing why the variable that decides it is not usable.
function updateCheckOrExit(config: CliConfig): Pick<RunOptions, "updateCheck"> | null {
  try {
    return updateCheckEnabled(config) ? { updateCheck: { version: CLI_VERSION } } : {};
  } catch (error) {
    refuseToStart(error);
    return null;
  }
}

// The notification secrets a diagnostic must never carry, beside the
// credentials: the config's and the environment's. serveLoop adds the ones
// saved from the app later.
function notificationDiagnosticSecrets(
  { shared }: CliSettingsDocument,
  environment: readonly NotificationEnvValue[],
): string[] {
  return [shared, withNotificationEnv(shared, environment)].flatMap(({ notifications }) =>
    notificationSecrets(notifications),
  );
}

function statePath(stateArg: string | undefined, config: CliConfig): string {
  if (stateArg) return resolve(process.cwd(), stateArg);
  return join(dirname(config.configPath), "state.json");
}

// Whether the sign-ins can be read; false after printing why not, so a command
// stops with exit code 1 before it opens or starts anything.
function accountsReadableOrExit(authDir: string): boolean {
  try {
    assertAccountsReadable(authDir);
    return true;
  } catch (error) {
    refuseToStart(error);
    return false;
  }
}

// The same for the transport's library. An engine that cannot load it is tried
// again and again, which would make a broken install look like a running one.
async function transportLoadsOrExit(transport: Transport): Promise<boolean> {
  try {
    await assertTransportLoads(transport);
    return true;
  } catch (error) {
    refuseToStart(error);
    return false;
  }
}

function refuseToStart(error: unknown): void {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
}

// A command whose failure is its message alone. yargs adds the usage and a stack
// trace to a handler that rejects.
function failingPlainly(
  handler: (argv: ArgumentsCamelCase) => Promise<void>,
): (argv: ArgumentsCamelCase) => Promise<void> {
  return (argv) => handler(argv).catch(refuseToStart);
}

const accountOption = (describe: string) =>
  ({ account: { type: "string", describe } }) satisfies Record<string, Options>;

// A long option takes a lone "-" as its value only with `requiresArg`. Without
// it, yargs-parser leaves the "-" as an argument of its own, which strict() refuses.
const outOption = (describe: string) =>
  ({
    out: { type: "string", default: "-", requiresArg: true, describe },
  }) satisfies Record<string, Options>;

// The account --account names, or undefined without it. Throws when there is no
// such account, or when it is not one of `platform`: before the command starts
// anything.
function namedAccount(
  argv: ArgumentsCamelCase,
  authDir: string,
  platform?: Platform,
): Account | undefined {
  assertAccountsReadable(authDir);
  if (argv.account === undefined) return undefined;
  if (typeof argv.account !== "string" || argv.account === "")
    throw new Error("--account needs one account id");
  const id = argv.account;
  const { accounts } = readAccounts(authDir);
  const account = accounts.find((known) => known.id === id);
  if (!account) throw new Error(unknownAccountMessage(id, accounts));
  if (platform && account.platform !== platform)
    throw new Error(
      `The account ${id} is not a ${PLATFORM_LABELS[platform]} account. ${listAccounts(accounts, platform)}`,
    );
  return account;
}

function signInTarget(argv: ArgumentsCamelCase, authDir: string, platform: Platform): SignInTarget {
  const account = namedAccount(argv, authDir, platform);
  return account ? { kind: "account", id: account.id } : { kind: "match" };
}

function listAccounts(accounts: readonly Account[], platform: Platform): string {
  const ids = accounts.filter((account) => account.platform === platform).map(({ id }) => id);
  const label = PLATFORM_LABELS[platform];
  return ids.length > 0
    ? `The ${label} accounts are: ${ids.join(", ")}`
    : `There are no ${label} accounts`;
}

// What `run` and `serve` farm: every account of the registry, each with a
// transport of its own credentials.
function accountOptions(
  { authDir, document }: CliConfig,
  transport: Transport,
  logger: ReturnType<typeof createLogger>,
): {
  options: Pick<
    RunOptions,
    | "readAccounts"
    | "removedAt"
    | "recordIdentity"
    | "createTransport"
    | "checkCredentialAvailability"
  >;
  credentialValues: () => Array<string | undefined>;
} {
  // Every account's credentials, and the object its transport keeps current. A
  // diagnostic of one account must not show another's either.
  const credentials = new Map<string, PlatformCredentials>();
  const reading = farmAccounts(authDir);
  warnAboutUnknownAccounts(document, reading, logger);
  for (const { id } of reading.accounts) credentials.set(id, loadAccountCredentials(authDir, id));
  const checkAvailability = createAvailabilityCheck(authDir);
  return {
    options: {
      readAccounts: () => farmAccounts(authDir),
      removedAt: (id) => removedAt(authDir, id),
      recordIdentity: (id, identity) => recordIdentity(authDir, id, identity),
      createTransport: async (account) => {
        const made = await createAccountTransport(transport, authDir, account, logger);
        credentials.set(account.id, made.credentials);
        // From here on there is an answer to fall back on.
        checkAvailability(account.id);
        return made.handle;
      },
      // Re-reads the file/env credential store on each probe and reports
      // availability to the engine's pre-probe gate. The transport reads the
      // same store again before each adapter is built, so a login mid-run is
      // used, not only noticed. Never inspects browser cookies and never
      // returns a credential value.
      checkCredentialAvailability: async ({ id }) => checkAvailability(id),
    },
    credentialValues: () => [...credentials.values()].flatMap(diagnosticCredentialValues),
  };
}

const validateConfigCommand: CommandModule = {
  command: "validate-config",
  describe: "Load + normalize the config and print the effective settings",
  handler: (argv) => {
    const notificationEnv = notificationEnvOrExit();
    if (!notificationEnv) return;
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const checking = updateCheckOrExit(config);
    if (!checking) return;
    const { document } = config;
    const reading = farmAccounts(config.authDir);
    warnAboutUnknownAccounts(document, reading, logger);
    warnAboutNotifications(document, notificationEnv, logger);
    // The same shape for both layouts: every account there is, and every entry.
    const ids = new Set([
      ...reading.accounts.filter(({ placeholder }) => !placeholder).map(({ id }) => id),
      ...Object.keys(document.accounts),
    ]);
    const accounts = [...ids]
      .map((id) => ({ id, platform: platformOfAccountId(id)! }))
      .sort(byPlatformAndNumber)
      .map((account) => [account.id, accountEntry(document, account)] as const);
    const effective = {
      transport: config.transport,
      storage: config.storage ?? "json",
      uiPreferences: config.uiPreferences ?? "browser",
      updateCheck: checking.updateCheck !== undefined,
      authDir: config.authDir,
      // With every notification secret masked.
      settings: redactCliSettingsForDisplay(withNotificationEnv(document.shared, notificationEnv)),
      accounts: Object.fromEntries(accounts),
    };
    process.stdout.write(`${JSON.stringify(effective, null, 2)}\n`);
  },
};

const configCommand: CommandModule = {
  command: "config",
  describe: "Export or import the settings in the config file",
  builder: (y) =>
    y
      .command({
        command: "export",
        describe: 'Print the current settings as a portable file ("-" or --out - = stdout)',
        builder: (yy) =>
          yy.options(outOption('Output file, or "-" for stdout')).option("account", {
            type: "string",
            describe: "Export this account's own settings only",
          }),
        handler: failingPlainly(async (argv) => {
          const logger = loggerOf(argv);
          const config = configOf(argv, logger);
          if (!accountsReadableOrExit(config.authDir)) return;
          const payload = exportSettings(
            config.document,
            farmAccounts(config.authDir).accounts,
            argv.account as string | undefined,
          );
          const text = `${JSON.stringify(payload, null, 2)}\n`;
          const out = String(argv.out ?? "-");
          if (out === "-") {
            process.stdout.write(text);
          } else {
            const outputPath = resolve(process.cwd(), out);
            assertExportOutputPath(outputPath, config);
            writeFileSync(outputPath, text, "utf8");
            logger.info(`Exported settings to ${outputPath}`, "config");
          }
        }),
      })
      .command({
        command: "import <file>",
        describe: 'Import a settings export into the config file ("-" = stdin)',
        builder: (yy) =>
          yy
            .positional("file", {
              type: "string",
              describe: "Export file, or - to read stdin",
              demandOption: true,
            })
            .option("account", {
              type: "string",
              describe: "Change this account's own settings only",
            }),
        handler: failingPlainly(async (argv) => {
          const logger = loggerOf(argv);
          const { authDir, configPath } = configOf(argv, logger);
          if (!accountsReadableOrExit(authDir)) return;
          // yargs-parser renders a bare "-" positional as "" — restore the stdin sentinel.
          const file = argv.file === "" ? "-" : String(argv.file);
          const text =
            file === "-"
              ? readFileSync(0, "utf8")
              : readFileSync(resolve(process.cwd(), file), "utf8");
          const raw = parseExportFile(text, file);
          const { accounts } = farmAccounts(authDir);
          let diagnostics: CliSettingsDiagnostic[] = [];
          const { changed, backup } = await createAccountsConfigStore(configPath).update(
            (document) => {
              const imported = importSettings(
                document,
                accounts,
                raw,
                argv.account as string | undefined,
              );
              diagnostics = imported.diagnostics;
              return imported.document;
            },
          );
          for (const diagnostic of diagnostics)
            logger.warn(formatSettingsDiagnostic(diagnostic), "config");
          if (backup) logger.info(describeConversion(backup), "config");
          logger.info(
            changed
              ? `Imported settings into ${configPath}`
              : `${configPath} already has these settings`,
            "config",
          );
        }),
      })
      .demandCommand(1, "Specify a config subcommand (export | import)")
      .strict(),
  handler: () => {
    /* a subcommand always runs; see demandCommand above */
  },
};

// Node's own error quotes the text, which may hold a secret when the wrong file
// was given.
function parseExportFile(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file === "-" ? "The input" : file} is not valid JSON`);
  }
}

// The credentials of every account, and of the bare ids, which the SA_*
// variables still supply after a failed lookup.
function storedCredentialValues(authDir: string): Array<string | undefined> {
  const ids = new Set<string>(PLATFORMS);
  for (const { id } of readAccounts(authDir).accounts) ids.add(id);
  return [...ids].flatMap((id) => diagnosticCredentialValues(loadAccountCredentials(authDir, id)));
}

const diagnosticsCommand: CommandModule = {
  command: "diagnostics",
  describe: "Export recent farming diagnostics",
  builder: (y) =>
    y
      .command({
        command: "export",
        describe: "Generate a diagnostics report for a bug report",
        builder: (yy) =>
          yy
            .options(outOption('New output file, or "-" for stdout'))
            .option("account", {
              type: "string",
              describe: "Report this account only (default: every account)",
            })
            .option("state", {
              type: "string",
              describe: "State file used by run or serve (default: <configDir>/state.json)",
            }),
        handler: async (argv) => {
          const config = configOf(argv, loggerOf(argv));
          const path = statePath(argv.state, config);
          const secrets = [
            process.env[SERVE_TOKEN_ENV]?.trim(),
            ...storedCredentialValues(config.authDir),
            ...notificationSecrets(config.document.shared.notifications),
            ...notificationEnvSecrets(),
          ];
          const storage = await openRuntimeReader(
            config.storage ?? "json",
            path,
            config.configPath,
          );
          let result: Awaited<ReturnType<typeof exportAccountDiagnostics>>;
          try {
            result = await exportAccountDiagnostics({
              reading: readAccounts(config.authDir),
              storage,
              removedAt: (id) => removedAt(config.authDir, id),
              settings: config.document,
              secrets,
              accountId: argv.account,
            });
          } catch (error) {
            if (!(error instanceof UnknownDiagnosticsAccountError)) throw error;
            for (const warning of error.warnings) process.stderr.write(`${warning}\n`);
            refuseToStart(error);
            return;
          } finally {
            await storage.close();
          }
          for (const warning of result.warnings) process.stderr.write(`${warning}\n`);
          const report = result.text;
          if (argv.out === "-") {
            process.stdout.write(report);
          } else {
            try {
              await writeFile(resolve(argv.out), report, { flag: "wx", mode: 0o600 });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              process.stderr.write(
                "Diagnostics output file already exists. Choose a new --out path.\n",
              );
              process.exitCode = 1;
            }
          }
        },
      })
      .demandCommand(1, "Specify the diagnostics export subcommand")
      .strict(),
  handler: () => {
    /* a subcommand always runs; see demandCommand above */
  },
};

const discoverCommand: CommandModule = {
  command: "discover",
  describe: "Run one discovery pass per account of the enabled platforms",
  builder: (y) =>
    y
      .option("transport", {
        type: "string",
        choices: TRANSPORTS,
        describe: "Override the config transport",
      })
      .options(accountOption("Cover this account only (default: every account)")),
  handler: failingPlainly(async (argv) => {
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const transport = resolveTransport(config, argv.transport as string | undefined);
    const accountId = namedAccount(argv, config.authDir)?.id;
    // With the placeholders: campaigns can be looked up before the first sign-in.
    const { accounts } = farmAccounts(config.authDir);
    const complete = await discoverAccounts({
      accounts,
      accountId,
      settings: config.document,
      logger,
      createTransport: async (account) =>
        (await createAccountTransport(transport, config.authDir, account, logger)).handle,
    });
    if (!complete) process.exitCode = 1;
  }),
};

const runCommand: CommandModule = {
  command: "run",
  describe: "Full farming loop until SIGINT/SIGTERM",
  builder: (y) =>
    y
      .option("transport", {
        type: "string",
        choices: TRANSPORTS,
        describe: "Override the config transport",
      })
      .option("state", { type: "string", describe: "State file (default: <configDir>/state.json)" })
      .option("once", {
        type: "boolean",
        default: false,
        describe: "Run a single tick, then exit",
      }),
  handler: async (argv) => {
    const notificationEnv = notificationEnvOrExit();
    if (!notificationEnv) return;
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const checking = updateCheckOrExit(config);
    if (!checking) return;
    const transport = resolveTransport(config, argv.transport as string | undefined);
    if (!accountsReadableOrExit(config.authDir)) return;
    if (!(await transportLoadsOrExit(transport))) return;
    const { options, credentialValues } = accountOptions(config, transport, logger);
    warnAboutNotifications(config.document, notificationEnv, logger);
    await runLoop({
      notificationEnv,
      configPath: config.configPath,
      settings: config.document,
      statePath: statePath(argv.state as string | undefined, config),
      storage: config.storage,
      ...options,
      ...checking,
      logger,
      once: Boolean(argv.once),
      diagnosticSecrets: () => [
        process.env[SERVE_TOKEN_ENV]?.trim(),
        ...credentialValues(),
        ...notificationDiagnosticSecrets(config.document, notificationEnv),
      ],
    });
    endProcessWhenDone();
  },
};

const serveCommand: CommandModule = {
  command: "serve",
  describe: "Farming loop plus a local HTTP control plane, until SIGINT/SIGTERM",
  builder: (y) =>
    y
      .option("host", {
        type: "string",
        default: DEFAULT_SERVE_HOST,
        describe:
          "Address to bind; a non-loopback one requires LURKLOOT_SERVE_TOKEN, LURKLOOT_SERVE_TRUSTED_NETWORKS or LURKLOOT_SERVE_INSECURE",
      })
      .option("port", { type: "number", default: DEFAULT_SERVE_PORT, describe: "Port to bind" })
      .option("transport", {
        type: "string",
        choices: TRANSPORTS,
        describe: "Override the config transport",
      })
      .option("state", {
        type: "string",
        describe: "State file (default: <configDir>/state.json)",
      })
      // For launchers such as the desktop app (#1023); see the README.
      .option("server-preferences", {
        type: "boolean",
        default: false,
        describe: "Share UI preferences through the selected runtime store",
      })
      .option("ready-json", {
        type: "boolean",
        default: false,
        describe:
          'Print {"event":"ready","url":…} as one JSON line on stdout once the server listens',
      })
      .option("exit-with-stdin", {
        type: "boolean",
        default: false,
        describe: "Shut down cleanly, as on SIGTERM, when stdin closes",
      }),
  handler: async (argv) => {
    // A launcher may stop reading our output before it closes stdin; from here
    // on no failed write may interrupt the run or its cleanup.
    if (argv.readyJson || argv.exitWithStdin) {
      tolerateClosedReader(process.stdout);
      tolerateClosedReader(process.stderr);
    }
    // Refuse an unsafe bind before anything else starts.
    let binding: ReturnType<typeof resolveServeBinding>;
    try {
      binding = resolveServeBinding({
        host: argv.host as string | undefined,
        port: argv.port as number | undefined,
      });
    } catch (error) {
      if (!(error instanceof ServeConfigError)) throw error;
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    const notificationEnv = notificationEnvOrExit();
    if (!notificationEnv) return;
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const checking = updateCheckOrExit(config);
    if (!checking) return;
    const transport = resolveTransport(config, argv.transport as string | undefined);
    if (!accountsReadableOrExit(config.authDir)) return;
    if (!(await transportLoadsOrExit(transport))) return;
    const { options, credentialValues } = accountOptions(config, transport, logger);
    warnAboutNotifications(config.document, notificationEnv, logger);
    await serveLoop({
      binding,
      configPath: config.configPath,
      settings: config.document,
      statePath: statePath(argv.state as string | undefined, config),
      storage: config.storage,
      ...options,
      ...checking,
      logger,
      diagnosticSecrets: () => [
        ...credentialValues(),
        ...notificationDiagnosticSecrets(config.document, notificationEnv),
      ],
      notificationEnv,
      describeCredentials: ({ id }) => accountCredentialHealth(config.authDir, id),
      registryAccounts: () => readAccounts(config.authDir).accounts,
      auth: {
        authDir: config.authDir,
        identify: createIdentifyUser(transport),
        kickSignInBackend: signInBackendOf(transport),
      },
      serverPreferences: argv.serverPreferences === true || config.uiPreferences === "server",
      ...(argv.readyJson ? { readyOutput: process.stdout } : {}),
      ...(argv.exitWithStdin ? { exitWithInput: process.stdin } : {}),
    });
    // In the Android app this process also reports why farming stopped, once Node
    // has returned (EngineService.java).
    if (!androidHttp) endProcessWhenDone();
  },
};

const SIGN_IN_ACCOUNT =
  "Sign in to this account again (default: the account of whoever signs in, or a new one)";

// `auth twitch browser-login`: a normal Twitch sign-in in any browser, then the
// address it ends on is pasted back (or piped in). Unlike device-login, the
// token it yields sees the full drops campaign list.
const twitchBrowserLoginCommand: CommandModule = {
  command: "browser-login",
  describe: "Sign in to Twitch in a browser and paste back the address it ends on",
  builder: (y) => y.options(accountOption(SIGN_IN_ACCOUNT)),
  handler: failingPlainly(async (argv) => {
    const logger = loggerOf(argv);
    const { authDir, transport } = configOf(argv, logger);
    const target = signInTarget(argv, authDir, "twitch");
    await twitchBrowserLogin(authDir, logger, createIdentifyUser(transport), target);
  }),
};

// `auth <platform> device-login | logout` — declared explicitly per platform so
// each verb gets its own --help entry and shows up in shell completion.
function platformAuthCommand(platform: Platform): CommandModule {
  const loginBrief =
    platform === "twitch"
      ? "Twitch device-code OAuth (no browser)"
      : "Kick smart-TV link flow (no browser)";
  return {
    command: platform,
    describe: `Manage ${platform} credentials`,
    builder: (y) =>
      y
        .command({
          command: "device-login",
          describe: loginBrief,
          builder: (yy) => yy.options(accountOption(SIGN_IN_ACCOUNT)),
          handler: failingPlainly(async (argv) => {
            const logger = loggerOf(argv);
            const { authDir, transport } = configOf(argv, logger);
            const target = signInTarget(argv, authDir, platform);
            const identify = createIdentifyUser(transport);
            if (platform === "twitch") await twitchDeviceLogin(authDir, logger, identify, target);
            else
              await kickDeviceLogin(authDir, logger, identify, target, signInBackendOf(transport));
          }),
        })
        // Twitch only: Kick has no equivalent sign-in (see twitchBrowserLogin.ts).
        .command(platform === "twitch" ? [twitchBrowserLoginCommand] : [])
        .command({
          command: "logout",
          describe: `Forget stored ${platform} credentials`,
          builder: (yy) =>
            yy.options(
              accountOption("Sign out of this account (needed when the platform has several)"),
            ),
          handler: failingPlainly(async (argv) => {
            const logger = loggerOf(argv);
            const { authDir } = configOf(argv, logger);
            const named = namedAccount(argv, authDir, platform);
            const { accounts } = readAccounts(authDir);
            const own = accounts.filter((account) => account.platform === platform);
            if (!named && own.length > 1)
              throw new Error(
                `There are several ${PLATFORM_LABELS[platform]} accounts. Name one with --account. ${listAccounts(accounts, platform)}`,
              );
            // With no account, there is nothing to forget.
            const id = (named ?? own[0])?.id ?? platform;
            const forgotten = await retryWhileLocked(() => signOutAccount(authDir, id));
            logger.info(
              forgotten
                ? `Forgot stored ${id} credentials`
                : `No stored ${id} credentials to forget`,
              "auth",
            );
            // An SA_* variable still signs the account in. Say so, or "forgot"
            // would mislead.
            if (accountCredentialHealth(authDir, id).present) {
              logger.warn(
                `${id} is still authenticated via an SA_* env override; unset it to fully log out`,
                "auth",
              );
            }
          }),
        })
        .demandCommand(
          1,
          `Specify a verb: ${platform === "twitch" ? "browser-login, " : ""}device-login or logout`,
        )
        .strict(),
    handler: () => {
      /* a subcommand always runs; see demandCommand above */
    },
  };
}

// One account as `auth status` prints it: presence, source and the shared safe
// status and reason code, never a credential value or the platform user id.
// "checking" means a credential is present but unverified; `run` performs the
// live probe. `repeats` is the account that farms instead, as it is the same user.
function describeAccount(
  authDir: string,
  { id, platform, login }: Account,
  repeats: string | undefined,
) {
  const creds = loadAccountCredentials(authDir, id);
  const { source, status, reasonCode } = accountCredentialHealth(authDir, id);
  return {
    id,
    platform,
    // The stored name may not be the user an SA_* variable signs in.
    ...(login && source !== "environment" ? { login } : {}),
    credentials:
      platform === "twitch"
        ? {
            authToken: hasTwitchAuth(creds),
            deviceId: Boolean(creds.twitch?.deviceId),
            kasadaSessionCookie: Boolean(creds.twitch?.kasadaSessionCookie),
          }
        : { sessionToken: hasKickAuth(creds) },
    source,
    status,
    ...(reasonCode ? { reasonCode } : {}),
    ...(repeats ? { repeats } : {}),
  };
}

const authRemoveCommand: CommandModule = {
  command: "remove <id>",
  describe: "Remove an account: its sign-in, its settings and its stored data",
  builder: (y) =>
    y
      .positional("id", {
        type: "string",
        describe: "Account id, as `auth status` prints it",
        demandOption: true,
      })
      .option("state", {
        type: "string",
        describe: "State file used by run or serve (default: <configDir>/state.json)",
      }),
  handler: failingPlainly(async (argv) => {
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const state = statePath(argv.state as string | undefined, config);
    const notes = await removeAccountEverywhere({
      authDir: config.authDir,
      id: String(argv.id),
      deleteData: (id) => deleteStoredData(config, state, id),
      deleteSettings: (id) => deleteConfigSettings(config, id),
    });
    for (const { level, message } of notes) logger[level](message, "auth");
  }),
};

const authCommand: CommandModule = {
  command: "auth",
  describe: "Manage stored credentials",
  builder: (y) =>
    y
      .command({
        command: "import <file>",
        describe: 'Import an extension credential export ("-" = stdin)',
        builder: (yy) =>
          yy
            .positional("file", {
              type: "string",
              describe: "Export file, or - to read stdin",
              demandOption: true,
            })
            .options(accountOption("Sign in to this account again, and to no other")),
        handler: failingPlainly(async (argv) => {
          const logger = loggerOf(argv);
          const { authDir, transport } = configOf(argv, logger);
          // yargs-parser renders a bare "-" positional as "" — restore the stdin sentinel.
          const file = argv.file === "" ? "-" : String(argv.file);
          const { outcomes, ignoredTwitch } = await importCredentials({
            authDir,
            source: file,
            identify: createIdentifyUser(transport),
            accountId: namedAccount(argv, authDir)?.id,
          });
          for (const outcome of outcomes) {
            const label = PLATFORM_LABELS[outcome.platform];
            if ("signIn" in outcome) {
              logger.info(`${label} imported. ${describeSignIn(outcome.signIn)}`, "auth");
            } else {
              logger.error(`${label} not imported: ${outcome.failure}`, "auth");
              process.exitCode = 1;
            }
          }
          if (ignoredTwitch)
            logger.warn(
              "Skipped the Twitch web token because the export lacked a device ID or Kasada cookie; export again from the updated extension",
              "auth",
            );
        }),
      })
      .command(platformAuthCommand("twitch"))
      .command(platformAuthCommand("kick"))
      .command({
        command: "status",
        describe: "List the accounts and which credentials each has",
        handler: (argv) => {
          const logger = loggerOf(argv);
          const { authDir } = configOf(argv, logger);
          assertAccountsReadable(authDir);
          const known = readAccounts(authDir).accounts;
          const repeated = repeatedAccounts(withoutSuppliedUsers(known));
          const accounts = known.map((account) =>
            describeAccount(authDir, account, repeated.get(account.id)),
          );
          process.stdout.write(`${JSON.stringify({ authDir, accounts }, null, 2)}\n`);
        },
      })
      .command(authRemoveCommand)
      .demandCommand(1, "Specify an auth subcommand (import | twitch | kick | status | remove)")
      .strict(),
  handler: () => {
    /* a subcommand always runs; see demandCommand above */
  },
};

function buildCli(argv: string[]): Argv {
  return yargs(argv)
    .scriptName("lurkloot")
    .usage("$0 <command> [options]")
    .option("config", {
      type: "string",
      default: "config.json",
      describe: "Config file (created with defaults if missing)",
      global: true,
    })
    .option("log", {
      type: "string",
      choices: ["debug", "info", "warn", "error"],
      default: "info",
      describe: "Log level",
      global: true,
    })
    .command(validateConfigCommand)
    .command(configCommand)
    .command(diagnosticsCommand)
    .command(discoverCommand)
    .command(runCommand)
    .command(serveCommand)
    .command(authCommand)
    .demandCommand(1, "Specify a command (run with --help to list them)")
    .strict()
    .completion("completion", "Print a shell-completion script (eval it in bash/zsh)")
    .alias("h", "help")
    .help()
    .wrap(Math.min(110, process.stdout.columns ?? 110));
}

// Async, so an error a command throws at once is reported like a rejection.
async function main(): Promise<void> {
  await buildCli(hideBin(process.argv)).parseAsync();
}

main().catch((error) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
});
