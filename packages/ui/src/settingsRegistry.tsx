import { PopupSizeRow, ThemePicker } from "./themes/appearance";
import type React from "react";
import type {
  CampaignMode,
  CategorySelection,
  EngineSettings,
  ExtensionSettings,
  LanguageOverride,
  Platform,
  PriorityMode,
  WatchStreakDefault,
} from "@lurkloot/shared/models";
import {
  POLL_INTERVAL_MAX_MINUTES,
  POLL_INTERVAL_MIN_MINUTES,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { SETTING_SCOPES } from "@lurkloot/shared/settingScopes";
import type { ShownScope } from "./accountSettings";
import { PLATFORMS as PLATFORM_IDS } from "@lurkloot/shared/models";
import { LOCALE_OPTIONS } from "@lurkloot/shared/i18n";
import { PLATFORMS } from "./constants";
import { Pill } from "./primitives";
import {
  ForgetExcludedCampaignsRow,
  NumberSettingRow,
  SelectSettingRow,
  SettingRow,
  SettingsLinkRow,
} from "./settingsControls";
import { PlatformExcludedChannels } from "./settingsPlatform";
import { PreferredStreamLanguagesRow } from "./streamLanguageSettings";
import { WatchPauseScheduleSettings } from "./watchPauseSettings";
import { NotificationChannelSettings } from "./notificationChannelSettings";
import {
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  type NotificationChannelId,
  type NotificationSettingsPatch,
  type StoredNotificationSecrets,
} from "@lurkloot/shared/notificationChannels";
import { CampaignModeField, RewardFilterFields, UnlinkedCampaignsField } from "./rewardFilterMenu";
import { PlatformCompatibilitySettings } from "./compatibilitySettings";
import { WatchSourcePriority, WATCH_SOURCE_NAME_KEYS } from "./watchSourcePriority";
import { DEFAULT_WATCH_SOURCE_PRIORITY } from "@lurkloot/shared/watchSources";
import { WATCH_STREAK_DEFAULTS, watchStreakChoiceFor } from "@lurkloot/shared/watchStreaks";
import { WATCH_STREAK_DEFAULT_KEYS } from "./watchStreakHistory";
import type { PopupHostSettingsGroup } from "./hostSettings";
import type {
  SettingsEntryNode,
  SettingsGroupNode,
  SettingsSectionNode,
  TranslateFn,
} from "./settingsSearch";
import type { GameItem, PopupCompatibilityRegistry, PopupCompatibilityResolution } from "./types";
import {
  DEFAULT_HOST_CAPABILITIES,
  type PopupHostCapabilities,
  type PopupHostCapability,
  watchSourceShown,
} from "./hostCapabilities";

export interface SettingsChangeOptions {
  tickAfterSave?: boolean;
  tickAfterSavePlatforms?: Platform[];
}

// This context builds the full inventory of *settings*. The CLI credential
// export is deliberately not a registry entry: it is an action (not a
// setting), it owns its own arm/confirm state, and it renders as a
// standalone button at the foot of the settings view. See settingsActions.tsx.
export interface SettingsRegistryContext {
  t: TranslateFn;
  settings: ExtensionSettings;
  onSettingsChange(patch: SettingsPatch, options?: SettingsChangeOptions): Promise<void>;
  suggestions: Record<Platform, GameItem[]>;
  onSearchCategories(platform: Platform, query: string): Promise<CategorySelection[]>;
  compatibilityRegistry?: PopupCompatibilityRegistry;
  compatibilityResolution?: PopupCompatibilityResolution;
  // The host's own groups (PopupWindowFrame.settingsGroups), after Appearance.
  hostGroups?: readonly PopupHostSettingsGroup[];
  // Opens the Games view, where categories are chosen, ranked and blocked.
  // Opens Games for that platform, switching to it first if needed.
  onOpenGames?(platform: Platform): void;
  // Changes which campaigns the platform farms. The host's, not a plain patch:
  // switching to picked campaigns starts from the ones already under way.
  onCampaignModeChange?(platform: Platform, mode: CampaignMode): void;
  // Per platform, whether its campaigns include a subscription reward
  // (showsSubscriptionChoice). Without campaign data the subscription choice
  // shows only while it is narrowed, so a narrowing can always be undone.
  showSubscriptionChoice?: Partial<Record<Platform, boolean>>;
  // What the host supports. Entries that need a missing capability are left
  // out, and groups they empty with them. Omitted means every capability.
  hostCapabilities?: Readonly<PopupHostCapabilities>;
  // Per notification channel, the fields the host sets itself, which are
  // read-only here.
  hostManagedNotificationFields?: Partial<Record<NotificationChannelId, readonly string[]>>;
  // Per notification channel, the secret fields the host holds a value for
  // without sending it (RuntimeSnapshot.storedNotificationSecrets).
  storedNotificationSecrets?: StoredNotificationSecrets;
  // Set only where each account has its own settings: the one the page shows. A
  // general row of that account's then changes nothing of another's.
  accountPlatform?: Platform;
  // Set only where the window frame's sidebar has an account switcher, which
  // replaces the platform switch: whether to show that switch as well. A UI
  // preference of the host, not an engine setting.
  platformSwitch?: PlatformSwitchSetting;
  // Set only where the popup has a size of its own to change (usePopupScalable).
  popupScalable?: boolean;
}

export interface PlatformSwitchSetting {
  shown: boolean;
  setShown(shown: boolean): void;
}

// Extension-only settings count as everyone's: that host has one value of each.
function scopeOf(key: keyof EngineSettings): ShownScope {
  return SETTING_SCOPES[key] === "account" ? "account" : "all";
}

interface SettingsEntryDef extends SettingsEntryNode {
  render(): React.ReactNode;
  // Whose value it edits: scopeOf its engine setting. "all" for a row without
  // one, such as the theme.
  scope: ShownScope;
  // The host capability this setting depends on. Without it the entry is not
  // in the tree at all, so neither the view nor search can reach it.
  requires?: PopupHostCapability;
}

interface SettingsGroupDef extends SettingsGroupNode<SettingsEntryDef> {
  // Set only by groups whose whole body is a single editor. The group header
  // then carries the editor's subtitle and count, so the editor renders bare
  // rather than repeating the heading inside a nested card.
  description?: string;
  badge?: React.ReactNode;
}

export interface SettingsSectionDef extends SettingsSectionNode<SettingsEntryDef> {
  // Narrowed from the node shape so the walker can read description/badge off a
  // group without a cast. SettingsGroupDef is assignable to the node type, so
  // filterSettingsTree still accepts these sections.
  groups: SettingsGroupDef[];
  // Subtitle under the section heading. Only the platform sections set it: the
  // General groups each render as their own section and carry their own.
  description?: string;
}

// The shape of a settings patch's `platform` block, keyed by platform. Typing
// platformPatch's second argument against `PlatformPatch[P]` (rather than
// `Record<string, unknown>`) means a typo'd key or a wrong-shaped value fails
// `pnpm typecheck` instead of silently writing a dead key that mergeSettings
// drops at the next save.
type PlatformPatch = NonNullable<SettingsPatch["platform"]>;

export function buildSettingsRegistry(ctx: SettingsRegistryContext): SettingsSectionDef[] {
  const { t, settings, onSettingsChange } = ctx;
  const capabilities = ctx.hostCapabilities ?? DEFAULT_HOST_CAPABILITIES;
  const setFlag = (key: keyof ExtensionSettings) => (value: boolean) =>
    void onSettingsChange({ [key]: value } as SettingsPatch);
  const tabPlaybackDisabled = settings.tablessMode;
  const tabPlaybackDisabledReason = t("tablessDisabledReason");

  const forgetPlatforms: Platform[] = ctx.accountPlatform
    ? [ctx.accountPlatform]
    : [...PLATFORM_IDS];

  const platformPatch = <P extends Platform>(platform: P, patch: NonNullable<PlatformPatch[P]>) =>
    onSettingsChange({ platform: { [platform]: patch } } as SettingsPatch, {
      tickAfterSave: true,
      tickAfterSavePlatforms: [platform],
    });

  const general: SettingsSectionDef = {
    id: "general",
    rows: [],
    groups: [
      {
        id: "general.appearance",
        titleKey: "settingsGroupAppearance",
        description: t("settingsGeneralDescription"),
        entries: [
          {
            id: "general.appearance.language",
            scope: "all",
            requires: "language",
            titleKey: "settingsLanguageTitle",
            descriptionKey: "settingsLanguageDescription",
            render: () => (
              <SelectSettingRow<LanguageOverride>
                title={t("settingsLanguageTitle")}
                description={t("settingsLanguageDescription")}
                value={settings.languageOverride}
                options={LOCALE_OPTIONS.map((option) => ({
                  value: option.value,
                  label:
                    option.value === "browser"
                      ? t(option.labelKey)
                      : `${option.nativeName} (${t(option.labelKey)})`,
                }))}
                onChange={(value) => void onSettingsChange({ languageOverride: value })}
              />
            ),
          },
          {
            id: "general.appearance.theme",
            scope: "all",
            titleKey: "themeAppearance",
            descriptionKey: "themeMode",
            searchKeys: [
              "themeSystem",
              "themeLight",
              "themeDark",
              "themeAlwaysLight",
              "themeAlwaysDark",
            ],
            render: () => <ThemePicker />,
          },
          // The larger window has no such setting: the browser zooms that page.
          ...(ctx.popupScalable
            ? [
                {
                  id: "general.appearance.popupSize",
                  scope: "all" as const,
                  requires: "extensionPreferences" as const,
                  titleKey: "popupSizeTitle",
                  descriptionKey: "popupSizeDescription",
                  render: () => <PopupSizeRow />,
                },
              ]
            : []),
          ...(ctx.platformSwitch
            ? [
                {
                  id: "general.appearance.platformSwitch",
                  scope: "all" as const,
                  titleKey: "platformSwitchTitle",
                  descriptionKey: "platformSwitchDescription",
                  render: () => (
                    <SettingRow
                      title={t("platformSwitchTitle")}
                      description={t("platformSwitchDescription")}
                      checked={ctx.platformSwitch?.shown ?? false}
                      onChange={(shown) => ctx.platformSwitch?.setShown(shown)}
                    />
                  ),
                },
              ]
            : []),
          {
            id: "general.appearance.autoStart",
            scope: scopeOf("autoStartDropFarming"),
            requires: "extensionPreferences",
            titleKey: "autoStartTitle",
            descriptionKey: "autoStartDescription",
            render: () => (
              <SettingRow
                title={t("autoStartTitle")}
                description={t("autoStartDescription")}
                checked={settings.autoStartDropFarming}
                onChange={setFlag("autoStartDropFarming")}
              />
            ),
          },
          {
            id: "general.appearance.pauseOnManualWatch",
            scope: scopeOf("pauseOnManualWatch"),
            requires: "tabs",
            titleKey: "pauseManualTitle",
            descriptionKey: "pauseManualDescription",
            render: () => (
              <SettingRow
                title={t("pauseManualTitle")}
                description={t("pauseManualDescription")}
                checked={settings.pauseOnManualWatch}
                onChange={setFlag("pauseOnManualWatch")}
              />
            ),
          },
          {
            id: "general.appearance.watchPause",
            scope: scopeOf("watchPauseSchedule"),
            titleKey: "watchPauseTitle",
            descriptionKey: "watchPauseDescription",
            render: () => (
              <WatchPauseScheduleSettings
                schedule={settings.watchPauseSchedule}
                onChange={(watchPauseSchedule) => onSettingsChange({ watchPauseSchedule })}
              />
            ),
          },
          {
            id: "general.appearance.hideTips",
            scope: "all",
            requires: "extensionPreferences",
            titleKey: "hideTipsTitle",
            descriptionKey: "hideTipsDescription",
            render: () => (
              <SettingRow
                title={t("hideTipsTitle")}
                description={t("hideTipsDescription")}
                checked={!settings.showTips}
                onChange={(hideTips) => void onSettingsChange({ showTips: !hideTips })}
              />
            ),
          },
          {
            id: "general.appearance.inPagePanel",
            scope: "all",
            requires: "extensionPreferences",
            titleKey: "inPagePanelTitle",
            descriptionKey: "inPagePanelDescription",
            render: () => (
              <SettingRow
                title={t("inPagePanelTitle")}
                description={t("inPagePanelDescription")}
                checked={settings.showInPagePanel}
                onChange={setFlag("showInPagePanel")}
              />
            ),
          },
        ],
      },
      {
        id: "general.notifications",
        titleKey: "settingsGroupNotifications",
        description: t("notificationsDescription"),
        entries: [
          {
            id: "general.notifications.rewardEarned",
            scope: scopeOf("notifyRewardEarned"),
            titleKey: "rewardEarnedTitle",
            descriptionKey: "rewardEarnedDescription",
            render: () => (
              <SettingRow
                title={t("rewardEarnedTitle")}
                description={t("rewardEarnedDescription")}
                checked={settings.notifyRewardEarned}
                onChange={setFlag("notifyRewardEarned")}
              />
            ),
          },
          {
            id: "general.notifications.rewardEarnedFavouritesOnly",
            scope: scopeOf("notifyRewardEarnedFavouritesOnly"),
            titleKey: "rewardEarnedFavouritesOnlyTitle",
            descriptionKey: "rewardEarnedFavouritesOnlyDescription",
            render: () => (
              <SettingRow
                title={t("rewardEarnedFavouritesOnlyTitle")}
                description={t("rewardEarnedFavouritesOnlyDescription")}
                checked={settings.notifyRewardEarnedFavouritesOnly}
                disabled={!settings.notifyRewardEarned}
                disabledReason={t("rewardEarnedFavouritesOnlyDisabledReason")}
                onChange={setFlag("notifyRewardEarnedFavouritesOnly")}
              />
            ),
          },
          {
            id: "general.notifications.noDropsLeft",
            scope: scopeOf("notifyNoDropsLeft"),
            titleKey: "noDropsLeftTitle",
            descriptionKey: "noDropsLeftDescription",
            render: () => (
              <SettingRow
                title={t("noDropsLeftTitle")}
                description={t("noDropsLeftDescription")}
                checked={settings.notifyNoDropsLeft}
                onChange={setFlag("notifyNoDropsLeft")}
              />
            ),
          },
          {
            id: "general.notifications.channelPointGoals",
            scope: scopeOf("notifyChannelPointGoals"),
            titleKey: "notifyChannelPointGoalsTitle",
            descriptionKey: "notifyChannelPointGoalsDescription",
            render: () => (
              <SettingRow
                title={t("notifyChannelPointGoalsTitle")}
                description={t("notifyChannelPointGoalsDescription")}
                checked={settings.notifyChannelPointGoals}
                onChange={setFlag("notifyChannelPointGoals")}
              />
            ),
          },
          {
            id: "general.notifications.problems",
            scope: scopeOf("notifyProblems"),
            titleKey: "notifyProblemsTitle",
            descriptionKey: "notifyProblemsDescription",
            render: () => (
              <SettingRow
                title={t("notifyProblemsTitle")}
                description={t("notifyProblemsDescription")}
                checked={settings.notifyProblems}
                onChange={setFlag("notifyProblems")}
              />
            ),
          },
          // One entry per notification channel, drawn from its spec.
          ...NOTIFICATION_CHANNEL_IDS.map(
            (id): SettingsEntryDef => ({
              id: `general.notifications.${id}`,
              scope: scopeOf("notifications"),
              requires: "notificationChannels",
              titleKey: NOTIFICATION_CHANNELS[id].titleKey,
              descriptionKey: NOTIFICATION_CHANNELS[id].descriptionKey,
              render: () => (
                <NotificationChannelSettings
                  spec={NOTIFICATION_CHANNELS[id]}
                  config={settings.notifications[id]}
                  managedFields={ctx.hostManagedNotificationFields?.[id] ?? []}
                  storedFields={ctx.storedNotificationSecrets?.[id] ?? []}
                  onChange={(patch) =>
                    onSettingsChange({
                      notifications: { [id]: patch } as NotificationSettingsPatch,
                    })
                  }
                />
              ),
            }),
          ),
        ],
      },
      {
        id: "general.drops",
        titleKey: "settingsGroupDrops",
        description: t("dropsSettingsDescription"),
        entries: [
          // The Queue's Then by divider is the primary home of the strategy,
          // but it only renders while that tier has rows. This row keeps the
          // strategy reachable when every queued campaign is pinned or starred.
          {
            id: "general.drops.strategy",
            scope: scopeOf("priorityMode"),
            titleKey: "campaignPriorityTitle",
            descriptionKey: "campaignPriorityDescription",
            render: () => (
              <SelectSettingRow<PriorityMode>
                title={t("campaignPriorityTitle")}
                description={t("campaignPriorityDescription")}
                value={settings.priorityMode}
                options={[
                  { value: "ending_soonest", label: t("endingSoonest") },
                  { value: "lowest_availability", label: t("lowAvailabilityFirst") },
                ]}
                onChange={(value) =>
                  void onSettingsChange({ priorityMode: value }, { tickAfterSave: true })
                }
              />
            ),
          },
          {
            id: "general.drops.autoClaim",
            scope: scopeOf("autoClaim"),
            titleKey: "autoClaimTitle",
            descriptionKey: "autoClaimDescription",
            render: () => (
              <SettingRow
                title={t("autoClaimTitle")}
                description={t("autoClaimDescription")}
                checked={settings.autoClaim}
                onChange={setFlag("autoClaim")}
              />
            ),
          },
          {
            id: "general.drops.skipUnfinishable",
            scope: scopeOf("skipUnfinishableRewards"),
            titleKey: "skipUnfinishableRewardsTitle",
            descriptionKey: "skipUnfinishableRewardsDescription",
            render: () => (
              <SettingRow
                title={t("skipUnfinishableRewardsTitle")}
                description={t("skipUnfinishableRewardsDescription")}
                checked={settings.skipUnfinishableRewards}
                onChange={(value) =>
                  void onSettingsChange({ skipUnfinishableRewards: value }, { tickAfterSave: true })
                }
              />
            ),
          },
          {
            id: "general.drops.preferKnownChannels",
            scope: scopeOf("preferKnownChannels"),
            titleKey: "preferKnownChannelsTitle",
            descriptionKey: "preferKnownChannelsDescription",
            render: () => (
              <SettingRow
                title={t("preferKnownChannelsTitle")}
                description={t("preferKnownChannelsDescription")}
                checked={settings.preferKnownChannels}
                onChange={(value) =>
                  void onSettingsChange({ preferKnownChannels: value }, { tickAfterSave: true })
                }
              />
            ),
          },
          {
            id: "general.drops.preferredStreamLanguages",
            scope: scopeOf("preferredStreamLanguages"),
            titleKey: "preferredStreamLanguagesTitle",
            descriptionKey: "preferredStreamLanguagesDescription",
            render: () => (
              <PreferredStreamLanguagesRow
                languages={settings.preferredStreamLanguages}
                onChange={(value) =>
                  void onSettingsChange(
                    { preferredStreamLanguages: value },
                    { tickAfterSave: true },
                  )
                }
              />
            ),
          },
          // Display only, so saving it needs no tick.
          {
            id: "general.drops.completedByRewardFilter",
            scope: scopeOf("completedByRewardFilter"),
            titleKey: "completedByRewardFilterTitle",
            descriptionKey: "completedByRewardFilterDescription",
            render: () => (
              <SettingRow
                title={t("completedByRewardFilterTitle")}
                description={t("completedByRewardFilterDescription")}
                checked={settings.completedByRewardFilter}
                onChange={setFlag("completedByRewardFilter")}
              />
            ),
          },
          // Display and storage only: turning it off deletes the kept
          // campaigns as the setting is saved, with no tick.
          {
            id: "general.drops.keepFinishedCampaigns",
            scope: scopeOf("keepFinishedCampaigns"),
            titleKey: "keepFinishedCampaignsTitle",
            descriptionKey: "keepFinishedCampaignsDescription",
            render: () => (
              <SettingRow
                title={t("keepFinishedCampaignsTitle")}
                description={t("keepFinishedCampaignsDescription")}
                checked={settings.keepFinishedCampaigns}
                onChange={setFlag("keepFinishedCampaigns")}
              />
            ),
          },
          {
            id: "general.drops.forgetExcluded",
            scope: scopeOf("platform"),
            titleKey: "forgetExcludedTitle",
            descriptionKey: "forgetExcludedDescription",
            render: () => (
              <ForgetExcludedCampaignsRow
                // Distinct ids: migration 11 copied the old shared list onto
                // both platforms.
                count={
                  new Set(
                    forgetPlatforms.flatMap((id) => settings.platform[id].excludedCampaignIds),
                  ).size
                }
                onForget={() =>
                  void onSettingsChange(
                    {
                      platform: Object.fromEntries(
                        forgetPlatforms.map((id) => [id, { excludedCampaignIds: [] }]),
                      ),
                    },
                    {
                      tickAfterSave: true,
                      ...(ctx.accountPlatform
                        ? { tickAfterSavePlatforms: [ctx.accountPlatform] }
                        : {}),
                    },
                  )
                }
              />
            ),
          },
        ],
      },
      {
        id: "general.farmingTabs",
        titleKey: "settingsGroupFarmingTabs",
        description: t("farmingTabsDescription"),
        entries: [
          {
            id: "general.farmingTabs.tabless",
            scope: scopeOf("tablessMode"),
            requires: "tabs",
            titleKey: "tablessTitle",
            descriptionKey: "tablessDescription",
            render: () => (
              <SettingRow
                title={t("tablessTitle")}
                description={t("tablessDescription")}
                checked={settings.tablessMode}
                onChange={(value) =>
                  void onSettingsChange({ tablessMode: value }, { tickAfterSave: true })
                }
              />
            ),
          },
          {
            id: "general.farmingTabs.autoClose",
            scope: "all",
            requires: "tabs",
            titleKey: "autoCloseTabsTitle",
            descriptionKey: "autoCloseTabsDescription",
            render: () => (
              <SettingRow
                title={t("autoCloseTabsTitle")}
                description={t("autoCloseTabsDescription")}
                checked={settings.autoCloseFinishedDrops}
                onChange={setFlag("autoCloseFinishedDrops")}
              />
            ),
          },
          {
            id: "general.farmingTabs.mute",
            scope: "all",
            requires: "tabs",
            titleKey: "muteTabsTitle",
            descriptionKey: "muteTabsDescription",
            render: () => (
              <SettingRow
                title={t("muteTabsTitle")}
                description={t("muteTabsDescription")}
                checked={settings.muteFarmingTabs}
                onChange={setFlag("muteFarmingTabs")}
                disabled={tabPlaybackDisabled}
                disabledReason={tabPlaybackDisabledReason}
              />
            ),
          },
          {
            id: "general.farmingTabs.keepUnmuted",
            scope: "all",
            requires: "tabs",
            titleKey: "keepVideosUnmutedTitle",
            descriptionKey: "keepVideosUnmutedDescription",
            render: () => (
              <SettingRow
                title={t("keepVideosUnmutedTitle")}
                description={t("keepVideosUnmutedDescription")}
                checked={settings.keepFarmingVideosUnmuted !== false}
                onChange={setFlag("keepFarmingVideosUnmuted")}
                disabled={tabPlaybackDisabled}
                disabledReason={tabPlaybackDisabledReason}
              />
            ),
          },
          {
            id: "general.farmingTabs.adFocus",
            scope: "all",
            requires: "tabs",
            titleKey: "adFocusTitle",
            descriptionKey: "adFocusDescription",
            render: () => (
              <SelectSettingRow
                title={t("adFocusTitle")}
                description={t("adFocusDescription")}
                value={settings.adFocusMode ?? "window"}
                options={[
                  { value: "none", label: t("off") },
                  { value: "tab", label: t("tabOnly") },
                  { value: "window", label: t("tabAndWindow") },
                ]}
                onChange={(value) => void onSettingsChange({ adFocusMode: value })}
                disabled={tabPlaybackDisabled}
                disabledReason={tabPlaybackDisabledReason}
              />
            ),
          },
        ],
      },
      {
        // Scheduler tuning and diagnostics are one group, not two: each section
        // gets exactly one advanced group, and a lone "Diagnostics" group would
        // hold a single toggle.
        id: "general.advanced",
        titleKey: "settingsGroupAdvanced",
        description: t("advancedDescription"),
        advanced: true,
        entries: [
          {
            id: "general.advanced.pollInterval",
            scope: scopeOf("pollIntervalMinutes"),
            titleKey: "schedulerIntervalTitle",
            descriptionKey: "schedulerIntervalDescription",
            render: () => (
              <NumberSettingRow
                title={t("schedulerIntervalTitle")}
                description={t("schedulerIntervalDescription")}
                value={Math.round(settings.pollIntervalMinutes * 60)}
                min={POLL_INTERVAL_MIN_MINUTES * 60}
                max={POLL_INTERVAL_MAX_MINUTES * 60}
                suffix={t("secondsSuffix")}
                onChange={(value) => void onSettingsChange({ pollIntervalMinutes: value / 60 })}
              />
            ),
          },
          {
            id: "general.advanced.tablessFallbackFailureLimit",
            scope: scopeOf("tablessFallbackFailureLimit"),
            requires: "tabs",
            titleKey: "tablessFallbackFailureLimitTitle",
            descriptionKey: "tablessFallbackFailureLimitDescription",
            render: () => (
              <NumberSettingRow
                title={t("tablessFallbackFailureLimitTitle")}
                description={t("tablessFallbackFailureLimitDescription")}
                value={settings.tablessFallbackFailureLimit}
                min={1}
                max={10}
                suffix={t("failuresSuffix")}
                disabled={!settings.tablessMode}
                disabledReason={t("tablessFallbackFailureLimitDisabledReason")}
                onChange={(value) =>
                  void onSettingsChange(
                    { tablessFallbackFailureLimit: value },
                    { tickAfterSave: true },
                  )
                }
              />
            ),
          },
          {
            id: "general.advanced.kickPageContextRecoverySuccesses",
            scope: "all",
            requires: "tabs",
            titleKey: "kickPageContextRecoverySuccessesTitle",
            descriptionKey: "kickPageContextRecoverySuccessesDescription",
            render: () => (
              <NumberSettingRow
                title={t("kickPageContextRecoverySuccessesTitle")}
                description={t("kickPageContextRecoverySuccessesDescription")}
                value={settings.kickPageContextRecoverySuccesses}
                min={1}
                max={10}
                suffix={t("cyclesSuffix")}
                disabled={!settings.platform.kick.enabled}
                disabledReason={t("kickPageContextRecoverySuccessesDisabledReason")}
                onChange={(value) =>
                  void onSettingsChange(
                    { kickPageContextRecoverySuccesses: value },
                    { tickAfterSave: true },
                  )
                }
              />
            ),
          },
          {
            id: "general.advanced.postClaimHandoff",
            scope: scopeOf("postClaimHandoff"),
            titleKey: "postClaimHandoffTitle",
            descriptionKey: "postClaimHandoffDescription",
            render: () => (
              <SettingRow
                title={t("postClaimHandoffTitle")}
                description={t("postClaimHandoffDescription")}
                checked={settings.postClaimHandoff}
                onChange={setFlag("postClaimHandoff")}
              />
            ),
          },
          {
            id: "general.advanced.postClaimHandoffInterval",
            scope: scopeOf("postClaimHandoffIntervalSeconds"),
            titleKey: "postClaimHandoffIntervalTitle",
            descriptionKey: "postClaimHandoffIntervalDescription",
            render: () => (
              <NumberSettingRow
                title={t("postClaimHandoffIntervalTitle")}
                description={t("postClaimHandoffIntervalDescription")}
                value={settings.postClaimHandoffIntervalSeconds}
                min={1}
                max={30}
                suffix={t("secondsSuffix")}
                disabled={!settings.postClaimHandoff}
                disabledReason={t("postClaimHandoffDescription")}
                onChange={(value) =>
                  void onSettingsChange({ postClaimHandoffIntervalSeconds: value })
                }
              />
            ),
          },
          {
            id: "general.advanced.postClaimHandoffMax",
            scope: scopeOf("postClaimHandoffMaxSeconds"),
            titleKey: "postClaimHandoffMaxTitle",
            descriptionKey: "postClaimHandoffMaxDescription",
            render: () => (
              <NumberSettingRow
                title={t("postClaimHandoffMaxTitle")}
                description={t("postClaimHandoffMaxDescription")}
                value={settings.postClaimHandoffMaxSeconds}
                min={5}
                max={120}
                suffix={t("secondsSuffix")}
                disabled={!settings.postClaimHandoff}
                disabledReason={t("postClaimHandoffDescription")}
                onChange={(value) => void onSettingsChange({ postClaimHandoffMaxSeconds: value })}
              />
            ),
          },
          {
            id: "general.advanced.deadlineSafetyMargin",
            scope: scopeOf("deadlineSafetyMarginMinutes"),
            titleKey: "deadlineSafetyMarginTitle",
            descriptionKey: "deadlineSafetyMarginDescription",
            render: () => (
              <NumberSettingRow
                title={t("deadlineSafetyMarginTitle")}
                description={t("deadlineSafetyMarginDescription")}
                value={settings.deadlineSafetyMarginMinutes}
                min={0}
                max={60}
                suffix={t("minutesSuffix")}
                onChange={(value) =>
                  void onSettingsChange(
                    { deadlineSafetyMarginMinutes: value },
                    { tickAfterSave: true },
                  )
                }
                disabled={!settings.skipUnfinishableRewards}
                disabledReason={t("deadlineSafetyMarginDisabledReason")}
              />
            ),
          },
          {
            id: "general.advanced.diagnosticLogging",
            scope: "all",
            requires: "extensionPreferences",
            titleKey: "diagnosticLoggingTitle",
            descriptionKey: "diagnosticLoggingDescription",
            render: () => (
              <SettingRow
                title={t("diagnosticLoggingTitle")}
                description={t("diagnosticLoggingDescription")}
                checked={settings.diagnosticLogging}
                onChange={setFlag("diagnosticLogging")}
              />
            ),
          },
        ],
      },
    ],
  };

  const platformSection = (platform: Platform): SettingsSectionDef => {
    const details = PLATFORMS[platform];

    const claimEntry: SettingsEntryDef =
      platform === "twitch"
        ? {
            id: "twitch.autoClaimChannelPoints",
            scope: scopeOf("platform"),
            titleKey: "autoClaimChannelPointsTitle",
            descriptionKey: "autoClaimChannelPointsDescription",
            render: () => (
              <SettingRow
                title={t("autoClaimChannelPointsTitle")}
                description={t("autoClaimChannelPointsDescription")}
                checked={settings.platform.twitch.autoClaimChannelPoints}
                onChange={(value) =>
                  void onSettingsChange({ platform: { twitch: { autoClaimChannelPoints: value } } })
                }
              />
            ),
          }
        : {
            id: "kick.autoClaimChallenges",
            scope: scopeOf("platform"),
            titleKey: "autoClaimChallengesTitle",
            descriptionKey: "autoClaimChallengesDescription",
            render: () => (
              <SettingRow
                tourId="kick-challenges"
                title={t("autoClaimChallengesTitle")}
                description={t("autoClaimChallengesDescription")}
                checked={settings.platform.kick.autoClaimChallenges}
                onChange={(value) =>
                  void onSettingsChange({ platform: { kick: { autoClaimChallenges: value } } })
                }
              />
            ),
          };

    const raidEntries: SettingsEntryDef[] =
      platform === "twitch"
        ? [
            {
              id: "twitch.joinRaids",
              scope: scopeOf("platform"),
              titleKey: "joinRaidsTitle",
              descriptionKey: "joinRaidsDescription",
              render: () => (
                <SettingRow
                  title={t("joinRaidsTitle")}
                  description={t("joinRaidsDescription")}
                  checked={settings.platform.twitch.joinRaids}
                  onChange={(value) => void platformPatch("twitch", { joinRaids: value })}
                />
              ),
            },
          ]
        : [];

    // Kick presence needs the Chrome offscreen relay (#754); on a host
    // without it the background warns once that the setting has no effect.
    const chatEntry: SettingsEntryDef = {
      id: `${platform}.alwaysEnterChat`,
      scope: scopeOf("platform"),
      titleKey: "alwaysEnterChatTitle",
      descriptionKey: "alwaysEnterChatDescription",
      render: () => (
        <SettingRow
          title={t("alwaysEnterChatTitle")}
          description={t("alwaysEnterChatDescription")}
          checked={settings.platform[platform].alwaysEnterChat === true}
          onChange={(value) =>
            void onSettingsChange(
              { platform: { [platform]: { alwaysEnterChat: value } } },
              { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
            )
          }
        />
      ),
    };

    const secondChannelEntries: SettingsEntryDef[] =
      platform === "twitch"
        ? [
            {
              id: "twitch.watchlistSecondChannel",
              scope: scopeOf("platform"),
              titleKey: "watchlistSecondChannelTitle",
              descriptionKey: "watchlistSecondChannelDescription",
              render: () => (
                <SettingRow
                  title={t("watchlistSecondChannelTitle")}
                  description={t("watchlistSecondChannelDescription")}
                  checked={settings.platform.twitch.watchlistSecondChannel}
                  onChange={(value) =>
                    void onSettingsChange({
                      platform: { twitch: { watchlistSecondChannel: value } },
                    })
                  }
                />
              ),
            },
          ]
        : [];

    // For the goals set on the Watchlist's rows.
    const pointGoalEntries: SettingsEntryDef[] = [
      {
        id: `${platform}.deprioritizeCompletedGoals`,
        scope: scopeOf("platform"),
        titleKey: "deprioritizeCompletedGoalsTitle",
        descriptionKey: "deprioritizeCompletedGoalsDescription",
        render: () => (
          <SettingRow
            title={t("deprioritizeCompletedGoalsTitle")}
            description={t("deprioritizeCompletedGoalsDescription")}
            checked={settings.platform[platform].deprioritizeCompletedGoals === true}
            onChange={(value) =>
              void onSettingsChange(
                { platform: { [platform]: { deprioritizeCompletedGoals: value } } },
                { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
              )
            }
          />
        ),
      },
    ];

    // The same setting as the one at the top of the Watchlist's Streaks tab.
    const streakChoice = watchStreakChoiceFor(settings, platform);
    const streakEntries: SettingsEntryDef[] = streakChoice
      ? [
          {
            id: `${platform}.watchStreakDefault`,
            scope: scopeOf("platform"),
            titleKey: "watchStreakDefaultTitle",
            descriptionKey: "watchStreakDefaultDescription",
            searchKeys: Object.values(WATCH_STREAK_DEFAULT_KEYS),
            render: () => (
              <SelectSettingRow<WatchStreakDefault>
                title={t("watchStreakDefaultTitle")}
                description={t("watchStreakDefaultDescription")}
                value={streakChoice.watchStreakDefault}
                options={WATCH_STREAK_DEFAULTS.map((value) => ({
                  value,
                  label: t(WATCH_STREAK_DEFAULT_KEYS[value]),
                }))}
                onChange={(watchStreakDefault) =>
                  void onSettingsChange({
                    platform: { [platform]: { watchStreakDefault } },
                  } as SettingsPatch)
                }
              />
            ),
          },
        ]
      : [];

    // The same setting as the Queue's reward filter menu, with the unlinked
    // choice, which also decides which of this platform's campaigns are
    // farmed. The kinds grid is always shown: even Kick's one kind is chosen
    // per Queue group (#932).
    const platformSettings = settings.platform[platform];
    const rewardFilter = platformSettings.rewardFilter;
    const showSubscriptions =
      ctx.showSubscriptionChoice?.[platform] === true || rewardFilter.subscriptions !== "include";
    const rewardEntries: SettingsEntryDef[] = [
      {
        id: `${platform}.rewards.campaigns`,
        scope: scopeOf("platform"),
        titleKey: "campaignModeTitle",
        descriptionKey: "campaignModeDescription",
        searchKeys: ["campaignModeAll", "campaignModePicked"],
        render: () => (
          <div className="py-2.5">
            <CampaignModeField
              value={platformSettings.campaignMode}
              onChange={(mode) => ctx.onCampaignModeChange?.(platform, mode)}
            />
          </div>
        ),
      },
      {
        id: `${platform}.rewards.filter`,
        scope: scopeOf("platform"),
        titleKey: "rewardKindsTitle",
        descriptionKey: "rewardKindsDescription",
        searchKeys: [
          "rewardKindItem",
          "rewardKindBadge",
          "rewardKindEmote",
          "rewardGroupPinned",
          "rewardGroupFavourite",
          "rewardGroupOther",
          "subscriptionRewardsTitle",
          "subscriptionRewardsDescription",
          "subscriptionModeInclude",
          "subscriptionModeSkip",
          "subscriptionModeOnly",
        ],
        render: () => (
          <div className="py-2.5">
            <RewardFilterFields
              platform={platform}
              filter={rewardFilter}
              showSubscriptions={showSubscriptions}
              onChange={(next) => void platformPatch(platform, { rewardFilter: next })}
            />
          </div>
        ),
      },
    ];
    rewardEntries.push({
      id: `${platform}.rewards.unlinked`,
      scope: scopeOf("platform"),
      titleKey: "unlinkedCampaignsTitle",
      descriptionKey: "unlinkedCampaignsDescription",
      searchKeys: ["unlinkedModeInclude", "unlinkedModeSkip", "unlinkedModeLast"],
      render: () => (
        <div className="py-2.5">
          <UnlinkedCampaignsField
            value={platformSettings.unlinkedCampaigns}
            onChange={(next) => void platformPatch(platform, { unlinkedCampaigns: next })}
          />
        </div>
      ),
    });
    // Only Twitch has rewards earned once a day (#1118), so only Twitch can
    // trade one against a campaign about to end.
    if (platform === "twitch")
      rewardEntries.push({
        id: "twitch.rewards.endingBeforeDailyRewards",
        scope: scopeOf("platform"),
        titleKey: "endingBeforeDailyRewardsTitle",
        descriptionKey: "endingBeforeDailyRewardsDescription",
        render: () => (
          <SettingRow
            title={t("endingBeforeDailyRewardsTitle")}
            description={t("endingBeforeDailyRewardsDescription")}
            checked={settings.platform.twitch.endingBeforeDailyRewards}
            onChange={(value) => void platformPatch("twitch", { endingBeforeDailyRewards: value })}
          />
        ),
      });

    const groups: SettingsGroupDef[] = [
      {
        id: `${platform}.watchSourcePriority`,
        titleKey: "watchSourcePriorityTitle",
        entries: [
          {
            id: `${platform}.watchSourcePriority.order`,
            scope: scopeOf("platform"),
            titleKey: "watchSourcePriorityTitle",
            descriptionKey: "watchSourcePriorityDescription",
            searchKeys: DEFAULT_WATCH_SOURCE_PRIORITY[platform]
              .filter((source) => watchSourceShown(source, capabilities))
              .map((source) => WATCH_SOURCE_NAME_KEYS[source]),
            render: () => (
              <WatchSourcePriority
                platform={platform}
                value={settings.platform[platform].watchSourcePriority}
                onChange={(watchSourcePriority) => platformPatch(platform, { watchSourcePriority })}
              />
            ),
          },
        ],
      },
      {
        id: `${platform}.rewards`,
        titleKey: "rewardFilterTitle",
        description: t("rewardFilterDescription", details.label),
        entries: rewardEntries,
      },
      {
        id: `${platform}.categories`,
        titleKey: "settingsGroupCategories",
        // Which games are farmed, ranked or blocked is the Games view's job;
        // Settings points there rather than keeping a second editor. The search
        // keys keep every word that used to find the editor finding this row.
        entries: [
          {
            id: `${platform}.categories.games`,
            scope: scopeOf("platform"),
            titleKey: "settingsGamesPointerTitle",
            descriptionKey: "settingsGamesPointerDescription",
            descriptionSubstitution: details.label,
            searchKeys: [
              "categoryModeTitle",
              "categoryModeDescription",
              "categoryModeAll",
              "categoryModeInclude",
              "gamesBlocked",
              "gamesStarHint",
              "navGames",
            ],
            render: () => (
              <SettingsLinkRow
                title={t("settingsGamesPointerTitle")}
                description={t("settingsGamesPointerDescription", details.label)}
                action={t("settingsGamesPointerAction")}
                onClick={() => ctx.onOpenGames?.(platform)}
              />
            ),
          },
        ],
      },
      {
        id: `${platform}.channels`,
        titleKey: "settingsGroupExcludedChannels",
        description: t("excludedChannelsDescription"),
        badge: (
          <Pill tone="outline">{(settings.platform[platform].excludedChannels ?? []).length}</Pill>
        ),
        entries: [
          {
            id: `${platform}.channels.excluded`,
            scope: scopeOf("platform"),
            titleKey: "excludedChannelsTitle",
            descriptionKey: "excludedChannelsDescription",
            render: () => (
              <PlatformExcludedChannels
                platform={platform}
                settings={settings}
                onExcludedChannelsChange={(excludedChannels) =>
                  void platformPatch(platform, { excludedChannels })
                }
              />
            ),
          },
        ],
      },
    ];

    // Both platforms end in one advanced group with the same title, so the two
    // platform sections read the same way. It is named "Advanced &
    // compatibility" rather than the General section's plain "Advanced" so the
    // two are told apart on sight: General tunes the scheduler, this one tunes
    // one platform. The subtitle is per-platform because the contents differ —
    // Twitch adds two farming toggles and has three compatibility components to
    // Kick's two — and three sections sharing one subtitle read as the same
    // section repeated. Twitch's group exists whether or not a compatibility
    // registry was supplied; Kick's holds the compatibility editor alone.
    const advancedEntries: SettingsEntryDef[] =
      platform === "twitch"
        ? [
            {
              id: "twitch.advanced.channelPointsPushClaim",
              scope: scopeOf("platform"),
              titleKey: "channelPointsPushClaimTitle",
              descriptionKey: "channelPointsPushClaimDescription",
              render: () => (
                <SettingRow
                  title={t("channelPointsPushClaimTitle")}
                  description={t("channelPointsPushClaimDescription")}
                  checked={settings.platform.twitch.channelPointsPushClaim}
                  onChange={(value) =>
                    void platformPatch("twitch", { channelPointsPushClaim: value })
                  }
                  disabled={!settings.platform.twitch.autoClaimChannelPoints}
                  disabledReason={t("autoClaimChannelPointsDescription")}
                />
              ),
            },
            {
              id: "twitch.advanced.strictCampaignAvailability",
              scope: scopeOf("platform"),
              titleKey: "strictCampaignAvailabilityTitle",
              descriptionKey: "strictCampaignAvailabilityDescription",
              render: () => (
                <SettingRow
                  title={t("strictCampaignAvailabilityTitle")}
                  description={t("strictCampaignAvailabilityDescription")}
                  checked={settings.platform.twitch.strictCampaignAvailability}
                  onChange={(value) =>
                    void platformPatch("twitch", { strictCampaignAvailability: value })
                  }
                />
              ),
            },
          ]
        : [];

    if (ctx.compatibilityRegistry && ctx.compatibilityResolution) {
      const compatibilityRegistry = ctx.compatibilityRegistry;
      const compatibilityResolution = ctx.compatibilityResolution;
      advancedEntries.push({
        id: `${platform}.compatibility.rows`,
        scope: scopeOf("compatibility"),
        titleKey: "compatibilitySectionTitle",
        descriptionKey: "compatibilitySectionDescription",
        render: () => (
          <PlatformCompatibilitySettings
            platform={platform}
            settings={settings.compatibility}
            registry={compatibilityRegistry}
            resolution={compatibilityResolution}
            onChange={(patch) => void onSettingsChange(patch)}
          />
        ),
      });
    }

    if (advancedEntries.length > 0) {
      groups.push({
        id: `${platform}.advanced`,
        titleKey: "settingsGroupPlatformAdvanced",
        description: t(
          platform === "twitch" ? "twitchAdvancedDescription" : "kickAdvancedDescription",
        ),
        advanced: true,
        entries: advancedEntries,
      });
    }

    return {
      id: platform,
      description: t(platform === "twitch" ? "twitchSectionDescription" : "kickSectionDescription"),
      rows: [
        claimEntry,
        ...raidEntries,
        ...streakEntries,
        ...secondChannelEntries,
        ...pointGoalEntries,
        chatEntry,
      ],
      groups,
    };
  };

  // The host's groups follow Appearance.
  const afterAppearance =
    general.groups.findIndex((group) => group.id === "general.appearance") + 1;
  general.groups.splice(
    afterAppearance,
    0,
    ...(ctx.hostGroups ?? []).map(({ descriptionKey, ...group }) => ({
      ...group,
      ...(descriptionKey ? { description: t(descriptionKey) } : {}),
      // The host keeps them itself, so they belong to no account.
      entries: group.entries.map((entry) => ({ ...entry, scope: "all" as const })),
    })),
  );

  return withHostCapabilities(
    [general, platformSection("twitch"), platformSection("kick")],
    capabilities,
  );
}

// Drops every entry whose capability the host lacks, then any group left
// empty. Platform sections stay: their rows hold no host-specific settings.
function withHostCapabilities(
  sections: SettingsSectionDef[],
  capabilities: Readonly<PopupHostCapabilities>,
): SettingsSectionDef[] {
  const supported = (entry: SettingsEntryDef) => !entry.requires || capabilities[entry.requires];
  return sections.map((section) => ({
    ...section,
    rows: section.rows.filter(supported),
    groups: section.groups
      .map((group) => ({ ...group, entries: group.entries.filter(supported) }))
      .filter((group) => group.entries.length > 0),
  }));
}

/** The part of the page shown for `scope` while `platform`'s account is viewed.
 * The other platform's account is in neither scope. */
export function settingsInScope(
  sections: SettingsSectionDef[],
  scope: ShownScope,
  platform: Platform,
): SettingsSectionDef[] {
  const shown = (entry: SettingsEntryDef) => entry.scope === scope;
  // A description lists what the whole section or group holds, so it goes when
  // any of that does.
  const describedWhole = (description: string | undefined, whole: boolean) =>
    whole && description ? { description } : {};
  return sections
    .filter((section) => scope === "all" || section.id === "general" || section.id === platform)
    .map(({ description, ...section }) => {
      const rows = section.rows.filter(shown);
      const groups = section.groups
        .map(({ description: groupDescription, ...group }) => ({
          ...group,
          entries: group.entries.filter(shown),
          ...describedWhole(groupDescription, group.entries.every(shown)),
        }))
        .filter((group) => group.entries.length > 0);
      const whole =
        rows.length === section.rows.length
        && section.groups.every(({ entries }) => entries.every(shown));
      return { ...section, rows, groups, ...describedWhole(description, whole) };
    })
    .filter((section) => section.rows.length + section.groups.length > 0);
}
