import type { WatchStreakHistorySort } from "./watchStreakHistory";
import type { LanguageOverride, Platform } from "./models";
import type { WatchStreakView } from "./watchStreaks";
/** Host-owned UI preferences. Reads return detached values for the requested
 * keys. Writes merge only the supplied keys and resolve once persisted. */
export interface PreferenceStore {
  getStorage(keys?: string | string[]): Promise<Record<string, unknown>>;
  setStorage(values: Record<string, unknown>): Promise<void>;
  // Hosts sharing a store across clients can merge object fields at the writer.
  patchStorage(key: string, fields: Record<string, unknown>): Promise<void>;
  /** Optional: calls `listener` with the stored value whenever `key` changes,
   * this client's own writes included, until the returned function is called.
   * A host whose surfaces share one store offers it, so that a choice made in
   * one reaches the others while they are open. */
  watchStorage?(key: string, listener: (value: unknown) => void): () => void;
}

export const APPEARANCE_KEY = "popup:appearance";
/** How much larger than its own 720x600 the extension's popup is drawn. */
export const POPUP_SCALES = [1, 1.1, 1.25, 1.5] as const;
export type PopupScale = (typeof POPUP_SCALES)[number];

/** The popup scale in a stored APPEARANCE_KEY value, or 1 without a valid one. */
export function popupScaleOf(appearance: unknown): PopupScale {
  const stored = (appearance as { popupScale?: unknown } | null | undefined)?.popupScale;
  return POPUP_SCALES.find((scale) => scale === stored) ?? 1;
}

export const WATCH_STREAK_VIEW_KEY = "popup:watchStreakView";
export const SELECTED_PLATFORM_KEY = "popup:selectedPlatform";
// The id of the account last viewed. A host with accounts keeps it in place of
// the platform.
export const SELECTED_ACCOUNT_KEY = "popup:selectedAccount";
export const WATCH_STREAK_HISTORY_SORT_KEY = "popup:watchStreakHistorySort";
export const COLLAPSED_SETTINGS_SECTIONS_KEY = "popup:collapsedSettingsSections";
export const SIDEBAR_STORAGE_KEY = "lurkloot.window.sidebar";
// Whether a sidebar with the account switcher also shows the Twitch/Kick switch at
// its top. Off by default: picking an account already picks its platform.
export const PLATFORM_SWITCH_KEY = "popup:showPlatformSwitch";
// The version whose "is out" notice was dismissed in the CLI's web app.
export const DISMISSED_UPDATE_KEY = "popup:dismissedUpdate";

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
  watchStreakView?: WatchStreakView;
  platform?: Platform;
  account?: string;
  watchStreakHistorySort?: WatchStreakHistorySort;
  appearance?: {
    mode?: "light" | "dark" | "system";
    light?: string;
    dark?: string;
    popupScale?: PopupScale;
  };
  collapsedSections?: Record<string, boolean>;
  platformSwitch?: boolean;
  dismissedUpdate?: string;
}

export const PREFERENCE_FIELDS = {
  [SIDEBAR_STORAGE_KEY]: "sidebar",
  [WATCH_STREAK_VIEW_KEY]: "watchStreakView",
  [SELECTED_PLATFORM_KEY]: "platform",
  [SELECTED_ACCOUNT_KEY]: "account",
  [WATCH_STREAK_HISTORY_SORT_KEY]: "watchStreakHistorySort",
  [APPEARANCE_KEY]: "appearance",
  [COLLAPSED_SETTINGS_SECTIONS_KEY]: "collapsedSections",
  [PLATFORM_SWITCH_KEY]: "platformSwitch",
  [DISMISSED_UPDATE_KEY]: "dismissedUpdate",
} as const satisfies Record<string, keyof UiPreferences>;
