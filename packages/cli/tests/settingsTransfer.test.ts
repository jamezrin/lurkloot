import { describe, expect, it } from "vitest";
import { PLATFORMS } from "@lurkloot/shared/models";
import {
  parseSettingsImportPayload,
  SETTINGS_EXPORT_KIND,
  type SettingsExportEnvelope,
} from "@lurkloot/shared/settingsExport";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { DEFAULT_CLI_SETTINGS, type CliSettings } from "../src/settings";
import {
  defaultAccountSettings,
  parseSettingsDocument,
  type AccountRef,
  type CliSettingsDocument,
} from "../src/settingsDocument";
import {
  ACCOUNT_SETTINGS_EXPORT_KIND,
  exportSettings,
  importSettings,
  SettingsTransferError,
  unknownAccountWarnings,
  type AccountSettingsExport,
} from "../src/settingsTransfer";

const TWITCH: AccountRef = { id: "twitch", platform: "twitch" };
const TWITCH_2: AccountRef = { id: "twitch-2", platform: "twitch" };
const KICK: AccountRef = { id: "kick", platform: "kick" };
const ONE_EACH = [TWITCH, KICK];
const TWO_TWITCH = [TWITCH, TWITCH_2, KICK];
// A throwaway shape only: no such webhook exists.
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
const OTHER = "https://discord.com/api/webhooks/876543210987654321/ZyX_wvu-6543210987654321";

const schemaVersion = CURRENT_SETTINGS_SCHEMA_VERSION;

function documentOf(
  accounts: Record<string, unknown>,
  settings: Record<string, unknown> = {},
): CliSettingsDocument {
  return parseSettingsDocument({ settings: { schemaVersion, ...settings }, accounts }).document;
}

const emptyDocument = () => documentOf({});
const oldDocument = (settings: Record<string, unknown> = {}) =>
  parseSettingsDocument({ settings: { schemaVersion, ...settings } }).document;

// What a file holds once it was written and read again.
const asFile = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const fullFile = (settings: Record<string, unknown>) => ({
  kind: SETTINGS_EXPORT_KIND,
  schemaVersion,
  settings,
});
const accountFile = (platform: string, settings: Record<string, unknown>) => ({
  kind: ACCOUNT_SETTINGS_EXPORT_KIND,
  schemaVersion,
  platform,
  settings,
});

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsTransferError);
    return (error as Error).message;
  }
  throw new Error("Expected a SettingsTransferError");
}

describe("exportSettings", () => {
  const document = documentOf(
    {
      twitch: {
        autoClaim: false,
        watchlistChannels: ["owl"],
        twitchExtensions: { nopixel: { enabled: true } },
      },
      kick: { autoClaim: false, enabled: false },
    },
    { pollIntervalMinutes: 7, notifications: { discord: { webhookUrl: WEBHOOK } } },
  );

  it("writes today's format when one account per platform agrees", () => {
    const file = asFile(exportSettings(document, ONE_EACH)) as SettingsExportEnvelope<CliSettings>;
    expect(Object.keys(file)).toEqual(["kind", "schemaVersion", "exportedAt", "settings"]);
    expect(file).toMatchObject({ kind: SETTINGS_EXPORT_KIND, schemaVersion });
    expect(Number.isNaN(Date.parse(file.exportedAt))).toBe(false);
    const { notifications: _local, ...exported } = DEFAULT_CLI_SETTINGS;
    expect(Object.keys(file.settings).sort()).toEqual(Object.keys(exported).sort());
    expect(JSON.stringify(file)).not.toMatch(
      /webhook|authToken|sessionToken|deviceId|twitchIntegrity/i,
    );

    // The extension reads it too.
    const { settings } = parseSettingsImportPayload(file);
    expect(settings).toMatchObject({
      autoClaim: false,
      pollIntervalMinutes: 7,
      twitchExtensions: { nopixel: { enabled: true } },
      platform: { twitch: { watchlistChannels: ["owl"], enabled: true }, kick: { enabled: false } },
    });

    const imported = importSettings(emptyDocument(), ONE_EACH, file);
    expect(imported.diagnostics).toEqual([]);
    expect(imported.document.accounts).toEqual(document.accounts);
    expect(imported.document.shared).toEqual({
      ...document.shared,
      notifications: DEFAULT_CLI_SETTINGS.notifications,
    });
  });

  it("reads the old layout as it reads the other", () => {
    const old = oldDocument({ autoClaim: false, platform: { kick: { enabled: false } } });
    expect(exportSettings(old, ONE_EACH)).toMatchObject({
      kind: SETTINGS_EXPORT_KIND,
      settings: { autoClaim: false, platform: { twitch: { enabled: true } } },
    });
  });

  it("refuses accounts that differ in a setting the file holds once", () => {
    const differing = documentOf({
      twitch: { priorityMode: "lowest_availability", autoClaim: false },
    });
    const message = failure(() => exportSettings(differing, ONE_EACH));
    expect(message).toContain("priorityMode");
    expect(message).toContain("autoClaim");
    expect(message).not.toContain("preferKnownChannels");
    expect(message).toContain("twitch, kick");
    expect(message).toContain("--account");
  });

  it("never names or takes a platform's placeholder", () => {
    const accounts = [
      { id: "twitch", platform: "twitch" as const },
      { id: "kick", platform: "kick" as const, placeholder: true as const },
    ];
    const differing = documentOf({ twitch: { autoClaim: false } });
    expect(failure(() => exportSettings(differing, accounts))).toMatch(/are: twitch$/);
    expect(failure(() => exportSettings(differing, accounts, "kick"))).toBe(
      "There is no account kick. The accounts are: twitch",
    );
    const nobody = accounts.map((account) => ({ ...account, placeholder: true as const }));
    expect(failure(() => exportSettings(differing, nobody))).toMatch(/Sign in first/);
    expect(failure(() => exportSettings(differing, nobody, "kick"))).toBe(
      "There is no account kick: there are no accounts",
    );
    // Settings can be there before the first sign-in.
    const before = importSettings(emptyDocument(), nobody, accountFile("kick", { enabled: false }));
    expect(before.document.accounts.kick.enabled).toBe(false);
    expect(exportSettings(emptyDocument(), nobody).kind).toBe(SETTINGS_EXPORT_KIND);
  });

  it("does not count twitchExtensions as a difference", () => {
    const extensions = documentOf({ twitch: { twitchExtensions: { nopixel: { enabled: true } } } });
    expect(exportSettings(extensions, ONE_EACH).kind).toBe(SETTINGS_EXPORT_KIND);
  });

  it("refuses several accounts on a platform, whatever their settings", () => {
    const message = failure(() => exportSettings(emptyDocument(), TWO_TWITCH));
    expect(message).toContain("twitch, twitch-2, kick");
    expect(message).toContain("--account");
  });

  it("writes one account's own settings, in a file the extension refuses", () => {
    const two = documentOf(
      { "twitch-2": { watchlistChannels: ["owl"] } },
      { pollIntervalMinutes: 7, notifications: { discord: { webhookUrl: WEBHOOK } } },
    );
    const file = asFile(exportSettings(two, TWO_TWITCH, "twitch-2")) as AccountSettingsExport;
    expect(Object.keys(file)).toEqual([
      "kind",
      "schemaVersion",
      "exportedAt",
      "platform",
      "settings",
    ]);
    expect(file).toMatchObject({
      kind: "lurkloot-account-settings",
      schemaVersion,
      platform: "twitch",
    });
    expect(file.settings).toEqual({
      ...defaultAccountSettings("twitch"),
      watchlistChannels: ["owl"],
    });
    expect(JSON.stringify(file)).not.toMatch(/webhook|notifications|pollIntervalMinutes/);
    expect(() => parseSettingsImportPayload(file)).toThrow(/unrecognized "kind"/);
  });

  it("writes the defaults for an account without an entry", () => {
    expect(exportSettings(oldDocument({ autoClaim: false }), TWO_TWITCH, "twitch-2")).toMatchObject(
      { settings: { autoClaim: true } },
    );
  });

  it("lists the accounts for an unknown id", () => {
    const message = failure(() => exportSettings(document, ONE_EACH, "twitch-2"));
    expect(message).toContain("There is no account twitch-2");
    expect(message).toContain("twitch, kick");
  });
});

describe("importSettings from a full file", () => {
  const file = fullFile({
    autoClaim: false,
    pollIntervalMinutes: 9,
    twitchExtensions: { nopixel: { enabled: true } },
    platform: { twitch: { watchlistChannels: ["owl"] }, kick: { enabled: false } },
  });

  it("gives each account its platform's half, and the other settings to both", () => {
    const before = documentOf({
      twitch: { excludedChannels: ["gone"] },
      "twitch-7": { autoClaim: false },
    });
    const { document } = importSettings(before, ONE_EACH, file);
    expect(document.shared.pollIntervalMinutes).toBe(9);
    expect(document.accounts).toEqual({
      "twitch-7": before.accounts["twitch-7"],
      twitch: {
        ...defaultAccountSettings("twitch"),
        autoClaim: false,
        watchlistChannels: ["owl"],
        twitchExtensions: {
          ...DEFAULT_CLI_SETTINGS.twitchExtensions,
          nopixel: { enabled: true, autoOpenPacks: false },
        },
      },
      kick: { ...defaultAccountSettings("kick"), autoClaim: false, enabled: false },
    });
  });

  it("goes to the account a platform has, whatever its number", () => {
    const { document } = importSettings(emptyDocument(), [TWITCH_2, KICK], file);
    expect(Object.keys(document.accounts).sort()).toEqual(["kick", "twitch-2"]);
    expect(document.accounts["twitch-2"].watchlistChannels).toEqual(["owl"]);
  });

  it("changes only the named account", () => {
    const before = documentOf({ twitch: { excludedChannels: ["kept"] } });
    for (const accounts of [ONE_EACH, TWO_TWITCH]) {
      const { document } = importSettings(before, accounts, file, "kick");
      expect(document.shared).toEqual(before.shared);
      expect(document.accounts).toEqual({
        twitch: before.accounts.twitch,
        kick: { ...defaultAccountSettings("kick"), autoClaim: false, enabled: false },
      });
    }
  });

  it("is refused without an account when a platform has several", () => {
    const message = failure(() => importSettings(emptyDocument(), TWO_TWITCH, file));
    expect(message).toContain("--account");
    expect(message).toContain("twitch, twitch-2, kick");
  });

  it("keeps the old layout while only shared settings change", () => {
    const old = oldDocument({ autoClaim: false });
    const shared = fullFile({ autoClaim: false, pollIntervalMinutes: 9 });
    expect(importSettings(old, ONE_EACH, shared).document).toEqual({
      ...old,
      shared: { ...old.shared, pollIntervalMinutes: 9 },
    });
    expect(importSettings(old, ONE_EACH, file).document.layout).toBe("accounts");
  });

  it("never touches the notification channels, not even with a broken block", () => {
    const local = documentOf({}, { notifications: { discord: { webhookUrl: WEBHOOK } } });
    for (const notifications of [
      { discord: { webhookUrl: OTHER } },
      { slack: {}, discord: "nope" },
    ]) {
      const { document } = importSettings(local, ONE_EACH, fullFile({ notifications }));
      expect(document.shared.notifications.discord.webhookUrl).toBe(WEBHOOK);
    }
  });

  it("does not change what it is given", () => {
    const before = documentOf({ twitch: { autoClaim: true } });
    const copy = structuredClone(before);
    importSettings(before, ONE_EACH, file);
    expect(before).toEqual(copy);
  });

  it("reads a file without a schemaVersion as an unversioned document", () => {
    const { document } = importSettings(emptyDocument(), ONE_EACH, {
      kind: SETTINGS_EXPORT_KIND,
      settings: { autoClaim: false, farmPinnedOnly: true },
    });
    for (const id of PLATFORMS)
      expect(document.accounts[id]).toMatchObject({
        autoClaim: false,
        rewardFilter: { kinds: [], favouriteKinds: [] },
      });
  });

  it("reports renamed keys by their path in the file", () => {
    const { diagnostics } = importSettings(emptyDocument(), ONE_EACH, {
      ...fullFile({ platform: { kick: { idleWatchlistChannels: ["owl"] } } }),
      schemaVersion: 6,
    });
    expect(diagnostics).toMatchObject([
      {
        path: "settings.platform.kick.idleWatchlistChannels",
        replacement: "settings.platform.kick.watchlistChannels",
      },
    ]);
  });

  it("rejects a file that is not a settings export", () => {
    const importing = (raw: unknown) =>
      failure(() => importSettings(emptyDocument(), ONE_EACH, raw));
    expect(importing({ foo: "bar" })).toMatch(/unrecognized "kind"/);
    expect(importing(null)).toMatch(/expected a JSON object/);
    expect(importing([])).toMatch(/expected a JSON object/);
    expect(importing({ kind: SETTINGS_EXPORT_KIND })).toMatch(/missing "settings"/);
    expect(importing({ kind: ACCOUNT_SETTINGS_EXPORT_KIND, platform: "kick" })).toMatch(
      /missing "settings"/,
    );
  });

  it("rejects extension-only settings and a newer version", () => {
    const importing = (raw: unknown) =>
      failure(() => importSettings(emptyDocument(), ONE_EACH, raw));
    expect(importing(fullFile({ muteFarmingTabs: true }))).toMatch(
      /"muteFarmingTabs" is an extension-only setting/,
    );
    expect(importing({ ...fullFile({}), schemaVersion: schemaVersion + 1 })).toMatch(/version/);
  });
});

describe("importSettings from one account's file", () => {
  const file = accountFile("twitch", { autoClaim: false, watchlistChannels: ["owl"] });
  const imported = {
    ...defaultAccountSettings("twitch"),
    autoClaim: false,
    watchlistChannels: ["owl"],
  };

  it("round-trips through an export", () => {
    const before = documentOf({ twitch: file.settings, kick: { enabled: false } });
    const exported = asFile(exportSettings(before, TWO_TWITCH, "twitch"));
    const { document, diagnostics } = importSettings(before, TWO_TWITCH, exported, "twitch-2");
    expect(diagnostics).toEqual([]);
    expect(document).toEqual({
      ...before,
      accounts: { ...before.accounts, "twitch-2": imported },
    });
  });

  it("goes into the platform's only account without --account", () => {
    const before = documentOf({ "twitch-7": { enabled: false } }, { pollIntervalMinutes: 9 });
    expect(importSettings(before, [TWITCH_2, KICK], file).document).toEqual({
      ...before,
      accounts: { ...before.accounts, "twitch-2": imported },
    });
  });

  it("needs --account when the platform has several", () => {
    const message = failure(() => importSettings(emptyDocument(), TWO_TWITCH, file));
    expect(message).toContain("--account");
    expect(message).toContain("twitch, twitch-2");
  });

  it("is refused for an account of the other platform", () => {
    const message = failure(() => importSettings(emptyDocument(), TWO_TWITCH, file, "kick"));
    expect(message).toContain("Twitch");
    expect(message).toContain("twitch, twitch-2");
  });

  it("lists the accounts for an unknown id", () => {
    const message = failure(() => importSettings(emptyDocument(), TWO_TWITCH, file, "twitch-3"));
    expect(message).toContain("There is no account twitch-3");
    expect(message).toContain("twitch, twitch-2, kick");
  });

  it("gives only the account its settings in the old layout, which then changes", () => {
    const old = oldDocument({ platform: { kick: { enabled: false } } });
    const { document } = importSettings(old, ONE_EACH, file);
    expect(document).toEqual({
      layout: "accounts",
      shared: old.shared,
      accounts: { twitch: imported, kick: old.accounts.kick },
    });
  });

  it("migrates an older version, naming the keys as the file has them", () => {
    const { document, diagnostics } = importSettings(
      emptyDocument(),
      TWO_TWITCH,
      { ...accountFile("twitch", { idleWatchlistChannels: ["owl"] }), schemaVersion: 6 },
      "twitch-2",
    );
    expect(document.accounts["twitch-2"].watchlistChannels).toEqual(["owl"]);
    expect(diagnostics).toMatchObject([
      {
        path: "settings.idleWatchlistChannels",
        message: "settings.idleWatchlistChannels is deprecated; use settings.watchlistChannels",
      },
    ]);
  });

  it("refuses a newer version, an unknown key and the other platform's", () => {
    const importing = (raw: unknown) =>
      failure(() => importSettings(emptyDocument(), ONE_EACH, raw));
    expect(importing({ ...file, schemaVersion: schemaVersion + 1 })).toMatch(/version/);
    expect(importing(accountFile("twitch", { wat: 1 }))).toContain('unknown CLI setting "wat"');
    expect(importing(accountFile("twitch", { autoClaimChallenges: true }))).toContain(
      '"autoClaimChallenges" is a setting of Kick accounts only',
    );
    expect(importing(accountFile("kick", { twitchExtensions: {} }))).toContain("twitchExtensions");
    expect(importing(accountFile("twitch", { pollIntervalMinutes: 3 }))).toContain(
      '"pollIntervalMinutes" applies to every account, so this file cannot hold it',
    );
    expect(importing(accountFile("youtube", {}))).toContain('"platform"');
  });

  it("ignores notification channels someone put into it", () => {
    const { document } = importSettings(
      emptyDocument(),
      ONE_EACH,
      accountFile("twitch", { ...file.settings, notifications: { discord: "nope" } }),
    );
    expect(document.accounts).toEqual({ twitch: imported });
    expect(document.shared).toEqual(emptyDocument().shared);
  });
});

describe("unknownAccountWarnings", () => {
  it("names each entry no account has", () => {
    const document = documentOf({ twitch: {}, "twitch-3": {}, kick: {}, "kick-2": {} });
    const warnings = unknownAccountWarnings(document, ONE_EACH);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("accounts.twitch-3");
    expect(warnings[1]).toContain("accounts.kick-2");
    for (const warning of warnings) expect(warning).toContain("lurkloot auth status");
  });

  it("has nothing to say about the old layout, which has no entries", () => {
    expect(unknownAccountWarnings(oldDocument(), [TWITCH_2, KICK])).toEqual([]);
  });
});
