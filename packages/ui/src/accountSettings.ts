import { type ExtensionSettings, PLATFORMS, type Platform } from "@lurkloot/shared/models";
import type { AccountKeys } from "@lurkloot/shared/messages";
import type { NotificationChannelId } from "@lurkloot/shared/notificationChannels";
import {
  applySettingsPatch,
  DEFAULT_ENGINE_SETTINGS,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import {
  ACCOUNT_SETTING_KEYS,
  accountHasSetting,
  type AccountOwnSettings,
  accountOwnSettings,
  type AccountSettingKey,
  accountSettingOwner,
  SETTING_SCOPES,
  splitSettingsPatch,
} from "@lurkloot/shared/settingScopes";

/** Whose settings the page shows: the viewed account's, or everyone's. */
export type ShownScope = "account" | "all";

export interface StoredSettings {
  settings: ExtensionSettings;
  // Set where each account has its own values. `settings` has values for the
  // same keys, but of no account in particular: read them through settingsOf.
  accountSettings?: Record<Platform, AccountOwnSettings>;
  // Whose these are, beside `accountSettings`.
  accountKeys?: AccountKeys;
}

// The settings of a snapshot, without the rest of it. A host with one value for
// both platforms gets no `accountSettings` key, not even an undefined one.
export function storedSettings({
  settings,
  accountSettings,
  accountKeys,
}: StoredSettings): StoredSettings {
  return {
    settings,
    ...(accountSettings ? { accountSettings } : {}),
    ...(accountKeys ? { accountKeys } : {}),
  };
}

// Whether two snapshots show the same accounts. Where they do not, nothing held
// of the one is true of the other.
export function showsSameAccounts(left: StoredSettings, right: StoredSettings): boolean {
  return PLATFORMS.every(
    (platform) => left.accountKeys?.[platform] === right.accountKeys?.[platform],
  );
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

// An edit applied before the host answers, to the account it was made for:
// `madeFor` are the accounts shown then. Where the platform has another one by
// now, the edit's part for it is left out.
export function withSettingsEdit(
  stored: StoredSettings,
  patch: SettingsPatch,
  platform: Platform,
  madeFor: AccountKeys | undefined = stored.accountKeys,
): StoredSettings {
  const { settings, accountSettings, accountKeys } = stored;
  if (!accountSettings) return { settings: applySettingsPatch(settings, patch) };
  const { platform: blocks, account, all } = splitSettingsPatch(patch);
  const edited = { ...accountSettings };
  const owners = PLATFORMS.filter((owner) => madeFor?.[owner] === accountKeys?.[owner]);
  const ownBlocks = Object.fromEntries(
    owners.flatMap((owner) => (blocks?.[owner] ? [[owner, blocks[owner]]] : [])),
  );
  for (const owner of owners) {
    const own = Object.entries(account).filter(
      ([key]) => accountSettingOwner(key as AccountSettingKey, platform) === owner,
    );
    if (own.length > 0)
      edited[owner] = accountOwnSettings(
        applySettingsPatch({ ...settings, ...accountSettings[owner] }, Object.fromEntries(own)),
      );
  }
  return {
    ...stored,
    settings: applySettingsPatch(settings, { ...all, platform: ownBlocks }),
    accountSettings: edited,
  };
}

/** The edit that puts every setting of a scope back to its default. The keys come
 * from the scope table and the defaults, so a new setting is reset too.
 *
 * An account's `enabled` is not in it: a reset neither starts nor stops farming.
 * `managed` are the notification fields the host sets itself. The host refuses
 * a patch that holds one. */
export function resetPatch(
  scope: ShownScope,
  platform: Platform,
  managed: Partial<Record<NotificationChannelId, readonly string[]>> = {},
): SettingsPatch {
  // The patch becomes the page's own settings, so it must not share the defaults.
  const defaults = structuredClone(DEFAULT_ENGINE_SETTINGS);
  if (scope === "account") {
    const { enabled: _enabled, ...block } = defaults.platform[platform];
    const own = ACCOUNT_SETTING_KEYS.filter((key) => accountHasSetting(platform, key));
    return {
      ...Object.fromEntries(own.map((key) => [key, defaults[key]])),
      platform: { [platform]: block },
    };
  }
  const shared = (Object.keys(SETTING_SCOPES) as (keyof typeof SETTING_SCOPES)[]).filter(
    (key) => SETTING_SCOPES[key] === "all",
  );
  return {
    ...Object.fromEntries(shared.map((key) => [key, defaults[key]])),
    notifications: Object.fromEntries(
      Object.entries(defaults.notifications).map(([id, config]) => [
        id,
        Object.fromEntries(
          Object.entries(config).filter(
            ([field]) => !managed[id as NotificationChannelId]?.includes(field),
          ),
        ),
      ]),
    ),
  };
}
