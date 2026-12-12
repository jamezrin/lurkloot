import { describe, expect, it } from "vitest";
import {
  buildCliSettingsExportPayload,
  parseCliSettings,
  parseCliSettingsImportPayload,
  toEngineSettings,
} from "../src/settings";
import { parse } from "jsonc-parser";
import { defaultConfigJsonc, parseConfig } from "../src/config";

describe("CLI watch-source priority", () => {
  it("normalizes platform orders and preserves them through the engine and export/import", () => {
    const settings = parseCliSettings({
      platform: {
        twitch: { watchSourcePriority: ["fortnite", "nopixel", "fortnite", "unknown"] },
        kick: { watchSourcePriority: ["nopixel", "watchlist"] },
      },
    });
    expect(settings.platform.twitch.watchSourcePriority).toEqual([
      "fortnite",
      "nopixel",
      "alienware",
      "drops",
      "watchlist",
    ]);
    expect(settings.platform.kick.watchSourcePriority).toEqual(["watchlist", "drops"]);
    expect(toEngineSettings(settings).platform).toEqual(settings.platform);
    expect(
      parseCliSettingsImportPayload(
        JSON.parse(JSON.stringify(buildCliSettingsExportPayload(settings))),
      ).settings,
    ).toEqual(settings);
  });

  it("migrates legacy Watchlist-first intent and lets explicit priority win", () => {
    expect(
      parseCliSettings({ idleWatchlistFallbackOnly: false }).platform.twitch.watchSourcePriority,
    ).toEqual(["watchlist", "drops", "nopixel", "fortnite", "alienware"]);
    expect(
      parseCliSettings({
        idleWatchlistFallbackOnly: false,
        platform: { kick: { watchSourcePriority: ["drops"] } },
      }).platform.kick.watchSourcePriority,
    ).toEqual(["drops", "watchlist"]);
  });

  it("generates both source orders in the config template", () => {
    const template = defaultConfigJsonc();
    const config = parseConfig(parse(template), "/tmp/watch-source-config.jsonc");
    expect(config.settings.platform.twitch.watchSourcePriority).toEqual([
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
      "watchlist",
    ]);
    expect(config.settings.platform.kick.watchSourcePriority).toEqual(["drops", "watchlist"]);
    expect(template).not.toContain('"idleWatchlistFallbackOnly"');
  });

  it("generates the watch streak settings in the config template", () => {
    const { settings } = parse(defaultConfigJsonc()) as {
      settings: { platform: Record<string, Record<string, unknown>> };
    };
    expect(settings.platform.twitch).toMatchObject({
      watchStreakDefault: "picked",
      watchStreakChannels: [],
      watchStreakIgnoredChannels: [],
    });
    expect(settings.platform.kick).not.toHaveProperty("watchStreakDefault");
  });

  it("loads a config written with the Watchlist names and warns about each", () => {
    const config = parseConfig(
      {
        settings: {
          platform: {
            twitch: {
              idleWatchlistChannels: ["alpha", "beta"],
              idleWatchlistStreakChannels: ["beta"],
              watchSourcePriority: ["idle_watchlist", "drops", "nopixel", "fortnite"],
            },
            kick: { idleWatchlistChannels: ["gamma"], watchSourcePriority: ["idle_watchlist"] },
          },
        },
      },
      "/tmp/old-watchlist-config.jsonc",
    );
    expect(config.settings.platform.twitch.watchlistChannels).toEqual(["alpha", "beta"]);
    expect(config.settings.platform.twitch.watchStreakChannels).toEqual(["beta"]);
    expect(config.settings.platform.twitch.watchSourcePriority).toEqual([
      "watchlist",
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
    ]);
    expect(config.settings.platform.kick.watchlistChannels).toEqual(["gamma"]);
    expect(config.settings.platform.kick.watchSourcePriority).toEqual(["watchlist", "drops"]);
    expect(config.warnings).toContain(
      "settings.platform.twitch.idleWatchlistChannels is deprecated; use settings.platform.twitch.watchlistChannels",
    );
    expect(config.warnings).toContainEqual(
      expect.stringContaining("idleWatchlistStreakChannels is deprecated"),
    );
  });

  it("accepts the watch streak settings, and exports them", () => {
    const chosen = {
      watchStreakDefault: "all",
      watchStreakChannels: ["alpha"],
      watchStreakIgnoredChannels: ["beta"],
    };
    const config = parseConfig(
      { settings: { platform: { twitch: chosen } } },
      "/tmp/streak-config.jsonc",
    );
    expect(config.warnings).toEqual([]);
    expect(config.settings.platform.twitch).toMatchObject(chosen);
    expect(
      parseCliSettingsImportPayload(
        JSON.parse(JSON.stringify(buildCliSettingsExportPayload(config.settings))),
      ).settings.platform.twitch,
    ).toMatchObject(chosen);
  });

  it("refuses an unknown default instead of keeping nothing", () => {
    expect(() =>
      parseConfig(
        { settings: { platform: { twitch: { watchStreakDefault: "everything" } } } },
        "/tmp/streak-config.jsonc",
      ),
    ).toThrow(/watchStreakDefault" must be one of: picked, watchlist, all/);
  });

  it("drops the old streak tuning with a warning", () => {
    const config = parseConfig(
      {
        settings: {
          schemaVersion: 13,
          platform: {
            twitch: {
              watchlistChannels: ["alpha"],
              watchlistStreakChannels: ["alpha", "gone"],
              watchStreakBudgetMinutes: 20,
            },
          },
        },
      },
      "/tmp/old-streak-config.jsonc",
    );
    expect(config.settings.platform.twitch.watchStreakChannels).toEqual(["alpha"]);
    expect(config.warnings).toContainEqual(expect.stringContaining("watchStreakBudgetMinutes"));
  });
});
