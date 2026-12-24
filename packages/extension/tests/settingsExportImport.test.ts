import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "@lurkloot/shared/settings";
import {
  InvalidSettingsImportError,
  SETTINGS_EXPORT_KIND,
  buildSettingsExportPayload,
  parseSettingsImportPayload,
  withoutUnexportedSettings,
} from "@lurkloot/shared/settingsExport";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  UnsupportedSettingsVersionError,
} from "@lurkloot/shared/settingsSchema";

describe("settings export/import", () => {
  it.each([
    ["start", "24:00"],
    ["start", ""],
    ["end", "6am"],
    ["end", null],
    ["timeZone", " "],
  ] as const)(
    "disables an imported daily pause and resets only its invalid %s %j",
    (field, invalid) => {
      const imported = {
        enabled: true,
        start: "22:00",
        end: "06:00",
        timeZone: "Europe/Madrid",
      };
      const { settings } = parseSettingsImportPayload({
        kind: SETTINGS_EXPORT_KIND,
        settings: { watchPauseSchedule: { ...imported, [field]: invalid } },
      });
      expect(settings.watchPauseSchedule).toEqual({
        ...imported,
        enabled: false,
        [field]: DEFAULT_SETTINGS.watchPauseSchedule[field],
      });
    },
  );

  it("keeps an imported daily pause enabled when omitted fields take defaults", () => {
    const { settings } = parseSettingsImportPayload({
      kind: SETTINGS_EXPORT_KIND,
      settings: { watchPauseSchedule: { enabled: true, start: " 22:00 " } },
    });
    expect(settings.watchPauseSchedule).toEqual({
      ...DEFAULT_SETTINGS.watchPauseSchedule,
      enabled: true,
      start: "22:00",
    });
  });

  describe("reports whether the import turned the daily pause off", () => {
    const importPause = (watchPauseSchedule?: Record<string, unknown>) =>
      parseSettingsImportPayload({
        kind: SETTINGS_EXPORT_KIND,
        settings: watchPauseSchedule ? { watchPauseSchedule } : {},
      }).watchPauseTurnedOff;
    const usable = { enabled: true, start: "22:00", end: "06:00", timeZone: "Europe/Madrid" };

    it.each([{ start: "24:00" }, { end: "22:00" }, { timeZone: "Bad/Zone" }])(
      "says so for a pause that was on with %j",
      (unusable) => {
        expect(importPause({ ...usable, ...unusable })).toBe(true);
      },
    );

    it("stays quiet when the pause is imported as it was", () => {
      expect(importPause(usable)).toBe(false);
    });

    it("stays quiet when the pause was already off in the file", () => {
      expect(importPause({ ...usable, enabled: false, start: "24:00" })).toBe(false);
    });

    it("stays quiet when the file has no daily pause", () => {
      expect(importPause()).toBe(false);
    });
  });

  it("round-trips a customized settings object", () => {
    const settings = mergeSettings({
      ...DEFAULT_SETTINGS,
      platform: {
        ...DEFAULT_SETTINGS.platform,
        twitch: {
          ...DEFAULT_SETTINGS.platform.twitch,
          enabled: true,
          watchlistChannels: ["someone"],
          rewardFilter: {
            kinds: ["badge", "emote"],
            subscriptions: "only",
            pinnedKinds: ["badge", "emote"],
            favouriteKinds: ["badge", "emote"],
          },
          excludedCampaignIds: ["abc123"],
          campaignMode: "picked",
          pickedCampaignIds: ["def456"],
        },
        kick: {
          ...DEFAULT_SETTINGS.platform.kick,
          rewardFilter: {
            kinds: ["item"],
            subscriptions: "skip",
            pinnedKinds: ["item"],
            favouriteKinds: ["item"],
          },
          unlinkedCampaigns: "last",
          campaignPins: ["kick-pin"],
        },
      },
      languageOverride: "es",
    });

    const payload = buildSettingsExportPayload(settings);
    expect(payload.kind).toBe(SETTINGS_EXPORT_KIND);
    expect(payload.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);

    const { settings: imported, diagnostics } = parseSettingsImportPayload(
      JSON.parse(JSON.stringify(payload)),
    );
    expect(imported).toEqual(withoutUnexportedSettings(settings));
    expect(mergeSettings(imported).platform.twitch).toMatchObject({
      campaignMode: "picked",
      pickedCampaignIds: ["def456"],
    });
    expect(diagnostics).toEqual([]);
  });

  it("farms every campaign after importing a file without the picking settings", () => {
    const payload = JSON.parse(JSON.stringify(buildSettingsExportPayload(DEFAULT_SETTINGS)));
    for (const platform of ["twitch", "kick"]) {
      delete payload.settings.platform[platform].campaignMode;
      delete payload.settings.platform[platform].pickedCampaignIds;
    }
    const { settings } = parseSettingsImportPayload(payload);
    expect(mergeSettings(settings).platform.twitch).toMatchObject({
      campaignMode: "all",
      pickedCampaignIds: [],
    });
  });

  it("never carries credential-shaped fields, even when injected into the source object", () => {
    const settings = mergeSettings({
      ...DEFAULT_SETTINGS,
      // These are not real ExtensionSettings fields; simulate an attacker (or a
      // stale build) putting them on the object handed to buildSettingsExportPayload.
      authToken: "secret-token",
      sessionToken: "secret-session",
      deviceId: "secret-device",
      twitchIntegrity: { clientIntegrity: "secret" },
    } as never);

    const payload = buildSettingsExportPayload(settings);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/authToken|sessionToken|deviceId|twitchIntegrity|secret-/i);
  });

  it("strips credential-shaped fields injected directly into an import file", () => {
    const payload = buildSettingsExportPayload(DEFAULT_SETTINGS);
    const tampered = {
      ...payload,
      settings: {
        ...payload.settings,
        authToken: "secret-token",
        sessionToken: "secret-session",
      },
    };

    const { settings } = parseSettingsImportPayload(tampered);
    expect(settings).not.toHaveProperty("authToken");
    expect(settings).not.toHaveProperty("sessionToken");
    expect(JSON.stringify(settings)).not.toMatch(/secret-/);
  });

  it("rejects a payload from a future schema version instead of corrupting state", () => {
    const payload = buildSettingsExportPayload(DEFAULT_SETTINGS);
    const future = { ...payload, schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION + 1 };
    expect(() => parseSettingsImportPayload(future)).toThrow(UnsupportedSettingsVersionError);
  });

  it("migrates an older-version payload forward", () => {
    const payload = {
      kind: SETTINGS_EXPORT_KIND,
      schemaVersion: 0,
      exportedAt: new Date().toISOString(),
      settings: { autoClaim: false, watchQueueFallbackOnly: true },
    };
    const { settings, diagnostics } = parseSettingsImportPayload(payload);
    expect(settings.autoClaim).toBe(false);
    expect(settings.idleWatchlistFallbackOnly).toBe(true);
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it("reads a file without a schemaVersion as an unversioned document", () => {
    const { settings, diagnostics } = parseSettingsImportPayload({
      kind: SETTINGS_EXPORT_KIND,
      settings: { autoClaim: false, verboseLogging: false },
    });
    expect(settings.autoClaim).toBe(false);
    expect(settings.diagnosticLogging).toBe(false);
    expect(diagnostics).toContainEqual(expect.objectContaining({ path: "verboseLogging" }));
  });

  it("drops a non-https category imageUrl from a crafted import instead of rendering it as <img src>", () => {
    const payload = buildSettingsExportPayload(DEFAULT_SETTINGS);
    const tampered = {
      ...payload,
      settings: {
        ...payload.settings,
        platform: {
          ...payload.settings.platform,
          twitch: {
            ...payload.settings.platform.twitch,
            categories: [
              { id: "javascript:alert(1)", name: "javascript", imageUrl: "javascript:alert(1)" },
              {
                id: "http-beacon",
                name: "http beacon",
                imageUrl: "http://attacker.example/beacon.png",
              },
              { id: "safe", name: "Safe Game", imageUrl: "https://cdn.example/safe.png" },
            ],
          },
        },
      },
    };

    const { settings } = parseSettingsImportPayload(tampered);
    const categories = settings.platform.twitch.categories;
    expect(categories.find((c) => c.id === "javascript:alert(1)")?.imageUrl).toBeUndefined();
    expect(categories.find((c) => c.id === "http-beacon")?.imageUrl).toBeUndefined();
    expect(categories.find((c) => c.id === "safe")?.imageUrl).toBe("https://cdn.example/safe.png");
  });

  it("rejects a file that is not a lurkloot settings export", () => {
    expect(() => parseSettingsImportPayload({ foo: "bar" })).toThrow(InvalidSettingsImportError);
    expect(() => parseSettingsImportPayload(null)).toThrow(InvalidSettingsImportError);
    expect(() => parseSettingsImportPayload("not json")).toThrow(InvalidSettingsImportError);
    expect(() => parseSettingsImportPayload({ kind: SETTINGS_EXPORT_KIND })).toThrow(
      InvalidSettingsImportError,
    );
  });
});
