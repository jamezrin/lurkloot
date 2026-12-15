import { type ExtensionSettings, PLATFORMS, type Platform } from "@lurkloot/shared/models";
import { applySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import {
  ACCOUNT_SETTING_KEYS,
  type AccountOwnSettings,
  accountOwnSettings,
  type AccountSettingKey,
  accountSettingOwner,
  splitSettingsPatch,
} from "@lurkloot/shared/settingScopes";

export interface StoredSettings {
  settings: ExtensionSettings;
  // Set where each account has its own values. `settings` has values for the
  // same keys, but of no account in particular: read them through settingsOf.
  accountSettings?: Record<Platform, AccountOwnSettings>;
}

// The settings of a snapshot, without the rest of it. A host with one value for
// both platforms gets no `accountSettings` key, not even an undefined one.
export function storedSettings({ settings, accountSettings }: StoredSettings): StoredSettings {
  return accountSettings ? { settings, accountSettings } : { settings };
}

// What the views of one platform read. Without accountSettings, `settings`
// itself, so the extension renders exactly as before. Twitch Extensions are
// Twitch's on either view.
export function settingsOf(
  { settings, accountSettings }: StoredSettings,
  platform: Platform,
): ExtensionSettings {
  if (!accountSettings) return settings;
  const own: Partial<Record<AccountSettingKey, unknown>> = {};
  for (const key of ACCOUNT_SETTING_KEYS)
    own[key] = accountSettings[accountSettingOwner(key, platform)][key];
  return { ...settings, ...(own as AccountOwnSettings) };
}

// An edit applied before the host answers, to the account it was made for.
export function withSettingsEdit(
  { settings, accountSettings }: StoredSettings,
  patch: SettingsPatch,
  platform: Platform,
): StoredSettings {
  if (!accountSettings) return { settings: applySettingsPatch(settings, patch) };
  const { platform: blocks, account, all } = splitSettingsPatch(patch);
  const edited = { ...accountSettings };
  for (const owner of PLATFORMS) {
    const own = Object.entries(account).filter(
      ([key]) => accountSettingOwner(key as AccountSettingKey, platform) === owner,
    );
    if (own.length > 0)
      edited[owner] = accountOwnSettings(
        applySettingsPatch({ ...settings, ...accountSettings[owner] }, Object.fromEntries(own)),
      );
  }
  return {
    settings: applySettingsPatch(settings, { ...all, ...(blocks ? { platform: blocks } : {}) }),
    accountSettings: edited,
  };
}
