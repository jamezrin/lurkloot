import { LOCALE_OPTIONS } from "@lurkloot/shared/i18n";
import type { LanguageOverride } from "@lurkloot/shared/models";
import {
  PREFERENCE_FIELDS,
  type UiPreferences,
  SIDEBAR_STORAGE_KEY,
  type PreferenceStore,
} from "@lurkloot/shared/preferences";
import type { ControlPlaneClient } from "./api";

export const STORAGE_PREFIX = "lurkloot.app.";
export const LANGUAGE_STORAGE_KEY = "lurkloot.language";

export interface AppPreferences extends PreferenceStore {
  language(): LanguageOverride;
  setLanguage(value: LanguageOverride): Promise<void>;
}

// Only this adapter uses the original browser keys and string encoding.
export function appPreferences(storage: Storage): AppPreferences {
  function read(key: string) {
    if (key === SIDEBAR_STORAGE_KEY) return storage.getItem(key) ?? undefined;
    const raw = storage.getItem(STORAGE_PREFIX + key);
    if (raw === null) return;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return {
    language() {
      const language = storage.getItem(LANGUAGE_STORAGE_KEY);
      return LOCALE_OPTIONS.find((option) => option.value === language)?.value ?? "browser";
    },
    async setLanguage(value) {
      storage.setItem(LANGUAGE_STORAGE_KEY, value);
    },
    async getStorage(keys = Object.keys(PREFERENCE_FIELDS)) {
      const result: Record<string, unknown> = {};
      for (const key of typeof keys === "string" ? [keys] : keys) {
        const value = read(key);
        if (value !== undefined) result[key] = value;
      }
      return result;
    },
    async setStorage(values) {
      for (const [key, value] of Object.entries(values)) {
        if (key === SIDEBAR_STORAGE_KEY) storage.setItem(key, String(value));
        else storage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
      }
    },
    async patchStorage(key, fields) {
      storage.setItem(STORAGE_PREFIX + key, JSON.stringify({ ...read(key), ...fields }));
    },
  };
}

export async function serverPreferences(
  client: ControlPlaneClient,
  onFailure: (code: "preferences_unavailable" | "preferences_not_saved") => void = () => {},
): Promise<AppPreferences> {
  const path = "/v1/preferences";
  let saved: UiPreferences = {};
  try {
    saved = await client.request<UiPreferences>("GET", path);
  } catch {
    onFailure("preferences_unavailable");
  }
  let pending = Promise.resolve();
  function save(patch: UiPreferences) {
    const write = pending.then(async () => {
      try {
        saved = await client.request<UiPreferences>("POST", path, patch);
      } catch (error) {
        onFailure("preferences_not_saved");
        throw error;
      }
    });
    pending = write.catch(() => {});
    return write;
  }
  async function setStorage(values: Record<string, unknown>) {
    const entries = Object.entries(values).map(([key, value]) => {
      if (!Object.hasOwn(PREFERENCE_FIELDS, key)) throw new Error("Unknown UI preference");
      return [PREFERENCE_FIELDS[key as keyof typeof PREFERENCE_FIELDS], value];
    });
    await save(Object.fromEntries(entries));
  }
  return {
    language: () => saved.language ?? "browser",
    setLanguage: (language) => save({ language }),
    async getStorage(keys = Object.keys(PREFERENCE_FIELDS)) {
      const result: Record<string, unknown> = {};
      for (const key of typeof keys === "string" ? [keys] : keys) {
        if (!Object.hasOwn(PREFERENCE_FIELDS, key)) continue;
        const value = saved[PREFERENCE_FIELDS[key as keyof typeof PREFERENCE_FIELDS]];
        if (value !== undefined) result[key] = structuredClone(value);
      }
      return result;
    },
    setStorage,
    patchStorage: (key, fields) => setStorage({ [key]: fields }),
  };
}
