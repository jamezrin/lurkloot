import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  applySettingsPatch,
  mergeEngineSettings,
  mergeSettings,
} from "@lurkloot/shared/settings";
import {
  buildSettingsExportPayload,
  parseSettingsImportPayload,
  withoutUnexportedSettings,
} from "@lurkloot/shared/settingsExport";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  migrateSettings,
  withSchemaVersion,
} from "@lurkloot/shared/settingsSchema";
import {
  DEFAULT_WATCH_SOURCE_PRIORITY,
  normalizeWatchSourcePriority,
} from "@lurkloot/shared/watchSources";

const twitchDefaults = ["watch_streaks", "drops", "nopixel", "fortnite", "watchlist"];
const kickDefaults = ["drops", "watchlist"];

describe("watch-source settings", () => {
  it("appends every supported source to partial orders without sharing mutable defaults", () => {
    expect(normalizeWatchSourcePriority("twitch", ["nopixel"])).toEqual([
      "watch_streaks",
      "nopixel",
      "drops",
      "fortnite",
      "watchlist",
    ]);
    for (const value of [undefined, null, {}, "drops", 42, ["not_a_source"]]) {
      expect(normalizeWatchSourcePriority("kick", value)).toEqual(kickDefaults);
    }
    const normalized = normalizeWatchSourcePriority("twitch", undefined);
    normalized.reverse();
    expect(DEFAULT_WATCH_SOURCE_PRIORITY.twitch).toEqual(twitchDefaults);
    expect(normalizeWatchSourcePriority("twitch", undefined)).toEqual(twitchDefaults);
  });

  it("normalizes missing, duplicate, unknown and wrong-platform entries", () => {
    expect(mergeEngineSettings(undefined).platform.twitch).toHaveProperty(
      "watchSourcePriority",
      twitchDefaults,
    );
    expect(
      mergeSettings({
        platform: {
          twitch: { watchSourcePriority: ["fortnite", "fortnite", "invalid", "watchlist"] },
          kick: { watchSourcePriority: ["nopixel", "watchlist", null, "drops"] },
        },
      } as never).platform,
    ).toMatchObject({
      twitch: {
        watchSourcePriority: ["watch_streaks", "fortnite", "watchlist", "drops", "nopixel"],
      },
      kick: { watchSourcePriority: ["watchlist", "drops"] },
    });
  });

  it("migrates the old sticky-idle preference to Watchlist-first on both platforms", () => {
    const migration = migrateSettings({ schemaVersion: 5, idleWatchlistFallbackOnly: false });
    expect(migration.changed).toBe(true);
    expect(migration.toVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    const settings = mergeSettings(migration.settings as never);
    expect(settings.platform.twitch).toHaveProperty("watchSourcePriority", [
      "watch_streaks",
      "watchlist",
      "drops",
      "nopixel",
      "fortnite",
    ]);
    expect(settings.platform.kick).toHaveProperty("watchSourcePriority", ["watchlist", "drops"]);
    expect(migration.settings.platform).toMatchObject({
      twitch: { watchSourcePriority: settings.platform.twitch.watchSourcePriority },
      kick: { watchSourcePriority: settings.platform.kick.watchSourcePriority },
    });
    expect(migrateSettings(withSchemaVersion(settings)).changed).toBe(false);
  });

  it("lets an explicit priority win over the legacy flag, including an invalid or empty value", () => {
    for (const value of [[], null, "watchlist", ["drops", "fortnite"]]) {
      const settings = mergeSettings({
        idleWatchlistFallbackOnly: false,
        platform: {
          twitch: { watchSourcePriority: value },
          kick: { watchSourcePriority: value },
        },
      } as never);
      expect(settings.platform.twitch.watchSourcePriority).toEqual(
        Array.isArray(value) && value.length
          ? ["watch_streaks", "drops", "fortnite", "nopixel", "watchlist"]
          : twitchDefaults,
      );
      expect(settings.platform.kick.watchSourcePriority).toEqual(kickDefaults);
    }
  });

  it("leaves explicit raw priorities for host normalization during migration", () => {
    const priority = ["unknown", "fortnite", "fortnite"];
    const migration = migrateSettings({
      schemaVersion: 5,
      idleWatchlistFallbackOnly: false,
      platform: { twitch: { watchSourcePriority: priority } },
    });
    expect(migration.settings.platform).toMatchObject({
      twitch: { watchSourcePriority: priority },
    });
    expect(mergeSettings(migration.settings as never).platform.twitch.watchSourcePriority).toEqual([
      "watch_streaks",
      "fortnite",
      "drops",
      "nopixel",
      "watchlist",
    ]);
  });

  it("preserves independent orders through save, restart and export/import", () => {
    const changed = applySettingsPatch(DEFAULT_SETTINGS, {
      platform: {
        twitch: {
          watchSourcePriority: ["nopixel", "watch_streaks", "watchlist", "drops", "fortnite"],
        },
        kick: { watchSourcePriority: ["watchlist", "drops"] },
      },
    });
    const restarted = mergeSettings(
      migrateSettings(JSON.parse(JSON.stringify(withSchemaVersion(changed)))).settings as never,
    );
    expect(restarted.platform.twitch.watchSourcePriority).toEqual([
      "nopixel",
      "watch_streaks",
      "watchlist",
      "drops",
      "fortnite",
    ]);
    expect(restarted.platform.kick.watchSourcePriority).toEqual(["watchlist", "drops"]);
    expect(
      parseSettingsImportPayload(JSON.parse(JSON.stringify(buildSettingsExportPayload(restarted))))
        .settings,
    ).toEqual(withoutUnexportedSettings(changed));
    expect(DEFAULT_SETTINGS.platform.twitch.watchSourcePriority).toEqual(twitchDefaults);
  });
});
