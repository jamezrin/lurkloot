import { browser } from "wxt/browser";
import type { ExtensionSettings, Platform, SchedulerState } from "@lurkloot/shared/models";
import type { StoredLegacyEvent } from "@lurkloot/shared/events";
import type { TwitchIntegrity } from "@lurkloot/core/twitchIntegrity";
import { DEFAULT_STATE, mergeSchedulerState } from "@lurkloot/core/defaults";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { withSchemaVersion } from "@lurkloot/shared/settingsSchema";
import { ONBOARDING_OFFERED_KEY, PENDING_ONBOARDING_KEY } from "./onboarding";
import { clearActivityEvents, importLegacyActivityEvents } from "./activityStorage";
import {
  isSamePart,
  isStateKey,
  joinSchedulerState,
  splitSchedulerState,
  staysWhole,
  STATE_KEY,
  type StateParts,
  type StoredSchedulerState,
} from "./schedulerStateLayout";
import { readStoredSettings } from "./storedSettings";

export { DEFAULT_STATE };

const SETTINGS_KEY = "settings";
// Captured Client-Integrity bundle, kept separate from scheduler state because
// it is transient device/session-scoped auth rather than farming progress.
const TWITCH_INTEGRITY_KEY = "twitchIntegrity";
let settingsStorageMutation: Promise<void> = Promise.resolve();
let stateStorageMutation: Promise<void> = Promise.resolve();

// Write-through cache of the two documents this module owns. The background is
// the only reader and writer of `settings` and `schedulerState` (the popup and
// the in-page panel go through its runtime messages, and storageOwnership.test.ts
// keeps it that way), so after the first load every read is answered from
// memory instead of a storage round trip plus normalization. One scheduler tick
// used to read the state a dozen times and the settings seven.
//
// Callers own what they are handed and may mutate it, so the cache keeps its own
// copy and hands out copies. A document is cached only once storage holds its
// canonical form: a load whose migration write or legacy-event import failed
// stays uncached, so the next load retries it, as before.
//
// storage.onChanged is a safety net for a writer elsewhere: each of our own
// writes is expected to echo back once, and any change beyond those drops the
// cached document so the next load reads storage again. A write that changes
// nothing may echo nothing, which leaves the count one high; that only delays
// noticing one foreign change, and no other writer exists today. A write or a
// removal of several keys echoes once, so writes are counted, not keys.
interface CachedDocument<T> {
  value?: T;
  pendingOwnWrites: number;
  // How many changes were not ours. A write reads it to tell whether one came
  // in while it ran.
  foreignChanges: number;
}
// The state is stored in parts (schedulerStateLayout.ts). `parts` is what
// storage holds under the state's keys, leftovers included, and is what the next
// save compares against. `state` is made of the same objects, so neither is ever
// changed or handed out.
interface CachedState {
  state: SchedulerState;
  parts: StateParts;
}
const settingsCache: CachedDocument<ExtensionSettings> = { pendingOwnWrites: 0, foreignChanges: 0 };
const stateCache: CachedDocument<CachedState> = { pendingOwnWrites: 0, foreignChanges: 0 };
// Whether the stored scheduler state may still carry the pre-IndexedDB `events`
// array. While it may, a save re-reads the stored document to keep them.
let legacyEventsMayRemain = true;
let changeListenerInstalled = false;

function installChangeListener(): void {
  if (changeListenerInstalled) return;
  changeListenerInstalled = true;
  browser.storage.onChanged?.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (SETTINGS_KEY in changes) observeChange(settingsCache);
    if (Object.keys(changes).some(isStateKey)) {
      observeChange(stateCache);
      legacyEventsMayRemain ||= Boolean(
        (changes[STATE_KEY]?.newValue as StoredSchedulerState | undefined)?.events?.length,
      );
    }
  });
}

function observeChange<T>(cache: CachedDocument<T>): void {
  if (cache.pendingOwnWrites > 0) {
    cache.pendingOwnWrites -= 1;
    return;
  }
  cache.value = undefined;
  cache.foreignChanges += 1;
}

// Runs one storage write of our own, which is expected to echo back once. A
// failed one changed nothing, so it echoes nothing.
async function ownWrite<T>(cache: CachedDocument<T>, write: () => Promise<void>): Promise<void> {
  installChangeListener();
  cache.pendingOwnWrites += 1;
  try {
    await write();
  } catch (error) {
    cache.pendingOwnWrites = Math.max(0, cache.pendingOwnWrites - 1);
    throw error;
  }
}

// Writes the settings and caches them. A failed write leaves storage as it was,
// so the cache is dropped and the next load reads it again.
async function writeSettings(settings: ExtensionSettings): Promise<void> {
  settingsCache.value = undefined;
  await ownWrite(settingsCache, () =>
    browser.storage.local.set({ [SETTINGS_KEY]: withSchemaVersion(settings) }),
  );
  settingsCache.value = structuredClone(settings);
}

// Everything storage holds under the state's keys. It reads all of storage.local
// at once, which is little more than the state, because only that finds the keys
// an interrupted removal left behind.
async function readStateParts(): Promise<StateParts> {
  const stored = await browser.storage.local.get(null);
  return Object.fromEntries(Object.entries(stored).filter(([key]) => isStateKey(key)));
}

// Writes the parts of `state` that differ from `stored`, in one set, so a save
// lands whole or not at all; the first save over a whole document splits it the
// same way. Keys the state no longer uses are removed after it. Nothing reads a
// leftover key, so a removal that fails is not a failed save: the key stays in
// `parts` and the next save tries again.
async function writeState(stored: StateParts, state: SchedulerState): Promise<void> {
  const { foreignChanges } = stateCache;
  stateCache.value = undefined;
  const parts: StateParts = {};
  const changed: StateParts = {};
  const next = staysWhole(stored, state) ? { [STATE_KEY]: state } : splitSchedulerState(state);
  for (const [key, value] of Object.entries(next)) {
    if (isSamePart(key, stored[key], value)) parts[key] = stored[key];
    else parts[key] = changed[key] = structuredClone(value);
  }
  if (Object.keys(changed).length > 0)
    await ownWrite(stateCache, () => browser.storage.local.set(changed));
  const unused = Object.keys(stored).filter((key) => !(key in parts));
  if (unused.length > 0) {
    try {
      await ownWrite(stateCache, () => browser.storage.local.remove(unused));
    } catch {
      for (const key of unused) parts[key] = stored[key];
    }
  }
  if (stateCache.foreignChanges === foreignChanges)
    stateCache.value = { state: joinSchedulerState(parts) as SchedulerState, parts };
}

function forgetCachedDocuments(): void {
  settingsCache.value = undefined;
  stateCache.value = undefined;
}

// Tests seed storage behind this module's back; they drop the cache first.
export function forgetStorageCacheForTest(): void {
  forgetCachedDocuments();
  settingsCache.pendingOwnWrites = 0;
  stateCache.pendingOwnWrites = 0;
  legacyEventsMayRemain = true;
}

function withSettingsStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = settingsStorageMutation.then(operation, operation);
  settingsStorageMutation = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function withStateStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = stateStorageMutation.then(operation, operation);
  stateStorageMutation = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Reads, migrates, normalizes and — only when the stored document was not
// already at the current schema version — persists the canonical envelope, all
// under the settings lock so a migration write can never overwrite a newer
// concurrent save. A document from a newer build is read best-effort and left
// as it is (see readStoredSettings).
export async function loadSettings(): Promise<ExtensionSettings> {
  return withSettingsStorageLock(async () => {
    if (settingsCache.value) return structuredClone(settingsCache.value);
    installChangeListener();
    const data = await browser.storage.local.get(SETTINGS_KEY);
    // Migration diagnostics are deliberately unused: browser storage upgrades
    // itself, so there is nothing for a user to act on. The CLI surfaces its
    // diagnostics as startup warnings because its config file is never rewritten.
    const { settings, persist } = readStoredSettings(data[SETTINGS_KEY]);
    if (persist) {
      try {
        // Persists the normalized settings, not the migrated raw payload, so a
        // property mergeSettings does not recognize is dropped here. That is
        // not new: saveSettings has always written the normalized object
        // wholesale, so an unrecognized property would not have survived the
        // user's next settings change either.
        await writeSettings(settings);
      } catch {
        // Startup continues on the canonical in-memory settings. The stored
        // document is untouched, so the next load retries the same migration.
      }
    } else if (data[SETTINGS_KEY] !== undefined) {
      // A document from a newer build is read best-effort and never written
      // back (readStoredSettings), so it is cached as read. A missing one is
      // left uncached: storage holds nothing to match the defaults against.
      settingsCache.value = structuredClone(settings);
    }
    return settings;
  });
}

export async function saveSettings(settings: ExtensionSettings): Promise<void> {
  await withSettingsStorageLock(() => writeSettings(settings));
}

// Read under the same lock as writes. Only scalars leave the cache, and a
// cold read still goes through the normal migration and normalization path.
export async function loadPlaybackSession(platform: Platform) {
  return withStateStorageLock(async () => {
    const state = stateCache.value?.state ?? (await loadStateUnlocked());
    const { status, tabId, tabManagedByExtension, watchMode } = state.sessions[platform];
    return { status, tabId, tabManagedByExtension, watchMode };
  });
}

export async function loadState(): Promise<SchedulerState> {
  return withStateStorageLock(loadStateUnlocked);
}

async function loadStateUnlocked(): Promise<SchedulerState> {
  if (stateCache.value) return structuredClone(stateCache.value.state);
  installChangeListener();
  const parts = await readStateParts();
  const stored = joinSchedulerState(parts);
  const state = mergeSchedulerState(stored);
  const legacyEvents = stored?.events ?? [];
  if (legacyEvents.length === 0) legacyEventsMayRemain = false;
  // One-time migration from the former rolling array embedded in operational
  // scheduler state. A failed import is harmless and retried on the next load.
  if (legacyEvents.length > 0) {
    try {
      const normalized = legacyEvents.map(
        (event): StoredLegacyEvent => ({
          ...event,
          category: event.category ?? "diagnostic",
          legacy: true,
        }),
      );
      await importLegacyActivityEvents(normalized);
      const latest = await browser.storage.local.get(STATE_KEY);
      const latestStored = ((latest[STATE_KEY] as StoredSchedulerState | undefined)
        ?? state) as StoredSchedulerState;
      const { events: _events, ...operationalState } = latestStored;
      // Written behind the cache, which stays empty: the next load reads the
      // migrated document back.
      await browser.storage.local.set({ [STATE_KEY]: operationalState });
      legacyEventsMayRemain = false;
    } catch {
      // Activity history is best-effort; a database failure must not prevent
      // the scheduler from loading its operational state.
    }
    return state;
  }
  // Only a document that was stored is cached: a missing one stays a miss so
  // the defaults are never mistaken for what storage holds.
  if (!stored) return state;
  // `state` shares objects with `parts`, so the caller gets the copy.
  stateCache.value = { state, parts };
  return structuredClone(state);
}

export async function saveState(state: SchedulerState): Promise<void> {
  await withStateStorageLock(async () => {
    // Storage is read again only while there is nothing to compare against, or
    // while it may still carry legacy events a failed import left behind.
    const stored =
      (legacyEventsMayRemain ? undefined : stateCache.value?.parts) ?? (await readStateParts());
    const legacyEvents = joinSchedulerState(stored)?.events;
    if (legacyEvents?.length) {
      // Kept uncached and whole, so the next load retries the import that left
      // them.
      await browser.storage.local.set({ [STATE_KEY]: { ...state, events: legacyEvents } });
      stateCache.value = undefined;
      return;
    }
    legacyEventsMayRemain = false;
    await writeState(stored, state);
  });
}

export async function loadTwitchIntegrity(): Promise<TwitchIntegrity | undefined> {
  const data = await browser.storage.local.get(TWITCH_INTEGRITY_KEY);
  return data[TWITCH_INTEGRITY_KEY] as TwitchIntegrity | undefined;
}

export async function saveTwitchIntegrity(value: TwitchIntegrity): Promise<void> {
  await browser.storage.local.set({ [TWITCH_INTEGRITY_KEY]: value });
}

export async function resetStorage(): Promise<void> {
  await withSettingsStorageLock(async () => {
    await withStateStorageLock(async () => {
      // The clear and the defaults below are written behind the cache's back:
      // drop it, and let the next loads read the defaults from storage.
      forgetCachedDocuments();
      legacyEventsMayRemain = false;
      // A campaign removed from Completed stays removed through a reset too
      // (#1238): the platform still lists it, so forgetting the removal would
      // bring it back on the next check.
      const { [STATE_KEY]: previous } = await browser.storage.local.get(STATE_KEY);
      const { removedCampaigns } = mergeSchedulerState(
        previous as Partial<SchedulerState> | undefined,
      );
      await browser.storage.local.clear();
      await browser.storage.local.set({
        [SETTINGS_KEY]: withSchemaVersion(DEFAULT_SETTINGS),
        [STATE_KEY]: removedCampaigns ? { ...DEFAULT_STATE, removedCampaigns } : DEFAULT_STATE,
        [PENDING_ONBOARDING_KEY]: "new",
        [ONBOARDING_OFFERED_KEY]: true,
      });
    });
  });
  await clearActivityEvents();
}
