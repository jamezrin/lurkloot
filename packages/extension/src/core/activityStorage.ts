import type { ActivityPage, ActivityQuery } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import type {
  ActivityHistoryRecord,
  EngineEvent,
  EventCategory,
  StoredEngineEvent,
  StoredLegacyEvent,
} from "@lurkloot/shared/events";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import {
  MAX_ACTIVITY_RECORDS_PER_CATEGORY,
  MAX_ACTIVITY_SESSIONS,
  activityBatchSessionIds,
  activityBatchSessionStarts,
  activityPageLimit,
  activityQueryMatcher,
  activityRetentionCutoff,
  activitySessionRetained,
  decodeActivityCursor,
  encodeActivityCursor,
  foldActivityBatch,
  toStoredActivityEvents,
} from "@lurkloot/shared/activityHistory";

// The extension's activity history backend. Retention, the record format, the
// session fold and page selection are the shared ones
// (@lurkloot/shared/activityHistory); this module only maps them onto
// IndexedDB stores and indexes.
const DATABASE_NAME = "lurkloot-activity";
const DATABASE_VERSION = 3;
const EVENT_STORE = "events";
const META_STORE = "meta";
// One summary per farming session (version 3): tallied points and reward
// counters folded from the session's events.
const SESSION_STORE = "sessions";
const SESSION_PLATFORM_INDEX = "platform_startedAt";
const CATEGORY_INDEX = "category_at_id";
const PLATFORM_CATEGORY_INDEX = "platform_category_at_id";
const LAST_PRUNED_AT = "lastPrunedAt";
const PRUNE_ATTEMPTED_AT = "pruneAttemptedAt";
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1_000;
// How long a prune that failed, or that the browser cut off by stopping the
// worker, waits for its next try. Without it every append would start another.
const PRUNE_RETRY_MS = 60 * 60 * 1_000;
// The categories retention applies to, in index order. Rows of any other
// category, such as one a newer version stored, are never pruned.
const PRUNED_CATEGORIES = ["activity", "diagnostic"] as const satisfies readonly EventCategory[];

type MetaRecord = { key: string; value: string };

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function categoryRange(category: EventCategory): IDBKeyRange {
  return IDBKeyRange.bound([category], [category, []]);
}

// Whether a recorded time is at least `ageMs` ago, or missing.
function isOlderThan(record: MetaRecord | undefined, ageMs: number, now: number): boolean {
  const at = record ? Date.parse(record.value) : Number.NaN;
  return !Number.isFinite(at) || now - at >= ageMs;
}

// The newest rows of an index range, up to the record budget: their ids, and
// the index key of the oldest one.
function newestRows(
  index: IDBIndex,
  range: IDBKeyRange,
): Promise<{ ids: IDBValidKey[]; oldest: IDBValidKey | undefined }> {
  return new Promise((resolve, reject) => {
    const ids: IDBValidKey[] = [];
    let oldest: IDBValidKey | undefined;
    const request = index.openKeyCursor(range, "prev");
    request.onerror = () => reject(request.error ?? new Error("Could not read activity keys"));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || ids.length === MAX_ACTIVITY_RECORDS_PER_CATEGORY) {
        resolve({ ids, oldest });
        return;
      }
      ids.push(cursor.primaryKey);
      oldest = cursor.key;
      cursor.continue();
    };
  });
}

// Deletes the rows retention drops: in each pruned category, those past its
// cutoff and those beyond its newest records. Farming waits for the prune and a
// day of diagnostics is tens of thousands of rows, so this reads only the ids of
// the rows that stay and deletes the gaps between them as ranges. When no more
// rows go than stay, it deletes those by id instead, so it never takes more
// deletes than there are rows to drop.
//
// The index lists the rows that stay, so ids may sort in any order. A row it
// does not list would go with its gap, but every row is stored with a category
// and a time. No row can appear in a gap meanwhile: the reads and the deletes
// share one readwrite transaction.
async function deleteDroppedEvents(store: IDBObjectStore, now: number): Promise<void> {
  const index = store.index(CATEGORY_INDEX);
  const idsIn = (range: IDBKeyRange, limit?: number) =>
    requestResult(index.getAllKeys(range, limit));
  const keptIds: IDBValidKey[][] = [];
  const droppedRanges: IDBKeyRange[] = [];
  // Where the index has not been read yet. An empty array sorts before every key.
  let unread: IDBValidKey = [];
  for (const category of PRUNED_CATEGORIES) {
    const start = [category];
    const end = [category, []];
    const cutoff = [category, activityRetentionCutoff(category, now), ""];
    const newest = await newestRows(index, IDBKeyRange.bound(cutoff, end));
    keptIds.push(await idsIn(IDBKeyRange.bound(unread, start, true, true)), newest.ids);
    droppedRanges.push(
      IDBKeyRange.bound(start, newest.oldest ?? end, false, newest.oldest !== undefined),
    );
    unread = end;
  }
  keptIds.push(await idsIn(IDBKeyRange.lowerBound(unread, true)));
  const kept = keptIds.flat();

  const dropped = (
    await Promise.all(droppedRanges.map((range) => idsIn(range, kept.length + 1)))
  ).flat();
  if (dropped.length <= kept.length) {
    for (const id of dropped) store.delete(id);
    return;
  }
  kept.sort((left, right) => indexedDB.cmp(left, right));
  // -Infinity sorts before every id.
  let previous: IDBValidKey = Number.NEGATIVE_INFINITY;
  for (const id of kept) {
    store.delete(IDBKeyRange.bound(previous, id, true, true));
    previous = id;
  }
  store.delete(IDBKeyRange.lowerBound(previous, true));
}

export interface ActivityRepository {
  open(): Promise<IDBDatabase>;
  append(events: readonly EngineEvent[]): Promise<void>;
  importLegacy(events: readonly StoredLegacyEvent[]): Promise<void>;
  load(query: ActivityQuery): Promise<ActivityPage>;
  loadSessions(platform: Platform): Promise<FarmingSessionSummary[]>;
  exportDiagnostics(platform: Platform): Promise<ActivityHistoryRecord[]>;
  clear(): Promise<void>;
  prune(): Promise<void>;
  count(category: EventCategory): Promise<number>;
  close(): void;
  deleteDatabase(): Promise<void>;
  closeForVersionChangeForTest(): void;
  failNextOpenForTest(): void;
}

class IndexedDbActivityRepository implements ActivityRepository {
  private databasePromise: Promise<IDBDatabase> | undefined;
  private database: IDBDatabase | undefined;
  private prunePromise: Promise<void> | undefined;
  private failNextOpen = false;

  constructor(private readonly databaseName: string) {}

  open(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;
    this.databasePromise = this.openFresh().catch((error: unknown) => {
      this.databasePromise = undefined;
      throw error;
    });
    return this.databasePromise;
  }

  private openFresh(): Promise<IDBDatabase> {
    if (this.failNextOpen) {
      this.failNextOpen = false;
      return Promise.reject(new Error("Simulated IndexedDB open failure"));
    }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, DATABASE_VERSION);
      request.onupgradeneeded = (upgrade) => {
        const database = request.result;
        if (!database.objectStoreNames.contains(SESSION_STORE)) {
          database
            .createObjectStore(SESSION_STORE, { keyPath: "id" })
            .createIndex(SESSION_PLATFORM_INDEX, ["platform", "startedAt"]);
        }
        // Version 2 rebuilt the event indexes and marked version 1 rows as
        // legacy; a later upgrade leaves the event store as it is.
        if (upgrade.oldVersion >= 2) return;
        const existingEventStore = database.objectStoreNames.contains(EVENT_STORE);
        const eventStore = existingEventStore
          ? request.transaction!.objectStore(EVENT_STORE)
          : database.createObjectStore(EVENT_STORE, { keyPath: "id" });
        for (const indexName of Array.from(eventStore.indexNames))
          eventStore.deleteIndex(indexName);
        eventStore.createIndex(CATEGORY_INDEX, ["category", "at", "id"]);
        eventStore.createIndex(PLATFORM_CATEGORY_INDEX, ["platform", "category", "at", "id"]);
        if (existingEventStore) {
          const cursorRequest = eventStore.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const value = cursor.value as Record<string, unknown>;
            cursor.update({
              ...value,
              category: value.category ?? "diagnostic",
              legacy: true,
            });
            cursor.continue();
          };
        }
        if (!database.objectStoreNames.contains(META_STORE)) {
          database.createObjectStore(META_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        this.database = database;
        database.onversionchange = () => {
          if (this.database === database) this.database = undefined;
          this.databasePromise = undefined;
          database.close();
        };
        resolve(database);
      };
      request.onerror = () =>
        reject(request.error ?? new Error("Could not open the activity database"));
      // Keep a blocked request pending. Rejecting cannot cancel an IDB open;
      // its later success would otherwise create an untracked connection.
      request.onblocked = () => undefined;
    });
  }

  async append(events: readonly EngineEvent[]): Promise<void> {
    if (events.length === 0) return;
    const stored = toStoredActivityEvents(events, new Date().toISOString(), () =>
      crypto.randomUUID(),
    );
    await this.putAllFolding(stored);
    await this.pruneIfDue();
  }

  // Events stamped with a farming session are folded into its summary in the
  // same transaction that stores them, so concurrent batches each fold onto the
  // latest record. Tallied events (points) are only folded, never stored.
  private async putAllFolding(events: readonly StoredEngineEvent[]): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction([EVENT_STORE, SESSION_STORE], "readwrite");
    const eventStore = transaction.objectStore(EVENT_STORE);
    const sessionStore = transaction.objectStore(SESSION_STORE);
    const done = transactionDone(transaction);
    try {
      // The fold is synchronous, so what it reads of the stored sessions is
      // loaded first, inside this same transaction.
      const known = new Map<string, FarmingSessionSummary | undefined>();
      await Promise.all(
        activityBatchSessionIds(events).map(async (id) => {
          known.set(
            id,
            (await requestResult(sessionStore.get(id))) as FarmingSessionSummary | undefined,
          );
        }),
      );
      const startedBefore = new Map<string, FarmingSessionSummary[]>();
      const startKey = (platform: Platform, startedAt: string) => `${platform}\u0000${startedAt}`;
      for (const { platform, startedAt } of activityBatchSessionStarts(events)) {
        startedBefore.set(
          startKey(platform, startedAt),
          (await requestResult(
            sessionStore
              .index(SESSION_PLATFORM_INDEX)
              .getAll(IDBKeyRange.bound([platform], [platform, startedAt], false, true)),
          )) as FarmingSessionSummary[],
        );
      }
      const { records, sessions } = foldActivityBatch(events, {
        get: (id) => known.get(id),
        startedBefore: (platform, startedAt) =>
          startedBefore.get(startKey(platform, startedAt)) ?? [],
      });
      for (const record of records) eventStore.put(record);
      for (const summary of sessions) sessionStore.put(summary);
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // Preserve the original error.
      }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async loadSessions(platform: Platform): Promise<FarmingSessionSummary[]> {
    const database = await this.open();
    const transaction = database.transaction(SESSION_STORE, "readonly");
    const index = transaction.objectStore(SESSION_STORE).index(SESSION_PLATFORM_INDEX);
    const now = Date.now();
    const request = index.openCursor(IDBKeyRange.bound([platform], [platform, []]), "prev");
    const sessions: FarmingSessionSummary[] = [];
    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error ?? new Error("Could not read sessions"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || sessions.length >= MAX_ACTIVITY_SESSIONS) {
          resolve();
          return;
        }
        const session = cursor.value as FarmingSessionSummary;
        if (activitySessionRetained(session, now)) sessions.push(session);
        cursor.continue();
      };
    });
    await transactionDone(transaction);
    return sessions;
  }

  async importLegacy(events: readonly StoredLegacyEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.putAll(events);
    await this.pruneIfDue();
  }

  private async putAll(events: readonly ActivityHistoryRecord[]): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(EVENT_STORE, "readwrite");
    const store = transaction.objectStore(EVENT_STORE);
    const done = transactionDone(transaction);
    try {
      for (const event of events) store.put(event);
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // Preserve the original synchronous enqueue error.
      }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async load(query: ActivityQuery): Promise<ActivityPage> {
    const database = await this.open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const index = transaction.objectStore(EVENT_STORE).index(CATEGORY_INDEX);
    const cutoff = activityRetentionCutoff(query.category, Date.now());
    const lower: [EventCategory, string, string] = [query.category, cutoff, ""];
    const range = query.cursor
      ? IDBKeyRange.bound(
          lower,
          [query.category, ...decodeActivityCursor(query.cursor)],
          false,
          true,
        )
      : IDBKeyRange.bound(lower, [query.category, []]);
    const request = index.openCursor(range, "prev");
    const limit = activityPageLimit(query.limit);
    const matches = activityQueryMatcher(query);
    const events: ActivityHistoryRecord[] = [];
    let recordsRead = 0;
    let scanEnd: ActivityHistoryRecord | undefined;

    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error ?? new Error("Could not read activity"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        const event = cursor.value as ActivityHistoryRecord;
        if (matches(event)) {
          events.push(event);
          if (events.length === limit + 1) {
            resolve();
            return;
          }
        }
        recordsRead += 1;
        if (query.scanLimit !== undefined && recordsRead >= query.scanLimit) {
          scanEnd = event;
          resolve();
          return;
        }
        cursor.continue();
      };
    });
    await transactionDone(transaction);

    if (scanEnd) {
      return {
        events,
        nextCursor: encodeActivityCursor([scanEnd.at, scanEnd.id]),
        partial: true,
      };
    }
    const hasMore = events.length > limit;
    if (hasMore) events.pop();
    const last = events.at(-1);
    return {
      events,
      ...(hasMore && last ? { nextCursor: encodeActivityCursor([last.at, last.id]) } : {}),
    };
  }

  async exportDiagnostics(platform: Platform): Promise<ActivityHistoryRecord[]> {
    const database = await this.open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const index = transaction.objectStore(EVENT_STORE).index(CATEGORY_INDEX);
    const cutoff = activityRetentionCutoff("diagnostic", Date.now());
    const range = IDBKeyRange.bound(["diagnostic", cutoff, ""], ["diagnostic", []]);
    const request = index.openCursor(range, "prev");
    const events: ActivityHistoryRecord[] = [];

    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error ?? new Error("Could not export diagnostics"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        const event = cursor.value as ActivityHistoryRecord;
        if (!event.platform || event.platform === platform) events.push(event);
        cursor.continue();
      };
    });
    await transactionDone(transaction);
    return events;
  }

  async clear(): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction([EVENT_STORE, META_STORE, SESSION_STORE], "readwrite");
    transaction.objectStore(EVENT_STORE).clear();
    transaction.objectStore(META_STORE).clear();
    transaction.objectStore(SESSION_STORE).clear();
    await transactionDone(transaction);
  }

  async count(category: EventCategory): Promise<number> {
    const database = await this.open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const count = await requestResult(
      transaction.objectStore(EVENT_STORE).index(CATEGORY_INDEX).count(categoryRange(category)),
    );
    await transactionDone(transaction);
    return count;
  }

  async prune(): Promise<void> {
    if (this.prunePromise) return this.prunePromise;
    this.prunePromise = this.pruneNow().finally(() => {
      this.prunePromise = undefined;
    });
    return this.prunePromise;
  }

  private async pruneIfDue(): Promise<void> {
    if (this.prunePromise) return this.prunePromise;
    const database = await this.open();
    const transaction = database.transaction(META_STORE, "readonly");
    const store = transaction.objectStore(META_STORE);
    const [pruned, attempted] = await Promise.all([
      requestResult<MetaRecord | undefined>(store.get(LAST_PRUNED_AT)),
      requestResult<MetaRecord | undefined>(store.get(PRUNE_ATTEMPTED_AT)),
    ]);
    await transactionDone(transaction);
    const now = Date.now();
    if (isOlderThan(pruned, PRUNE_INTERVAL_MS, now) && isOlderThan(attempted, PRUNE_RETRY_MS, now))
      await this.prune();
  }

  private async pruneNow(): Promise<void> {
    // With storage full this write fails while deletes still work, and the prune
    // is what frees space.
    await this.recordTime(PRUNE_ATTEMPTED_AT).catch(() => undefined);
    const database = await this.open();
    const transaction = database.transaction(EVENT_STORE, "readwrite");
    await Promise.all([
      transactionDone(transaction),
      deleteDroppedEvents(transaction.objectStore(EVENT_STORE), Date.now()),
    ]);
    await this.deleteEndedSessions(activityRetentionCutoff("activity", Date.now()));
    await this.recordTime(LAST_PRUNED_AT);
  }

  private async recordTime(key: string): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(META_STORE, "readwrite");
    transaction
      .objectStore(META_STORE)
      .put({ key, value: new Date().toISOString() } satisfies MetaRecord);
    await transactionDone(transaction);
  }

  // An open session (no end) is kept however long it has run.
  private async deleteEndedSessions(cutoff: string): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(SESSION_STORE, "readwrite");
    const store = transaction.objectStore(SESSION_STORE);
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const session = cursor.value as FarmingSessionSummary;
      if (session.endedAt && session.endedAt < cutoff) cursor.delete();
      cursor.continue();
    };
    await transactionDone(transaction);
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
    this.databasePromise = undefined;
  }

  async deleteDatabase(): Promise<void> {
    this.close();
    await requestResult(indexedDB.deleteDatabase(this.databaseName));
  }

  closeForVersionChangeForTest(): void {
    const database = this.database;
    if (!database) return;
    this.database = undefined;
    this.databasePromise = undefined;
    database.close();
  }

  failNextOpenForTest(): void {
    this.close();
    this.failNextOpen = true;
  }
}

const repository = new IndexedDbActivityRepository(DATABASE_NAME);

export function createActivityRepositoryForTest(databaseName: string): ActivityRepository {
  return new IndexedDbActivityRepository(databaseName);
}

export function appendActivityEvents(events: readonly EngineEvent[]): Promise<void> {
  return repository.append(events);
}

export function importLegacyActivityEvents(events: readonly StoredLegacyEvent[]): Promise<void> {
  return repository.importLegacy(events);
}

export function loadActivityEvents(query: ActivityQuery): Promise<ActivityPage> {
  return repository.load(query);
}

export function loadActivitySessions(platform: Platform): Promise<FarmingSessionSummary[]> {
  return repository.loadSessions(platform);
}

export function exportDiagnosticsEvents(platform: Platform): Promise<ActivityHistoryRecord[]> {
  return repository.exportDiagnostics(platform);
}

export function clearActivityEvents(): Promise<void> {
  return repository.clear();
}
