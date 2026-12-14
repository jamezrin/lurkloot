import { parseStorageBackend, type StorageBackend } from "./runtimeStorage";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { resolveCompatibility } from "@lurkloot/core";
import type { CompatibilityWarning } from "@lurkloot/shared/compatibility";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import {
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
  type CliSettings,
  type CliSettingsDiagnostic,
} from "./settings";
import {
  composeAccountSettings,
  parseSettingsDocument,
  type CliSettingsDocument,
} from "./settingsDocument";
import { errorMessage } from "@lurkloot/shared/errors";

// "impersonate" is an alias for the default impersonating library (impit);
// "impit" and "cycletls" pick one by name.
export const TRANSPORTS = ["http", "impersonate", "impit", "cycletls"] as const;
export type Transport = (typeof TRANSPORTS)[number];

export interface CliConfig {
  transport: Transport;
  storage?: StorageBackend;
  uiPreferences?: "browser" | "server";
  // Absolute, resolved relative to the config file's directory.
  authDir: string;
  document: CliSettingsDocument;
  // Both platforms in one, for the code that does not read `document` yet. For
  // a file with `accounts`, a setting with room for one value has `twitch`'s.
  settings: CliSettings;
  configPath: string;
  warnings: string[];
}

const ENABLED_LOG_LEVELS_WARNING =
  "settings.enabledLogLevels is deprecated and ignored; use --log debug|info|warn|error";

const CONFIG_KEYS = new Set<string>([
  "transport",
  "authDir",
  "settings",
  "accounts",
  "storage",
  "uiPreferences",
]);

function json(value: unknown): string {
  return JSON.stringify(value);
}

// The generated file is intentionally verbose: it doubles as the complete CLI
// settings reference while remaining safe to edit as JSONC. Values are read
// from DEFAULT_CLI_SETTINGS so the template cannot silently drift from runtime
// behavior when a shared default changes.
export function defaultConfigJsonc(): string {
  const defaults = DEFAULT_CLI_SETTINGS;
  const twitch = defaults.platform.twitch;
  const kick = defaults.platform.kick;
  return `{
  // "impersonate" works with both Twitch and Kick: it sends a browser's TLS
  // fingerprint through the default library, impit. "impit" and "cycletls"
  // pick that library by name. Use "http" only for a lighter Twitch-only
  // setup; Kick's API can reject plain Node TLS requests.
  "transport": "impersonate",

  // Runtime storage defaults to "json".
  // "storage": "sqlite",
  // The web app defaults to "browser". Share UI preferences across clients with:
  // "uiPreferences": "server",

  // Credentials are stored separately in this directory, relative to this file.
  "authDir": "auth",

  "settings": {
    // Schema version of this settings block. Leave it alone unless a release
    // note tells you otherwise; it lets LurkLoot skip replaying old migrations.
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION},

    // Automatically claim completed drops.
    "autoClaim": ${json(defaults.autoClaim)},

    // ending_soonest | lowest_availability
    // Ranks every campaign no pin or favourite game already placed.
    "priorityMode": ${json(defaults.priorityMode)},

    // Prefer an Watchlist or followed channel over a bigger anonymous one
    // when picking who to farm a campaign on.
    "preferKnownChannels": ${json(defaults.preferKnownChannels)},
    // The app's Completed list: also list a campaign once every reward the
    // Rewards to farm choices cover is claimed. Display only.
    "completedByRewardFilter": ${json(defaults.completedByRewardFilter)},
    "offlineRetryLimit": ${json(defaults.offlineRetryLimit)},
    // How often campaign discovery and watch state are refreshed (1-60 minutes).
    "pollIntervalMinutes": ${json(defaults.pollIntervalMinutes)},

    // After claiming a reward, briefly re-check for the next one in the chain
    // instead of waiting for the regular one-minute watch cycle. Twitch only.
    "postClaimHandoff": ${json(defaults.postClaimHandoff)},
    // Seconds between re-checks (1-30) and the total budget before giving up
    // and falling back to the regular schedule (5-120).
    "postClaimHandoffIntervalSeconds": ${json(defaults.postClaimHandoffIntervalSeconds)},
    "postClaimHandoffMaxSeconds": ${json(defaults.postClaimHandoffMaxSeconds)},
    // Skip rewards that cannot finish before their earliest valid deadline.
    "skipUnfinishableRewards": ${json(defaults.skipUnfinishableRewards)},
    // 0 uses exact feasibility; 1-60 adds a safety buffer.
    "deadlineSafetyMarginMinutes": ${json(defaults.deadlineSafetyMarginMinutes)},
    // Kill switch for the critical-failure detector that flags the extension/CLI
    // as broken and stops farming. Thresholds are fixed constants.
    "criticalFailurePromptEnabled": ${json(defaults.criticalFailurePromptEnabled)},
    "notifyRewardEarned": ${json(defaults.notifyRewardEarned)},
    "notifyNoDropsLeft": ${json(defaults.notifyNoDropsLeft)},
    // Also post those alerts to other places. Discord: paste the channel
    // webhook's URL (https://discord.com/api/webhooks/...), or leave it empty.
    // It lets anyone who has it post there, so keep this file private, or set
    // LURKLOOT_DISCORD_WEBHOOK_URL instead, which takes precedence.
    "notifications": {
      "discord": {
        "webhookUrl": ${json(defaults.notifications.discord.webhookUrl)}
      }
    },

    // A daily window when watching pauses on both platforms; claims keep
    // running. Times are 24-hour wall-clock times in "timeZone" (an IANA name
    // such as "Europe/Madrid"); a start after the end crosses midnight.
    "watchPauseSchedule": {
      "enabled": ${json(defaults.watchPauseSchedule.enabled)},
      "start": ${json(defaults.watchPauseSchedule.start)},
      "end": ${json(defaults.watchPauseSchedule.end)},
      "timeZone": ${json(defaults.watchPauseSchedule.timeZone)}
    },

    // Enabling a provider allows requests to its backend. Each optional action is opt-in.
    "twitchExtensions": {
      "nopixel": {
        "enabled": ${json(defaults.twitchExtensions.nopixel.enabled)},
        "autoOpenPacks": ${json(defaults.twitchExtensions.nopixel.autoOpenPacks)}
      },
      "fortnite": {
        "enabled": ${json(defaults.twitchExtensions.fortnite.enabled)},
        "allowTakeovers": ${json(defaults.twitchExtensions.fortnite.allowTakeovers)}
      },
      // Alienware Arena points for watching its streamers. Needs your Twitch
      // account linked to Arena and shared with its tracker extension.
      "alienware": {
        "enabled": ${json(defaults.twitchExtensions.alienware.enabled)}
      }
    },

    // Compatibility identifiers are bundled with this LurkLoot release.
    // "auto" is recommended. Raw destinations and hashes cannot be supplied.
    "compatibility": {
      "twitch": {
        // Profile selector, then expert heartbeat and inventory overrides.
        "profile": ${json(defaults.compatibility.twitch.profile)},
        "heartbeatTransport": ${json(defaults.compatibility.twitch.heartbeatTransport)},
        "inventoryQueryVersion": ${json(defaults.compatibility.twitch.inventoryQueryVersion)}
      },
      "kick": {
        // Profile selector, then expert claim-link handling override.
        "profile": ${json(defaults.compatibility.kick.profile)},
        "claimLinkHandling": ${json(defaults.compatibility.kick.claimLinkHandling)}
      }
    },

    "platform": {
      "twitch": {
        "enabled": ${json(twitch.enabled)},
        // First eligible source wins. NoPixelV and Alienware Arena also need
        // enabling under "twitchExtensions" above.
        "watchSourcePriority": ${json(twitch.watchSourcePriority)},
        "watchlistChannels": ${json(twitch.watchlistChannels)},
        // Keeps Twitch watch streaks in the background while Drops go on.
        // "picked" keeps only "watchStreakChannels", "watchlist" every Watchlist
        // channel and "all" every streak on the account. The two lists win over
        // it: one turns a channel on, the other turns it off.
        "watchStreakDefault": ${json(twitch.watchStreakDefault)},
        "watchStreakChannels": ${json(twitch.watchStreakChannels)},
        "watchStreakIgnoredChannels": ${json(twitch.watchStreakIgnoredChannels)},
        "excludedChannels": ${json(twitch.excludedChannels)},
        // "all" farms every category, "include" farms only the categories
        // listed below. Neither mode ranks.
        "categoryMode": ${json(twitch.categoryMode)},
        // Which rewards to farm, per Queue group. "pinnedKinds" is for pinned
        // campaigns, "favouriteKinds" for campaigns of a favourite game and
        // "kinds" for every other campaign: any of "item", "badge", "emote",
        // and [] farms nothing from that group (farm only pins: empty
        // "favouriteKinds" and "kinds"). Left out, the two group lists follow
        // "kinds". "subscriptions": "include" farms subscription rewards too,
        // "skip" leaves them out, "only" farms just subscription rewards (they
        // wait on you subscribing to the channel). Only matching rewards (and
        // what they wait on) are farmed, and a campaign is left once those are
        // earned. Add "kindOrder", e.g. ["badge", "emote", "item"], to farm
        // campaigns with a type earlier in the list first, before
        // priorityMode; pinned campaigns keep their order.
        "rewardFilter": ${json(twitch.rewardFilter)},
        // This platform's campaign IDs to farm first, in this order. Everything
        // else follows the favourite games below, then priorityMode.
        "campaignPins": ${json(twitch.campaignPins)},
        // This platform's campaign IDs never to farm.
        "excludedCampaignIds": ${json(twitch.excludedCampaignIds)},
        // Campaigns that need an account link: "include" farms them like any
        // other, "skip" never farms them, "last" farms them only once no linked
        // campaign can be (a pin or a favourite game still keeps its rank).
        "unlinkedCampaigns": ${json(twitch.unlinkedCampaigns)},
        // Used by "include" for eligibility; also seeds partial Twitch live-
        // channel discovery when the campaign dashboard is unavailable, even
        // in "all" mode. Add game IDs and names you want the CLI to scan.
        "categories": ${json(twitch.categories)},
        // Campaigns of these categories rank above the strategy, in this order,
        // and below pinned campaigns.
        "favouriteCategories": ${json(twitch.favouriteCategories)},
        // Never farmed, in either mode.
        "blockedCategories": ${json(twitch.blockedCategories)},
        // Subscription rewards you have subscribed for, as "<campaignId>:<rewardId>".
        // Lurkloot treats their subscription as made, like the popup's
        // "Mark as subscribed".
        "subscribedRewardMarks": ${json(twitch.subscribedRewardMarks ?? [])},
        // Join each watched channel's chat while farming. It never sends a
        // message. If Twitch rejects the chat login, it logs once and stops.
        "alwaysEnterChat": ${json(twitch.alwaysEnterChat ?? false)},
        // Claim channel-point bonuses while farming this platform.
        "autoClaimChannelPoints": ${json(twitch.autoClaimChannelPoints)},
        // Advanced: claim channel-point bonuses from Twitch's live Hermes
        // notifications on any sign-in. The one-minute check claims bonuses
        // while the points subscription is unavailable.
        "channelPointsPushClaim": ${json(twitch.channelPointsPushClaim)},
        // Advanced: only farm a campaign on channels Twitch's AvailableDrops
        // query lists it for. Twitch often omits farmable campaigns there, so
        // enabling this can leave drops unfarmed.
        "strictCampaignAvailability": ${json(twitch.strictCampaignAvailability)}
      },
      "kick": {
        "enabled": ${json(kick.enabled)},
        "watchSourcePriority": ${json(kick.watchSourcePriority)},
        "watchlistChannels": ${json(kick.watchlistChannels)},
        "excludedChannels": ${json(kick.excludedChannels)},
        // "all" farms every category, "include" farms only the categories
        // listed below. Neither mode ranks.
        "categoryMode": ${json(kick.categoryMode)},
        // Like Twitch's rewardFilter. Kick rewards are all "item" kind.
        "rewardFilter": ${json(kick.rewardFilter)},
        // Like Twitch's campaignPins and excludedCampaignIds, for Kick campaigns.
        "campaignPins": ${json(kick.campaignPins)},
        "excludedCampaignIds": ${json(kick.excludedCampaignIds)},
        // Like Twitch's unlinkedCampaigns: "include", "skip" or "last" (Kick
        // credits watch time before linking).
        "unlinkedCampaigns": ${json(kick.unlinkedCampaigns)},
        // Used by "include". Order has no scheduling effect.
        "categories": ${json(kick.categories)},
        // Campaigns of these categories rank above the strategy, in this order,
        // and below pinned campaigns.
        "favouriteCategories": ${json(kick.favouriteCategories)},
        // Never farmed, in either mode.
        "blockedCategories": ${json(kick.blockedCategories)},
        // Subscription rewards you have subscribed for, as "<campaignId>:<rewardId>".
        // Lurkloot treats their subscription as made, like the popup's
        // "Mark as subscribed".
        "subscribedRewardMarks": ${json(kick.subscribedRewardMarks ?? [])},
        // Join each watched channel's chat (impersonate, impit and cycletls transports).
        "alwaysEnterChat": ${json(kick.alwaysEnterChat ?? false)},
        // Claim Kick's daily gamification challenges automatically.
        "autoClaimChallenges": ${json(kick.autoClaimChallenges)}
      }
    }
  }
}
`;
}

// Builds a validated config from already-parsed JSON. `transport` and `authDir`
// are CLI-specific; `settings` and `accounts` follow the CLI's own settings
// schema (see settings.ts and settingsDocument.ts) — decoupled from the
// extension's ExtensionSettings and strict about unknown or extension-only keys.
// Twitch and Kick credentials never live here (see accountRegistry); the only
// secrets it may hold are the optional notification channels'
// (settings.notifications).
export function parseConfig(raw: unknown, configPath: string): CliConfig {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Config must be a JSON object");
  }
  const data = raw as Record<string, unknown>;
  if (
    data.uiPreferences !== undefined
    && data.uiPreferences !== "browser"
    && data.uiPreferences !== "server"
  )
    throw new Error('uiPreferences must be "browser" or "server"');
  const unknown = Object.keys(data).filter((key) => !CONFIG_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown config ${unknown.length === 1 ? "key" : "keys"}: ${unknown.map((k) => `"${k}"`).join(", ")}; expected one of: ${[...CONFIG_KEYS].join(", ")}`,
    );
  }
  const transport = (data.transport as string | undefined) ?? "impersonate";
  if (!TRANSPORTS.includes(transport as Transport)) {
    throw new Error(`Unknown transport "${transport}"; expected one of: ${TRANSPORTS.join(", ")}`);
  }
  const authDir = resolve(dirname(configPath), (data.authDir as string | undefined) ?? "auth");
  const rawSettings = data.settings;
  const warnings: string[] =
    rawSettings !== null
    && typeof rawSettings === "object"
    && !Array.isArray(rawSettings)
    && Object.hasOwn(rawSettings, "enabledLogLevels")
      ? [ENABLED_LOG_LEVELS_WARNING]
      : [];
  const { document, diagnostics } = parseSettingsDocument(data);
  const settings =
    document.layout === "old" ? parseCliSettings(data.settings) : combinedSettings(document);
  warnings.push(...diagnostics.map(formatMigrationWarning));
  const webWarnings = resolveCompatibility(settings.compatibility, {
    host: "cli",
    twitchIdentity: "web",
  }).warnings;
  const androidWarnings = resolveCompatibility(settings.compatibility, {
    host: "cli",
    twitchIdentity: "android",
  }).warnings;
  warnings.push(
    ...webWarnings
      .filter((candidate) =>
        androidWarnings.some(
          (warning) =>
            warning.code === candidate.code
            && warning.platform === candidate.platform
            && warning.field === candidate.field
            && warning.requested === candidate.requested
            && warning.resolved === candidate.resolved,
        ),
      )
      .map(formatCompatibilityWarning),
  );
  return {
    transport: transport as Transport,
    ...(data.uiPreferences !== undefined ? { uiPreferences: data.uiPreferences } : {}),
    ...(data.storage !== undefined ? { storage: parseStorageBackend(data.storage) } : {}),
    authDir,
    document,
    settings,
    configPath,
    warnings,
  };
}

function combinedSettings(document: CliSettingsDocument): CliSettings {
  const twitch = composeAccountSettings(document, { id: "twitch", platform: "twitch" });
  const kick = composeAccountSettings(document, { id: "kick", platform: "kick" });
  return { ...twitch, platform: { ...twitch.platform, kick: kick.platform.kick } };
}

// Warnings name the complete deprecated path and its replacement so the user
// can find and fix the exact line. `run` never rewrites the CLI config file, so
// these repeat on every startup until the file is edited (or until a settings
// save through `serve` rewrites the block in its current form). Most messages
// start with the path and say what happened to the value; the rest need it.
function formatMigrationWarning({ path, message }: CliSettingsDiagnostic): string {
  return message.startsWith(path) ? message : `${path}: ${message}`;
}

function formatCompatibilityWarning(warning: CompatibilityWarning): string {
  const reason = warning.code === "unknown_selection" ? "Unknown" : "Host-incompatible";
  let field: string;
  if (warning.platform === "twitch") {
    field =
      warning.field === "profile"
        ? "Twitch profile"
        : warning.field === "heartbeatTransport"
          ? "Twitch heartbeat"
          : "Twitch inventory";
  } else {
    field = warning.field === "profile" ? "Kick profile" : "Kick claim";
  }
  return `${reason} ${field} compatibility selection; using ${warning.resolved}`;
}

export function loadConfig(configPath: string): CliConfig {
  const absolute = resolve(process.cwd(), configPath);
  let text: string;
  try {
    text = readFileSync(absolute, "utf8");
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw new Error(`Could not read config at ${absolute}: ${errorMessage(error)}`);
    }
    try {
      mkdirSync(dirname(absolute), { recursive: true });
      // Owner-only: the file can come to hold a notification webhook URL,
      // which is a credential.
      writeFileSync(absolute, defaultConfigJsonc(), { encoding: "utf8", flag: "wx", mode: 0o600 });
      process.stderr.write(`Created default config at ${absolute}\n`);
    } catch (writeError) {
      // Another process may have initialized the same mounted data directory
      // between our read and write. In that case, keep its file and read it.
      if (!isErrno(writeError, "EEXIST")) {
        throw new Error(
          `Could not create default config at ${absolute}: ${errorMessage(writeError)}`,
        );
      }
    }
    try {
      text = readFileSync(absolute, "utf8");
    } catch (readError) {
      throw new Error(`Could not read config at ${absolute}: ${errorMessage(readError)}`);
    }
  }
  return parseConfig(parseConfigJsonc(text, absolute), absolute);
}

// Parses the config file's JSONC text into a raw value, naming the first syntax
// error by line and column. Shared by loadConfig and the serve settings store
// (settingsStore.ts), so both read the file the same way.
export function parseConfigJsonc(text: string, absolute: string): unknown {
  const errors: ParseError[] = [];
  const raw = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const first = errors[0];
    const before = text.slice(0, first.offset);
    const line = before.split("\n").length;
    const lastNewline = before.lastIndexOf("\n");
    const column = first.offset - lastNewline;
    throw new Error(
      `Config at ${absolute} is not valid JSONC: ${printParseErrorCode(first.error)} at line ${line}, column ${column}`,
    );
  }
  return raw;
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

// Overwrites the config's `settings` block in place, keeping `transport` and
// `authDir` untouched. Used only by `config import`, an explicit command the
// user runs. The other writer is the serve settings store (settingsStore.ts),
// which edits the file atomically and keeps its comments; `run` never writes it. The commented JSONC template is not preserved — the file becomes
// plain JSON after the first import — which is why the CLI logs where it wrote.
export function saveConfigSettings(config: CliConfig, settings: CliSettings): void {
  writeFileSync(
    config.configPath,
    `${JSON.stringify(
      {
        transport: config.transport,
        storage: config.storage,
        uiPreferences: config.uiPreferences,
        authDir: relative(dirname(config.configPath), config.authDir) || ".",
        settings,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

// `config export --out` must never resolve to the active config file: the
// export envelope carries only `settings`, not `transport`/`authDir`, so
// writing it over config.json would silently drop both on the next load.
export function assertExportOutputPath(outputPath: string, config: CliConfig): void {
  if (outputPath === config.configPath) {
    throw new Error(
      `--out must not be the active config file (${config.configPath}); the export envelope does not carry "transport"/"authDir" and would corrupt it`,
    );
  }
}
