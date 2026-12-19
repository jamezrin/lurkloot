import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { IDLE_WATCHLIST_LIMIT } from "@lurkloot/shared/settings";
import { describe, expect, it } from "vitest";
import {
  CliSettingsValidationError,
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
} from "../src/settings";
import {
  composeAccountSettings,
  defaultAccountSettings,
  parseSettingsDocument,
  platformOfAccountId,
  withAccountSettings,
  type AccountRef,
} from "../src/settingsDocument";

const TWITCH: AccountRef = { id: "twitch", platform: "twitch" };
const TWITCH_2: AccountRef = { id: "twitch-2", platform: "twitch" };
const KICK: AccountRef = { id: "kick", platform: "kick" };
const CURRENT = { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION };

function documentOf(raw: { settings?: unknown; accounts?: unknown }) {
  return parseSettingsDocument(raw).document;
}

// A path and where the message says its value went.
function moves(diagnostics: ReturnType<typeof parseSettingsDocument>["diagnostics"]) {
  return diagnostics.map((diagnostic) => [
    diagnostic.path,
    "replacement" in diagnostic ? diagnostic.replacement : undefined,
  ]);
}

function failure(raw: { settings?: unknown; accounts?: unknown }): CliSettingsValidationError {
  try {
    parseSettingsDocument(raw);
  } catch (error) {
    if (error instanceof CliSettingsValidationError) return error;
    throw error;
  }
  throw new Error("expected the settings to be refused");
}

describe("platformOfAccountId", () => {
  it("reads the platform from a valid id only", () => {
    expect(platformOfAccountId("twitch")).toBe("twitch");
    expect(platformOfAccountId("kick-12")).toBe("kick");
    for (const id of ["Twitch", "twitch-0", "twitch-", "twitch-02", "youtube", "", " kick"]) {
      expect(platformOfAccountId(id), id).toBeUndefined();
    }
  });
});

describe("the old layout", () => {
  it("gives twitch and kick the same per-account values and their own block", () => {
    const document = documentOf({
      settings: {
        ...CURRENT,
        autoClaim: false,
        pollIntervalMinutes: 7,
        platform: {
          twitch: { enabled: false, watchlistChannels: ["a"] },
          kick: { watchlistChannels: ["b"] },
        },
      },
    });
    expect(document.layout).toBe("old");
    expect(Object.keys(document.accounts)).toEqual(["twitch", "kick"]);
    expect(document.shared.pollIntervalMinutes).toBe(7);
    expect(document.accounts.twitch).toMatchObject({
      autoClaim: false,
      enabled: false,
      watchlistChannels: ["a"],
    });
    expect(document.accounts.kick).toMatchObject({
      autoClaim: false,
      enabled: true,
      watchlistChannels: ["b"],
    });
  });

  it("composes another account to the defaults, with the shared values", () => {
    const document = documentOf({
      settings: { ...CURRENT, autoClaim: false, pollIntervalMinutes: 7 },
    });
    expect(composeAccountSettings(document, TWITCH_2)).toEqual({
      ...DEFAULT_CLI_SETTINGS,
      pollIntervalMinutes: 7,
      platform: {
        twitch: DEFAULT_CLI_SETTINGS.platform.twitch,
        kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: false },
      },
    });
  });

  it.each([true, false])("keeps today's order for idleWatchlistFallbackOnly: %s", (value) => {
    const settings = { ...CURRENT, idleWatchlistFallbackOnly: value };
    const document = documentOf({ settings });
    const today = parseCliSettings(settings);
    for (const platform of ["twitch", "kick"] as const) {
      expect(document.accounts[platform].watchSourcePriority).toEqual(
        today.platform[platform].watchSourcePriority,
      );
    }
  });

  it("reports diagnostics by their path in the file", () => {
    const { diagnostics } = parseSettingsDocument({
      settings: { schemaVersion: 9, platform: { kick: { idleWatchlistChannels: ["a"] } } },
    });
    expect(diagnostics).toEqual([
      {
        code: "deprecated_property",
        path: "settings.platform.kick.idleWatchlistChannels",
        replacement: "settings.platform.kick.watchlistChannels",
        message:
          "settings.platform.kick.idleWatchlistChannels is deprecated; use settings.platform.kick.watchlistChannels",
      },
    ]);
  });
});

describe("the accounts layout", () => {
  it("fills an entry's missing keys with the defaults", () => {
    const document = documentOf({
      settings: { ...CURRENT, pollIntervalMinutes: 3 },
      accounts: { "twitch-2": { priorityMode: "lowest_availability", watchlistChannels: ["a"] } },
    });
    expect(document.layout).toBe("accounts");
    expect(document.shared.pollIntervalMinutes).toBe(3);
    expect(document.accounts).toEqual({
      "twitch-2": {
        ...defaultAccountSettings("twitch"),
        priorityMode: "lowest_availability",
        watchlistChannels: ["a"],
      },
    });
  });

  it.each([{}, { "twitch-2": { autoClaim: false } }])(
    "gives an account without an entry the defaults, farming on (%j)",
    (accounts) => {
      const document = documentOf({ accounts });
      const settings = composeAccountSettings(document, KICK);
      expect(settings.autoClaim).toBe(true);
      expect(settings.platform.kick).toEqual(DEFAULT_CLI_SETTINGS.platform.kick);
      expect(settings.platform.kick.enabled).toBe(true);
      expect(settings.platform.twitch.enabled).toBe(false);
    },
  );

  it("keeps an entry whose id no account has yet, for each platform", () => {
    const document = documentOf({
      settings: CURRENT,
      accounts: { "twitch-9": {}, "kick-7": { autoClaimChallenges: false } },
    });
    expect(document.accounts["twitch-9"]).toEqual(defaultAccountSettings("twitch"));
    expect(document.accounts["kick-7"]).toEqual({
      ...defaultAccountSettings("kick"),
      autoClaimChallenges: false,
    });
    expect(document.accounts["kick-7"]).not.toHaveProperty("twitchExtensions");
  });

  it("merges a partial twitchExtensions over the defaults", () => {
    const document = documentOf({
      settings: CURRENT,
      accounts: { twitch: { twitchExtensions: { nopixel: { enabled: true } } } },
    });
    const settings = composeAccountSettings(document, TWITCH);
    expect(settings.twitchExtensions).toEqual({
      ...DEFAULT_CLI_SETTINGS.twitchExtensions,
      nopixel: { ...DEFAULT_CLI_SETTINGS.twitchExtensions.nopixel, enabled: true },
    });
  });
});

describe("migrating an accounts file", () => {
  it("renames keys in the entries of both platforms and names them as written", () => {
    const { document, diagnostics } = parseSettingsDocument({
      settings: { schemaVersion: 9 },
      accounts: {
        "twitch-2": { idleWatchlistChannels: ["a"] },
        kick: { idleWatchlistChannels: ["b"] },
      },
    });
    expect(document.accounts["twitch-2"].watchlistChannels).toEqual(["a"]);
    expect(document.accounts.kick.watchlistChannels).toEqual(["b"]);
    expect(moves(diagnostics)).toEqual([
      ["accounts.twitch-2.idleWatchlistChannels", "accounts.twitch-2.watchlistChannels"],
      ["accounts.kick.idleWatchlistChannels", "accounts.kick.watchlistChannels"],
    ]);
  });

  it("follows the unversioned rule without a schemaVersion", () => {
    // Before version 12 an empty list of reward kinds meant every kind.
    const entry = { rewardFilter: { kinds: [] }, running: false, watchQueueChannels: ["a"] };
    const { document, diagnostics } = parseSettingsDocument({ accounts: { twitch: entry } });
    const today = parseCliSettings({ platform: { twitch: { rewardFilter: { kinds: [] } } } });
    expect(document.accounts.twitch.rewardFilter).toEqual(today.platform.twitch.rewardFilter);
    expect(document.accounts.twitch.enabled).toBe(false);
    expect(document.accounts.twitch.watchlistChannels).toEqual(["a"]);
    expect(diagnostics.map((diagnostic) => diagnostic.path).sort()).toEqual([
      "accounts.twitch.running",
      "accounts.twitch.watchQueueChannels",
    ]);
  });

  it("accepts a legacy top-level key in an entry, for that account only", () => {
    const { document, diagnostics } = parseSettingsDocument({
      settings: { schemaVersion: 6 },
      accounts: {
        "kick-2": {
          farmingEligibility: { farmUnlinkedCampaigns: false, farmSubscriptionCampaigns: false },
          campaignPriorities: { low: 1, high: 2 },
          priorityMode: "priority_list_only",
        },
        twitch: {},
      },
    });
    expect(document.accounts["kick-2"]).toMatchObject({
      unlinkedCampaigns: "skip",
      campaignPins: ["high", "low"],
      priorityMode: "ending_soonest",
      rewardFilter: { kinds: [], favouriteKinds: [], subscriptions: "skip" },
    });
    expect(document.accounts.twitch).toEqual(defaultAccountSettings("twitch"));
    for (const { path, message } of diagnostics) {
      expect(path).toMatch(/^accounts\.kick-2\./);
      expect(message.startsWith(path)).toBe(true);
      expect(message).not.toMatch(/platform\.|twitch/);
    }
    expect(moves(diagnostics)).toContainEqual([
      "accounts.kick-2.farmingEligibility.farmUnlinkedCampaigns",
      "accounts.kick-2.unlinkedCampaigns",
    ]);
  });

  it.each([
    [{ farmPinnedOnly: true }, true],
    [{ farmPinnedOnly: false }, false],
    [{ priorityMode: "priority_list_only" }, true],
    [{ priorityMode: "priority_list_only", farmPinnedOnly: false }, false],
  ])("says what became of the old switch for pinned campaigns only (%j)", (entry, emptied) => {
    const { document, diagnostics } = parseSettingsDocument({
      settings: { schemaVersion: 6 },
      accounts: { kick: entry },
    });
    const { kinds, favouriteKinds } = document.accounts.kick.rewardFilter;
    expect([kinds, favouriteKinds].every((list) => list.length === 0)).toBe(emptied);
    expect(diagnostics.length).toBe(Object.keys(entry).length);
    for (const { path, message } of diagnostics)
      expect(message).toBe(
        emptied
          ? `${path} is from an older version; accounts.kick.rewardFilter.favouriteKinds and accounts.kick.rewardFilter.kinds are now empty`
          : `${path} is from an older version and changes nothing here`,
      );
  });

  it("reports a diagnostic about settings once, whatever the number of entries", () => {
    const { diagnostics } = parseSettingsDocument({
      settings: { ...CURRENT, tablessMode: true },
      accounts: { twitch: {}, "twitch-2": {}, kick: {} },
    });
    expect(diagnostics.map((diagnostic) => diagnostic.path)).toEqual(["settings.tablessMode"]);
  });

  it("accepts enabledLogLevels under settings", () => {
    expect(() =>
      parseSettingsDocument({ settings: { enabledLogLevels: ["error"] }, accounts: {} }),
    ).not.toThrow();
  });

  it("names the entry whose watchlist is too long", () => {
    const channels = Array.from({ length: IDLE_WATCHLIST_LIMIT + 1 }, (_, index) => `c${index}`);
    const { diagnostics } = parseSettingsDocument({
      settings: CURRENT,
      accounts: { "twitch-2": { watchlistChannels: channels } },
    });
    expect(diagnostics).toMatchObject([
      { code: "limit_exceeded", path: "accounts.twitch-2.watchlistChannels" },
    ]);
  });

  it("refuses a version this build does not know", () => {
    expect(() =>
      parseSettingsDocument({
        settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION + 1 },
        accounts: { twitch: {} },
      }),
    ).toThrow(/newer than this build supports/);
  });
});

describe("settings in the wrong place", () => {
  it("refuses per-account keys under settings beside accounts, all in one error", () => {
    const error = failure({
      settings: {
        ...CURRENT,
        autoClaim: false,
        twitchExtensions: {},
        platform: { twitch: { enabled: false } },
      },
      accounts: {},
    });
    expect(error.paths).toEqual([
      "settings.autoClaim",
      "settings.twitchExtensions",
      "settings.platform.twitch.enabled",
    ]);
    expect(error.message).toMatch(/"settings\.autoClaim".*account's entry under "accounts"/);
    expect(error.message).toMatch(
      /"settings\.platform\.twitch\.enabled".*"accounts\.twitch\.enabled"/,
    );
  });

  it.each([{}, { twitch: {} }, "x"])("refuses settings.platform itself (%j)", (platform) => {
    expect(failure({ settings: { ...CURRENT, platform }, accounts: {} }).message).toContain(
      '"settings.platform',
    );
  });

  // Each lands on an account once migrated, so it is refused by the name written.
  it.each([
    [0, "running", false],
    [0, "autoClaimChannelPoints", true],
    [6, "campaignPriorities", { a: 1 }],
    [7, "farmPinnedOnly", false],
    [7, "farmingEligibility", { farmUnlinkedCampaigns: true }],
    [7, "farmingEligibility", { farmSubscriptionCampaigns: true }],
    [10, "campaignPins", ["a"]],
  ])("refuses a legacy per-account key under settings (v%i %s)", (schemaVersion, key, value) => {
    const error = failure({ settings: { schemaVersion, [key]: value }, accounts: {} });
    expect(error.paths).toEqual([`settings.${key}`]);
    expect(error.message).toContain(`"settings.${key}"`);
  });

  it.each([
    [CURRENT_SETTINGS_SCHEMA_VERSION, "idleWatchlistFallbackOnly"],
    [0, "watchQueueFallbackOnly"],
  ])("refuses the old layout's fallback switch in both places (v%i %s)", (schemaVersion, key) => {
    for (const value of [true, false]) {
      const error = failure({
        settings: { schemaVersion, [key]: value },
        accounts: { kick: { [key]: value } },
      });
      expect(error.paths).toEqual([`settings.${key}`, `accounts.kick.${key}`]);
      expect(error.message.match(/exists only in the old layout/g)).toHaveLength(2);
    }
  });

  it("sends an all-accounts key in an entry to settings", () => {
    const error = failure({
      settings: CURRENT,
      accounts: { twitch: { pollIntervalMinutes: 3, schemaVersion: 14 } },
    });
    expect(error.paths).toEqual([
      "accounts.twitch.pollIntervalMinutes",
      "accounts.twitch.schemaVersion",
    ]);
    expect(error.message).toMatch(
      /"accounts\.twitch\.pollIntervalMinutes".*"settings\.pollIntervalMinutes"/,
    );
  });

  it.each([
    [CURRENT_SETTINGS_SCHEMA_VERSION, "twitchExtensions", {}],
    [CURRENT_SETTINGS_SCHEMA_VERSION, "autoClaimChannelPoints", true],
    [0, "autoClaimChannelPoints", true],
  ])("refuses a Twitch setting in a Kick entry (v%i %s)", (schemaVersion, key, value) => {
    const error = failure({ settings: { schemaVersion }, accounts: { kick: { [key]: value } } });
    expect(error.paths).toEqual([`accounts.kick.${key}`]);
    expect(error.message).toMatch(/Twitch/);
  });
});

describe("invalid accounts", () => {
  it.each(["Twitch", "twitch-0", "youtube"])("names the invalid id %s", (id) => {
    const error = failure({ settings: CURRENT, accounts: { [id]: {} } });
    expect(error.paths).toEqual([`accounts.${id}`]);
    expect(error.message).toContain(`"accounts.${id}"`);
  });

  it.each([null, [], "x", 3])("refuses an entry that is not an object (%j)", (entry) => {
    expect(failure({ accounts: { twitch: entry } }).message).toContain(
      '"accounts.twitch" must be a JSON object',
    );
  });

  it.each([null, [], "x"])("refuses accounts that is not an object (%j)", (accounts) => {
    expect(() => parseSettingsDocument({ accounts })).toThrow(/"accounts" must be a JSON object/);
  });

  it("names unknown keys where the user wrote them, beside every other problem", () => {
    const error = failure({
      settings: { ...CURRENT, nope: 1, compatibility: { twitch: { nope: 1 } } },
      accounts: {
        "twitch-2": {
          nope: 1,
          platform: {},
          enabledLogLevels: [],
          muteFarmingTabs: true,
          categoryMode: "some",
          rewardFilter: { nope: 1 },
          twitchExtensions: { nopixel: { enabled: "yes" } },
        },
      },
    });
    expect([...error.paths].sort()).toEqual([
      "accounts.twitch-2.categoryMode",
      "accounts.twitch-2.enabledLogLevels",
      "accounts.twitch-2.muteFarmingTabs",
      "accounts.twitch-2.nope",
      "accounts.twitch-2.platform",
      "accounts.twitch-2.rewardFilter.nope",
      "accounts.twitch-2.twitchExtensions.nopixel.enabled",
      "settings.compatibility.twitch.nope",
      "settings.nope",
    ]);
    expect(error.message).toContain('"accounts.twitch-2.nope"');
    expect(error.message).toContain('"accounts.twitch-2.categoryMode" must be one of');
    expect(error.message).toContain('"nope" under accounts.twitch-2.rewardFilter');
    expect(error.message).toContain('"accounts.twitch-2.twitchExtensions.nopixel.enabled"');
    expect(error.message).toContain('"settings.nope"');
    expect(error.message).toContain('"nope" under settings.compatibility.twitch');
    expect(error.message).not.toContain("platform.twitch");
  });

  it("names a renamed key that still fails by its old name", () => {
    const entry = {
      idleWatchlistStreakChannels: ["a"],
      farmingEligibility: { farmUnlinkedCampaigns: "maybe" },
      verboseLogging: true,
    };
    const error = failure({ accounts: { kick: entry } });
    expect(error.message).toContain('"accounts.kick.idleWatchlistStreakChannels"');
    expect(error.message).toContain('"accounts.kick.farmingEligibility.farmUnlinkedCampaigns"');
    expect(error.message).toContain('"accounts.kick.verboseLogging"');
    expect(error.message).not.toContain("platform.");
  });
});

describe("withAccountSettings", () => {
  const layouts = {
    old: documentOf({
      settings: {
        ...CURRENT,
        autoClaim: false,
        pollIntervalMinutes: 7,
        twitchExtensions: { nopixel: { enabled: true } },
        platform: { kick: { enabled: false } },
      },
    }),
    accounts: documentOf({
      settings: { ...CURRENT, offlineRetryLimit: 5 },
      accounts: { twitch: { autoClaim: false }, "kick-3": { enabled: false } },
    }),
  };

  it.each(["old", "accounts"] as const)("undoes composing (%s)", (layout) => {
    const document = layouts[layout];
    const accounts: AccountRef[] = [TWITCH, TWITCH_2, KICK, { id: "kick-3", platform: "kick" }];
    for (const account of accounts) {
      const settings = composeAccountSettings(document, account);
      expect(withAccountSettings(document, account, settings), account.id).toEqual(document);
    }
  });

  it("changes the shared values and that account's entry only", () => {
    const before = structuredClone(layouts.accounts);
    const settings = composeAccountSettings(layouts.accounts, TWITCH_2);
    const after = withAccountSettings(layouts.accounts, TWITCH_2, {
      ...settings,
      pollIntervalMinutes: 9,
      priorityMode: "lowest_availability",
    });
    expect(after).toEqual({
      ...before,
      shared: { ...before.shared, pollIntervalMinutes: 9 },
      accounts: {
        ...before.accounts,
        "twitch-2": { ...defaultAccountSettings("twitch"), priorityMode: "lowest_availability" },
      },
    });
    expect(layouts.accounts).toEqual(before);
  });

  it("leaves the old layout only when a per-account value changes", () => {
    const settings = composeAccountSettings(layouts.old, KICK);
    const shared = withAccountSettings(layouts.old, KICK, { ...settings, pollIntervalMinutes: 9 });
    expect(shared.layout).toBe("old");
    const own = withAccountSettings(layouts.old, KICK, { ...settings, autoClaim: true });
    expect(own.layout).toBe("accounts");
    expect(own.accounts.kick.autoClaim).toBe(true);
    expect(own.accounts.twitch.autoClaim).toBe(false);
  });
});
