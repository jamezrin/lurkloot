import { parseStorageBackend, type StorageBackend } from "./runtimeStorage";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { resolveCompatibility } from "@lurkloot/core";
import type { CompatibilityWarning } from "@lurkloot/shared/compatibility";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { DEFAULT_CLI_SETTINGS, type CliSettingsDiagnostic } from "./settings";
import { parseSettingsDocument, type CliSettingsDocument } from "./settingsDocument";
import { errorMessage } from "@lurkloot/shared/errors";

// "impersonate" is an alias for the default impersonating library (impit);
// "impit" and "cycletls" pick one by name.
export const TRANSPORTS = ["http", "impersonate", "impit", "cycletls"] as const;
export type Transport = (typeof TRANSPORTS)[number];

export interface CliConfig {
  transport: Transport;
  storage?: StorageBackend;
  uiPreferences?: "browser" | "server";
  // Whether run and serve look for a newer version. The default is yes.
  updateCheck?: boolean;
  // Absolute, resolved relative to the config file's directory.
  authDir: string;
  document: CliSettingsDocument;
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
  "updateCheck",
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

  // "run" and "serve" ask GitHub up to three times a day whether a newer version
  // is out, and tell you. They never install it. To send no such request:
  // "updateCheck": false,

  // Credentials are stored separately in this directory, relative to this file.
  "authDir": "auth",

  // These apply to every account.
  "settings": {
    // Schema version of this file's settings, those of the accounts included.
    // Leave it alone unless a release note tells you otherwise; it lets LurkLoot
    // skip replaying old migrations.
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION},

    "offlineRetryLimit": ${json(defaults.offlineRetryLimit)},
    // How often campaign discovery and watch state are refreshed (1-60 minutes).
    "pollIntervalMinutes": ${json(defaults.pollIntervalMinutes)},

    // Claim a reward seconds after its last minute instead of at the next
    // check. On Twitch, also briefly re-check for the next one in the chain
    // after a claim instead of waiting for the regular one-minute watch cycle.
    "postClaimHandoff": ${json(defaults.postClaimHandoff)},
    // Seconds between re-checks (1-30) and the total budget before giving up
    // and falling back to the regular schedule (5-120).
    "postClaimHandoffIntervalSeconds": ${json(defaults.postClaimHandoffIntervalSeconds)},
    "postClaimHandoffMaxSeconds": ${json(defaults.postClaimHandoffMaxSeconds)},
    // Kill switch for the critical-failure detector that flags the extension/CLI
    // as broken and stops farming. Thresholds are fixed constants.
    "criticalFailurePromptEnabled": ${json(defaults.criticalFailurePromptEnabled)},
    "notifyRewardEarned": ${json(defaults.notifyRewardEarned)},
    // Only alert about rewards of games in favouriteCategories.
    "notifyRewardEarnedFavouritesOnly": ${json(defaults.notifyRewardEarnedFavouritesOnly)},
    "notifyNoDropsLeft": ${json(defaults.notifyNoDropsLeft)},
    // A Watchlist balance reaches its channelPointGoals target.
    "notifyChannelPointGoals": ${json(defaults.notifyChannelPointGoals)},
    // An account has to sign in again, or the detector above flags a platform.
    "notifyProblems": ${json(defaults.notifyProblems)},
    // Also post those alerts to other places. One without its address, bot
    // token or chat is off.
    // These addresses and tokens let whoever has them post there, so keep this
    // file private, or set the variable named beside each one instead, which
    // takes precedence.
    "notifications": {
      // A channel webhook's URL, https://discord.com/api/webhooks/...
      "discord": {
        // LURKLOOT_DISCORD_WEBHOOK_URL
        "webhookUrl": ${json(defaults.notifications.discord.webhookUrl)}
      },
      // A topic's URL on ntfy.sh or on your own server, and an access token if
      // the topic needs one. Set both here or both as variables.
      "ntfy": {
        // LURKLOOT_NTFY_TOPIC_URL
        "topicUrl": ${json(defaults.notifications.ntfy.topicUrl)},
        // LURKLOOT_NTFY_ACCESS_TOKEN
        "accessToken": ${json(defaults.notifications.ntfy.accessToken)}
      },
      // Your bot's token from @BotFather, and the chat it writes to: an ID, or
      // the @name of a public channel or group.
      "telegram": {
        // LURKLOOT_TELEGRAM_BOT_TOKEN
        "botToken": ${json(defaults.notifications.telegram.botToken)},
        // LURKLOOT_TELEGRAM_CHAT_ID
        "chatId": ${json(defaults.notifications.telegram.chatId)}
      },
      // An http or https address that gets each alert as JSON.
      "webhook": {
        // LURKLOOT_WEBHOOK_URL
        "url": ${json(defaults.notifications.webhook.url)}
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
    }
  },

  // The settings of each account. An entry is named after the account's id, as
  // "lurkloot auth status" prints it: "twitch" or "kick" for the first one on
  // a platform, then "twitch-2" and so on. A setting left out has its default,
  // and an account without an entry has all of them.
  "accounts": {
    "twitch": {
      // Whether to farm this account.
      "enabled": ${json(twitch.enabled)},

      // Automatically claim completed drops.
      "autoClaim": ${json(defaults.autoClaim)},

      // ending_soonest | lowest_availability
      // Ranks every campaign no pin or favourite game already placed.
      "priorityMode": ${json(defaults.priorityMode)},

      // Prefer a Watchlist or followed channel over a bigger anonymous one
      // when picking who to farm a campaign on.
      "preferKnownChannels": ${json(defaults.preferKnownChannels)},
      // Up to three stream languages, best first, such as ["fr", "es"]. Among
      // the channels a campaign can be farmed on, one in these languages comes
      // after Watchlist and followed channels and before a bigger one.
      "preferredStreamLanguages": ${json(defaults.preferredStreamLanguages)},
      // The app's Completed list: also list a campaign once every reward the
      // Rewards to farm choices cover is claimed. Display only.
      "completedByRewardFilter": ${json(defaults.completedByRewardFilter)},
      // Keep up to 100 finished campaigns in Completed after the platform
      // stops listing them. false deletes the kept ones.
      "keepFinishedCampaigns": ${json(defaults.keepFinishedCampaigns)},
      // Skip rewards that cannot finish before their earliest valid deadline.
      "skipUnfinishableRewards": ${json(defaults.skipUnfinishableRewards)},
      // 0 uses exact feasibility; 1-60 adds a safety buffer.
      "deadlineSafetyMarginMinutes": ${json(defaults.deadlineSafetyMarginMinutes)},

      // First eligible source wins. NoPixelV and Alienware Arena also need
      // enabling under "twitchExtensions" below.
      "watchSourcePriority": ${json(twitch.watchSourcePriority)},
      "watchlistChannels": ${json(twitch.watchlistChannels)},
      // Optional points targets for listed Twitch channels, e.g. { "name": 5000 }.
      "channelPointGoals": ${json(twitch.channelPointGoals)},
      "deprioritizeCompletedGoals": ${json(twitch.deprioritizeCompletedGoals)},
      // While one channel is watched, also watch the next live Watchlist channel
      // for channel points. Watch streaks go first.
      "watchlistSecondChannel": ${json(twitch.watchlistSecondChannel)},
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
      // Which campaigns are farmed: "all" (unless excluded) or "picked" (only
      // the IDs in pickedCampaignIds).
      "campaignMode": ${json(twitch.campaignMode)},
      // This platform's campaign IDs to farm when campaignMode is "picked".
      "pickedCampaignIds": ${json(twitch.pickedCampaignIds)},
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
      // Rewards not to farm, as { "campaignId", "rewardId", "endsAt" }: "Skip"
      // on a reward in the app adds them. About a month after "endsAt", once
      // the campaign is no longer listed, serve removes the entry.
      "skippedRewards": ${json(twitch.skippedRewards ?? [])},
      // A once-a-day reward whose window is open today goes ahead of other
      // campaigns. When true, a campaign about to end goes first instead if
      // waiting out today's window would leave it no time to finish a reward.
      "endingBeforeDailyRewards": ${json(twitch.endingBeforeDailyRewards)},
      // Join each watched channel's chat while farming. It never sends a
      // message. If Twitch rejects the chat login, it logs once and stops.
      "alwaysEnterChat": ${json(twitch.alwaysEnterChat ?? false)},
      // Claim channel-point bonuses while farming this platform.
      "autoClaimChannelPoints": ${json(twitch.autoClaimChannelPoints)},
      // Advanced: claim channel-point bonuses from Twitch's live Hermes
      // notifications on any sign-in. The one-minute check claims bonuses
      // while the points subscription is unavailable.
      "channelPointsPushClaim": ${json(twitch.channelPointsPushClaim)},
      // When the channel being watched raids another one, join the raid. Twitch
      // decides whether that gives bonus points. The watch does not move because
      // of it. Needs Twitch's live Hermes connection.
      "joinRaids": ${json(twitch.joinRaids)},
      // Advanced: only farm a campaign on channels Twitch's AvailableDrops
      // query lists it for. Twitch often omits farmable campaigns there, so
      // enabling this can leave drops unfarmed.
      "strictCampaignAvailability": ${json(twitch.strictCampaignAvailability)},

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
      }
    },
    "kick": {
      "enabled": ${json(kick.enabled)},

      // Like Twitch's settings of the same names.
      "autoClaim": ${json(defaults.autoClaim)},
      "priorityMode": ${json(defaults.priorityMode)},
      "preferKnownChannels": ${json(defaults.preferKnownChannels)},
      "preferredStreamLanguages": ${json(defaults.preferredStreamLanguages)},
      "completedByRewardFilter": ${json(defaults.completedByRewardFilter)},
      "keepFinishedCampaigns": ${json(defaults.keepFinishedCampaigns)},
      "skipUnfinishableRewards": ${json(defaults.skipUnfinishableRewards)},
      "deadlineSafetyMarginMinutes": ${json(defaults.deadlineSafetyMarginMinutes)},

      "watchSourcePriority": ${json(kick.watchSourcePriority)},
      "watchlistChannels": ${json(kick.watchlistChannels)},
      "channelPointGoals": ${json(kick.channelPointGoals)},
      "deprioritizeCompletedGoals": ${json(kick.deprioritizeCompletedGoals)},
      "excludedChannels": ${json(kick.excludedChannels)},
      // "all" farms every category, "include" farms only the categories
      // listed below. Neither mode ranks.
      "categoryMode": ${json(kick.categoryMode)},
      // Like Twitch's rewardFilter. Kick rewards are all "item" kind.
      "rewardFilter": ${json(kick.rewardFilter)},
      // Like Twitch's campaignPins and excludedCampaignIds, for Kick campaigns.
      "campaignPins": ${json(kick.campaignPins)},
      "excludedCampaignIds": ${json(kick.excludedCampaignIds)},
      // Like Twitch's campaignMode and pickedCampaignIds, for Kick campaigns.
      "campaignMode": ${json(kick.campaignMode)},
      "pickedCampaignIds": ${json(kick.pickedCampaignIds)},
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
      // Rewards not to farm, as { "campaignId", "rewardId", "endsAt" }: "Skip"
      // on a reward in the app adds them. About a month after "endsAt", once
      // the campaign is no longer listed, serve removes the entry.
      "skippedRewards": ${json(kick.skippedRewards ?? [])},
      // Join each watched channel's chat (impersonate, impit and cycletls transports).
      "alwaysEnterChat": ${json(kick.alwaysEnterChat ?? false)},
      // Claim Kick's daily gamification challenges automatically.
      "autoClaimChallenges": ${json(kick.autoClaimChallenges)}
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
  if (data.updateCheck !== undefined && typeof data.updateCheck !== "boolean")
    throw new Error("updateCheck must be true or false");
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
  warnings.push(...diagnostics.map(formatSettingsDiagnostic));
  const webWarnings = resolveCompatibility(document.shared.compatibility, {
    host: "cli",
    twitchIdentity: "web",
  }).warnings;
  const androidWarnings = resolveCompatibility(document.shared.compatibility, {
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
    ...(data.updateCheck !== undefined ? { updateCheck: data.updateCheck } : {}),
    ...(data.storage !== undefined ? { storage: parseStorageBackend(data.storage) } : {}),
    authDir,
    document,
    configPath,
    warnings,
  };
}

// Warnings name the complete deprecated path and its replacement so the user
// can find and fix the exact line. `run` never rewrites the CLI config file, so
// these repeat on every startup until the file is edited (or until a settings
// save through `serve` rewrites the block in its current form). Most messages
// start with the path and say what happened to the value; the rest need it.
export function formatSettingsDiagnostic({ path, message }: CliSettingsDiagnostic): string {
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

// `config export --out` must never resolve to the active config file: the
// export file carries only `settings`, not `transport`/`authDir`, so
// writing it over config.json would silently drop both on the next load. Links
// to it count too.
export function assertExportOutputPath(outputPath: string, config: CliConfig): void {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const [output, active] = [outputPath, config.configPath].map((path) =>
    statSync(path, { bigint: true, throwIfNoEntry: false }),
  );
  // A hard link is the same file under a path of its own.
  const sameFile = output && active && output.dev === active.dev && output.ino === active.ino;
  if (sameFile || real(outputPath) === real(config.configPath)) {
    throw new Error(
      `--out must not be the active config file (${config.configPath}); the export envelope does not carry "transport"/"authDir" and would corrupt it`,
    );
  }
}
