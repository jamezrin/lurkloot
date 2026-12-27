import { describe, expect, it } from "vitest";
import { parseCliSettings, toEngineSettings } from "../src/settings";
import { parse } from "jsonc-parser";
import { defaultConfigJsonc, parseConfig } from "../src/config";
import type { CliSettingsDocument } from "../src/settingsDocument";
import { exportSettings, importSettings } from "../src/settingsTransfer";
import { combinedSettings, settingsDocument } from "./helpers/settings";

// The document once its export was written, read and imported into a new config.
function exportedAndImported(document: CliSettingsDocument): CliSettingsDocument {
  const accounts = (["twitch", "kick"] as const).map((id) => ({ id, platform: id }));
  const file: unknown = JSON.parse(JSON.stringify(exportSettings(document, accounts)));
  return importSettings(parseConfig({}, "/tmp/config.json").document, accounts, file).document;
}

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
    const document = settingsDocument(settings);
    expect(exportedAndImported(document)).toEqual({ ...document, layout: "accounts" });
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
    expect(combinedSettings(config.document).platform.twitch.watchSourcePriority).toEqual([
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
      "watchlist",
    ]);
    expect(combinedSettings(config.document).platform.kick.watchSourcePriority).toEqual([
      "drops",
      "watchlist",
    ]);
    expect(template).not.toContain('"idleWatchlistFallbackOnly"');
  });

  it("generates the watch streak and second channel settings in the config template", () => {
    const { accounts } = parse(defaultConfigJsonc()) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    expect(accounts.twitch).toMatchObject({
      watchStreakDefault: "picked",
      watchlistSecondChannel: false,
      watchStreakChannels: [],
      watchStreakIgnoredChannels: [],
    });
    expect(accounts.kick).not.toHaveProperty("watchStreakDefault");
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
    expect(combinedSettings(config.document).platform.twitch.watchlistChannels).toEqual([
      "alpha",
      "beta",
    ]);
    expect(combinedSettings(config.document).platform.twitch.watchStreakChannels).toEqual(["beta"]);
    expect(combinedSettings(config.document).platform.twitch.watchSourcePriority).toEqual([
      "watchlist",
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
    ]);
    expect(combinedSettings(config.document).platform.kick.watchlistChannels).toEqual(["gamma"]);
    expect(combinedSettings(config.document).platform.kick.watchSourcePriority).toEqual([
      "watchlist",
      "drops",
    ]);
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
    expect(combinedSettings(config.document).platform.twitch).toMatchObject(chosen);
    expect(exportedAndImported(config.document).accounts.twitch).toMatchObject(chosen);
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
    expect(combinedSettings(config.document).platform.twitch.watchStreakChannels).toEqual([
      "alpha",
    ]);
    expect(config.warnings).toContainEqual(expect.stringContaining("watchStreakBudgetMinutes"));
  });
});
