import { type EngineSettings, PLATFORMS, type Platform } from "./models";
import type { SettingsPatch } from "./settings";

// "account": each account has its own. "all": one value for every account.
// "extension": the CLI pins it. "old-layout": read from old configs only.
export type SettingScope = "account" | "all" | "extension" | "old-layout";

// Typed over EngineSettings so a new engine setting without a scope fails the
// typecheck. `platform` is "account", but an account entry is flat, so its
// keys sit beside the others and `platform` itself is not an AccountSettingKey.
export const SETTING_SCOPES = {
  autoClaim: "account",
  tablessMode: "extension",
  pauseOnManualWatch: "extension",
  notifyRewardEarned: "all",
  notifyRewardEarnedFavouritesOnly: "all",
  notifyNoDropsLeft: "all",
  notifyChannelPointGoals: "all",
  notifyProblems: "all",
  autoStartDropFarming: "extension",
  idleWatchlistFallbackOnly: "old-layout",
  preferKnownChannels: "account",
  preferredStreamLanguages: "account",
  completedByRewardFilter: "account",
  keepFinishedCampaigns: "account",
  priorityMode: "account",
  platform: "account",
  compatibility: "all",
  twitchExtensions: "account",
  offlineRetryLimit: "all",
  tablessFallbackFailureLimit: "extension",
  pollIntervalMinutes: "all",
  postClaimHandoff: "all",
  postClaimHandoffIntervalSeconds: "all",
  postClaimHandoffMaxSeconds: "all",
  skipUnfinishableRewards: "account",
  deadlineSafetyMarginMinutes: "account",
  criticalFailurePromptEnabled: "all",
  watchPauseSchedule: "all",
  notifications: "all",
} as const satisfies { readonly [K in keyof EngineSettings]: SettingScope };

export type AccountSettingKey = Exclude<
  {
    [K in keyof typeof SETTING_SCOPES]: (typeof SETTING_SCOPES)[K] extends "account" ? K : never;
  }[keyof typeof SETTING_SCOPES],
  "platform"
>;

export type AccountOwnSettings = Pick<EngineSettings, AccountSettingKey>;

export const ACCOUNT_SETTING_KEYS = (
  Object.keys(SETTING_SCOPES) as (keyof EngineSettings)[]
).filter(
  (key): key is AccountSettingKey => key !== "platform" && SETTING_SCOPES[key] === "account",
);

// `twitchExtensions` belongs to Twitch accounts only.
const ACCOUNT_SETTING_PLATFORMS: Partial<Record<AccountSettingKey, readonly Platform[]>> = {
  twitchExtensions: ["twitch"],
};

export function accountHasSetting(platform: Platform, key: AccountSettingKey): boolean {
  const platforms = ACCOUNT_SETTING_PLATFORMS[key];
  return platforms === undefined || platforms.includes(platform);
}

// Whose value an edit made for `platform`'s account changes. A setting that only
// one platform's accounts have says itself whose it is.
export function accountSettingOwner(key: AccountSettingKey, platform: Platform): Platform;
export function accountSettingOwner(
  key: AccountSettingKey,
  platform: Platform | undefined,
): Platform | undefined;
export function accountSettingOwner(
  key: AccountSettingKey,
  platform: Platform | undefined,
): Platform | undefined {
  const owners = PLATFORMS.filter((each) => accountHasSetting(each, key));
  return owners.length === 1 ? owners[0] : platform;
}

export function accountOwnSettings(settings: EngineSettings): AccountOwnSettings {
  const own: Partial<Record<AccountSettingKey, unknown>> = {};
  for (const key of ACCOUNT_SETTING_KEYS) own[key] = settings[key];
  return own as AccountOwnSettings;
}

// Sends each key of a patch to its place. Only the patch's own keys appear,
// and `platform` is left out when the patch has none.
export function splitSettingsPatch(patch: SettingsPatch): {
  platform?: SettingsPatch["platform"];
  account: SettingsPatch;
  all: SettingsPatch;
} {
  const account: Record<string, unknown> = {};
  const all: Record<string, unknown> = {};
  const result: {
    platform?: SettingsPatch["platform"];
    account: SettingsPatch;
    all: SettingsPatch;
  } = {
    account,
    all,
  };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "platform") {
      if (value !== undefined) result.platform = value as SettingsPatch["platform"];
    } else if (
      Object.hasOwn(SETTING_SCOPES, key)
      && SETTING_SCOPES[key as keyof typeof SETTING_SCOPES] === "account"
    ) {
      account[key] = value;
    } else {
      all[key] = value;
    }
  }
  return result;
}
