import "fake-indexeddb/auto";
import { activityRetentionCutoff, compareActivityRecords } from "@lurkloot/shared/activityHistory";
import type { EngineEvent } from "@lurkloot/shared/events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActivityRepository,
  createActivityRepositoryForTest,
} from "../src/core/activityStorage";

// A small record budget, so a history far over it stays cheap to build.
const BUDGET = 20;
vi.mock("@lurkloot/shared/activityHistory", async (original) => ({
  ...(await original<typeof import("@lurkloot/shared/activityHistory")>()),
  MAX_ACTIVITY_RECORDS_PER_CATEGORY: 20,
}));

const NOW = Date.parse("2026-07-14T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const CATEGORIES = ["activity", "diagnostic"] as const;

// Rows go straight into the store, with any id, time and category a history can hold.
type Row = { id: string; at: string; category: string; legacy?: true };

const iso = (ageMs: number) => new Date(NOW - ageMs).toISOString();
const row = (category: string, ageMs: number, id = `${iso(ageMs)}-000000-${category}`): Row => ({
  id,
  at: iso(ageMs),
  category,
});
const rows = (category: string, count: number, ageMs = 0) =>
  Array.from({ length: count }, (_, index) => row(category, ageMs + index * 1_000));
const diagnosticEvent = (message: string): EngineEvent => ({
  category: "diagnostic",
  level: "debug",
  message,
});

// What retention keeps, restated without a database.
function retainedIds(history: readonly Row[]): string[] {
  const kept = history.filter((entry) => !CATEGORIES.some((known) => known === entry.category));
  for (const category of CATEGORIES) {
    const cutoff = activityRetentionCutoff(category, NOW);
    kept.push(
      ...history
        .filter((entry) => entry.category === category && entry.at >= cutoff)
        .sort((left, right) => compareActivityRecords(left as never, right as never))
        .slice(-BUDGET),
    );
  }
  return kept.map((entry) => entry.id).sort();
}

describe("pruning the activity history", () => {
  let repository: ActivityRepository;
  let databaseName: string;

  const put = async (history: readonly Row[]) => {
    const transaction = (await repository.open()).transaction("events", "readwrite");
    for (const entry of history) transaction.objectStore("events").put(entry);
    await new Promise((resolve) => (transaction.oncomplete = resolve));
  };
  const storedIds = async () => {
    const transaction = (await repository.open()).transaction("events");
    const request = transaction.objectStore("events").getAllKeys();
    return new Promise<string[]>((resolve) => {
      request.onsuccess = () => resolve(request.result as string[]);
    });
  };
  const pruneWith = async (history: readonly Row[]) => {
    await put(history);
    await repository.prune();
    return storedIds();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    databaseName = `prune-${crypto.randomUUID()}`;
    repository = createActivityRepositoryForTest(databaseName);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await repository.deleteDatabase();
  });

  it("keeps exactly what retention keeps, for random histories", async () => {
    let seed = 1;
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    for (let round = 0; round < 60; round += 1) {
      const history: Row[] = [];
      for (const category of [...CATEGORIES, "aardvark", "between", "zebra"]) {
        const known = CATEGORIES.some((name) => name === category);
        const count = known ? [0, 1, BUDGET, BUDGET + 1, 70][random(5)]! : random(3);
        const retention = category === "activity" ? 30 * DAY_MS : 7 * DAY_MS;
        for (let index = 0; index < count; index += 1) {
          // Few distinct times, so many rows share one; a third sit on the cutoff.
          const ageMs = [random(4) * HOUR_MS, retention + random(3) - 1, random(9) * DAY_MS][
            random(3)
          ]!;
          // Half the ids start with the row's time, the rest sort anywhere.
          const id = `${random(2) ? iso(ageMs) : random(1_000)}-${category}-${index}`;
          history.push({ ...row(category, ageMs, id), ...(random(4) ? {} : { legacy: true }) });
        }
      }
      expect(await pruneWith(history), `round ${round}`).toEqual(retainedIds(history));
      await repository.clear();
    }
  });

  it.each([
    ["an empty history", []],
    ["one category", rows("diagnostic", BUDGET * 3)],
    ["one under the budget", rows("diagnostic", BUDGET - 1)],
    ["exactly the budget", rows("diagnostic", BUDGET)],
    ["one over the budget", rows("diagnostic", BUDGET + 1)],
    ["rows on both sides of the cutoff", [-1, 0, 1].map((ms) => row("activity", 30 * DAY_MS + ms))],
    ["nothing to keep", rows("diagnostic", 50, 8 * DAY_MS)],
  ])("prunes %s", async (_name, history) => {
    expect(await pruneWith(history)).toEqual(retainedIds(history));
  });

  it("deletes a day of diagnostics as ranges, not row by row", async () => {
    const history = [...rows("diagnostic", 600), ...rows("activity", 5, HOUR_MS / 12)];
    const deletes = vi.spyOn(IDBObjectStore.prototype, "delete");
    const reads = vi.spyOn(IDBCursor.prototype, "continue");

    expect(await pruneWith(history)).toEqual(retainedIds(history));

    // At most one gap around each row that stays; 580 rows are dropped.
    expect(deletes.mock.calls.length).toBeLessThanOrEqual(BUDGET + 5 + 1);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(BUDGET + 5);
  });

  it("never takes more deletes than there are rows to drop", async () => {
    const history = [...rows("diagnostic", BUDGET + 2), ...rows("activity", BUDGET)];
    const deletes = vi.spyOn(IDBObjectStore.prototype, "delete");

    expect(await pruneWith(history)).toEqual(retainedIds(history));

    expect(deletes).toHaveBeenCalledTimes(2);
  });

  it("keeps a row stored while the prune runs", async () => {
    await put(rows("diagnostic", 300, HOUR_MS));
    const prune = repository.prune();
    const messages = Array.from({ length: BUDGET }, (_, index) => `during ${index}`);
    await Promise.all(messages.map((message) => repository.append([diagnosticEvent(message)])));
    await prune;

    const { events } = await repository.load({ category: "diagnostic", limit: 100 });
    expect(
      events
        .map((event) => event.message)
        .filter(Boolean)
        .sort(),
    ).toEqual(messages.sort());
  });

  it("leaves the history whole when it is cut off, and tries again an hour later", async () => {
    const history = rows("diagnostic", 100);
    await put(history);
    const original = IDBObjectStore.prototype.delete;
    const deletes = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
      this: IDBObjectStore,
      key,
    ) {
      const request = original.call(this, key);
      if (deletes.mock.calls.length === 3) this.transaction.abort();
      return request;
    });
    await expect(repository.append([diagnosticEvent("first")])).rejects.toBeDefined();
    expect(await storedIds()).toHaveLength(101);

    // A worker that starts meanwhile has only the database to go by.
    repository.close();
    repository = createActivityRepositoryForTest(databaseName);
    deletes.mockClear();
    vi.setSystemTime(NOW + HOUR_MS - 1);
    await repository.append([diagnosticEvent("second")]);
    expect(deletes).not.toHaveBeenCalled();
    expect(await storedIds()).toHaveLength(102);

    deletes.mockRestore();
    vi.setSystemTime(NOW + HOUR_MS);
    await repository.append([diagnosticEvent("third")]);
    expect(await storedIds()).toHaveLength(BUDGET);
  });

  it("frees space even when storage is too full to record the attempt", async () => {
    await put(rows("diagnostic", 100));
    const original = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
    ) {
      if (this.name === "meta") throw new DOMException("full", "QuotaExceededError");
      return original.call(this, value);
    });

    await expect(repository.prune()).rejects.toThrow("full");

    expect(await storedIds()).toHaveLength(BUDGET);
  });
});
