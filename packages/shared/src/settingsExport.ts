// Builds and parses the portable settings file the popup and the CLI both
// produce for "move my configuration" (issue #252). The payload only ever
// carries ExtensionSettings fields: mergeSettings() reads settings by name, so
// any extra property on an imported file — however it got there — is silently
// dropped rather than merged in. That is what keeps this format safe to hand
// to another person: it never carries a platform credential, token, cookie,
// or session value, because none of those live on ExtensionSettings in the
// first place. The one setting that holds secrets, the notification channels
// block (#1214), is listed in UNEXPORTED_SETTING_KEYS: an export leaves it
// out, and an import ignores it, so a shared file neither leaks the sender's
// webhook nor replaces or clears the receiver's.

import type { EngineSettings, ExtensionSettings } from "./models";
import { mergeSettings } from "./settings";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  SETTINGS_SCHEMA_VERSION_KEY,
  migrateSettings,
  type SettingsMigrationDiagnostic,
} from "./settingsSchema";

export const SETTINGS_EXPORT_KIND = "lurkloot-settings";

// Generic over the settings shape so each host can alias it to its own
// settings type (ExtensionSettings here, CliSettings in @lurkloot/cli)
// without redeclaring the shared kind/schemaVersion/exportedAt envelope.
export interface SettingsExportEnvelope<TSettings> {
  kind: typeof SETTINGS_EXPORT_KIND;
  schemaVersion: number;
  exportedAt: string;
  settings: TSettings;
}

// Settings that stay on the machine they were set on.
export const UNEXPORTED_SETTING_KEYS = [
  "notifications",
] as const satisfies readonly (keyof EngineSettings)[];

type UnexportedSettings = Pick<EngineSettings, (typeof UNEXPORTED_SETTING_KEYS)[number]>;

export type ExportedSettings<S extends UnexportedSettings> = Omit<
  S,
  (typeof UNEXPORTED_SETTING_KEYS)[number]
>;

// Every host's export and import go through this, the CLI's included.
export function withoutUnexportedSettings<S extends UnexportedSettings>(
  settings: S,
): ExportedSettings<S> {
  const { notifications: _local, ...exported } = settings;
  return exported;
}

export type SettingsExportPayload = SettingsExportEnvelope<ExportedSettings<ExtensionSettings>>;

export class InvalidSettingsImportError extends Error {
  constructor(reason: string) {
    super(`Not a lurkloot settings file: ${reason}`);
    this.name = "InvalidSettingsImportError";
  }
}

export function buildSettingsExportPayload(settings: ExtensionSettings): SettingsExportPayload {
  return {
    kind: SETTINGS_EXPORT_KIND,
    schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    // Normalized first, so the file on disk always reflects what the running
    // extension actually holds rather than whatever partial shape called in.
    settings: withoutUnexportedSettings(mergeSettings(settings)),
  };
}

export interface SettingsImportResult {
  // Without the unexported keys, so applying it as a patch keeps the local
  // values of those settings.
  settings: ExportedSettings<ExtensionSettings>;
  diagnostics: SettingsMigrationDiagnostic[];
  // The file had the daily watch pause on with values that cannot be used, so
  // normalization switched it off. The host says so: farming now runs through
  // the hours the user meant to pause (#1494).
  watchPauseTurnedOff: boolean;
}

// Re-runs the same migrate-then-normalize pipeline every host already applies
// to its own persisted document (see storage.ts#loadSettings), so an import
// degrades exactly like opening an old or new build would: unknown/removed
// properties are dropped, renamed ones are carried forward, and a schema
// version newer than this build understands throws UnsupportedSettingsVersionError
// rather than corrupting state.
export function parseSettingsImportPayload(raw: unknown): SettingsImportResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidSettingsImportError("expected a JSON object");
  }
  const envelope = raw as Record<string, unknown>;
  if (envelope.kind !== SETTINGS_EXPORT_KIND) {
    throw new InvalidSettingsImportError(`unrecognized "kind"`);
  }
  if (
    typeof envelope.settings !== "object"
    || envelope.settings === null
    || Array.isArray(envelope.settings)
  ) {
    throw new InvalidSettingsImportError(`missing "settings"`);
  }

  const migration = migrateSettings(settingsWithEnvelopeVersion(envelope));
  const settings = mergeSettings(migration.settings as Partial<ExtensionSettings>);
  const filePause = migration.settings.watchPauseSchedule as
    | { enabled?: unknown }
    | null
    | undefined;
  return {
    settings: withoutUnexportedSettings(settings),
    diagnostics: migration.diagnostics,
    watchPauseTurnedOff: filePause?.enabled === true && !settings.watchPauseSchedule.enabled,
  };
}

// The envelope's version applies to its settings block. A hand-made file that
// leaves it out is unversioned, version 0, like any other unversioned
// document, instead of failing as a malformed version.
export function settingsWithEnvelopeVersion(
  envelope: Record<string, unknown>,
): Record<string, unknown> {
  const settings = envelope.settings as Record<string, unknown>;
  const { [SETTINGS_SCHEMA_VERSION_KEY]: _ignored, ...rest } = settings;
  return Object.hasOwn(envelope, "schemaVersion")
    ? { ...rest, [SETTINGS_SCHEMA_VERSION_KEY]: envelope.schemaVersion }
    : rest;
}
