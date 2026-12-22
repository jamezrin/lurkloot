import {
  PREFERENCE_FIELDS,
  SIDEBAR_STORAGE_KEY,
  type PreferenceStore,
} from "@lurkloot/shared/preferences";
import { browser } from "wxt/browser";

function checkKey(key: string) {
  if (!Object.hasOwn(PREFERENCE_FIELDS, key)) throw new Error("Unknown UI preference");
}

function withPreferenceLock(key: string, write: () => Promise<void>) {
  return navigator.locks.request("lurkloot.preferences." + key, write);
}

export const extensionPreferences: PreferenceStore = {
  async getStorage(keys = Object.keys(PREFERENCE_FIELDS)) {
    for (const key of typeof keys === "string" ? [keys] : keys) checkKey(key);
    return browser.storage.local.get(keys);
  },
  async setStorage(values) {
    for (const key of Object.keys(values)) checkKey(key);
    const write = () => browser.storage.local.set(values);
    if (Object.hasOwn(values, SIDEBAR_STORAGE_KEY))
      await withPreferenceLock(SIDEBAR_STORAGE_KEY, write);
    else await write();
  },
  async patchStorage(key, fields) {
    checkKey(key);
    // Extension documents share a lock so two open surfaces cannot both
    // replace the same object from stale snapshots.
    await withPreferenceLock(key, async () => {
      const current = await browser.storage.local.get(key);
      await browser.storage.local.set({ [key]: { ...(current[key] as object), ...fields } });
    });
  },
  watchStorage(key, listener) {
    checkKey(key);
    const changed = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area === "local" && Object.hasOwn(changes, key)) listener(changes[key]!.newValue);
    };
    browser.storage.onChanged.addListener(changed);
    return () => browser.storage.onChanged.removeListener(changed);
  },
};

// Only the old app tab used page storage. Never overwrite a newer choice,
// and leave the old value intact if the browser refuses the migration.
export async function migrateSidebar(): Promise<void> {
  try {
    await withPreferenceLock(SIDEBAR_STORAGE_KEY, async () => {
      const choice = localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (choice !== "collapsed" && choice !== "expanded") return;
      const current = await browser.storage.local.get(SIDEBAR_STORAGE_KEY);
      if (current[SIDEBAR_STORAGE_KEY] === undefined)
        await browser.storage.local.set({ [SIDEBAR_STORAGE_KEY]: choice });
      localStorage.removeItem(SIDEBAR_STORAGE_KEY);
    });
  } catch {
    // The tab still works with storage disabled.
  }
}
