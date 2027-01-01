import {
  DEFAULT_SETTINGS,
  PRIORITY_MODES,
  booleanOr,
  clampInteger,
  clampNumber,
  mergeEngineSettings,
  CATEGORY_MODES,
  normalizeCategoryMode,
  normalizeCategorySelections,
  normalizeChannelPointGoals,
  normalizeChannelList,
  normalizeWatchStreakSettings,
  normalizeIdList,
  normalizeSubscriptionMarks,
  POLL_INTERVAL_MAX_MINUTES,
  POLL_INTERVAL_MIN_MINUTES,
  IDLE_WATCHLIST_LIMIT,
} from "@lurkloot/shared/settings";
import { CAMPAIGN_MODES, normalizeCampaignMode } from "@lurkloot/shared/campaignPicks";
import { normalizeSkippedRewards } from "@lurkloot/shared/skippedRewards";
import { WATCH_STREAK_DEFAULTS } from "@lurkloot/shared/watchStreaks";
import {
  normalizeRewardFilter,
  REWARD_KINDS,
  SUBSCRIPTION_REWARD_MODES,
} from "@lurkloot/shared/rewardFilter";
import { migrateSettings, type SettingsMigrationDiagnostic } from "@lurkloot/shared/settingsSchema";
import {
  UNLINKED_CAMPAIGN_MODES,
  normalizeUnlinkedCampaignMode,
} from "@lurkloot/shared/unlinkedCampaigns";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  normalizeNotificationSettings,
  parseNotificationSettings,
  type NotificationSettings,
} from "@lurkloot/shared/notificationChannels";
import { normalizePlatformWatchSourcePriority } from "@lurkloot/shared/watchSources";
import {
  DEFAULT_WATCH_PAUSE_SCHEDULE,
  isValidTimeZone,
  normalizeWatchPauseSchedule,
  parseWatchPauseTime,
  type WatchPauseSchedule,
} from "@lurkloot/shared/watchPauseSchedule";
import {
  PREFERRED_STREAM_LANGUAGE_LIMIT,
  STREAM_LANGUAGES,
  isStreamLanguage,
  normalizePreferredStreamLanguages,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import {
  PLATFORMS,
  type CompatibilitySettings,
  type EngineSettings,
  type KickPlatformSettings,
  type Platform,
  type PlatformSettingsByPlatform,
  type PriorityMode,
  type TwitchPlatformSettings,
} from "@lurkloot/shared/models";

// The CLI's own settings surface — intentionally decoupled from the extension's
// ExtensionSettings. It only exposes settings that actually do something in the
// headless, tabless watch path (direct HTTP heartbeats / Kick WebSocket; no
// browser, no tabs). Anything that only matters with a real browser running is
// rejected (see EXTENSION_ONLY_KEYS). Every key it accepts must have an effect,
// or be a known gap that warns at runtime and links its issue: the guard test
// (tests/inertSettings.test.ts) fails for an accepted key with neither.
// Per-platform settings reuse the extension's split platform types; the
// top-level schema is deliberately not shared.
export interface CliSettings {
  autoClaim: boolean;
  priorityMode: PriorityMode;
  /** @deprecated Compatibility input for profiles without watchSourcePriority. */
  idleWatchlistFallbackOnly: boolean;
  // See EngineSettings.preferKnownChannels. Applies to campaign channel
  // selection the same way headless as in the extension.
  preferKnownChannels: boolean;
  // See EngineSettings.preferredStreamLanguages.
  preferredStreamLanguages: StreamLanguage[];
  // See EngineSettings.completedByRewardFilter. Display only: the app UI's
  // Completed list reads it; nothing headless does.
  completedByRewardFilter: boolean;
  // See EngineSettings.keepFinishedCampaigns. The state commits read it.
  keepFinishedCampaigns: boolean;
  offlineRetryLimit: number;
  pollIntervalMinutes: number;
  // Claims a reward seconds after its last minute on both platforms. The refresh
  // after a claim is Twitch-only in practice: the Kick adapter does not declare
  // that capability. See EngineSettings.postClaimHandoff.
  postClaimHandoff: boolean;
  postClaimHandoffIntervalSeconds: number;
  postClaimHandoffMaxSeconds: number;
  skipUnfinishableRewards: boolean;
  deadlineSafetyMarginMinutes: number;
  // Kill switch for the critical-failure detector, which runs in the shared
  // scheduler/controller regardless of host. See EngineSettings.criticalFailurePromptEnabled.
  criticalFailurePromptEnabled: boolean;
  // Gate the controller's reward, no-drops and problem notifications, which the CLI renders
  // as log lines (see runtime/run.ts createNotification).
  notifyRewardEarned: boolean;
  // Only for favourite games. See EngineSettings.notifyRewardEarnedFavouritesOnly.
  notifyRewardEarnedFavouritesOnly: boolean;
  notifyNoDropsLeft: boolean;
  notifyChannelPointGoals: boolean;
  notifyProblems: boolean;
  // The daily watch pause window (#1162), run by the shared engine.
  watchPauseSchedule: WatchPauseSchedule;
  // The notification channels the alerts above are also posted to (#1214),
  // such as `discord.webhookUrl` ("" for none). Credentials for the channels:
  // never exported or imported, and their secret fields are masked wherever
  // the CLI prints settings. A field's environment variable, such as
  // LURKLOOT_DISCORD_WEBHOOK_URL, overrides it (notificationEnv.ts).
  notifications: NotificationSettings;
  platform: PlatformSettingsByPlatform;
  compatibility: CompatibilitySettings;
  twitchExtensions: EngineSettings["twitchExtensions"];
}

// Defaults are derived from the shared DEFAULT_SETTINGS so there is a single
// source of truth for values shared with the extension.
export const DEFAULT_CLI_SETTINGS: CliSettings = {
  autoClaim: DEFAULT_SETTINGS.autoClaim,
  priorityMode: DEFAULT_SETTINGS.priorityMode,
  idleWatchlistFallbackOnly: DEFAULT_SETTINGS.idleWatchlistFallbackOnly,
  preferKnownChannels: DEFAULT_SETTINGS.preferKnownChannels,
  preferredStreamLanguages: [...DEFAULT_SETTINGS.preferredStreamLanguages],
  completedByRewardFilter: DEFAULT_SETTINGS.completedByRewardFilter,
  keepFinishedCampaigns: DEFAULT_SETTINGS.keepFinishedCampaigns,
  offlineRetryLimit: DEFAULT_SETTINGS.offlineRetryLimit,
  pollIntervalMinutes: DEFAULT_SETTINGS.pollIntervalMinutes,
  postClaimHandoff: DEFAULT_SETTINGS.postClaimHandoff,
  postClaimHandoffIntervalSeconds: DEFAULT_SETTINGS.postClaimHandoffIntervalSeconds,
  postClaimHandoffMaxSeconds: DEFAULT_SETTINGS.postClaimHandoffMaxSeconds,
  skipUnfinishableRewards: DEFAULT_SETTINGS.skipUnfinishableRewards,
  deadlineSafetyMarginMinutes: DEFAULT_SETTINGS.deadlineSafetyMarginMinutes,
  criticalFailurePromptEnabled: DEFAULT_SETTINGS.criticalFailurePromptEnabled,
  notifyRewardEarned: DEFAULT_SETTINGS.notifyRewardEarned,
  notifyRewardEarnedFavouritesOnly: DEFAULT_SETTINGS.notifyRewardEarnedFavouritesOnly,
  notifyNoDropsLeft: DEFAULT_SETTINGS.notifyNoDropsLeft,
  notifyChannelPointGoals: DEFAULT_SETTINGS.notifyChannelPointGoals,
  notifyProblems: DEFAULT_SETTINGS.notifyProblems,
  watchPauseSchedule: { ...DEFAULT_WATCH_PAUSE_SCHEDULE },
  notifications: structuredClone(DEFAULT_NOTIFICATION_SETTINGS),
  // Both platforms on by default. The extension ships them off so a fresh
  // install sits idle until the user opts in; the CLI has no such moment — it is
  // started deliberately, and running it with everything disabled would do
  // nothing at all.
  platform: {
    twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true },
    kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: true },
  },
  twitchExtensions: structuredClone(DEFAULT_SETTINGS.twitchExtensions),
  compatibility: {
    twitch: { ...DEFAULT_SETTINGS.compatibility.twitch },
    kick: { ...DEFAULT_SETTINGS.compatibility.kick },
  },
};

const CLI_SETTING_KEYS = new Set<string>([
  "autoClaim",
  "priorityMode",
  "idleWatchlistFallbackOnly",
  "preferKnownChannels",
  "preferredStreamLanguages",
  "completedByRewardFilter",
  "keepFinishedCampaigns",
  "offlineRetryLimit",
  "pollIntervalMinutes",
  "postClaimHandoff",
  "postClaimHandoffIntervalSeconds",
  "postClaimHandoffMaxSeconds",
  "skipUnfinishableRewards",
  "deadlineSafetyMarginMinutes",
  "criticalFailurePromptEnabled",
  // Accepted only so config parsing can surface the deprecation warning.
  // Runtime log filtering belongs to the global --log option and process logger.
  "enabledLogLevels",
  "notifyRewardEarned",
  "notifyRewardEarnedFavouritesOnly",
  "notifyNoDropsLeft",
  "notifyChannelPointGoals",
  "notifyProblems",
  "watchPauseSchedule",
  "notifications",
  "platform",
  "compatibility",
  "twitchExtensions",
]);

const CLI_PLATFORM_KEYS: Record<Platform, Set<string>> = {
  twitch: new Set([
    "enabled",
    "watchSourcePriority",
    "watchlistChannels",
    "channelPointGoals",
    "deprioritizeCompletedGoals",
    "excludedChannels",
    "categoryMode",
    "rewardFilter",
    "campaignPins",
    "excludedCampaignIds",
    "campaignMode",
    "pickedCampaignIds",
    "unlinkedCampaigns",
    "categories",
    "favouriteCategories",
    "blockedCategories",
    "subscribedRewardMarks",
    "skippedRewards",
    "autoClaimChannelPoints",
    "strictCampaignAvailability",
    "endingBeforeDailyRewards",
    "channelPointsPushClaim",
    "joinRaids",
    "watchStreakDefault",
    "watchStreakChannels",
    "watchStreakIgnoredChannels",
    "watchlistSecondChannel",
    "alwaysEnterChat",
  ]),
  kick: new Set([
    "enabled",
    "watchSourcePriority",
    "watchlistChannels",
    "channelPointGoals",
    "deprioritizeCompletedGoals",
    "excludedChannels",
    "categoryMode",
    "rewardFilter",
    "campaignPins",
    "excludedCampaignIds",
    "campaignMode",
    "pickedCampaignIds",
    "unlinkedCampaigns",
    "categories",
    "favouriteCategories",
    "blockedCategories",
    "subscribedRewardMarks",
    "skippedRewards",
    "autoClaimChallenges",
    "alwaysEnterChat",
  ]),
};
const CLI_COMPATIBILITY_KEYS: Record<Platform, Set<string>> = {
  twitch: new Set(["profile", "heartbeatTransport", "inventoryQueryVersion"]),
  kick: new Set(["profile", "claimLinkHandling"]),
};

// Every settings path the CLI accepts, dotted (`platform.kick.alwaysEnterChat`).
// The `platform`, `compatibility`, `twitchExtensions` and `notifications`
// containers are expanded into their keys.
export function cliAcceptedSettingPaths(): string[] {
  const paths = [...CLI_SETTING_KEYS].filter(
    (key) =>
      key !== "platform"
      && key !== "compatibility"
      && key !== "twitchExtensions"
      && key !== "notifications",
  );
  for (const platform of PLATFORMS) {
    for (const key of CLI_PLATFORM_KEYS[platform]) paths.push(`platform.${platform}.${key}`);
    for (const key of CLI_COMPATIBILITY_KEYS[platform]) {
      paths.push(`compatibility.${platform}.${key}`);
    }
  }
  for (const [provider, settings] of Object.entries(DEFAULT_CLI_SETTINGS.twitchExtensions)) {
    for (const key of Object.keys(settings)) paths.push(`twitchExtensions.${provider}.${key}`);
  }
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    for (const field of NOTIFICATION_CHANNELS[id].fields) {
      paths.push(`notifications.${id}.${field.key}`);
    }
  }
  return paths;
}

// Settings that exist in the extension but are inert in the CLI's tabless path.
// Called out by name so a config copy-pasted from the extension gets an
// actionable error instead of a silently-ignored knob. `running` is deliberately
// absent: it was removed from the settings contract, so the schema migration
// strips it (with a diagnostic) before this scan ever sees it. So is
// `tablessMode`, which the CLI accepts and ignores (see withoutTablessMode).
const EXTENSION_ONLY_KEYS = new Set<string>([
  "muteFarmingTabs",
  "keepFarmingVideosUnmuted",
  "pauseOnManualWatch",
  "adFocusMode",
  "autoCloseFinishedDrops",
  "autoStartDropFarming",
  "languageOverride",
  "rateNudgeStatus",
  "githubStarNudgeStatus",
  "kofiNudgeDismissed",
  "diagnosticLogging",
]);

// One value the CLI settings rules reject, by dotted settings path.
export interface CliSettingsOffender {
  path: string;
  message: string;
}

// Thrown when the settings block breaks the CLI rules. The message lists every
// offender; `paths` names them, so a caller can point at each one.
export class CliSettingsValidationError extends Error {
  readonly paths: string[];

  constructor(readonly offenders: readonly CliSettingsOffender[]) {
    super(
      `Invalid CLI settings:\n  - ${offenders.map((offender) => offender.message).join("\n  - ")}`,
    );
    this.name = "CliSettingsValidationError";
    this.paths = [...new Set(offenders.map((offender) => offender.path))];
  }
}

// A migration may rename a legacy key onto one the CLI rejects — `verboseLogging`
// becomes `diagnosticLogging`, which is extension-only. Name the key the user
// actually wrote, or the error points at a line their file does not contain. The
// match is by `replacement`; a nested rename's replacement is a dotted path that
// never equals a bare top-level key, so this only fires for top-level offenders.
// A user who writes BOTH the legacy and the current form of such a key sees the
// "renamed from" framing even though they also wrote the current name directly;
// that collision is pathological (an extension-only key in two forms in a CLI
// config) and still names a real offending line, so it is left as-is.
function describeOffender(key: string, diagnostics: CliSettingsDiagnostic[]): string {
  const renamedFrom = diagnostics.find(
    (diagnostic) => diagnostic.code !== "limit_exceeded" && diagnostic.replacement === key,
  )?.path;
  const subject = renamedFrom ? `"${renamedFrom}" (renamed to "${key}")` : `"${key}"`;
  return EXTENSION_ONLY_KEYS.has(key)
    ? `${subject} is an extension-only setting with no effect in the CLI; remove it`
    : `unknown CLI setting ${subject}`;
}

// A value the CLI accepted but had to cut down to fit an engine limit. Unlike a
// migration diagnostic, its message names what was dropped, so the user can
// fix the config file that still lists it.
interface CliSettingsLimitDiagnostic {
  code: "limit_exceeded";
  path: string;
  message: string;
}

export type CliSettingsDiagnostic = SettingsMigrationDiagnostic | CliSettingsLimitDiagnostic;

export interface CliSettingsParseResult {
  settings: CliSettings;
  diagnostics: CliSettingsDiagnostic[];
}

// Parses and validates the `settings` block of a CLI config. Runs the shared
// migration registry first, so deprecated aliases are renamed away before
// validation and only genuinely unknown keys become errors; the caller's object
// is never mutated and the config file is never rewritten. Unknown or
// extension-only keys (top-level or per-platform) are a hard error listing every
// offender at once; recognized values are normalized through the shared
// primitives (range clamps, channel/category/id dedupe, log-level canonicalize).
export function parseCliSettingsWithDiagnostics(raw: unknown): CliSettingsParseResult {
  if (raw === undefined)
    return { settings: structuredClone(DEFAULT_CLI_SETTINGS), diagnostics: [] };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('Config "settings" must be a JSON object');
  }
  const migration = migrateSettings(raw);
  const diagnostics: CliSettingsDiagnostic[] = [...migration.diagnostics];
  const settings = withoutTablessMode(migration.settings, diagnostics);
  return { settings: parseMigratedCliSettings(settings, diagnostics), diagnostics };
}

// The CLI has no browser tabs, so the engine derives tabless watching from the
// missing capability (#598) and `tablessMode` has nothing left to decide. A
// config that still sets it, to either value, keeps loading: the key is dropped
// with a warning instead of failing the whole config.
function withoutTablessMode(
  value: Record<string, unknown>,
  diagnostics: CliSettingsDiagnostic[],
): Record<string, unknown> {
  if (!Object.hasOwn(value, "tablessMode")) return value;
  const { tablessMode: _ignored, ...rest } = value;
  diagnostics.push({
    code: "deprecated_property",
    path: "tablessMode",
    message: "tablessMode is ignored: the CLI has no browser tabs, so it always watches tabless",
  });
  return rest;
}

export function parseCliSettings(raw: unknown): CliSettings {
  return parseCliSettingsWithDiagnostics(raw).settings;
}

// The settings as `validate-config` prints them: every secret field of a
// notification channel that is set is masked.
export function redactCliSettingsForDisplay<S extends Pick<CliSettings, "notifications">>(
  settings: S,
): S {
  const notifications = structuredClone(settings.notifications);
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const config = notifications[id] as unknown as Record<string, unknown>;
    for (const field of NOTIFICATION_CHANNELS[id].fields) {
      if (field.kind === "secret" && config[field.key]) config[field.key] = "[redacted]";
    }
  }
  return { ...settings, notifications };
}

// A code Lurkloot does not know would be dropped and prefer nothing.
function streamLanguageOffenders(raw: unknown): CliSettingsOffender[] {
  const path = "preferredStreamLanguages";
  if (!Array.isArray(raw) || !raw.every(isStreamLanguage)) {
    return [{ path, message: `"${path}" must be an array of: ${STREAM_LANGUAGES.join(", ")}` }];
  }
  if (raw.length > PREFERRED_STREAM_LANGUAGE_LIMIT) {
    return [
      { path, message: `"${path}" takes at most ${PREFERRED_STREAM_LANGUAGE_LIMIT} languages` },
    ];
  }
  return [];
}

// A kind the platform does not support is accepted on purpose: the v8 migration
// can produce one, and normalizeRewardFilter drops it. Only values that name
// nothing at all are errors.
function rewardFilterOffenders(platform: string, raw: unknown): CliSettingsOffender[] {
  const path = `platform.${platform}.rewardFilter`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return [{ path, message: `"${path}" must be a JSON object` }];
  }
  const offenders: CliSettingsOffender[] = [];
  const filter = raw as Record<string, unknown>;
  const kindLists = ["kinds", "pinnedKinds", "favouriteKinds", "kindOrder"];
  for (const key of Object.keys(filter)) {
    if (!kindLists.includes(key) && key !== "subscriptions")
      offenders.push({ path: `${path}.${key}`, message: `unknown setting "${key}" under ${path}` });
  }
  for (const key of kindLists) {
    if (!Object.hasOwn(filter, key)) continue;
    const kinds = filter[key];
    if (!Array.isArray(kinds) || !kinds.every((kind) => REWARD_KINDS.includes(kind as never))) {
      offenders.push({
        path: `${path}.${key}`,
        message: `"${path}.${key}" must be an array of: ${REWARD_KINDS.join(", ")}`,
      });
    }
  }
  if (
    Object.hasOwn(filter, "subscriptions")
    && !SUBSCRIPTION_REWARD_MODES.includes(filter.subscriptions as never)
  ) {
    offenders.push({
      path: `${path}.subscriptions`,
      message: `"${path}.subscriptions" must be one of: ${SUBSCRIPTION_REWARD_MODES.join(", ")}`,
    });
  }
  return offenders;
}

// Strict, unlike the engine's normalization, which switches a schedule it
// cannot read off: a CLI that silently ignored a typo would farm through the
// hours the user meant to pause.
function watchPauseScheduleOffenders(raw: unknown): CliSettingsOffender[] {
  const path = "watchPauseSchedule";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return [{ path, message: `"${path}" must be a JSON object` }];
  }
  const offenders: CliSettingsOffender[] = [];
  const block = raw as Record<string, unknown>;
  for (const key of Object.keys(block)) {
    if (!Object.hasOwn(DEFAULT_WATCH_PAUSE_SCHEDULE, key))
      offenders.push({ path: `${path}.${key}`, message: `unknown setting "${path}.${key}"` });
  }
  if (Object.hasOwn(block, "enabled") && typeof block.enabled !== "boolean")
    offenders.push({ path: `${path}.enabled`, message: `"${path}.enabled" must be a boolean` });
  const times: Partial<Record<"start" | "end", number>> = {};
  for (const key of ["start", "end"] as const) {
    if (!Object.hasOwn(block, key)) {
      times[key] = parseWatchPauseTime(DEFAULT_WATCH_PAUSE_SCHEDULE[key]);
      continue;
    }
    times[key] = parseWatchPauseTime(block[key]);
    if (times[key] === undefined)
      offenders.push({
        path: `${path}.${key}`,
        message: `"${path}.${key}" must be a 24-hour time such as "01:30"`,
      });
  }
  if (times.start !== undefined && times.start === times.end)
    offenders.push({
      path: `${path}.end`,
      message: `"${path}.start" and "${path}.end" must differ`,
    });
  if (Object.hasOwn(block, "timeZone") && !isValidTimeZone(block.timeZone))
    offenders.push({
      path: `${path}.timeZone`,
      message: `"${path}.timeZone" must be an IANA time zone such as "Europe/Madrid" or "UTC"`,
    });
  return offenders;
}

function twitchExtensionOffenders(raw: unknown): CliSettingsOffender[] {
  const defaults = DEFAULT_CLI_SETTINGS.twitchExtensions;
  const offenders: CliSettingsOffender[] = [];
  const check = (value: unknown, fields: object, path: string, providerBlock = false) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      offenders.push({ path, message: `"${path}" must be a JSON object` });
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      const child = `${path}.${key}`;
      if (!Object.hasOwn(fields, key)) {
        offenders.push({ path: child, message: `unknown setting "${child}"` });
      } else if (providerBlock) {
        check(entry, defaults[key as keyof typeof defaults], child);
      } else if (typeof entry !== "boolean") {
        offenders.push({ path: child, message: `"${child}" must be a boolean` });
      }
    }
  };
  check(raw, defaults, "twitchExtensions", true);
  return offenders;
}

// Validates and normalizes an already-migrated settings payload. See
// parseCliSettingsWithDiagnostics for the full contract; `diagnostics` is passed
// through so a renamed-away key can be named by its original path in errors, and
// so values cut down to an engine limit can be reported.
function parseMigratedCliSettings(
  value: Record<string, unknown>,
  diagnostics: CliSettingsDiagnostic[],
): CliSettings {
  const offenders: CliSettingsOffender[] = [];

  for (const key of Object.keys(value)) {
    if (!CLI_SETTING_KEYS.has(key))
      offenders.push({ path: key, message: describeOffender(key, diagnostics) });
  }

  const platformRaw = value.platform;
  if (platformRaw !== undefined) {
    if (platformRaw === null || typeof platformRaw !== "object" || Array.isArray(platformRaw)) {
      offenders.push({ path: "platform", message: '"platform" must be a JSON object' });
    } else {
      for (const [name, entry] of Object.entries(platformRaw as Record<string, unknown>)) {
        if (!PLATFORMS.includes(name as Platform)) {
          offenders.push({
            path: `platform.${name}`,
            message: `unknown platform "${name}" (expected one of: ${PLATFORMS.join(", ")})`,
          });
          continue;
        }
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const block = entry as Record<string, unknown>;
          for (const key of Object.keys(block)) {
            if (!CLI_PLATFORM_KEYS[name as Platform].has(key))
              offenders.push({
                path: `platform.${name}.${key}`,
                message: `unknown setting "${key}" under platform.${name}`,
              });
          }
          // Checked by value, not just name: normalizeCategoryMode would
          // quietly fall back to "all" for a typo such as "exclude_all",
          // silently farming the whole directory instead of the chosen subset.
          if (
            Object.hasOwn(block, "categoryMode")
            && !CATEGORY_MODES.includes(block.categoryMode as never)
          ) {
            offenders.push({
              path: `platform.${name}.categoryMode`,
              message: `"platform.${name}.categoryMode" must be one of: ${CATEGORY_MODES.join(", ")}`,
            });
          }
          // Likewise: a typo would fall back to "all" and farm campaigns the
          // user never picked.
          if (
            Object.hasOwn(block, "campaignMode")
            && !CAMPAIGN_MODES.includes(block.campaignMode as never)
          ) {
            offenders.push({
              path: `platform.${name}.campaignMode`,
              message: `"platform.${name}.campaignMode" must be one of: ${CAMPAIGN_MODES.join(", ")}`,
            });
          }
          if (
            Object.hasOwn(block, "watchStreakDefault")
            && !WATCH_STREAK_DEFAULTS.includes(block.watchStreakDefault as never)
          ) {
            offenders.push({
              path: `platform.${name}.watchStreakDefault`,
              message: `"platform.${name}.watchStreakDefault" must be one of: ${WATCH_STREAK_DEFAULTS.join(", ")}`,
            });
          }
          if (Object.hasOwn(block, "rewardFilter")) {
            offenders.push(...rewardFilterOffenders(name, block.rewardFilter));
          }
          // Checked for the same reason: an unknown mode would quietly fall
          // back to "include" and farm campaigns the user meant to skip.
          if (
            Object.hasOwn(block, "unlinkedCampaigns")
            && !UNLINKED_CAMPAIGN_MODES.includes(block.unlinkedCampaigns as never)
          ) {
            const path = `platform.${name}.unlinkedCampaigns`;
            const movedFrom = diagnostics.find(
              (diagnostic) =>
                diagnostic.code !== "limit_exceeded"
                && (diagnostic.replacement === path || diagnostic.replacements?.includes(path)),
            )?.path;
            const subject = movedFrom ? `"${movedFrom}" (now "${path}")` : `"${path}"`;
            offenders.push({
              path,
              message: `${subject} must be one of: ${UNLINKED_CAMPAIGN_MODES.join(", ")}`,
            });
          }
        }
      }
    }
  }

  const compatibilityRaw = value.compatibility;
  if (compatibilityRaw !== undefined) {
    if (
      compatibilityRaw === null
      || typeof compatibilityRaw !== "object"
      || Array.isArray(compatibilityRaw)
    ) {
      offenders.push({ path: "compatibility", message: '"compatibility" must be a JSON object' });
    } else {
      for (const [name, entry] of Object.entries(compatibilityRaw as Record<string, unknown>)) {
        if (!PLATFORMS.includes(name as Platform)) {
          offenders.push({
            path: `compatibility.${name}`,
            message: `unknown compatibility platform "${name}" (expected one of: ${PLATFORMS.join(", ")})`,
          });
          continue;
        }
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          offenders.push({
            path: `compatibility.${name}`,
            message: `"compatibility.${name}" must be a JSON object`,
          });
          continue;
        }
        for (const key of Object.keys(entry as Record<string, unknown>)) {
          if (!CLI_COMPATIBILITY_KEYS[name as Platform].has(key)) {
            offenders.push({
              path: `compatibility.${name}.${key}`,
              message: `unknown setting "${key}" under compatibility.${name}`,
            });
          }
        }
      }
    }
  }

  if (value.twitchExtensions !== undefined)
    offenders.push(...twitchExtensionOffenders(value.twitchExtensions));
  if (value.watchPauseSchedule !== undefined)
    offenders.push(...watchPauseScheduleOffenders(value.watchPauseSchedule));
  if (value.preferredStreamLanguages !== undefined)
    offenders.push(...streamLanguageOffenders(value.preferredStreamLanguages));
  // Strict for the same reason: a typo would silently send nothing. The
  // channel's messages never quote the value, which is a credential.
  const notifications = parseNotificationSettings(value.notifications);
  if (!notifications.ok) {
    for (const issue of notifications.issues) {
      const path = issue.path ? `notifications.${issue.path}` : "notifications";
      offenders.push({ path, message: `"${path}" ${issue.message}` });
    }
  }

  if (offenders.length > 0) throw new CliSettingsValidationError(offenders);

  const v = value as Partial<EngineSettings>;
  return {
    autoClaim: booleanOr(v.autoClaim, DEFAULT_CLI_SETTINGS.autoClaim),
    priorityMode: PRIORITY_MODES.includes(v.priorityMode as PriorityMode)
      ? (v.priorityMode as PriorityMode)
      : DEFAULT_CLI_SETTINGS.priorityMode,
    idleWatchlistFallbackOnly: booleanOr(
      v.idleWatchlistFallbackOnly,
      DEFAULT_CLI_SETTINGS.idleWatchlistFallbackOnly,
    ),
    preferKnownChannels: booleanOr(v.preferKnownChannels, DEFAULT_CLI_SETTINGS.preferKnownChannels),
    preferredStreamLanguages: normalizePreferredStreamLanguages(v.preferredStreamLanguages),
    completedByRewardFilter: booleanOr(
      v.completedByRewardFilter,
      DEFAULT_CLI_SETTINGS.completedByRewardFilter,
    ),
    keepFinishedCampaigns: booleanOr(
      v.keepFinishedCampaigns,
      DEFAULT_CLI_SETTINGS.keepFinishedCampaigns,
    ),
    offlineRetryLimit: clampInteger(
      v.offlineRetryLimit,
      1,
      10,
      DEFAULT_CLI_SETTINGS.offlineRetryLimit,
    ),
    pollIntervalMinutes: clampNumber(
      v.pollIntervalMinutes,
      POLL_INTERVAL_MIN_MINUTES,
      POLL_INTERVAL_MAX_MINUTES,
      DEFAULT_CLI_SETTINGS.pollIntervalMinutes,
    ),
    postClaimHandoff: booleanOr(v.postClaimHandoff, DEFAULT_CLI_SETTINGS.postClaimHandoff),
    postClaimHandoffIntervalSeconds: clampInteger(
      v.postClaimHandoffIntervalSeconds,
      1,
      30,
      DEFAULT_CLI_SETTINGS.postClaimHandoffIntervalSeconds,
    ),
    postClaimHandoffMaxSeconds: clampInteger(
      v.postClaimHandoffMaxSeconds,
      5,
      120,
      DEFAULT_CLI_SETTINGS.postClaimHandoffMaxSeconds,
    ),
    skipUnfinishableRewards: booleanOr(
      v.skipUnfinishableRewards,
      DEFAULT_CLI_SETTINGS.skipUnfinishableRewards,
    ),
    deadlineSafetyMarginMinutes: clampInteger(
      v.deadlineSafetyMarginMinutes,
      0,
      60,
      DEFAULT_CLI_SETTINGS.deadlineSafetyMarginMinutes,
    ),
    criticalFailurePromptEnabled: booleanOr(
      v.criticalFailurePromptEnabled,
      DEFAULT_CLI_SETTINGS.criticalFailurePromptEnabled,
    ),
    notifyRewardEarned: booleanOr(v.notifyRewardEarned, DEFAULT_CLI_SETTINGS.notifyRewardEarned),
    notifyRewardEarnedFavouritesOnly: booleanOr(
      v.notifyRewardEarnedFavouritesOnly,
      DEFAULT_CLI_SETTINGS.notifyRewardEarnedFavouritesOnly,
    ),
    notifyNoDropsLeft: booleanOr(v.notifyNoDropsLeft, DEFAULT_CLI_SETTINGS.notifyNoDropsLeft),
    notifyChannelPointGoals: booleanOr(
      v.notifyChannelPointGoals,
      DEFAULT_CLI_SETTINGS.notifyChannelPointGoals,
    ),
    notifyProblems: booleanOr(v.notifyProblems, DEFAULT_CLI_SETTINGS.notifyProblems),
    watchPauseSchedule: normalizeWatchPauseSchedule(v.watchPauseSchedule),
    notifications: normalizeNotificationSettings(v.notifications),
    platform: normalizePlatform(v.platform, v.idleWatchlistFallbackOnly, diagnostics),
    compatibility: normalizeCompatibility(v.compatibility),
    twitchExtensions: {
      nopixel: { ...DEFAULT_CLI_SETTINGS.twitchExtensions.nopixel, ...v.twitchExtensions?.nopixel },
      fortnite: {
        ...DEFAULT_CLI_SETTINGS.twitchExtensions.fortnite,
        ...v.twitchExtensions?.fortnite,
      },
      alienware: {
        ...DEFAULT_CLI_SETTINGS.twitchExtensions.alienware,
        ...v.twitchExtensions?.alienware,
      },
    },
  };
}

function normalizeCompatibility(
  raw: EngineSettings["compatibility"] | undefined,
): CompatibilitySettings {
  const selectionOrAuto = (value: unknown): string =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : "auto";
  return {
    twitch: {
      profile: selectionOrAuto(raw?.twitch?.profile),
      heartbeatTransport: selectionOrAuto(raw?.twitch?.heartbeatTransport),
      inventoryQueryVersion: selectionOrAuto(raw?.twitch?.inventoryQueryVersion),
    },
    kick: {
      profile: selectionOrAuto(raw?.kick?.profile),
      claimLinkHandling: selectionOrAuto(raw?.kick?.claimLinkHandling),
    },
  };
}

function normalizePlatform(
  raw: EngineSettings["platform"] | undefined,
  legacyFallbackOnly: boolean | undefined,
  diagnostics: CliSettingsDiagnostic[],
): PlatformSettingsByPlatform {
  const common = (platform: Platform) => {
    const ps = (raw?.[platform] ?? {}) as Partial<TwitchPlatformSettings & KickPlatformSettings>;
    const defaults = DEFAULT_CLI_SETTINGS.platform[platform];
    const watchlistChannels = limitIdleWatchlist(platform, ps.watchlistChannels, diagnostics);
    return {
      ps,
      base: {
        enabled: booleanOr(ps.enabled, defaults.enabled),
        watchSourcePriority: normalizePlatformWatchSourcePriority(platform, ps, legacyFallbackOnly),
        watchlistChannels,
        channelPointGoals: normalizeChannelPointGoals(ps.channelPointGoals, watchlistChannels),
        deprioritizeCompletedGoals: booleanOr(ps.deprioritizeCompletedGoals, true),
        excludedChannels: normalizeChannelList(ps.excludedChannels),
        categoryMode: normalizeCategoryMode(ps.categoryMode),
        rewardFilter: normalizeRewardFilter(ps.rewardFilter, platform),
        // Ordered campaign ids that rank above everything the strategy places.
        // Hand-edited headless, so order is the data.
        campaignPins: normalizeIdList(ps.campaignPins),
        excludedCampaignIds: normalizeIdList(ps.excludedCampaignIds),
        campaignMode: normalizeCampaignMode(ps.campaignMode),
        pickedCampaignIds: normalizeIdList(ps.pickedCampaignIds),
        unlinkedCampaigns: normalizeUnlinkedCampaignMode(ps.unlinkedCampaigns),
        categories: normalizeCategorySelections(ps.categories),
        favouriteCategories: normalizeCategorySelections(ps.favouriteCategories),
        blockedCategories: normalizeCategorySelections(ps.blockedCategories),
        subscribedRewardMarks: normalizeSubscriptionMarks(ps.subscribedRewardMarks),
        skippedRewards: normalizeSkippedRewards(ps.skippedRewards),
        alwaysEnterChat: booleanOr(ps.alwaysEnterChat, false),
      },
    };
  };
  const twitch = common("twitch");
  const kick = common("kick");
  return {
    twitch: {
      ...twitch.base,
      autoClaimChannelPoints: booleanOr(
        twitch.ps.autoClaimChannelPoints,
        DEFAULT_CLI_SETTINGS.platform.twitch.autoClaimChannelPoints,
      ),
      strictCampaignAvailability: booleanOr(
        twitch.ps.strictCampaignAvailability,
        DEFAULT_CLI_SETTINGS.platform.twitch.strictCampaignAvailability,
      ),
      endingBeforeDailyRewards: booleanOr(
        twitch.ps.endingBeforeDailyRewards,
        DEFAULT_CLI_SETTINGS.platform.twitch.endingBeforeDailyRewards,
      ),
      channelPointsPushClaim: booleanOr(
        twitch.ps.channelPointsPushClaim,
        DEFAULT_CLI_SETTINGS.platform.twitch.channelPointsPushClaim,
      ),
      joinRaids: booleanOr(twitch.ps.joinRaids, DEFAULT_CLI_SETTINGS.platform.twitch.joinRaids),
      ...normalizeWatchStreakSettings(twitch.ps),
      watchlistSecondChannel: booleanOr(
        twitch.ps.watchlistSecondChannel,
        DEFAULT_CLI_SETTINGS.platform.twitch.watchlistSecondChannel,
      ),
    },
    kick: {
      ...kick.base,
      autoClaimChallenges: booleanOr(
        kick.ps.autoClaimChallenges,
        DEFAULT_CLI_SETTINGS.platform.kick.autoClaimChallenges,
      ),
    },
  };
}

// The engine keeps at most IDLE_WATCHLIST_LIMIT watchlist channels and the
// popup refuses to add more, but a config file can list any number. Keep the
// first ones, as the engine would, and name the rest instead of dropping them
// silently.
function limitIdleWatchlist(
  platform: Platform,
  channels: string[] | undefined,
  diagnostics: CliSettingsDiagnostic[],
): string[] {
  const normalized = normalizeChannelList(channels);
  const dropped = normalized.slice(IDLE_WATCHLIST_LIMIT);
  if (dropped.length > 0) {
    diagnostics.push({
      code: "limit_exceeded",
      path: `platform.${platform}.watchlistChannels`,
      message: `The ${platform} watchlist holds at most ${IDLE_WATCHLIST_LIMIT} channels; ignoring the other ${dropped.length}: ${dropped.join(", ")}`,
    });
  }
  return normalized.slice(0, IDLE_WATCHLIST_LIMIT);
}

// Expands the CLI settings into the EngineSettings contract the shared engine
// consumes. The CLI invariants are pinned: never pausing on a (nonexistent)
// manual watch, and always resuming the enabled platforms when the process
// starts. The startup reconciliation reads autoStartDropFarming (#593): false
// would switch the platforms off on every start. The CLI still drives its ticks
// itself. Tabless watching is not pinned here: the engine derives it from the
// missing browserTabs capability (#598), so `tablessMode` keeps its default and
// decides nothing. Tab-policy fields are not part of the engine contract
// either — the CLI never opens a tab — so there is nothing to force.
export function toEngineSettings(cli: CliSettings): EngineSettings {
  return mergeEngineSettings({
    ...cli,
    pauseOnManualWatch: false,
    autoStartDropFarming: true,
  });
}
