import type { AccountKeys } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { applySettingsPatch, DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { accountOwnSettings, SETTING_SCOPES } from "@lurkloot/shared/settingScopes";
import {
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
} from "@lurkloot/shared/notificationChannels";
import { describe, expect, it } from "vitest";
import {
  resetPatch,
  settingsOf,
  showsSameAccounts,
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

describe("whose settings two snapshots show", () => {
  it("is the same while no account was replaced, added or lost", () => {
    const of = (accountKeys?: AccountKeys) => ({ ...stored(), accountKeys });
    expect(showsSameAccounts(single(), single())).toBe(true);
    expect(showsSameAccounts(of({ twitch: "a", kick: "b" }), of({ kick: "b", twitch: "a" }))).toBe(
      true,
    );
    for (const other of [{ twitch: "a", kick: "c" }, { twitch: "a" }, undefined])
      expect(showsSameAccounts(of({ twitch: "a", kick: "b" }), of(other))).toBe(false);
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

  it("reaches only accounts that are still there, and every shared setting", () => {
    const value = { ...stored(), accountKeys: { twitch: "a", kick: "c" } };
    const patch = {
      autoClaim: true,
      pollIntervalMinutes: 3,
      platform: { twitch: { watchlistChannels: ["one"] }, kick: { watchlistChannels: ["two"] } },
    };
    const next = withSettingsEdit(value, patch, "kick", { twitch: "a", kick: "b" });
    expect(next.accountSettings).toEqual(value.accountSettings);
    expect(next.settings.platform.kick).toEqual(value.settings.platform.kick);
    expect(next.settings.platform.twitch.watchlistChannels).toEqual(["one"]);
    expect(next.settings.pollIntervalMinutes).toBe(3);
    expect(next.accountKeys).toEqual(value.accountKeys);
    expect(withSettingsEdit(value, patch, "kick").accountSettings?.kick.autoClaim).toBe(true);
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

describe("the patch that resets settings", () => {
  const keysOf = (scope: string) =>
    Object.entries(SETTING_SCOPES)
      .filter(([, value]) => value === scope)
      .map(([key]) => key)
      .sort();

  it.each(["twitch", "kick"] as const)("has every setting of a %s account at its default", (p) => {
    const patch = resetPatch("account", p);
    // Twitch Extensions are the one setting of Twitch accounts alone.
    const expected = keysOf("account").filter(
      (key) => p === "twitch" || key !== "twitchExtensions",
    );
    expect(Object.keys(patch).sort()).toEqual(expected);
    for (const [key, value] of Object.entries(patch))
      if (key !== "platform")
        expect(value, key).toEqual(DEFAULT_SETTINGS[key as keyof typeof DEFAULT_SETTINGS]);
    // Farming stays on or off, and the other platform is not in it.
    const { enabled: _enabled, ...block } = DEFAULT_SETTINGS.platform[p];
    expect(patch.platform).toEqual({ [p]: block });
    expect(Object.keys(patch.platform![p]!)).not.toContain("enabled");
  });

  it("has every shared setting at its default, and no account's own", () => {
    const patch = resetPatch("all", "twitch");
    expect(resetPatch("all", "kick")).toEqual(patch);
    expect(Object.keys(patch).sort()).toEqual(keysOf("all"));
    for (const [key, value] of Object.entries(patch))
      expect(value, key).toEqual(DEFAULT_SETTINGS[key as keyof typeof DEFAULT_SETTINGS]);
  });

  it("leaves the notification fields the host sets itself alone", () => {
    for (const id of NOTIFICATION_CHANNEL_IDS) {
      const keys = NOTIFICATION_CHANNELS[id].fields.map(({ key }) => key);
      const patch = resetPatch("all", "twitch", { [id]: keys });
      expect(Object.keys(patch).sort()).toEqual(keysOf("all"));
      for (const key of keys) expect(patch.notifications?.[id] ?? {}).not.toHaveProperty(key);
    }
  });

  it("shares no value with the defaults", () => {
    const patch = resetPatch("account", "twitch");
    patch.platform!.twitch!.watchlistChannels!.push("shroud");
    expect(DEFAULT_SETTINGS.platform.twitch.watchlistChannels).toEqual([]);
  });
});
