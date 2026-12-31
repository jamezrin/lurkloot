import "fake-indexeddb/auto";
import type { EngineEvent, StoredLegacyEvent } from "@lurkloot/shared/events";
import type { ActivityPage } from "@lurkloot/shared/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createActivityRepositoryForTest,
  type ActivityRepository,
} from "../src/core/activityStorage";

const NOW = new Date("2026-07-14T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function activityEvent(rewardId: string, platform: "twitch" | "kick" = "twitch"): EngineEvent {
  return {
    category: "activity",
    code: "reward_claimed",
    level: "info",
    platform,
    data: {
      campaignId: `campaign-${rewardId}`,
      campaignName: `Campaign ${rewardId}`,
      rewardId,
      rewardName: `Reward ${rewardId}`,
      method: "automatic",
    },
  };
}

function diagnosticEvent(index: number): EngineEvent {
  return {
    category: "diagnostic",
    level: "debug",
    message: `diagnostic-${index}`,
    data: { index },
  };
}

describe("activity repository", () => {
  let repository: ActivityRepository;
  let databaseName: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    databaseName = `activity-${crypto.randomUUID()}`;
    repository = createActivityRepositoryForTest(databaseName);
  });

  afterEach(async () => {
    await repository.deleteDatabase();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }, 30_000);

  // A tick emits its events over real time (an integrity wait alone can take
  // 12s) but persists them in one batch. Stamping the batch time onto all of
  // them made every event in an exported log share one timestamp, so durations
  // were unrecoverable exactly when they mattered.
  it("keeps the time each event was emitted rather than the batch write time", async () => {
    const first = new Date(NOW.getTime() - 24_000).toISOString();
    const second = new Date(NOW.getTime() - 12_000).toISOString();

    await repository.append([
      { ...diagnosticEvent(1), emittedAt: first },
      { ...diagnosticEvent(2), emittedAt: second },
      diagnosticEvent(3),
    ]);

    const stored = (await repository.load({ category: "diagnostic" })).events;
    const byMessage = new Map(stored.map((event) => [event.message, event.at]));
    expect(byMessage.get("diagnostic-1")).toBe(first);
    expect(byMessage.get("diagnostic-2")).toBe(second);
    // No emittedAt: falls back to the write time, which is all we know.
    expect(byMessage.get("diagnostic-3")).toBe(NOW.toISOString());
    expect(new Set(stored.map((event) => event.at)).size).toBe(3);
  }, 30_000);

  it("round-trips diagnostic controller and tick correlation fields", async () => {
    await repository.append([
      {
        category: "diagnostic",
        level: "debug",
        message: "correlated diagnostic",
        controllerRunId: "controller-run-id",
        globalTickId: 42,
        platformTickId: 7,
      },
    ]);

    const [stored] = (await repository.load({ category: "diagnostic" })).events;

    expect(stored).toMatchObject({
      controllerRunId: "controller-run-id",
      globalTickId: 42,
      platformTickId: 7,
    });
  });

  it("keeps platform error details in activity and redacts credentials", async () => {
    const interruption = (detail: string): EngineEvent => ({
      category: "activity",
      code: "interruption",
      level: "error",
      platform: "twitch",
      data: { reason: "platform_error", detail },
    });
    await repository.append([
      interruption("Upstream service unavailable"),
      interruption("request failed with OAuth private-token"),
    ]);

    const { events } = await repository.load({ category: "activity" });
    expect(events.map((event) => event.data)).toEqual([
      { reason: "platform_error", detail: "[redacted]" },
      { reason: "platform_error", detail: "Upstream service unavailable" },
    ]);
  });

  it("keeps activity when diagnostics exceed their independent cap", async () => {
    await repository.append([activityEvent("a")]);
    await repository.append(Array.from({ length: 2_001 }, (_, index) => diagnosticEvent(index)));
    await repository.prune();

    expect(
      (await repository.load({ category: "activity" })).events.map((event) => event.data),
    ).toContainEqual(expect.objectContaining({ rewardId: "a" }));
    expect(await repository.count("diagnostic")).toBe(2_000);
    expect((await repository.load({ category: "diagnostic", limit: 100 })).events).toHaveLength(
      100,
    );
  }, 30_000);

  it("does not double-count expired rows while enforcing the cap", async () => {
    await repository.importLegacy([
      ...Array.from(
        { length: 100 },
        (_, index): StoredLegacyEvent => ({
          id: `expired-${String(index).padStart(4, "0")}`,
          at: new Date(NOW.getTime() - 31 * DAY_MS - index).toISOString(),
          category: "activity",
          level: "info",
          message: "expired",
          legacy: true,
        }),
      ),
      ...Array.from(
        { length: 2_000 },
        (_, index): StoredLegacyEvent => ({
          id: `current-${String(index).padStart(4, "0")}`,
          at: new Date(NOW.getTime() - DAY_MS + index).toISOString(),
          category: "activity",
          level: "info",
          message: "current",
          legacy: true,
        }),
      ),
    ]);

    await repository.prune();

    expect(await repository.count("activity")).toBe(2_000);
  }, 30_000);

  it("paginates every record sharing the same millisecond", async () => {
    await repository.append([activityEvent("a"), activityEvent("b"), activityEvent("c")]);

    const first = await repository.load({ category: "activity", limit: 2 });
    const second = await repository.load({
      category: "activity",
      limit: 2,
      cursor: first.nextCursor,
    });

    expect(first.nextCursor).toBeDefined();
    expect(new Set([...first.events, ...second.events].map((event) => event.id)).size).toBe(3);
  });

  it("excludes expired records even before scheduled pruning runs", async () => {
    await repository.importLegacy([
      {
        id: "expired",
        at: new Date(NOW.getTime() - 31 * DAY_MS).toISOString(),
        category: "activity",
        level: "info",
        message: "expired",
        legacy: true,
      },
      {
        id: "current",
        at: new Date(NOW.getTime() - DAY_MS).toISOString(),
        category: "activity",
        level: "info",
        message: "current",
        legacy: true,
      },
    ]);

    expect((await repository.load({ category: "activity" })).events.map(({ id }) => id)).toEqual([
      "current",
    ]);
  });

  it("expires diagnostics after 7 days while retaining same-age activity", async () => {
    await repository.append([activityEvent("prune-marker")]);
    const eightDaysAgo = new Date(NOW.getTime() - 8 * DAY_MS).toISOString();
    await repository.importLegacy([
      {
        id: "old-activity",
        at: eightDaysAgo,
        category: "activity",
        level: "info",
        message: "activity",
        legacy: true,
      },
      {
        id: "old-diagnostic",
        at: eightDaysAgo,
        category: "diagnostic",
        level: "info",
        message: "diagnostic",
        legacy: true,
      },
    ]);

    expect((await repository.load({ category: "activity" })).events.map(({ id }) => id)).toContain(
      "old-activity",
    );
    expect((await repository.load({ category: "diagnostic" })).events).toEqual([]);
    expect(await repository.count("diagnostic")).toBe(1);

    await repository.prune();

    expect(await repository.count("diagnostic")).toBe(0);
    expect(await repository.count("activity")).toBe(2);
  });

  it("reopens after versionchange closes the cached connection", async () => {
    await repository.open();
    repository.closeForVersionChangeForTest();

    await expect(repository.load({ category: "activity" })).resolves.toBeDefined();
  });

  it("opens the version 3 schema with its sessions store", async () => {
    const database = await repository.open();
    const transaction = database.transaction(["events", "meta", "sessions"], "readonly");
    const indexes = Array.from(transaction.objectStore("events").indexNames);

    expect(database.version).toBe(3);
    expect(indexes).toEqual(["category_at_id", "platform_category_at_id"]);
    expect(Array.from(transaction.objectStore("sessions").indexNames)).toEqual([
      "platform_startedAt",
    ]);
  });

  it("keeps version 2 rows as they are during the version 3 upgrade", async () => {
    const at = new Date(NOW.getTime() - DAY_MS).toISOString();
    const versionTwo = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 2);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("events", { keyPath: "id" });
        store.createIndex("category_at_id", ["category", "at", "id"]);
        store.createIndex("platform_category_at_id", ["platform", "category", "at", "id"]);
        request.result.createObjectStore("meta", { keyPath: "key" });
        store.put({ ...activityEvent("kept"), id: "v2-row", at });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    versionTwo.close();

    const page = await repository.load({ category: "activity" });

    expect(page.events).toEqual([
      expect.objectContaining({ id: "v2-row", code: "reward_claimed" }),
    ]);
    expect(page.events[0]).not.toHaveProperty("legacy");
  });

  it("normalizes category-less version 1 rows during the version 2 upgrade", async () => {
    const versionOne = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("events", { keyPath: "id" });
        store.createIndex("at", "at");
        store.createIndex("platform", "platform");
        store.createIndex("category", "category");
        store.put({
          id: "v1-diagnostic",
          at: new Date(NOW.getTime() - DAY_MS).toISOString(),
          level: "info",
          message: "legacy diagnostic",
        });
        store.put({
          id: "v1-expired-diagnostic",
          at: new Date(NOW.getTime() - 8 * DAY_MS).toISOString(),
          level: "info",
          message: "expired legacy diagnostic",
        });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    versionOne.close();

    const page = await repository.load({ category: "diagnostic" });

    expect(page.events).toEqual([
      expect.objectContaining({
        id: "v1-diagnostic",
        category: "diagnostic",
        legacy: true,
      }),
    ]);
    expect(await repository.count("diagnostic")).toBe(2);
    await repository.prune();
    expect(await repository.count("diagnostic")).toBe(1);
  });

  it("keeps a blocked upgrade pending and leaves no late connection behind", async () => {
    const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("events", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const versionChange = new Promise<void>((resolve) => {
      blocker.onversionchange = () => resolve();
    });
    let settledWhileBlocked = false;
    const openResult = repository.open().then(
      (database) => ({ status: "resolved" as const, database }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    void openResult.then(() => {
      settledWhileBlocked = true;
    });
    await versionChange;
    await new Promise<void>((resolve) => setImmediate(resolve));

    const wasSettledWhileBlocked = settledWhileBlocked;
    blocker.close();
    const result = await openResult;
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Open version 4 as an external lifecycle probe. Any abandoned v3
    // connection must close on versionchange or this request remains blocked.
    repository.close();
    const probe = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 4);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    probe.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });

    expect(wasSettledWhileBlocked).toBe(false);
    expect(result.status).toBe("resolved");
  });

  it("resets a rejected open so the next operation can retry", async () => {
    repository.failNextOpenForTest();

    await expect(repository.open()).rejects.toThrow("Simulated IndexedDB open failure");
    await expect(repository.open()).resolves.toBeDefined();
  });

  it("orders newest records first and clears all records", async () => {
    await repository.importLegacy([
      {
        id: "older",
        at: new Date(NOW.getTime() - 2_000).toISOString(),
        category: "activity",
        level: "info",
        message: "older",
        legacy: true,
      },
      {
        id: "newer",
        at: new Date(NOW.getTime() - 1_000).toISOString(),
        category: "activity",
        level: "info",
        message: "newer",
        legacy: true,
      },
    ]);

    expect((await repository.load({ category: "activity" })).events.map(({ id }) => id)).toEqual([
      "newer",
      "older",
    ]);
    await repository.clear();
    expect((await repository.load({ category: "activity" })).events).toEqual([]);
  });

  it("includes platform-less global events in a platform-filtered activity page", async () => {
    await repository.append([
      activityEvent("twitch", "twitch"),
      activityEvent("kick", "kick"),
      {
        category: "activity",
        code: "interruption",
        level: "warn",
        data: { reason: "runtime_restart", detail: "raw exception details" },
      },
    ]);

    const page = await repository.load({ category: "activity", platform: "twitch" });

    expect(page.events).toHaveLength(2);
    expect(page.events.some((event) => event.platform === "kick")).toBe(false);
    expect(page.events.find((event) => event.platform == null)?.data).toEqual({
      reason: "runtime_restart",
      detail: "raw exception details",
    });
  });

  it("paginates case-insensitive diagnostic message matches within a platform", async () => {
    await repository.append([
      {
        category: "diagnostic",
        level: "error",
        platform: "kick",
        message: "Kick transport failed",
      },
      { category: "diagnostic", level: "info", platform: "kick", message: "Twitch connected" },
      { category: "diagnostic", level: "info", platform: "kick", message: "kick retry scheduled" },
      {
        category: "diagnostic",
        level: "info",
        platform: "twitch",
        message: "KICK connection from Twitch",
      },
      { category: "diagnostic", level: "error", message: "Kick global error" },
    ]);

    const first = await repository.load({
      category: "diagnostic",
      platform: "kick",
      query: "KICK",
      limit: 2,
    });
    const second = await repository.load({
      category: "diagnostic",
      platform: "kick",
      query: "KICK",
      limit: 2,
      cursor: first.nextCursor,
    });

    expect(first.events.map((event) => event.message)).toEqual([
      "Kick global error",
      "kick retry scheduled",
    ]);
    expect(second.events.map((event) => event.message)).toEqual(["Kick transport failed"]);
    expect(
      [...first.events, ...second.events].some(
        (event) => event.message === "KICK connection from Twitch",
      ),
    ).toBe(false);
  });

  it("reads no more records than asked for, and ends where the rest of the page starts", async () => {
    await repository.append(
      Array.from({ length: 60 }, (_, index) => ({
        category: "diagnostic" as const,
        level: "debug" as const,
        message: index % 25 === 0 ? `Needle ${index}` : `diagnostic-${index}`,
      })),
    );
    const steps = vi.spyOn(IDBCursor.prototype, "continue");
    const query = { category: "diagnostic", query: "needle", limit: 80 } as const;
    const whole = await repository.load(query);
    expect(whole.events.map((event) => event.message)).toEqual([
      "Needle 50",
      "Needle 25",
      "Needle 0",
    ]);
    expect(whole.partial).toBeUndefined();

    const slices: ActivityPage[] = [];
    do {
      steps.mockClear();
      slices.push(
        await repository.load({ ...query, scanLimit: 10, cursor: slices.at(-1)?.nextCursor }),
      );
      expect(steps.mock.calls.length).toBeLessThanOrEqual(10);
    } while (slices.at(-1)?.partial);

    expect(slices.map((slice) => slice.events.length)).toEqual([1, 0, 0, 1, 0, 1, 0]);
    expect(slices.flatMap((slice) => slice.events)).toEqual(whole.events);
    expect(slices.at(-1)?.nextCursor).toBeUndefined();
    // A page that fills before the limit ends as it does without one.
    const full = await repository.load({ category: "diagnostic", limit: 5, scanLimit: 10 });
    expect(full).toEqual(await repository.load({ category: "diagnostic", limit: 5 }));
  });

  it("exports every retained diagnostic for a platform without the page cap or search filter", async () => {
    await repository.append([
      ...Array.from({ length: 101 }, (_, index) => ({
        category: "diagnostic" as const,
        level: "debug" as const,
        platform: "kick" as const,
        message: `kick-${String(index).padStart(3, "0")}`,
        emittedAt: new Date(NOW.getTime() - index * 1_000).toISOString(),
      })),
      {
        category: "diagnostic",
        level: "info",
        platform: "twitch",
        message: "twitch-only",
        emittedAt: NOW.toISOString(),
      },
      {
        category: "diagnostic",
        level: "error",
        message: "global",
        emittedAt: new Date(NOW.getTime() + 1_000).toISOString(),
      },
    ]);

    const page = await repository.load({ category: "diagnostic", platform: "kick", limit: 100 });
    const searched = await repository.load({
      category: "diagnostic",
      platform: "kick",
      query: "global",
    });
    const exported = await repository.exportDiagnostics("kick");

    expect(page.events).toHaveLength(100);
    expect(page.nextCursor).toBeDefined();
    expect(searched.events.map((event) => event.message)).toEqual(["global"]);
    expect(exported.map((event) => event.message)).toEqual([
      "global",
      ...Array.from({ length: 101 }, (_, index) => `kick-${String(index).padStart(3, "0")}`),
    ]);
    expect(exported.some((event) => event.message === "twitch-only")).toBe(false);
  });

  it("omits diagnostics past the seven-day cutoff from a full export", async () => {
    const eightDaysAgo = new Date(NOW.getTime() - 8 * DAY_MS).toISOString();
    await repository.importLegacy([
      {
        id: "old",
        at: eightDaysAgo,
        category: "diagnostic",
        level: "info",
        message: "expired",
        legacy: true,
      },
      {
        id: "current",
        at: NOW.toISOString(),
        category: "diagnostic",
        level: "info",
        platform: "kick",
        message: "current",
        legacy: true,
      },
    ]);

    expect((await repository.exportDiagnostics("kick")).map((event) => event.message)).toEqual([
      "current",
    ]);
  });

  it("matches English diagnostic text independently of the browser locale", async () => {
    expect("KICK".toLocaleLowerCase("tr")).not.toBe("kick".toLocaleLowerCase("tr"));
    const originalToLocaleLowerCase = String.prototype.toLocaleLowerCase;
    vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (
      this: string,
      locales?: Intl.LocalesArgument,
    ) {
      return originalToLocaleLowerCase.call(this, locales ?? "tr");
    });
    await repository.append([
      {
        category: "diagnostic",
        level: "debug",
        platform: "kick",
        message: "lowercase kick diagnostic",
      },
    ]);

    const page = await repository.load({
      category: "diagnostic",
      platform: "kick",
      query: "KICK",
    });

    expect(page.events.map((event) => event.message)).toEqual(["lowercase kick diagnostic"]);
  });

  it("aborts the entire legacy import when a later value cannot be cloned", async () => {
    const invalid = {
      id: "invalid",
      at: NOW.toISOString(),
      category: "diagnostic",
      level: "info",
      message: "invalid",
      legacy: true,
      data: { invalid: () => undefined },
    } as unknown as StoredLegacyEvent;

    await expect(
      repository.importLegacy([
        {
          id: "valid",
          at: NOW.toISOString(),
          category: "diagnostic",
          level: "info",
          message: "valid",
          legacy: true,
        },
        invalid,
      ]),
    ).rejects.toBeInstanceOf(DOMException);

    expect(await repository.count("diagnostic")).toBe(0);
  });

  describe("farming sessions", () => {
    function pointsEvent(sessionId: string, amount: number): EngineEvent {
      return {
        category: "activity",
        code: "points_earned",
        level: "info",
        platform: "twitch",
        sessionId,
        data: { channelId: "77", channelLogin: "shroud", reason: "WATCH", amount },
      };
    }

    function sessionStarted(sessionId: string, platform: "twitch" | "kick", startedAt: string) {
      return {
        category: "activity",
        code: "session_started",
        level: "info",
        platform,
        sessionId,
        data: { sessionId, startedAt },
      } satisfies EngineEvent;
    }

    function sessionEnded(sessionId: string, startedAt: string, endedAt: string): EngineEvent {
      return {
        category: "activity",
        code: "session_ended",
        level: "info",
        platform: "twitch",
        sessionId,
        data: { sessionId, startedAt, endedAt, reason: "disabled" },
      };
    }

    it("folds points into the session and never stores them as rows", async () => {
      await repository.append([sessionStarted("s1", "twitch", NOW.toISOString())]);
      await repository.append(Array.from({ length: 30 }, () => pointsEvent("s1", 10)));
      await repository.append([{ ...activityEvent("drop"), sessionId: "s1" } as EngineEvent]);

      const page = await repository.load({ category: "activity" });
      // Fake time gives every row the same timestamp, so compare as a set.
      expect(page.events.map((event) => "code" in event && event.code).sort()).toEqual([
        "reward_claimed",
        "session_started",
      ]);
      const [session] = await repository.loadSessions("twitch");
      expect(session).toMatchObject({
        id: "s1",
        tallies: { "channel_points:77": { total: 300, subject: { login: "shroud" } } },
        rewardCounts: { drop: 1 },
      });
    });

    it("counts both of two concurrent writes to one session", async () => {
      await repository.append([sessionStarted("s1", "twitch", NOW.toISOString())]);
      await Promise.all([
        repository.append([pointsEvent("s1", 50)]),
        repository.append([pointsEvent("s1", 25)]),
      ]);

      const [session] = await repository.loadSessions("twitch");
      expect(session?.tallies["channel_points:77"]?.total).toBe(75);
    });

    it("prunes sessions that ended over 30 days ago and keeps open ones", async () => {
      const iso = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();
      await repository.append([
        sessionStarted("old", "twitch", iso(40)),
        sessionEnded("old", iso(40), iso(31)),
        sessionStarted("recent", "twitch", iso(30)),
        sessionEnded("recent", iso(30), iso(29)),
        sessionStarted("open", "twitch", iso(45)),
      ]);

      await repository.prune();

      expect((await repository.loadSessions("twitch")).map((session) => session.id)).toEqual([
        "recent",
        "open",
      ]);
    });

    it("returns only the requested platform's sessions, newest first", async () => {
      await repository.append([
        sessionStarted("t1", "twitch", "2026-07-14T08:00:00.000Z"),
        sessionStarted("k1", "kick", "2026-07-14T09:00:00.000Z"),
        sessionStarted("t2", "twitch", "2026-07-14T10:00:00.000Z"),
      ]);

      expect((await repository.loadSessions("twitch")).map((session) => session.id)).toEqual([
        "t2",
        "t1",
      ]);
    });

    it("ends a session whose end was never stored when the next one starts", async () => {
      await repository.append([sessionStarted("lost-end", "twitch", "2026-07-14T08:00:00.000Z")]);
      await repository.append([sessionStarted("next", "twitch", "2026-07-14T10:00:00.000Z")]);

      const sessions = await repository.loadSessions("twitch");
      expect(sessions.find((session) => session.id === "lost-end")?.endedAt).toBe(
        "2026-07-14T10:00:00.000Z",
      );
      expect(sessions.find((session) => session.id === "next")?.endedAt).toBeUndefined();
    });

    it("clears sessions with the rest of the history", async () => {
      await repository.append([sessionStarted("s1", "twitch", NOW.toISOString())]);
      await repository.clear();
      expect(await repository.loadSessions("twitch")).toEqual([]);
    });
  });
});
