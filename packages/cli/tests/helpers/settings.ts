import type { EngineSettings } from "@lurkloot/shared/models";
import { splitSettingsPatch } from "@lurkloot/shared/settingScopes";
import { overlaySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import type { CliSettings } from "../../src/settings";
import {
  type AccountRef,
  type AccountsSettingsStore,
  type CliSettingsDocument,
  composeAccountSettings,
  parseSettingsDocument,
} from "../../src/settingsDocument";

// The document of a config file with these settings in the old layout.
export function settingsDocument(settings: CliSettings): CliSettingsDocument {
  return parseSettingsDocument({
    settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, ...settings },
  }).document;
}

// The settings of the accounts `twitch` and `kick` in one, as the old layout has
// them. A setting with room for one value has `twitch`'s.
export function combinedSettings(document: CliSettingsDocument): CliSettings {
  const twitch = composeAccountSettings(document, { id: "twitch", platform: "twitch" });
  const kick = composeAccountSettings(document, { id: "kick", platform: "kick" });
  return { ...twitch, platform: { ...twitch.platform, kick: kick.platform.kick } };
}

// Settings per account without a file. Every account starts with `initial`.
// Like the config-file store it shows the other platform off, and refuses to
// save it on.
export function memorySettings(initial: EngineSettings, { patches = true } = {}) {
  let shared = initial;
  const own = new Map<string, EngineSettings>();
  const of = (id: string): EngineSettings => {
    const settings = structuredClone(
      overlaySettingsPatch(own.get(id) ?? initial, splitSettingsPatch(shared).all),
    );
    settings.platform[id.startsWith("kick") ? "twitch" : "kick"].enabled = false;
    return settings;
  };
  const store: AccountsSettingsStore = {
    load: async ({ id }) => of(id),
    save: async ({ id, platform }: AccountRef, changes) => {
      const settings = overlaySettingsPatch(of(id), changes);
      if (settings.platform[platform === "kick" ? "twitch" : "kick"].enabled)
        throw new Error(`${id} cannot hold the settings of the other platform`);
      shared = structuredClone(settings);
      own.set(id, shared);
    },
    ...(patches
      ? { applyPatch: (_account, current, patch) => overlaySettingsPatch(current, patch) }
      : {}),
  };
  return {
    store,
    of,
    // Changes shared settings behind the store's back.
    edit(patch: SettingsPatch) {
      shared = structuredClone(overlaySettingsPatch(shared, patch));
    },
  };
}
