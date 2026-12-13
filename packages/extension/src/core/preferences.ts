import {
  PREFERENCE_FIELDS,
  SIDEBAR_STORAGE_KEY,
  type PreferenceStore,
} from "@lurkloot/shared/preferences";
import { browser } from "wxt/browser";

function checkKey(key: string) {
  if (!Object.hasOwn(PREFERENCE_FIELDS, key)) throw new Error("Unknown UI preference");
}

export const extensionPreferences: PreferenceStore = {
  async getStorage(keys = Object.keys(PREFERENCE_FIELDS)) {
    for (const key of typeof keys === "string" ? [keys] : keys) checkKey(key);
    return browser.storage.local.get(keys);
  },
  async setStorage(values) {
    for (const key of Object.keys(values)) checkKey(key);
    await browser.storage.local.set(values);
  },
  async patchStorage(key, fields) {
    checkKey(key);
    // Extension documents share a lock so two open surfaces cannot both
    // replace the same object from stale snapshots.
    await navigator.locks.request("lurkloot.preferences." + key, async () => {
      const current = await browser.storage.local.get(key);
      await browser.storage.local.set({ [key]: { ...(current[key] as object), ...fields } });
    });
  },
};

// Only the old app tab used page storage. Never overwrite a newer choice,
// and leave the old value intact if the browser refuses the migration.
export async function migrateSidebar(store: PreferenceStore): Promise<void> {
  try {
    const choice = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (choice !== "collapsed" && choice !== "expanded") return;
    if ((await store.getStorage(SIDEBAR_STORAGE_KEY))[SIDEBAR_STORAGE_KEY] === undefined)
      await store.setStorage({ [SIDEBAR_STORAGE_KEY]: choice });
    localStorage.removeItem(SIDEBAR_STORAGE_KEY);
  } catch {
    // The tab still works with storage disabled.
  }
}
