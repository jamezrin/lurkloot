import { PLATFORMS } from "@lurkloot/shared/models";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { describe, expect, it } from "vitest";
import { mergeSettings } from "@lurkloot/shared/settings";
import { migrateSettings } from "@lurkloot/shared/settingsSchema";
import {
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
  parseCliSettingsWithDiagnostics,
  toEngineSettings,
} from "../src/settings";

describe("parseCliSettings", () => {
  it("defaults goal alerts on for every platform and preserves an opt-out across hosts", () => {
    for (const parse of [mergeSettings, parseCliSettings]) {
      expect(parse({}).notifyChannelPointGoals).toBe(true);
      expect(parse({ notifyChannelPointGoals: false }).notifyChannelPointGoals).toBe(false);
    }
  });

  it.each(PLATFORMS)(
    "defaults %s goal priority on and preserves an opt-out across hosts",
    (platform) => {
      const existing = { platform: structuredClone(DEFAULT_CLI_SETTINGS.platform) };
      delete existing.platform[platform].deprioritizeCompletedGoals;
      const optedOut = structuredClone(existing);
      optedOut.platform[platform].deprioritizeCompletedGoals = false;
      for (const parse of [mergeSettings, parseCliSettings]) {
        expect(parse(existing).platform[platform].deprioritizeCompletedGoals).toBe(true);
        expect(parse(optedOut).platform[platform].deprioritizeCompletedGoals).toBe(false);
      }
    },
  );

  it("accepts alwaysEnterChat on both platforms", () => {
    const settings = parseCliSettings({
      platform: { twitch: { alwaysEnterChat: true }, kick: {} },
    });
    expect(settings.platform.twitch.alwaysEnterChat).toBe(true);
    expect(settings.platform.kick.alwaysEnterChat).toBe(false);
  });

  it("migrates legacy Watch Queue settings and reports them", () => {
    const { settings, diagnostics } = parseCliSettingsWithDiagnostics({
      watchQueueFallbackOnly: false,
      platform: { twitch: { watchQueueChannels: [" Legacy ", "legacy"] } },
    });
    expect(settings.idleWatchlistFallbackOnly).toBe(false);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["legacy"]);
    expect(settings).not.toHaveProperty("watchQueueFallbackOnly");
    expect(diagnostics.map((d) => d.path)).toEqual([
      "watchQueueFallbackOnly",
      "platform.twitch.watchQueueChannels",
    ]);
  });

  it("prefers current keys over legacy ones", () => {
    const settings = parseCliSettings({
      idleWatchlistFallbackOnly: true,
      watchQueueFallbackOnly: false,
      platform: {
        twitch: { watchlistChannels: [], watchQueueChannels: ["legacy"] },
        kick: { watchlistChannels: ["new"], watchQueueChannels: ["legacy"] },
      },
    });
    expect(settings.idleWatchlistFallbackOnly).toBe(true);
    expect(settings.platform.twitch.watchlistChannels).toEqual([]);
    expect(settings.platform.kick.watchlistChannels).toEqual(["new"]);
  });

  it("takes up to three known stream languages and rejects anything else", () => {
    expect(parseCliSettings({}).preferredStreamLanguages).toEqual([]);
    const settings = parseCliSettings({ preferredStreamLanguages: ["fr", "zh-HK"] });
    expect(toEngineSettings(settings).preferredStreamLanguages).toEqual(["fr", "zh-HK"]);
    for (const invalid of ["fr", ["french"], ["FR"], ["en", "fr", "es", "de"]]) {
      expect(() => parseCliSettings({ preferredStreamLanguages: invalid })).toThrow(
        "preferredStreamLanguages",
      );
    }
  });

  it("defaults preferKnownChannels to on and honors an explicit override", () => {
    expect(DEFAULT_CLI_SETTINGS.preferKnownChannels).toBe(true);
    const all = ["item", "badge", "emote"];
    expect(parseCliSettings({}).platform.twitch.rewardFilter).toEqual({
      kinds: all,
      subscriptions: "include",
      pinnedKinds: all,
      favouriteKinds: all,
    });
    const badgesOnly = { kinds: ["badge"], subscriptions: "skip" };
    const typed = parseCliSettings({
      platform: { twitch: { rewardFilter: badgesOnly }, kick: { rewardFilter: badgesOnly } },
    });
    // Without their own lists, pinned and favourite campaigns follow kinds.
    const badgesEverywhere = { ...badgesOnly, pinnedKinds: ["badge"], favouriteKinds: ["badge"] };
    expect(typed.platform.twitch.rewardFilter).toEqual(badgesEverywhere);
    // Kick reports no badges, so its kinds fall back to every kind it has.
    expect(typed.platform.kick.rewardFilter).toEqual({
      kinds: ["item"],
      subscriptions: "skip",
      pinnedKinds: ["item"],
      favouriteKinds: ["item"],
    });
    expect(toEngineSettings(typed).platform.twitch.rewardFilter).toEqual(badgesEverywhere);
    expect(parseCliSettings({}).preferKnownChannels).toBe(true);
    expect(parseCliSettings({ preferKnownChannels: false }).preferKnownChannels).toBe(false);
    expect(
      toEngineSettings(parseCliSettings({ preferKnownChannels: false })).preferKnownChannels,
    ).toBe(false);
  });

  it("accepts a deprecated top-level autoClaimChannelPoints instead of erroring", () => {
    const { settings, diagnostics } = parseCliSettingsWithDiagnostics({
      autoClaimChannelPoints: false,
    });
    expect(settings.platform.twitch.autoClaimChannelPoints).toBe(false);
    expect(diagnostics.map((d) => d.path)).toEqual(["autoClaimChannelPoints"]);
  });

  it("still rejects unknown keys that are not registered aliases", () => {
    expect(() => parseCliSettings({ nonsense: 1 })).toThrow(/unknown CLI setting "nonsense"/);
  });

  it("still rejects extension-only keys", () => {
    expect(() => parseCliSettings({ muteFarmingTabs: true })).toThrow(
      /"muteFarmingTabs" is an extension-only setting/,
    );
  });

  it("names the key the user actually wrote when a migration renamed it", () => {
    // verboseLogging migrates to diagnosticLogging, which the CLI rejects as
    // extension-only. The error has to name verboseLogging or the user cannot
    // find the offending line in their config.
    expect(() => parseCliSettings({ verboseLogging: true })).toThrow(
      /"verboseLogging" \(renamed to "diagnosticLogging"\) is an extension-only setting/,
    );
  });

  it("accepts schemaVersion at the root of settings without exposing it", () => {
    const settings = parseCliSettings({ schemaVersion: 1, autoClaim: false });
    expect(settings.autoClaim).toBe(false);
    expect(settings).not.toHaveProperty("schemaVersion");
  });

  it("rejects a future schema version", () => {
    expect(() => parseCliSettings({ schemaVersion: 999 })).toThrow(
      /newer than this build supports/,
    );
  });

  it("returns defaults for an empty/undefined settings block", () => {
    expect(parseCliSettings(undefined)).toEqual(DEFAULT_CLI_SETTINGS);
    expect(parseCliSettings({})).toEqual(DEFAULT_CLI_SETTINGS);
  });

  it("normalizes and merges known settings over the defaults", () => {
    const settings = parseCliSettings({
      autoClaim: false,
      pollIntervalMinutes: 9,
      platform: {
        twitch: {
          enabled: false,
          watchlistChannels: ["@Streamer", "streamer"],
          excludedCampaignIds: [" Foo ", "Foo", "bar"],
        },
      },
    });
    expect(settings.autoClaim).toBe(false);
    expect(settings.pollIntervalMinutes).toBe(9);
    // Campaign ids are trimmed + deduped (case-sensitive).
    expect(settings.platform.twitch.excludedCampaignIds).toEqual(["Foo", "bar"]);
    // Channels are lowercased, @-stripped and deduped.
    expect(settings.platform.twitch.enabled).toBe(false);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["streamer"]);
    // Untouched platform keeps its default.
    expect(settings.platform.kick.enabled).toBe(DEFAULT_CLI_SETTINGS.platform.kick.enabled);
  });

  it("clamps out-of-range numeric settings", () => {
    expect(parseCliSettings({ pollIntervalMinutes: 0 }).pollIntervalMinutes).toBe(1);
    expect(parseCliSettings({ pollIntervalMinutes: 999 }).pollIntervalMinutes).toBe(60);
    expect(parseCliSettings({ offlineRetryLimit: 0 }).offlineRetryLimit).toBe(1);
    expect(parseCliSettings({ offlineRetryLimit: 99 }).offlineRetryLimit).toBe(10);
    expect(parseCliSettings({ deadlineSafetyMarginMinutes: -9 }).deadlineSafetyMarginMinutes).toBe(
      0,
    );
    expect(parseCliSettings({ deadlineSafetyMarginMinutes: 0 }).deadlineSafetyMarginMinutes).toBe(
      0,
    );
    expect(parseCliSettings({ deadlineSafetyMarginMinutes: 99 }).deadlineSafetyMarginMinutes).toBe(
      60,
    );
  });

  it("round-trips compatibility profile and expert selections", () => {
    const settings = parseCliSettings({
      compatibility: {
        twitch: {
          profile: "twitch-2026-07",
          heartbeatTransport: "twitch-heartbeat-trowel-v1",
          inventoryQueryVersion: "twitch-inventory-v1",
        },
        kick: {
          profile: "kick-2026-07",
          claimLinkHandling: "kick-claim-v2",
        },
      },
    });

    expect(settings.compatibility).toEqual({
      twitch: {
        profile: "twitch-2026-07",
        heartbeatTransport: "twitch-heartbeat-trowel-v1",
        inventoryQueryVersion: "twitch-inventory-v1",
      },
      kick: {
        profile: "kick-2026-07",
        claimLinkHandling: "kick-claim-v2",
      },
    });
  });

  it("normalizes blank and non-string compatibility selections to auto", () => {
    const settings = parseCliSettings({
      compatibility: {
        twitch: { profile: "  ", heartbeatTransport: 42 },
        kick: { claimLinkHandling: null },
      },
    });

    expect(settings.compatibility).toEqual(DEFAULT_CLI_SETTINGS.compatibility);
  });

  it("hard-errors on unknown compatibility keys", () => {
    expect(() =>
      parseCliSettings({ compatibility: { twitch: { endpoint: "https://example.test" } } }),
    ).toThrow(/unknown setting "endpoint" under compatibility.twitch/);
    expect(() => parseCliSettings({ compatibility: { youtube: {} } })).toThrow(
      /unknown compatibility platform "youtube"/,
    );
  });

  it("hard-errors on extension-only keys, naming them", () => {
    expect(() => parseCliSettings({ adFocusMode: "window" })).toThrow(
      /"adFocusMode" is an extension-only setting/,
    );
    expect(() => parseCliSettings({ diagnosticLogging: true })).toThrow(
      /"diagnosticLogging" is an extension-only setting/,
    );
    expect(() => parseCliSettings({ githubStarNudgeStatus: "pending" })).toThrow(
      /"githubStarNudgeStatus" is an extension-only setting/,
    );
  });

  it.each([true, false])(
    "accepts and ignores tablessMode: %s, which the CLI derives from having no tabs",
    (tablessMode) => {
      const result = parseCliSettingsWithDiagnostics({ tablessMode, pollIntervalMinutes: 7 });

      expect(result.settings).not.toHaveProperty("tablessMode");
      expect(result.settings.pollIntervalMinutes).toBe(7);
      expect(result.diagnostics).toEqual([
        {
          code: "deprecated_property",
          path: "tablessMode",
          message:
            "tablessMode is ignored: the CLI has no browser tabs, so it always watches tabless",
        },
      ]);
    },
  );

  it("accepts the per-platform eligibility settings", () => {
    // Empty lists farm nothing only from schema 12 on; an unversioned config
    // reads them as every kind, as it always did.
    const result = parseCliSettingsWithDiagnostics({
      schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      platform: {
        kick: {
          unlinkedCampaigns: "last",
          rewardFilter: { kinds: [], favouriteKinds: [], pinnedKinds: ["item"] },
        },
      },
    });

    expect(result.settings.platform.kick.unlinkedCampaigns).toBe("last");
    expect(result.settings.platform.kick.rewardFilter).toMatchObject({
      kinds: [],
      favouriteKinds: [],
      pinnedKinds: ["item"],
    });
    // The other platform keeps the shared defaults.
    expect(result.settings.platform.twitch.unlinkedCampaigns).toBe("include");
    expect(result.settings.platform.twitch.rewardFilter.kinds).toEqual(["item", "badge", "emote"]);
    expect(result.diagnostics).toEqual([]);
    expect(toEngineSettings(result.settings).platform.kick.unlinkedCampaigns).toBe("last");
  });

  it("loads the old per-platform farmUnlinkedCampaigns boolean with a warning", () => {
    const result = parseCliSettingsWithDiagnostics({
      platform: { twitch: { farmUnlinkedCampaigns: true }, kick: { farmUnlinkedCampaigns: false } },
    });

    expect(result.settings.platform.twitch.unlinkedCampaigns).toBe("include");
    expect(result.settings.platform.kick.unlinkedCampaigns).toBe("skip");
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "moved_property",
        path: "platform.twitch.farmUnlinkedCampaigns",
      }),
      expect.objectContaining({
        code: "moved_property",
        path: "platform.kick.farmUnlinkedCampaigns",
      }),
    ]);
  });

  it("loads a top-level farmPinnedOnly with one warning, farming only pins on both platforms", () => {
    const result = parseCliSettingsWithDiagnostics({ farmPinnedOnly: true });

    expect(result.settings).not.toHaveProperty("farmPinnedOnly");
    for (const platform of PLATFORMS) {
      expect(result.settings.platform[platform].rewardFilter).toMatchObject({
        kinds: [],
        favouriteKinds: [],
      });
    }
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "moved_property", path: "farmPinnedOnly" }),
    ]);
  });

  it("loads a legacy farmingEligibility block as per-platform settings", () => {
    const result = parseCliSettingsWithDiagnostics({
      farmingEligibility: { farmUnlinkedCampaigns: false, farmSubscriptionCampaigns: false },
    });

    expect(result.settings).not.toHaveProperty("farmingEligibility");
    for (const platform of PLATFORMS) {
      expect(result.settings.platform[platform].unlinkedCampaigns).toBe("skip");
      expect(result.settings.platform[platform].rewardFilter.subscriptions).toBe("skip");
    }
    // v8 spreads the switch to both platforms and v9 turns each into a mode,
    // but only the keys the config contains are reported.
    expect(result.diagnostics.map((entry) => entry.path)).toEqual([
      "farmingEligibility.farmUnlinkedCampaigns",
      "farmingEligibility.farmSubscriptionCampaigns",
    ]);
  });

  it("migrates away a stored dropsListFilter instead of rejecting it", () => {
    // The popup groups campaigns into Queue/Completed/Skipped/Upcoming now, so
    // the display block is retired for every host: a config still carrying it
    // loads, reports the deprecation, and keeps farming untouched.
    const { settings, diagnostics } = parseCliSettingsWithDiagnostics({
      dropsListFilter: { showUpcoming: false },
    });
    expect(settings).not.toHaveProperty("dropsListFilter");
    expect(diagnostics.map((entry) => entry.path)).toContain("dropsListFilter");
  });

  it("drops a legacy campaignVisibility without touching farming eligibility", () => {
    // campaignVisibility was display-only: v2 moved it into dropsListFilter and
    // v7 retired that block. Neither step may turn a hidden class into an
    // unfarmed one.
    const { settings } = parseCliSettingsWithDiagnostics({
      campaignVisibility: { notLinked: false, upcoming: false },
    });
    expect(settings).not.toHaveProperty("dropsListFilter");
    for (const platform of PLATFORMS) {
      expect(settings.platform[platform].unlinkedCampaigns).toBe("include");
      expect(settings.platform[platform].rewardFilter.subscriptions).toBe("include");
    }
  });

  it("hard-errors on invalid per-platform eligibility values", () => {
    // Without this the value is dropped and the default silently farms the
    // wrong set of campaigns.
    expect(() => parseCliSettings({ platform: { kick: { campaignMode: "some" } } })).toThrow(
      /"platform.kick.campaignMode" must be one of: all, picked/,
    );
    expect(() => parseCliSettings({ platform: { kick: { unlinkedCampaigns: "first" } } })).toThrow(
      /"platform.kick.unlinkedCampaigns" must be one of: include, skip, last/,
    );
    expect(() =>
      parseCliSettings({ platform: { kick: { farmUnlinkedCampaigns: "yes" } } }),
    ).toThrow(
      /"platform.kick.farmUnlinkedCampaigns" \(now "platform.kick.unlinkedCampaigns"\) must be one of/,
    );
    // farmPinnedOnly is gone (#932): a stray value is reported and dropped,
    // never applied, so it cannot farm the wrong set.
    const stray = parseCliSettingsWithDiagnostics({
      platform: { twitch: { farmPinnedOnly: null } },
    });
    expect(stray.settings.platform.twitch.rewardFilter.kinds).toEqual(["item", "badge", "emote"]);
    expect(stray.diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
      "platform.twitch.farmPinnedOnly",
    ]);
    // A legacy value is carried across by the migration and judged the same way.
    expect(() =>
      parseCliSettings({ farmingEligibility: { farmUnlinkedCampaigns: "yes" } }),
    ).toThrow(
      /"farmingEligibility.farmUnlinkedCampaigns" \(now "platform.twitch.unlinkedCampaigns"\)/,
    );
  });

  it("hard-errors on a truly unknown key", () => {
    expect(() => parseCliSettings({ turbo: true })).toThrow(/unknown CLI setting "turbo"/);
  });

  it("accepts autoClaimChannelPoints under platform.twitch", () => {
    expect(
      parseCliSettings({ platform: { twitch: { autoClaimChannelPoints: false } } }).platform.twitch
        .autoClaimChannelPoints,
    ).toBe(false);
    expect(parseCliSettings({}).platform.twitch.autoClaimChannelPoints).toBe(true);
  });

  it("accepts autoClaimChallenges under platform.kick", () => {
    const parsed = parseCliSettings({ platform: { kick: { autoClaimChallenges: false } } });
    expect(parsed.platform.kick.autoClaimChallenges).toBe(false);
  });

  it("defaults autoClaimChallenges on when the config omits it", () => {
    expect(parseCliSettings({}).platform.kick.autoClaimChallenges).toBe(true);
  });

  it("rejects autoClaimChallenges under platform.twitch", () => {
    expect(() => parseCliSettings({ platform: { twitch: { autoClaimChallenges: true } } })).toThrow(
      'unknown setting "autoClaimChallenges" under platform.twitch',
    );
  });

  it("lists every offender in a single error", () => {
    let message = "";
    try {
      parseCliSettings({ adFocusMode: "window", turbo: true });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/adFocusMode/);
    expect(message).toMatch(/turbo/);
  });

  it("hard-errors on unknown platforms and unknown per-platform keys", () => {
    expect(() => parseCliSettings({ platform: { youtube: { enabled: true } } })).toThrow(
      /unknown platform "youtube"/,
    );
    expect(() => parseCliSettings({ platform: { twitch: { muteFarmingTabs: true } } })).toThrow(
      /unknown setting "muteFarmingTabs" under platform.twitch/,
    );
  });

  it("rejects a non-object settings block", () => {
    expect(() => parseCliSettings([])).toThrow(/must be a JSON object/);
    expect(() => parseCliSettings(null)).toThrow(/must be a JSON object/);
  });
});

describe("toEngineSettings", () => {
  it("pins the headless invariants regardless of CLI input", () => {
    const engine = toEngineSettings(DEFAULT_CLI_SETTINGS);
    // tablessMode is not pinned: the engine derives tabless watching from the
    // missing browserTabs capability (#598, controllerContract.test.ts).
    expect(engine.pauseOnManualWatch).toBe(false);
    // The shared startup reconciliation keeps the enabled platforms on (#593).
    expect(engine.autoStartDropFarming).toBe(true);
  });

  it("maps the kept CLI fields through to the engine settings", () => {
    const cli = parseCliSettings({
      autoClaim: false,
      priorityMode: "lowest_availability",
      pollIntervalMinutes: 4,
      skipUnfinishableRewards: false,
      deadlineSafetyMarginMinutes: 5,
      platform: { kick: { enabled: false } },
    });
    const engine = toEngineSettings(cli);
    expect(engine.autoClaim).toBe(false);
    expect(engine.priorityMode).toBe("lowest_availability");
    expect(engine.pollIntervalMinutes).toBe(4);
    expect(engine.skipUnfinishableRewards).toBe(false);
    expect(engine.deadlineSafetyMarginMinutes).toBe(5);
    expect(engine.platform.kick.enabled).toBe(false);
    expect(engine.compatibility).toEqual(cli.compatibility);
  });

  // Guards the whole point of the shared registry: both hosts must derive the
  // same engine-contract values from one legacy document. The extension reaches
  // them via mergeSettings; the CLI via parseCliSettings + toEngineSettings. If
  // a future migration diverged the two, this is where it would show up.
  it("agrees with the extension on the engine contract for a legacy document", () => {
    const legacy = {
      watchQueueFallbackOnly: false,
      autoClaimChannelPoints: false,
      platform: {
        twitch: { watchQueueChannels: ["A"] },
        kick: { watchQueueChannels: ["B"] },
      },
    };
    const cliEngine = toEngineSettings(parseCliSettings(legacy));
    // The extension migrates then normalizes; replicate that exact pipeline.
    const extension = mergeSettings(migrateSettings(legacy).settings as never);
    expect(cliEngine.idleWatchlistFallbackOnly).toBe(extension.idleWatchlistFallbackOnly);
    expect(cliEngine.idleWatchlistFallbackOnly).toBe(false);
    expect(cliEngine.platform.twitch.watchlistChannels).toEqual(
      extension.platform.twitch.watchlistChannels,
    );
    expect(cliEngine.platform.kick.watchlistChannels).toEqual(
      extension.platform.kick.watchlistChannels,
    );
    expect(cliEngine.platform.twitch.autoClaimChannelPoints).toBe(
      extension.platform.twitch.autoClaimChannelPoints,
    );
    expect(cliEngine.platform.twitch.autoClaimChannelPoints).toBe(false);
  });
});

describe("category modes", () => {
  it("accepts every valid mode and normalizes the list", () => {
    for (const categoryMode of ["all", "include"] as const) {
      const settings = parseCliSettings({
        platform: {
          twitch: {
            categoryMode,
            categories: [
              { id: " 13 ", name: "Rust" },
              { id: "13", name: "Dupe" },
            ],
          },
        },
      });
      expect(settings.platform.twitch.categoryMode).toBe(categoryMode);
      expect(settings.platform.twitch.categories).toEqual([{ id: "13", name: "Rust" }]);
    }
  });

  it("defaults an absent mode to all", () => {
    expect(parseCliSettings({}).platform.kick.categoryMode).toBe("all");
    expect(DEFAULT_CLI_SETTINGS.platform.twitch.categoryMode).toBe("all");
  });

  // A typo must be an error, not a silent fall back to "all" — that would farm
  // the whole directory instead of the subset the user configured.
  it("rejects an unknown mode instead of defaulting it", () => {
    expect(() =>
      parseCliSettings({ platform: { twitch: { categoryMode: "exclude_all" } } }),
    ).toThrow(/platform\.twitch\.categoryMode/);
    expect(() => parseCliSettings({ platform: { kick: { categoryMode: false } } })).toThrow(
      /platform\.kick\.categoryMode/,
    );
  });

  describe("rewardFilter", () => {
    const parseFilter = (rewardFilter: unknown, platform: "twitch" | "kick" = "twitch") =>
      parseCliSettings({ platform: { [platform]: { rewardFilter } } });

    it("rejects a typo'd subscription mode", () => {
      expect(() => parseFilter({ subscriptions: "skpi" })).toThrow(
        /platform\.twitch\.rewardFilter\.subscriptions/,
      );
    });

    it("rejects an unknown kind", () => {
      expect(() => parseFilter({ kinds: ["item", "banner"] })).toThrow(
        /platform\.twitch\.rewardFilter\.kinds/,
      );
      expect(() => parseFilter({ kinds: "item" })).toThrow(/rewardFilter\.kinds/);
    });

    it("rejects a non-object filter", () => {
      expect(() => parseFilter("badge")).toThrow(/platform\.twitch\.rewardFilter/);
      expect(() => parseFilter(["item"])).toThrow(/platform\.twitch\.rewardFilter/);
      expect(() => parseFilter(null)).toThrow(/platform\.twitch\.rewardFilter/);
    });

    it("accepts a reward type order and rejects one naming no kind", () => {
      expect(
        toEngineSettings(parseFilter({ kindOrder: ["item", "badge"] })).platform.twitch.rewardFilter
          .kindOrder,
      ).toEqual(["item", "badge", "emote"]);
      expect(() => parseFilter({ kindOrder: ["item", "loot"] })).toThrow(
        /platform\.twitch\.rewardFilter\.kindOrder/,
      );
    });

    it("rejects an unknown nested key", () => {
      expect(() => parseFilter({ kind: ["item"] })).toThrow(/unknown setting "kind"/);
    });

    it("accepts an empty kinds list and widens it to every supported kind", () => {
      expect(parseFilter({ kinds: [] }).platform.twitch.rewardFilter.kinds).toEqual([
        "item",
        "badge",
        "emote",
      ]);
    });

    it("accepts a kind the platform does not support and drops it", () => {
      const settings = parseFilter({ kinds: ["item", "badge"], subscriptions: "skip" }, "kick");
      expect(settings.platform.kick.rewardFilter).toEqual({
        kinds: ["item"],
        subscriptions: "skip",
        pinnedKinds: ["item"],
        favouriteKinds: ["item"],
      });
    });

    it("accepts the pinned and favourite kinds lists (#932)", () => {
      const settings = parseFilter({
        kinds: ["badge"],
        pinnedKinds: ["item", "badge"],
        favouriteKinds: ["emote", "item"],
      });
      expect(settings.platform.twitch.rewardFilter).toMatchObject({
        kinds: ["badge"],
        pinnedKinds: ["item", "badge"],
        favouriteKinds: ["item", "emote"],
      });
    });

    it("rejects a pinned or favourite kinds list that names nothing", () => {
      expect(() => parseFilter({ pinnedKinds: "item" })).toThrow(/rewardFilter\.pinnedKinds/);
      expect(() => parseFilter({ favouriteKinds: ["sticker"] })).toThrow(
        /rewardFilter\.favouriteKinds/,
      );
    });
  });

  it("migrates the legacy farmAllCategories boolean through the shared migration path", () => {
    const { settings, diagnostics } = parseCliSettingsWithDiagnostics({
      platform: {
        twitch: { farmAllCategories: false, categories: [{ id: "13", name: "Rust" }] },
        kick: { farmAllCategories: true },
      },
    });

    expect(settings.platform.twitch.categoryMode).toBe("include");
    expect(settings.platform.twitch.categories).toEqual([{ id: "13", name: "Rust" }]);
    expect(settings.platform.kick.categoryMode).toBe("all");
    expect(settings.platform.twitch).not.toHaveProperty("farmAllCategories");
    expect(diagnostics.map((diagnostic) => diagnostic.path)).toContain(
      "platform.twitch.farmAllCategories",
    );
  });

  it("rejects the legacy key as unknown once it is not the migrated shape", () => {
    // Post-migration the key is gone, so a document that still declares it at
    // the current schema version is a genuine unknown-key error.
    expect(() =>
      parseCliSettings({ schemaVersion: 5, platform: { twitch: { farmAllCategories: false } } }),
    ).toThrow(/farmAllCategories/);
  });
});

describe("subscription marks in the CLI config", () => {
  it("accepts and normalizes subscribedRewardMarks on both platforms", () => {
    const settings = parseCliSettings({
      platform: {
        twitch: { subscribedRewardMarks: ["campaign:sub", "campaign:sub", "broken"] },
        kick: { subscribedRewardMarks: [] },
      },
    });

    expect(settings.platform.twitch.subscribedRewardMarks).toEqual(["campaign:sub"]);
    expect(settings.platform.kick.subscribedRewardMarks).toEqual([]);
  });
});

describe("skipped rewards in the CLI config", () => {
  it("accepts and normalizes skippedRewards on both platforms", () => {
    const skipped = { campaignId: "campaign", rewardId: "reward", endsAt: "2999-01-01T00:00:00Z" };
    const settings = parseCliSettings({
      platform: {
        twitch: { skippedRewards: [skipped, skipped, { campaignId: "campaign" }, "broken"] },
        kick: { skippedRewards: [{ campaignId: "campaign", rewardId: "reward" }] },
      },
    });

    expect(settings.platform.twitch.skippedRewards).toEqual([skipped]);
    expect(settings.platform.kick.skippedRewards).toEqual([
      { campaignId: "campaign", rewardId: "reward" },
    ]);
  });
});

it("keeps only listed channel point goals through the CLI settings parser", () => {
  const settings = parseCliSettings({
    platform: {
      twitch: { watchlistChannels: ["blue"], channelPointGoals: { Blue: 300, other: 99 } },
      kick: { watchlistChannels: ["blue"], channelPointGoals: { "@BLUE": 800, other: 99 } },
    },
  });
  expect(settings.platform.twitch.channelPointGoals).toEqual({ blue: 300 });
  expect(settings.platform.kick.channelPointGoals).toEqual({ blue: 800 });
});
