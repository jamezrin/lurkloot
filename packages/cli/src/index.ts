#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import yargs, { type Argv, type ArgumentsCamelCase, type CommandModule } from "yargs";
import { hideBin } from "yargs/helpers";
import { PLATFORMS, type DropCampaign, type Platform } from "@lurkloot/shared/models";
import type { EngineEvent } from "@lurkloot/shared/events";
import { KickWafBlockedError } from "@lurkloot/core/kick/transport";
import {
  assertExportOutputPath,
  loadConfig,
  saveConfigSettings,
  TRANSPORTS,
  type CliConfig,
  type Transport,
} from "./config";
import {
  buildCliSettingsExportPayload,
  parseCliSettingsImportPayload,
  redactCliSettingsForDisplay,
  withLocalUnexportedSettings,
  type CliSettings,
} from "./settings";
import {
  type NotificationEnvValue,
  NotificationEnvError,
  notificationEnvSecrets,
  resolveNotificationEnv,
  withNotificationEnv,
} from "./notificationEnv";
import { notificationSecrets } from "@lurkloot/shared/notificationChannels";
import {
  credentialAvailabilityOf,
  describeCredentialHealth,
  forgetCredentials,
  hasKickAuth,
  hasTwitchAuth,
  loadCredentials,
} from "./authStore";
import {
  createCredentialRefreshingTransport,
  createTransport,
  signInBackendOf,
  type EnabledPlatforms,
} from "./transport";
import { runLoop } from "./runtime/run";
import {
  diagnosticCredentialValues,
  exportCliDiagnostics,
  loadDiagnostics,
} from "./runtime/diagnostics";
import { openRuntimeReader } from "./runtimeStorage";
import { serveLoop } from "./runtime/serve";
import {
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  resolveServeBinding,
  SERVE_TOKEN_ENV,
  ServeConfigError,
} from "./runtime/controlPlane";
import { formatDiscoveredCampaign } from "./runtime/status";
import { importCredentials } from "./auth/importCredentials";
import { twitchBrowserLogin } from "./auth/twitchBrowserLogin";
import { twitchDeviceLogin } from "./auth/twitchDeviceFlow";
import { kickDeviceLogin } from "./auth/kickDeviceFlow";
import { createLogger, tolerateClosedReader } from "./logger";
import { reportCliEvents } from "./events";
import { toEngineSettings } from "./settings";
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

function resolveTransport(config: CliConfig, override?: string): Transport {
  // yargs `choices` already rejects bad values, but discover/run can also fall
  // back to the configured transport when none is passed.
  return (override as Transport | undefined) ?? config.transport;
}

function enabledPlatforms(config: CliConfig): EnabledPlatforms {
  return {
    twitch: config.settings.platform.twitch.enabled,
    kick: config.settings.platform.kick.enabled,
  };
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

// The notification secrets a diagnostic must never carry, beside the
// credentials: the config's and the environment's. A secret saved from the
// app later is still caught by the shared redaction, which drops any line
// matching a channel's secret pattern (a webhook path, say).
function notificationDiagnosticSecrets(
  settings: CliSettings,
  environment: readonly NotificationEnvValue[],
): string[] {
  return [...notificationSecrets(settings.notifications), ...environment.map(({ value }) => value)];
}

function statePath(stateArg: string | undefined, config: CliConfig): string {
  if (stateArg) return resolve(process.cwd(), stateArg);
  return join(dirname(config.configPath), "state.json");
}

// Re-reads the file/env credential store on each probe and reports
// availability to the engine's pre-probe gate. The transport reads the same
// store again before each adapter is built (createCredentialRefreshingTransport),
// so a login mid-run is used, not only noticed. Never
// inspects browser cookies and never returns a credential value.
function runCredentialAvailability(authDir: string, platform: Platform) {
  return credentialAvailabilityOf(describeCredentialHealth(authDir)[platform]);
}

const validateConfigCommand: CommandModule = {
  command: "validate-config",
  describe: "Load + normalize the config and print the effective settings",
  handler: (argv) => {
    const notificationEnv = notificationEnvOrExit();
    if (!notificationEnv) return;
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    // The effective settings, with every notification secret masked.
    const settings = redactCliSettingsForDisplay(
      withNotificationEnv(config.settings, notificationEnv),
    );
    process.stdout.write(
      `${JSON.stringify({ transport: config.transport, storage: config.storage ?? "json", uiPreferences: config.uiPreferences ?? "browser", authDir: config.authDir, settings }, null, 2)}\n`,
    );
  },
};

const configCommand: CommandModule = {
  command: "config",
  describe: "Export or import the settings block of the config file",
  builder: (y) =>
    y
      .command({
        command: "export",
        describe: 'Print the current settings as a portable file ("-" or --out - = stdout)',
        builder: (yy) =>
          yy.option("out", {
            type: "string",
            default: "-",
            describe: 'Output file, or "-" for stdout',
          }),
        handler: (argv) => {
          const logger = loggerOf(argv);
          const config = configOf(argv, logger);
          const payload = buildCliSettingsExportPayload(config.settings);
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
        },
      })
      .command({
        command: "import <file>",
        describe: 'Import a settings export into the config file ("-" = stdin)',
        builder: (yy) =>
          yy.positional("file", {
            type: "string",
            describe: "Export file, or - to read stdin",
            demandOption: true,
          }),
        handler: (argv) => {
          const logger = loggerOf(argv);
          const config = configOf(argv, logger);
          // yargs-parser renders a bare "-" positional as "" — restore the stdin sentinel.
          const file = argv.file === "" ? "-" : String(argv.file);
          const text =
            file === "-"
              ? readFileSync(0, "utf8")
              : readFileSync(resolve(process.cwd(), file), "utf8");
          const raw = JSON.parse(text);
          const { settings, diagnostics } = parseCliSettingsImportPayload(raw);
          for (const diagnostic of diagnostics) logger.warn(diagnostic.message, "config");
          // An import never carries notification channels; the config keeps its own.
          saveConfigSettings(config, withLocalUnexportedSettings(settings, config.settings));
          logger.info(
            `Imported settings into ${config.configPath} (comments in the config file were not preserved)`,
            "config",
          );
        },
      })
      .demandCommand(1, "Specify a config subcommand (export | import)")
      .strict(),
  handler: () => {
    /* a subcommand always runs; see demandCommand above */
  },
};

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
            .option("out", {
              type: "string",
              default: "-",
              describe: 'New output file, or "-" for stdout',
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
            ...diagnosticCredentialValues(loadCredentials(config.authDir)),
            ...notificationSecrets(config.settings.notifications),
            ...notificationEnvSecrets(),
          ];
          const storage = await openRuntimeReader(
            config.storage ?? "json",
            path,
            config.configPath,
          );
          const [state, { events, savedAt }] = await Promise.all([
            storage.state.load(),
            loadDiagnostics(storage.diagnostics, secrets),
          ]).finally(() => storage.close());
          const { report } = exportCliDiagnostics({
            snapshot: { state, settings: toEngineSettings(config.settings) },
            events,
            secrets,
            history: { source: storage.diagnosticSource, savedAt },
          });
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
  describe: "Run one discovery pass per enabled platform",
  builder: (y) =>
    y.option("transport", {
      type: "string",
      choices: TRANSPORTS,
      describe: "Override the config transport",
    }),
  handler: async (argv) => {
    const logger = loggerOf(argv);
    const config = configOf(argv, logger);
    const transport = resolveTransport(config, argv.transport as string | undefined);
    const creds = loadCredentials(config.authDir);
    const enabled = enabledPlatforms(config);
    const handle = await createTransport(transport, creds, config.authDir, enabled);
    try {
      for (const platform of PLATFORMS) {
        if (!enabled[platform]) {
          logger.info("disabled in config — skipping", platform);
          continue;
        }
        const events: EngineEvent[] = [];
        const emit = (event: EngineEvent) => events.push(event);
        const { adapter } = handle.createAdapter(platform, emit, toEngineSettings(config.settings));
        try {
          await discoverPlatform(
            platform,
            adapter,
            logger,
            config.settings.platform[platform].subscribedRewardMarks ?? [],
          );
        } finally {
          adapter.flushRouteDiagnostics?.(emit);
          await reportCliEvents(events, logger);
        }
      }
    } finally {
      await handle.dispose();
    }
  },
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
    const transport = resolveTransport(config, argv.transport as string | undefined);
    const creds = loadCredentials(config.authDir);
    // The store is reloaded before each adapter is built, so a login or logout
    // made while this runs reaches the engine without a restart.
    const handle = createCredentialRefreshingTransport(
      await createTransport(transport, creds, config.authDir, enabledPlatforms(config)),
      creds,
      config.authDir,
    );
    await runLoop({
      notificationEnv,
      configPath: config.configPath,
      settings: config.settings,
      statePath: statePath(argv.state as string | undefined, config),
      storage: config.storage,
      transport: handle,
      logger,
      once: Boolean(argv.once),
      diagnosticSecrets: () => [
        process.env[SERVE_TOKEN_ENV]?.trim(),
        ...diagnosticCredentialValues(creds),
        ...notificationDiagnosticSecrets(config.settings, notificationEnv),
      ],
      checkCredentialAvailability: async (platform) =>
        runCredentialAvailability(config.authDir, platform),
    });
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
    const transport = resolveTransport(config, argv.transport as string | undefined);
    const creds = loadCredentials(config.authDir);
    // The store is reloaded before each adapter is built, so a login or logout
    // made while this runs reaches the engine without a restart.
    const handle = createCredentialRefreshingTransport(
      await createTransport(transport, creds, config.authDir, enabledPlatforms(config)),
      creds,
      config.authDir,
    );
    await serveLoop({
      binding,
      configPath: config.configPath,
      settings: config.settings,
      statePath: statePath(argv.state as string | undefined, config),
      storage: config.storage,
      transport: handle,
      logger,
      checkCredentialAvailability: async (platform) =>
        runCredentialAvailability(config.authDir, platform),
      diagnosticSecrets: () => [
        ...diagnosticCredentialValues(creds),
        ...notificationDiagnosticSecrets(config.settings, notificationEnv),
      ],
      notificationEnv,
      describeCredentials: () => describeCredentialHealth(config.authDir),
      auth: { authDir: config.authDir, kickSignInBackend: signInBackendOf(transport) },
      serverPreferences: argv.serverPreferences === true || config.uiPreferences === "server",
      ...(argv.readyJson ? { readyOutput: process.stdout } : {}),
      ...(argv.exitWithStdin ? { exitWithInput: process.stdin } : {}),
    });
  },
};

// `auth twitch browser-login`: a normal Twitch sign-in in any browser, then the
// address it ends on is pasted back (or piped in). Unlike device-login, the
// token it yields sees the full drops campaign list.
const twitchBrowserLoginCommand: CommandModule = {
  command: "browser-login",
  describe: "Sign in to Twitch in a browser and paste back the address it ends on",
  handler: async (argv) => {
    const logger = loggerOf(argv);
    const { authDir } = configOf(argv, logger);
    await twitchBrowserLogin(authDir, logger);
  },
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
          handler: async (argv) => {
            const logger = loggerOf(argv);
            const { authDir, transport } = configOf(argv, logger);
            if (platform === "twitch") await twitchDeviceLogin(authDir, logger);
            else await kickDeviceLogin(authDir, logger, signInBackendOf(transport));
          },
        })
        // Twitch only: Kick has no equivalent sign-in (see twitchBrowserLogin.ts).
        .command(platform === "twitch" ? [twitchBrowserLoginCommand] : [])
        .command({
          command: "logout",
          describe: `Forget stored ${platform} credentials`,
          handler: (argv) => {
            const logger = loggerOf(argv);
            const { authDir } = configOf(argv, logger);
            const forgotten = forgetCredentials(authDir, platform);
            logger.info(
              forgotten
                ? `Forgot stored ${platform} credentials`
                : `No stored ${platform} credentials to forget`,
              "auth",
            );
            // The on-disk store is gone, but loadCredentials still layers SA_* env
            // overrides on top — flag that so "logged out" is not misleading.
            const remaining = loadCredentials(authDir);
            if (platform === "twitch" ? hasTwitchAuth(remaining) : hasKickAuth(remaining)) {
              logger.warn(
                `${platform} is still authenticated via an SA_* env override; unset it to fully log out`,
                "auth",
              );
            }
          },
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

const authCommand: CommandModule = {
  command: "auth",
  describe: "Manage stored credentials",
  builder: (y) =>
    y
      .command({
        command: "import <file>",
        describe: 'Import an extension credential export ("-" = stdin)',
        builder: (yy) =>
          yy.positional("file", {
            type: "string",
            describe: "Export file, or - to read stdin",
            demandOption: true,
          }),
        handler: (argv) => {
          const logger = loggerOf(argv);
          const { authDir } = configOf(argv, logger);
          // yargs-parser renders a bare "-" positional as "" — restore the stdin sentinel.
          const file = argv.file === "" ? "-" : String(argv.file);
          const { credentials: creds, ignoredTwitch } = importCredentials(authDir, file);
          logger.info(
            `Imported credentials${creds.twitch?.authToken ? " (twitch)" : ""}${creds.kick?.sessionToken ? " (kick)" : ""} into ${authDir}`,
            "auth",
          );
          if (ignoredTwitch)
            logger.warn(
              "Skipped the Twitch web token because the export lacked a device ID or Kasada cookie; export again from the updated extension",
              "auth",
            );
        },
      })
      .command(platformAuthCommand("twitch"))
      .command(platformAuthCommand("kick"))
      .command({
        command: "status",
        describe: "Report which credentials are available",
        handler: (argv) => {
          const logger = loggerOf(argv);
          const { authDir } = configOf(argv, logger);
          const creds = loadCredentials(authDir);
          const health = describeCredentialHealth(authDir);
          // Reports presence, source, and the shared safe status/reason code — never
          // the credential values themselves. "checking" here means a credential is
          // present but unverified; `run` performs the live probe.
          process.stdout.write(
            `${JSON.stringify(
              {
                authDir,
                twitch: {
                  authToken: hasTwitchAuth(creds),
                  deviceId: Boolean(creds.twitch?.deviceId),
                  kasadaSessionCookie: Boolean(creds.twitch?.kasadaSessionCookie),
                  source: health.twitch.source,
                  status: health.twitch.status,
                  ...(health.twitch.reasonCode ? { reasonCode: health.twitch.reasonCode } : {}),
                },
                kick: {
                  sessionToken: hasKickAuth(creds),
                  source: health.kick.source,
                  status: health.kick.status,
                  ...(health.kick.reasonCode ? { reasonCode: health.kick.reasonCode } : {}),
                },
              },
              null,
              2,
            )}\n`,
          );
        },
      })
      .demandCommand(1, "Specify an auth subcommand (import | twitch | kick | status)")
      .strict(),
  handler: () => {
    /* a subcommand always runs; see demandCommand above */
  },
};

async function discoverPlatform(
  platform: Platform,
  adapter: { refreshCampaigns(): Promise<DropCampaign[]> },
  logger: ReturnType<typeof createLogger>,
  subscriptionMarks: readonly string[],
): Promise<void> {
  try {
    const campaigns = await adapter.refreshCampaigns();
    logger.info(`discovered ${campaigns.length} campaign(s)`, platform);
    for (const campaign of campaigns.slice(0, 20)) {
      for (const line of formatDiscoveredCampaign(campaign, subscriptionMarks))
        logger.info(line, platform);
    }
  } catch (error) {
    if (error instanceof KickWafBlockedError) {
      logger.warn(
        `Cloudflare WAF blocked the request. Use the "impersonate" transport to reach Kick without a browser. (${error.message})`,
        platform,
      );
      return;
    }
    logger.error(errorMessage(error), platform);
  }
}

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

buildCli(hideBin(process.argv))
  .parseAsync()
  .catch((error) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
