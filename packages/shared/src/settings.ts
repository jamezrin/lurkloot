import {
  PLATFORMS,
  type AdFocusMode,
  type CategoryMode,
  type CategorySelection,
  type CompatibilitySettings,
  type EngineSettings,
  type ExtensionSettings,
  type GithubStarNudgeStatus,
  type KickPlatformSettings,
  type LanguageOverride,
  type Platform,
  type PriorityMode,
  type RateNudgeStatus,
  type SupportedLocale,
  type TwitchPlatformSettings,
} from "./models";
import { DEFAULT_CAMPAIGN_MODE, normalizeCampaignMode } from "./campaignPicks";
import { defaultRewardFilter, normalizeRewardFilter } from "./rewardFilter";
import { normalizeSkippedRewards } from "./skippedRewards";
import { normalizePreferredStreamLanguages } from "./streamLanguages";
import { DEFAULT_UNLINKED_CAMPAIGN_MODE, normalizeUnlinkedCampaignMode } from "./unlinkedCampaigns";
import { DEFAULT_WATCH_PAUSE_SCHEDULE, normalizeWatchPauseSchedule } from "./watchPauseSchedule";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  normalizeNotificationSettings,
  overlayNotificationSettings,
  type NotificationSettingsPatch,
} from "./notificationChannels";
import {
  DEFAULT_WATCH_SOURCE_PRIORITY,
  normalizePlatformWatchSourcePriority,
} from "./watchSources";
import { WATCH_STREAK_DEFAULTS } from "./watchStreaks";

const AD_FOCUS_MODES: AdFocusMode[] = ["none", "tab", "window"];
export const PRIORITY_MODES: readonly PriorityMode[] = ["ending_soonest", "lowest_availability"];

const RATE_NUDGE_STATUSES: RateNudgeStatus[] = ["pending", "rated", "dismissed"];
const GITHUB_STAR_NUDGE_STATUSES: GithubStarNudgeStatus[] = ["pending", "starred", "dismissed"];
export const CATEGORY_MODES: CategoryMode[] = ["all", "include"];
export const SUPPORTED_LOCALES: SupportedLocale[] = [
  "en",
  "es",
  "fr",
  "it",
  "ru",
  "de",
  "zh_CN",
  "hi",
  "pt_BR",
  "ar",
  "tr",
  "ja",
  "id",
  "pl",
  "ko",
  "uk",
  "cs",
  "fa",
];
const LANGUAGE_OVERRIDES: LanguageOverride[] = ["browser", ...SUPPORTED_LOCALES];

export type SettingsPatch = Partial<
  Omit<ExtensionSettings, "platform" | "compatibility" | "twitchExtensions" | "notifications">
> & {
  twitchExtensions?: {
    nopixel?: Partial<ExtensionSettings["twitchExtensions"]["nopixel"]>;
    fortnite?: Partial<ExtensionSettings["twitchExtensions"]["fortnite"]>;
    alienware?: Partial<ExtensionSettings["twitchExtensions"]["alienware"]>;
  };
  platform?: {
    twitch?: Partial<TwitchPlatformSettings>;
    kick?: Partial<KickPlatformSettings>;
  };
  compatibility?: {
    twitch?: Partial<CompatibilitySettings["twitch"]>;
    kick?: Partial<CompatibilitySettings["kick"]>;
  };
  notifications?: NotificationSettingsPatch;
};

// The engine-contract defaults: the universal subset every host shares.
// chrome.alarms floors periodInMinutes at 1, so sub-minute values are inert.
export const POLL_INTERVAL_MIN_MINUTES = 1;
export const POLL_INTERVAL_MAX_MINUTES = 60;

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  autoClaim: true,
  tablessMode: true,
  pauseOnManualWatch: true,
  notifyRewardEarned: true,
  notifyRewardEarnedFavouritesOnly: false,
  notifyNoDropsLeft: true,
  notifyChannelPointGoals: true,
  notifyProblems: true,
  autoStartDropFarming: true,
  idleWatchlistFallbackOnly: true,
  preferKnownChannels: true,
  preferredStreamLanguages: [],
  completedByRewardFilter: false,
  keepFinishedCampaigns: true,
  priorityMode: "ending_soonest",
  platform: {
    twitch: {
      enabled: false,
      watchSourcePriority: [...DEFAULT_WATCH_SOURCE_PRIORITY.twitch],
      watchlistChannels: [],
      channelPointGoals: {},
      deprioritizeCompletedGoals: true,
      excludedChannels: [],
      categoryMode: "all",
      rewardFilter: defaultRewardFilter("twitch"),
      campaignPins: [],
      excludedCampaignIds: [],
      campaignMode: DEFAULT_CAMPAIGN_MODE,
      pickedCampaignIds: [],
      unlinkedCampaigns: DEFAULT_UNLINKED_CAMPAIGN_MODE,
      categories: [],
      favouriteCategories: [],
      blockedCategories: [],
      subscribedRewardMarks: [],
      skippedRewards: [],
      autoClaimChannelPoints: true,
      strictCampaignAvailability: false,
      endingBeforeDailyRewards: false,
      channelPointsPushClaim: true,
      joinRaids: false,
      watchStreakDefault: "picked",
      watchStreakChannels: [],
      watchStreakIgnoredChannels: [],
      watchlistSecondChannel: false,
      alwaysEnterChat: false,
    },
    kick: {
      enabled: false,
      watchSourcePriority: [...DEFAULT_WATCH_SOURCE_PRIORITY.kick],
      watchlistChannels: [],
      channelPointGoals: {},
      deprioritizeCompletedGoals: true,
      excludedChannels: [],
      categoryMode: "all",
      rewardFilter: defaultRewardFilter("kick"),
      campaignPins: [],
      excludedCampaignIds: [],
      campaignMode: DEFAULT_CAMPAIGN_MODE,
      pickedCampaignIds: [],
      unlinkedCampaigns: DEFAULT_UNLINKED_CAMPAIGN_MODE,
      categories: [],
      favouriteCategories: [],
      blockedCategories: [],
      subscribedRewardMarks: [],
      skippedRewards: [],
      autoClaimChallenges: true,
      alwaysEnterChat: false,
    },
  },
  compatibility: {
    twitch: {
      profile: "auto",
      heartbeatTransport: "auto",
      inventoryQueryVersion: "auto",
    },
    kick: {
      profile: "auto",
      claimLinkHandling: "auto",
    },
  },
  twitchExtensions: {
    nopixel: { enabled: false, autoOpenPacks: false },
    fortnite: { enabled: false, allowTakeovers: false },
    alienware: { enabled: false },
  },
  offlineRetryLimit: 3,
  tablessFallbackFailureLimit: 5,
  pollIntervalMinutes: 1,
  postClaimHandoff: true,
  // Nine refreshes at most, always finishing before the next one-minute watch
  // alarm so the handoff and the alarm never contend for the same heartbeat.
  postClaimHandoffIntervalSeconds: 5,
  postClaimHandoffMaxSeconds: 45,
  skipUnfinishableRewards: true,
  deadlineSafetyMarginMinutes: 5,
  criticalFailurePromptEnabled: true,
  watchPauseSchedule: { ...DEFAULT_WATCH_PAUSE_SCHEDULE },
  notifications: structuredClone(DEFAULT_NOTIFICATION_SETTINGS),
};

// The extension's full defaults: the engine contract plus the host-only knobs.
export const DEFAULT_SETTINGS: ExtensionSettings = {
  ...DEFAULT_ENGINE_SETTINGS,
  kickPageContextRecoverySuccesses: 3,
  muteFarmingTabs: true,
  keepFarmingVideosUnmuted: true,
  autoCloseFinishedDrops: true,
  adFocusMode: "window",
  languageOverride: "browser",
  rateNudgeStatus: "pending",
  githubStarNudgeStatus: "pending",
  kofiNudgeDismissed: false,
  showTips: true,
  // On by default: diagnostics only capture after they are enabled, so leaving
  // this off meant the first occurrence of any bug — the one being reported —
  // was always already lost. Recording is bounded (IndexedDB, capped records,
  // 7-day diagnostic retention, daily prune) and stays user-controllable, and
  // recording is independent of the activity view's display toggle. Existing
  // installs are unaffected: they have persisted an explicit value already, and
  // no migration overrides it.
  diagnosticLogging: true,
  showInPagePanel: false,
};

// Normalizes the universal engine contract. The engine (packages/core) and any
// non-extension host (CLI) merge through this; host-only fields are not touched.
// Hosts run migrateSettings() from @lurkloot/shared/settingsSchema on the raw
// payload first, so by the time a value reaches normalization it carries
// current names. The one legacy input still read is idleWatchlistFallbackOnly,
// which stays a stored setting: it decides watchSourcePriority for a platform
// block that has none, which migration 6 materializes for every stored one.
export function mergeEngineSettings(value: Partial<EngineSettings> | undefined): EngineSettings {
  const platform = value?.platform;
  function watchlist(block: TwitchPlatformSettings | KickPlatformSettings | undefined) {
    const watchlistChannels = normalizeChannelList(
      watchlistField(block, "watchlistChannels"),
      IDLE_WATCHLIST_LIMIT,
    );
    return {
      watchlistChannels,
      channelPointGoals: normalizeChannelPointGoals(block?.channelPointGoals, watchlistChannels),
      deprioritizeCompletedGoals: booleanOr(block?.deprioritizeCompletedGoals, true),
    };
  }
  const compatibility = value?.compatibility;
  return {
    autoClaim: booleanOr(value?.autoClaim, DEFAULT_ENGINE_SETTINGS.autoClaim),
    tablessMode: booleanOr(value?.tablessMode, DEFAULT_ENGINE_SETTINGS.tablessMode),
    pauseOnManualWatch: booleanOr(
      value?.pauseOnManualWatch,
      DEFAULT_ENGINE_SETTINGS.pauseOnManualWatch,
    ),
    notifyRewardEarned: booleanOr(
      value?.notifyRewardEarned,
      DEFAULT_ENGINE_SETTINGS.notifyRewardEarned,
    ),
    notifyRewardEarnedFavouritesOnly: booleanOr(
      value?.notifyRewardEarnedFavouritesOnly,
      DEFAULT_ENGINE_SETTINGS.notifyRewardEarnedFavouritesOnly,
    ),
    notifyNoDropsLeft: booleanOr(
      value?.notifyNoDropsLeft,
      DEFAULT_ENGINE_SETTINGS.notifyNoDropsLeft,
    ),
    notifyChannelPointGoals: booleanOr(
      value?.notifyChannelPointGoals,
      DEFAULT_ENGINE_SETTINGS.notifyChannelPointGoals,
    ),
    notifyProblems: booleanOr(value?.notifyProblems, DEFAULT_ENGINE_SETTINGS.notifyProblems),
    autoStartDropFarming: booleanOr(
      value?.autoStartDropFarming,
      DEFAULT_ENGINE_SETTINGS.autoStartDropFarming,
    ),
    idleWatchlistFallbackOnly: booleanOr(
      value?.idleWatchlistFallbackOnly,
      DEFAULT_ENGINE_SETTINGS.idleWatchlistFallbackOnly,
    ),
    preferKnownChannels: booleanOr(
      value?.preferKnownChannels,
      DEFAULT_ENGINE_SETTINGS.preferKnownChannels,
    ),
    preferredStreamLanguages: normalizePreferredStreamLanguages(value?.preferredStreamLanguages),
    completedByRewardFilter: booleanOr(
      value?.completedByRewardFilter,
      DEFAULT_ENGINE_SETTINGS.completedByRewardFilter,
    ),
    keepFinishedCampaigns: booleanOr(
      value?.keepFinishedCampaigns,
      DEFAULT_ENGINE_SETTINGS.keepFinishedCampaigns,
    ),
    priorityMode: PRIORITY_MODES.includes(value?.priorityMode as PriorityMode)
      ? (value!.priorityMode as PriorityMode)
      : DEFAULT_ENGINE_SETTINGS.priorityMode,
    platform: {
      twitch: {
        enabled: booleanOr(
          platform?.twitch?.enabled,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.enabled,
        ),
        watchSourcePriority: normalizePlatformWatchSourcePriority(
          "twitch",
          platform?.twitch,
          value?.idleWatchlistFallbackOnly,
        ),
        ...watchlist(platform?.twitch),
        excludedChannels: normalizeChannelList(platform?.twitch?.excludedChannels),
        categoryMode: normalizeCategoryMode(platform?.twitch?.categoryMode),
        rewardFilter: normalizeRewardFilter(platform?.twitch?.rewardFilter, "twitch"),
        campaignPins: normalizeIdList(platform?.twitch?.campaignPins),
        excludedCampaignIds: normalizeIdList(platform?.twitch?.excludedCampaignIds),
        campaignMode: normalizeCampaignMode(platform?.twitch?.campaignMode),
        pickedCampaignIds: normalizeIdList(platform?.twitch?.pickedCampaignIds),
        unlinkedCampaigns: normalizeUnlinkedCampaignMode(platform?.twitch?.unlinkedCampaigns),
        categories: normalizeCategorySelections(platform?.twitch?.categories),
        favouriteCategories: normalizeCategorySelections(platform?.twitch?.favouriteCategories),
        blockedCategories: normalizeCategorySelections(platform?.twitch?.blockedCategories),
        subscribedRewardMarks: normalizeSubscriptionMarks(platform?.twitch?.subscribedRewardMarks),
        skippedRewards: normalizeSkippedRewards(platform?.twitch?.skippedRewards),
        alwaysEnterChat: booleanOr(platform?.twitch?.alwaysEnterChat, false),
        autoClaimChannelPoints: booleanOr(
          platform?.twitch?.autoClaimChannelPoints,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.autoClaimChannelPoints,
        ),
        strictCampaignAvailability: booleanOr(
          platform?.twitch?.strictCampaignAvailability,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.strictCampaignAvailability,
        ),
        endingBeforeDailyRewards: booleanOr(
          platform?.twitch?.endingBeforeDailyRewards,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.endingBeforeDailyRewards,
        ),
        channelPointsPushClaim: booleanOr(
          platform?.twitch?.channelPointsPushClaim,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.channelPointsPushClaim,
        ),
        joinRaids: booleanOr(
          platform?.twitch?.joinRaids,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.joinRaids,
        ),
        ...normalizeWatchStreakSettings(platform?.twitch),
        watchlistSecondChannel: booleanOr(
          platform?.twitch?.watchlistSecondChannel,
          DEFAULT_ENGINE_SETTINGS.platform.twitch.watchlistSecondChannel,
        ),
      },
      kick: {
        enabled: booleanOr(platform?.kick?.enabled, DEFAULT_ENGINE_SETTINGS.platform.kick.enabled),
        watchSourcePriority: normalizePlatformWatchSourcePriority(
          "kick",
          platform?.kick,
          value?.idleWatchlistFallbackOnly,
        ),
        ...watchlist(platform?.kick),
        excludedChannels: normalizeChannelList(platform?.kick?.excludedChannels),
        categoryMode: normalizeCategoryMode(platform?.kick?.categoryMode),
        rewardFilter: normalizeRewardFilter(platform?.kick?.rewardFilter, "kick"),
        campaignPins: normalizeIdList(platform?.kick?.campaignPins),
        excludedCampaignIds: normalizeIdList(platform?.kick?.excludedCampaignIds),
        campaignMode: normalizeCampaignMode(platform?.kick?.campaignMode),
        pickedCampaignIds: normalizeIdList(platform?.kick?.pickedCampaignIds),
        unlinkedCampaigns: normalizeUnlinkedCampaignMode(platform?.kick?.unlinkedCampaigns),
        categories: normalizeCategorySelections(platform?.kick?.categories),
        favouriteCategories: normalizeCategorySelections(platform?.kick?.favouriteCategories),
        blockedCategories: normalizeCategorySelections(platform?.kick?.blockedCategories),
        subscribedRewardMarks: normalizeSubscriptionMarks(platform?.kick?.subscribedRewardMarks),
        skippedRewards: normalizeSkippedRewards(platform?.kick?.skippedRewards),
        alwaysEnterChat: booleanOr(platform?.kick?.alwaysEnterChat, false),
        autoClaimChallenges: booleanOr(
          platform?.kick?.autoClaimChallenges,
          DEFAULT_ENGINE_SETTINGS.platform.kick.autoClaimChallenges,
        ),
      },
    },
    compatibility: {
      twitch: {
        profile: compatibilitySelectionOrAuto(compatibility?.twitch?.profile),
        heartbeatTransport: compatibilitySelectionOrAuto(compatibility?.twitch?.heartbeatTransport),
        inventoryQueryVersion: compatibilitySelectionOrAuto(
          compatibility?.twitch?.inventoryQueryVersion,
        ),
      },
      kick: {
        profile: compatibilitySelectionOrAuto(compatibility?.kick?.profile),
        claimLinkHandling: compatibilitySelectionOrAuto(compatibility?.kick?.claimLinkHandling),
      },
    },
    offlineRetryLimit: clampInteger(
      value?.offlineRetryLimit,
      1,
      10,
      DEFAULT_ENGINE_SETTINGS.offlineRetryLimit,
    ),
    tablessFallbackFailureLimit: clampInteger(
      value?.tablessFallbackFailureLimit,
      1,
      10,
      DEFAULT_ENGINE_SETTINGS.tablessFallbackFailureLimit,
    ),
    pollIntervalMinutes: clampNumber(
      value?.pollIntervalMinutes,
      POLL_INTERVAL_MIN_MINUTES,
      POLL_INTERVAL_MAX_MINUTES,
      DEFAULT_ENGINE_SETTINGS.pollIntervalMinutes,
    ),
    postClaimHandoff: booleanOr(value?.postClaimHandoff, DEFAULT_ENGINE_SETTINGS.postClaimHandoff),
    postClaimHandoffIntervalSeconds: clampInteger(
      value?.postClaimHandoffIntervalSeconds,
      1,
      30,
      DEFAULT_ENGINE_SETTINGS.postClaimHandoffIntervalSeconds,
    ),
    postClaimHandoffMaxSeconds: clampInteger(
      value?.postClaimHandoffMaxSeconds,
      5,
      120,
      DEFAULT_ENGINE_SETTINGS.postClaimHandoffMaxSeconds,
    ),
    skipUnfinishableRewards: booleanOr(
      value?.skipUnfinishableRewards,
      DEFAULT_ENGINE_SETTINGS.skipUnfinishableRewards,
    ),
    deadlineSafetyMarginMinutes: clampInteger(
      value?.deadlineSafetyMarginMinutes,
      0,
      60,
      DEFAULT_ENGINE_SETTINGS.deadlineSafetyMarginMinutes,
    ),
    twitchExtensions: {
      nopixel: {
        enabled: booleanOr(value?.twitchExtensions?.nopixel?.enabled, false),
        autoOpenPacks: booleanOr(value?.twitchExtensions?.nopixel?.autoOpenPacks, false),
      },
      fortnite: {
        enabled: booleanOr(value?.twitchExtensions?.fortnite?.enabled, false),
        allowTakeovers: booleanOr(value?.twitchExtensions?.fortnite?.allowTakeovers, false),
      },
      alienware: {
        enabled: booleanOr(value?.twitchExtensions?.alienware?.enabled, false),
      },
    },
    criticalFailurePromptEnabled: booleanOr(
      value?.criticalFailurePromptEnabled,
      DEFAULT_ENGINE_SETTINGS.criticalFailurePromptEnabled,
    ),
    watchPauseSchedule: normalizeWatchPauseSchedule(value?.watchPauseSchedule),
    notifications: normalizeNotificationSettings(value?.notifications),
  };
}

// Normalizes the extension's full settings: the engine contract plus the
// host-only fields the engine never reads.
export function mergeSettings(value: Partial<ExtensionSettings> | undefined): ExtensionSettings {
  return {
    ...mergeEngineSettings(value),
    kickPageContextRecoverySuccesses: clampInteger(
      value?.kickPageContextRecoverySuccesses,
      1,
      10,
      DEFAULT_SETTINGS.kickPageContextRecoverySuccesses,
    ),
    muteFarmingTabs: booleanOr(value?.muteFarmingTabs, DEFAULT_SETTINGS.muteFarmingTabs),
    keepFarmingVideosUnmuted: booleanOr(
      value?.keepFarmingVideosUnmuted,
      DEFAULT_SETTINGS.keepFarmingVideosUnmuted,
    ),
    autoCloseFinishedDrops: booleanOr(
      value?.autoCloseFinishedDrops,
      DEFAULT_SETTINGS.autoCloseFinishedDrops,
    ),
    adFocusMode: AD_FOCUS_MODES.includes(value?.adFocusMode as AdFocusMode)
      ? (value!.adFocusMode as AdFocusMode)
      : DEFAULT_SETTINGS.adFocusMode,
    languageOverride: normalizeLanguageOverride(value?.languageOverride),
    rateNudgeStatus: RATE_NUDGE_STATUSES.includes(value?.rateNudgeStatus as RateNudgeStatus)
      ? (value!.rateNudgeStatus as RateNudgeStatus)
      : DEFAULT_SETTINGS.rateNudgeStatus,
    githubStarNudgeStatus: GITHUB_STAR_NUDGE_STATUSES.includes(
      value?.githubStarNudgeStatus as GithubStarNudgeStatus,
    )
      ? (value!.githubStarNudgeStatus as GithubStarNudgeStatus)
      : DEFAULT_SETTINGS.githubStarNudgeStatus,
    kofiNudgeDismissed: booleanOr(value?.kofiNudgeDismissed, DEFAULT_SETTINGS.kofiNudgeDismissed),
    showTips: booleanOr(value?.showTips, DEFAULT_SETTINGS.showTips),
    diagnosticLogging: booleanOr(value?.diagnosticLogging, DEFAULT_SETTINGS.diagnosticLogging),
    showInPagePanel: booleanOr(value?.showInPagePanel, DEFAULT_SETTINGS.showInPagePanel),
  };
}

function normalizeLanguageOverride(value: LanguageOverride | undefined): LanguageOverride {
  return LANGUAGE_OVERRIDES.includes(value as LanguageOverride)
    ? (value as LanguageOverride)
    : DEFAULT_SETTINGS.languageOverride;
}

// Layers a patch over settings without normalizing anything: each nested
// block (platform, compatibility, twitchExtensions, notifications) is merged
// one level deep, and every other key replaces the current value as given.
// Hosts normalize or validate the result their own way: the extension through
// applySettingsPatch below, the CLI against its config schema, which rejects
// what this keeps (an extension-only key, a wrong type) instead of dropping it.
export function overlaySettingsPatch<S extends EngineSettings>(
  current: S,
  patch: SettingsPatch,
): S & SettingsPatch {
  const merged: S & SettingsPatch = {
    ...current,
    ...patch,
    platform: {
      ...current.platform,
      twitch: {
        ...current.platform.twitch,
        ...patch.platform?.twitch,
      },
      kick: {
        ...current.platform.kick,
        ...patch.platform?.kick,
      },
    },
    twitchExtensions: {
      ...current.twitchExtensions,
      ...patch.twitchExtensions,
      nopixel: { ...current.twitchExtensions.nopixel, ...patch.twitchExtensions?.nopixel },
      fortnite: { ...current.twitchExtensions.fortnite, ...patch.twitchExtensions?.fortnite },
      alienware: { ...current.twitchExtensions.alienware, ...patch.twitchExtensions?.alienware },
    },
    compatibility: {
      twitch: {
        ...current.compatibility.twitch,
        ...patch.compatibility?.twitch,
      },
      kick: {
        ...current.compatibility.kick,
        ...patch.compatibility?.kick,
      },
    },
    // Per channel; an unknown channel or field is kept for validation to reject.
    notifications: overlayNotificationSettings(current.notifications, patch.notifications),
  };
  return merged;
}

export function applySettingsPatch(
  current: ExtensionSettings,
  patch: SettingsPatch,
): ExtensionSettings {
  return mergeSettings(overlaySettingsPatch(current, patch) as Partial<ExtensionSettings>);
}

function compatibilitySelectionOrAuto(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "auto";
}

export function booleanOr(value: boolean | undefined, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function clampInteger(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampNumber(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

// Ordered list, deduped by lowercased id; entries need both a non-empty id and a
// non-empty name. The legacy `gamePriority: string[]` is intentionally NOT
// migrated: it stored ids without display names (and was an ordering hint, not an
// allowlist), so carrying it over would surface bare numeric ids like "13".
// Category images render unconditionally as <img src> as soon as the settings
// view is open — no click required — so an https-only allowlist matters here
// the same way it does for openHttpsLink's click-through guidance: settings
// can come from an imported file (see @lurkloot/shared/settingsExport), and a
// crafted category with a non-https imageUrl would otherwise beacon or probe
// the local network the instant the popup renders it.
function httpsUrlOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

// Exported so the CLI validates the mode exactly as the engine does rather than
// duplicating the allowed values. An absent or invalid mode defaults to "all",
// which is also what the pre-mode `farmAllCategories: true` default meant.
export function normalizeCategoryMode(value: unknown): CategoryMode {
  return CATEGORY_MODES.includes(value as CategoryMode) ? (value as CategoryMode) : "all";
}

export function normalizeCategorySelections(
  value: CategorySelection[] | undefined,
): CategorySelection[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: CategorySelection[] = [];
  for (const entry of value) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!id || !name) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const imageUrl = httpsUrlOrUndefined(entry?.imageUrl);
    result.push(imageUrl ? { id, name, imageUrl } : { id, name });
  }
  return result;
}

// Campaign ids are case-sensitive and matched verbatim against campaign.id in
// the scheduler, so unlike channel/game lists they must not be lowercased. Pins
// use this too: order is the data, so the list is kept as given.
export function normalizeIdList(value: string[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

// Subscription marks are "<campaignId>:<rewardId>". Ids are matched verbatim,
// as in normalizeIdList, and an entry missing either half is dropped.
export function normalizeSubscriptionMarks(value: string[] | undefined): string[] {
  return normalizeIdList(value).filter((item) => {
    const separator = item.indexOf(":");
    return separator > 0 && separator < item.length - 1;
  });
}

// The Watchlist's cap. The popup printed "n/20" long before anything
// enforced it, so an in-page add could exceed a limit the UI claimed to have
// (#563). Enforced here, where every host's writes converge, rather than in one
// of the two surfaces that can add a channel. Raised from 20 to 30 on request.
// Kick checks rows one at a time until one is live, so an all-offline Kick list
// costs up to this many page fetches per selection; keep that in mind before
// raising it again.
export const IDLE_WATCHLIST_LIMIT = 30;

// Removing a channel also forgets its target.
export function normalizeChannelPointGoals(
  raw: unknown,
  channels: readonly string[],
): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const listed = new Set(channels);
  const goals = new Map<string, number>();
  for (const [name, target] of Object.entries(raw)) {
    const [login] = normalizeChannelList([name]);
    if (login && listed.has(login) && Number.isSafeInteger(target) && target > 0) {
      goals.set(login, target);
    }
  }
  return Object.fromEntries(goals);
}

export function normalizeChannelList(value: string[] | undefined, limit?: number): string[] {
  if (!Array.isArray(value)) return [];
  const channels = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().replace(/^@+/, "").toLowerCase())
        .filter(Boolean),
    ),
  ];
  return limit === undefined ? channels : channels.slice(0, limit);
}

// Shared by every host, so the extension and the CLI read the same choices. A
// channel in both lists is off.
export function normalizeWatchStreakSettings(
  value: Partial<TwitchPlatformSettings> | undefined,
): Pick<
  TwitchPlatformSettings,
  "watchStreakDefault" | "watchStreakChannels" | "watchStreakIgnoredChannels"
> {
  const ignored = normalizeChannelList(value?.watchStreakIgnoredChannels);
  return {
    watchStreakDefault: WATCH_STREAK_DEFAULTS.includes(value?.watchStreakDefault as never)
      ? value!.watchStreakDefault!
      : "picked",
    watchStreakChannels: normalizeChannelList(value?.watchStreakChannels).filter(
      (channel) => !ignored.includes(channel),
    ),
    watchStreakIgnoredChannels: ignored,
  };
}

// The watchlist key was idleWatchlistChannels before schema 10. Migration
// renames it; reading the old name too means a document that skipped migration
// still keeps its channels.
const LEGACY_WATCHLIST_FIELDS = {
  watchlistChannels: "idleWatchlistChannels",
} as const;

function watchlistField(
  block: unknown,
  key: keyof typeof LEGACY_WATCHLIST_FIELDS,
): string[] | undefined {
  if (block === null || typeof block !== "object") return undefined;
  const record = block as Record<string, unknown>;
  // Typed as the stored shape, like the other fields; normalization validates it.
  return (Object.hasOwn(record, key) ? record[key] : record[LEGACY_WATCHLIST_FIELDS[key]]) as
    | string[]
    | undefined;
}

// The claim toggles are per-platform, so a scheduler loop holding `platform` as a
// variable cannot read them off the union. These answer "is the toggle on for
// this platform"; whether the platform can actually claim is decided separately
// by the adapter's optional capability method.
export function autoClaimChannelPointsFor(settings: EngineSettings, platform: Platform): boolean {
  return platform === "twitch" ? settings.platform.twitch.autoClaimChannelPoints : false;
}

export function autoClaimChallengesFor(settings: EngineSettings, platform: Platform): boolean {
  return platform === "kick" ? settings.platform.kick.autoClaimChallenges : false;
}

// Farming is active when at least one platform is enabled. This replaces the
// former stored `running` master switch: a single source of truth cannot drift
// out of step with the per-platform flags the way two of them could.
export function isFarmingActive(settings: EngineSettings): boolean {
  return PLATFORMS.some((platform) => settings.platform[platform].enabled);
}
