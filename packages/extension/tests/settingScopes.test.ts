import { PLATFORMS } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  ACCOUNT_SETTING_KEYS,
  SETTING_SCOPES,
  accountHasSetting,
  accountOwnSettings,
  accountSettingOwner,
  splitSettingsPatch,
  type AccountSettingKey,
} from "@lurkloot/shared/settingScopes";
import { describe, expect, it } from "vitest";

const keysWith = (scope: string) =>
  Object.entries(SETTING_SCOPES)
    .filter(([, value]) => value === scope)
    .map(([key]) => key)
    .sort();

describe("setting scopes", () => {
  it("matches the design's two columns", () => {
    expect(keysWith("account")).toEqual(
      [
        "autoClaim",
        "deadlineSafetyMarginMinutes",
        "platform",
        "preferKnownChannels",
        "preferredStreamLanguages",
        "completedByRewardFilter",
        "keepFinishedCampaigns",
        "priorityMode",
        "skipUnfinishableRewards",
        "twitchExtensions",
      ].sort(),
    );
    expect(keysWith("all")).toEqual(
      [
        "compatibility",
        "criticalFailurePromptEnabled",
        "notifications",
        "notifyNoDropsLeft",
        "notifyChannelPointGoals",
        "notifyProblems",
        "notifyRewardEarned",
        "notifyRewardEarnedFavouritesOnly",
        "offlineRetryLimit",
        "pollIntervalMinutes",
        "postClaimHandoff",
        "postClaimHandoffIntervalSeconds",
        "postClaimHandoffMaxSeconds",
        "watchPauseSchedule",
      ].sort(),
    );
    expect(keysWith("extension")).toEqual(
      [
        "autoStartDropFarming",
        "pauseOnManualWatch",
        "tablessFallbackFailureLimit",
        "tablessMode",
      ].sort(),
    );
    expect(keysWith("old-layout")).toEqual(["idleWatchlistFallbackOnly"]);
  });

  it("lists the account keys without platform", () => {
    expect([...ACCOUNT_SETTING_KEYS].sort()).toEqual(
      keysWith("account").filter((key) => key !== "platform"),
    );
  });

  it("gives twitchExtensions to Twitch accounts only", () => {
    expect(accountHasSetting("twitch", "twitchExtensions")).toBe(true);
    expect(accountHasSetting("kick", "twitchExtensions")).toBe(false);
    for (const key of ACCOUNT_SETTING_KEYS) {
      if (key !== "twitchExtensions") {
        for (const platform of PLATFORMS) expect(accountHasSetting(platform, key)).toBe(true);
      }
    }
  });

  it("picks the account's own settings", () => {
    const own = accountOwnSettings(DEFAULT_SETTINGS);
    expect(Object.keys(own).sort()).toEqual([...ACCOUNT_SETTING_KEYS].sort());
    expect(own.autoClaim).toBe(DEFAULT_SETTINGS.autoClaim);
  });

  it("splits a patch by scope", () => {
    expect(
      splitSettingsPatch({
        autoClaim: false,
        pollIntervalMinutes: 3,
        platform: { kick: { enabled: false } },
      }),
    ).toEqual({
      platform: { kick: { enabled: false } },
      account: { autoClaim: false },
      all: { pollIntervalMinutes: 3 },
    });
  });

  it("sends keys outside the table to all", () => {
    expect(splitSettingsPatch({ languageOverride: "es" })).toEqual({
      account: {},
      all: { languageOverride: "es" },
    });
  });

  it("adds no keys the patch lacks", () => {
    const split = splitSettingsPatch({ autoClaim: true });
    expect("platform" in split).toBe(false);
    expect("platform" in splitSettingsPatch({ platform: undefined })).toBe(false);
    expect(split.all).toEqual({});
    expect(Object.keys(splitSettingsPatch({}))).toEqual(["account", "all"]);
  });

  it("gives a setting to the account it is edited for, and Twitch Extensions to Twitch", () => {
    expect(accountSettingOwner("autoClaim", "kick")).toBe("kick");
    expect(accountSettingOwner("autoClaim", undefined)).toBeUndefined();
    expect(accountSettingOwner("twitchExtensions", "kick")).toBe("twitch");
    expect(accountSettingOwner("twitchExtensions", undefined)).toBe("twitch");
  });

  it("keeps platform entries flat: none shares a name with an account key", () => {
    const accountKeys = new Set<string>(ACCOUNT_SETTING_KEYS satisfies AccountSettingKey[]);
    for (const platform of PLATFORMS) {
      for (const key of Object.keys(DEFAULT_SETTINGS.platform[platform])) {
        expect(accountKeys.has(key)).toBe(false);
      }
    }
  });
});
