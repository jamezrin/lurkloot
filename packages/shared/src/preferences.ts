import type { WatchStreakHistorySort } from "./watchStreakHistory";
import type { LanguageOverride, Platform } from "./models";
/** Host-owned UI preferences. Reads return detached values for the requested
 * keys. Writes merge only the supplied keys and resolve once persisted. */
export interface PreferenceStore {
  getStorage(keys?: string | string[]): Promise<Record<string, unknown>>;
  setStorage(values: Record<string, unknown>): Promise<void>;
  // Hosts sharing a store across clients can merge object fields at the writer.
  patchStorage(key: string, fields: Record<string, unknown>): Promise<void>;
}

export const APPEARANCE_KEY = "popup:appearance";
export const SELECTED_PLATFORM_KEY = "popup:selectedPlatform";
export const WATCH_STREAK_HISTORY_SORT_KEY = "popup:watchStreakHistorySort";
export const COLLAPSED_SETTINGS_SECTIONS_KEY = "popup:collapsedSettingsSections";
export const SIDEBAR_STORAGE_KEY = "lurkloot.window.sidebar";

// Resolve before mounting the frame to avoid flashing the viewport default.
export async function readSidebar(
  store: Pick<PreferenceStore, "getStorage">,
): Promise<"expanded" | "collapsed" | undefined> {
  try {
    const value = (await store.getStorage(SIDEBAR_STORAGE_KEY))[SIDEBAR_STORAGE_KEY];
    return value === "expanded" || value === "collapsed" ? value : undefined;
  } catch {
    return undefined;
  }
}

// Only the adapters know the host keys. The API and runtime document use
// these logical names and native values, including partial object updates.
export interface UiPreferences {
  language?: LanguageOverride;
  sidebar?: "expanded" | "collapsed";
  platform?: Platform;
  watchStreakHistorySort?: WatchStreakHistorySort;
  appearance?: { mode?: "light" | "dark" | "system"; light?: string; dark?: string };
  collapsedSections?: Record<string, boolean>;
}

export const PREFERENCE_FIELDS = {
  [SIDEBAR_STORAGE_KEY]: "sidebar",
  [SELECTED_PLATFORM_KEY]: "platform",
  [WATCH_STREAK_HISTORY_SORT_KEY]: "watchStreakHistorySort",
  [APPEARANCE_KEY]: "appearance",
  [COLLAPSED_SETTINGS_SECTIONS_KEY]: "collapsedSections",
} as const satisfies Record<string, keyof UiPreferences>;
