import type { Platform } from "@lurkloot/shared/models";
import { applySettingsPatch, DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { accountOwnSettings } from "@lurkloot/shared/settingScopes";
import { describe, expect, it } from "vitest";
import {
  accountsEdited,
  settingsOf,
  storedSettings,
  type StoredSettings,
  withSettingsEdit,
} from "../../ui/src/accountSettings";

const defaults = accountOwnSettings(DEFAULT_SETTINGS);

// Twitch and Kick differ in `autoClaim`, and `settings` has yet another mix, as
// a host's snapshot takes its per-account values from either account.
function stored(): StoredSettings {
  return {
    settings: applySettingsPatch(DEFAULT_SETTINGS, {
      pollIntervalMinutes: 7,
      autoClaim: false,
      priorityMode: "lowest_availability",
    }),
    accountSettings: {
      twitch: {
        ...defaults,
        twitchExtensions: {
          ...defaults.twitchExtensions,
          nopixel: { enabled: true, autoOpenPacks: true },
        },
      },
      kick: { ...defaults, autoClaim: false, deadlineSafetyMarginMinutes: 9 },
    },
  };
}
const single = (): StoredSettings => ({ settings: stored().settings });

describe("the settings a platform's views read", () => {
  it.each(["twitch", "kick"] as const)(
    "are the stored object itself for %s without settings per account",
    (platform) => {
      const value = single();
      expect(settingsOf(value, platform)).toBe(value.settings);
    },
  );

  it("take each account's own values and the shared ones", () => {
    const value = stored();
    const twitch = settingsOf(value, "twitch");
    const kick = settingsOf(value, "kick");
    expect(twitch.autoClaim).toBe(true);
    expect(kick.autoClaim).toBe(false);
    expect(twitch.priorityMode).toBe("ending_soonest");
    expect(kick.deadlineSafetyMarginMinutes).toBe(9);
    for (const settings of [twitch, kick]) {
      expect(settings.pollIntervalMinutes).toBe(7);
      expect(settings.platform).toBe(value.settings.platform);
    }
  });

  it("show Twitch's extensions on Kick too, as no Kick account has any", () => {
    const value = stored();
    expect(settingsOf(value, "kick").twitchExtensions).toBe(
      value.accountSettings!.twitch.twitchExtensions,
    );
  });
});

describe("an edit to the stored settings", () => {
  it("reaches only the account it was made for", () => {
    const value = stored();
    const next = withSettingsEdit(
      { ...value, accountSettings: { twitch: defaults, kick: defaults } },
      { autoClaim: false },
      "kick",
    );
    expect(next.accountSettings?.kick.autoClaim).toBe(false);
    expect(next.accountSettings?.twitch).toEqual(defaults);
    expect(next.settings).toEqual(value.settings);
  });

  it("reaches every account with a shared setting and a platform's block", () => {
    const value = stored();
    const next = withSettingsEdit(
      value,
      {
        autoClaim: true,
        pollIntervalMinutes: 3,
        platform: { twitch: { watchlistChannels: ["shroud"] } },
      },
      "kick",
    );
    for (const platform of ["twitch", "kick"] as Platform[]) {
      const settings = settingsOf(next, platform);
      expect(settings.autoClaim).toBe(true);
      expect(settings.pollIntervalMinutes).toBe(3);
      expect(settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    }
    expect(next.accountSettings?.twitch).toEqual(value.accountSettings?.twitch);
  });

  it("merges a Twitch Extension's option into Twitch's account from either view", () => {
    for (const platform of ["twitch", "kick"] as Platform[]) {
      const value = stored();
      const next = withSettingsEdit(
        value,
        { twitchExtensions: { nopixel: { autoOpenPacks: false } } },
        platform,
      );
      expect(next.accountSettings?.twitch.twitchExtensions.nopixel).toEqual({
        enabled: true,
        autoOpenPacks: false,
      });
      expect(next.accountSettings?.kick).toEqual(value.accountSettings?.kick);
    }
  });

  it("is the plain patch without settings per account, and adds no accounts", () => {
    const value = single();
    const patch = { autoClaim: true, pollIntervalMinutes: 3 };
    expect(withSettingsEdit(value, patch, "kick")).toEqual({
      settings: applySettingsPatch(value.settings, patch),
    });
    expect(Object.keys(withSettingsEdit(value, patch, "kick"))).toEqual(["settings"]);
    expect(Object.keys(storedSettings({ ...value, accountSettings: undefined }))).toEqual([
      "settings",
    ]);
  });
});

describe("the accounts an edit of their own settings is for", () => {
  it("are the one on screen, and Twitch for its extensions", () => {
    expect(accountsEdited({ priorityMode: "ending_soonest" }, "kick")).toEqual(["kick"]);
    expect(accountsEdited({ twitchExtensions: {} }, "kick")).toEqual(["twitch"]);
    expect(accountsEdited({ autoClaim: true, twitchExtensions: {} }, "kick")).toEqual([
      "twitch",
      "kick",
    ]);
  });

  it("are not said when the edit changes anything else", () => {
    expect(accountsEdited({ autoClaim: true, pollIntervalMinutes: 3 }, "kick")).toBeUndefined();
    expect(accountsEdited({ autoClaim: true, platform: { kick: {} } }, "kick")).toBeUndefined();
    expect(accountsEdited({}, "kick")).toBeUndefined();
  });
});
