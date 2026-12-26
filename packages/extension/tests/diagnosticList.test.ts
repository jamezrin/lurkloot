import "fake-indexeddb/auto";
import {
  activityPageLimit,
  activityQueryMatcher,
  compareActivityRecords,
  decodeActivityCursor,
  encodeActivityCursor,
} from "@lurkloot/shared/activityHistory";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type { ActivityPage } from "@lurkloot/shared/messages";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ActivityRowsInUse,
  type ActivityStream,
  applyActivityPage,
  createActivityStream,
  createDiagnosticStream,
  DIAGNOSTIC_POLLED_ROW_LIMIT as LIMIT,
  holdActivityRows,
  mergeActivityPages,
} from "../../ui/src/activity.logic";
import {
  type ActivityRepository,
  createActivityRepositoryForTest,
} from "../src/core/activityStorage";

// What the popup asks for on every poll and every "Load more".
const PAGE = 80;
const START = Date.parse("2026-12-01T00:00:00.000Z");

const ids = (rows: readonly ActivityHistoryRecord[]) => rows.map((row) => row.id);

// A history that answers like the hosts' stores do, for the paths where the
// real one would only make the test slower.
class History {
  // Oldest first.
  rows: ActivityHistoryRecord[] = [];
  private written = 0;

  // Three rows share each timestamp, as rows of one tick do.
  append(count: number, message = "request finished"): void {
    for (let added = 0; added < count; added += 1) {
      const index = this.written++;
      const at = new Date(START + Math.floor(index / 3) * 1_000).toISOString();
      this.rows.push({
        id: `${at}-${String(index).padStart(8, "0")}`,
        at,
        category: "diagnostic",
        level: "info",
        platform: "twitch",
        message,
      });
    }
  }

  load(cursor?: string, query?: string): ActivityPage {
    const limit = activityPageLimit(PAGE);
    const matches = activityQueryMatcher({ platform: "twitch", query });
    const before = cursor ? decodeActivityCursor(cursor) : undefined;
    const events: ActivityHistoryRecord[] = [];
    for (let index = this.rows.length - 1; index >= 0 && events.length <= limit; index -= 1) {
      const row = this.rows[index]!;
      if (before && compareActivityRecords(row, { at: before[0], id: before[1] }) >= 0) continue;
      if (matches(row)) events.push(row);
    }
    const hasMore = events.length > limit;
    if (hasMore) events.pop();
    const last = events.at(-1);
    return structuredClone({
      events,
      ...(hasMore && last ? { nextCursor: encodeActivityCursor([last.at, last.id]) } : {}),
    });
  }
}

const poll = (
  stream: ActivityStream,
  history: History,
  query?: string,
  rowsInUse?: ActivityRowsInUse,
) => applyActivityPage(stream, history.load(undefined, query), "refresh", rowsInUse);
const loadMore = (stream: ActivityStream, history: History, query?: string) =>
  applyActivityPage(holdActivityRows(stream), history.load(stream.nextCursor, query), "page");

// Repeatable whole numbers from 0 up to `below` (mulberry32).
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return (((mixed ^ (mixed >>> 14)) >>> 0) % 1_000_000) % below;
  };
}

const isGap = (row: ActivityHistoryRecord) => row.id.endsWith("~gap");

// Where rows are missing between two on the list, one line says so.
function expectGapsMarked(stream: ActivityStream, history: History): void {
  const position = new Map(history.rows.map((row, index) => [row.id, index]));
  let expected: number | undefined;
  let marked = false;
  for (const row of stream.events) {
    if (isGap(row)) {
      marked = true;
      continue;
    }
    const index = position.get(row.id)!;
    if (expected !== undefined) expect([row.id, marked]).toEqual([row.id, index !== expected]);
    expected = index - 1;
    marked = false;
  }
}

// Rows the history has and the list lacks must all be below the cursor, where
// "Load more" still reaches them.
function expectNothingLost(stream: ActivityStream, history: History): void {
  const shown = new Set(ids(stream.events));
  const missing = history.rows.filter((row) => !shown.has(row.id));
  if (missing.length === 0) return;
  expect(stream.nextCursor).toBeDefined();
  const [at, id] = decodeActivityCursor(stream.nextCursor!);
  expect(compareActivityRecords(missing.at(-1)!, { at, id })).toBeLessThan(0);
}

describe("an open Diagnostics list", () => {
  let repository: ActivityRepository | undefined;

  afterEach(async () => {
    await repository?.deleteDatabase();
    repository = undefined;
  }, 30_000);

  it("stays bounded over thousands of polls", () => {
    const history = new History();
    history.append(200);
    let stream = createDiagnosticStream();
    let most = 0;
    // Eight hours of rows. The history is trimmed as the host's is, so the
    // test pays for the list and not for its own store.
    for (let count = 0; count < 3_000; count += 1) {
      history.append(8);
      if (history.rows.length > 2 * LIMIT) history.rows.splice(0, LIMIT);
      stream = applyActivityPage(
        stream,
        { events: history.rows.slice(-PAGE).reverse() },
        "refresh",
      );
      most = Math.max(most, stream.events.length);
    }
    expect(most).toBe(LIMIT);
    expect(ids(stream.events)).toEqual(ids(history.rows.slice(-LIMIT)).reverse());
  }, 60_000);

  it("reads dropped rows back with Load more, without a gap or a duplicate", () => {
    const history = new History();
    history.append(100);
    let stream = createDiagnosticStream();
    for (let count = 0; count < 400; count += 1) {
      history.append(7);
      stream = poll(stream, history);
    }
    expect(stream.events).toHaveLength(LIMIT);
    expectNothingLost(stream, history);

    while (stream.nextCursor) {
      const before = stream.events.length;
      stream = loadMore(stream, history);
      // Every page brings new rows: none are read twice.
      expect(stream.events.length).toBeGreaterThan(before);
    }
    expect(ids(stream.events)).toEqual(ids(history.rows).reverse());
  });

  it("continues in the extension's own store from a cursor made from a row", async () => {
    repository = createActivityRepositoryForTest(`diagnostics-${crypto.randomUUID()}`);
    // The store trims itself at most once a day, so past this first time it
    // still holds what the open list drops.
    await repository.prune();
    const total = LIMIT + 200;
    const at = Date.now() - total;
    await repository.append(
      Array.from({ length: total }, (_, index) => ({
        category: "diagnostic" as const,
        level: "info" as const,
        platform: "twitch" as const,
        message: `row ${index}`,
        emittedAt: new Date(at + Math.floor(index / 3)).toISOString(),
      })),
    );
    const load = (cursor?: string) =>
      repository!.load({ category: "diagnostic", platform: "twitch", limit: PAGE, cursor });
    // The list as thousands of polls leave it: full, with every row polled.
    const polled = await repository.exportDiagnostics("twitch");
    let stream = applyActivityPage(
      createDiagnosticStream(),
      { events: polled, nextCursor: undefined },
      "refresh",
    );
    expect(stream.events).toHaveLength(LIMIT);

    while (stream.nextCursor)
      stream = applyActivityPage(holdActivityRows(stream), await load(stream.nextCursor), "page");
    expect(stream.events.map((row) => row.message)).toEqual(
      Array.from({ length: total }, (_, index) => `row ${total - 1 - index}`),
    );
  }, 30_000);

  it("keeps what the user loaded while polls go on for hours", () => {
    const history = new History();
    history.append(2_000);
    let stream = poll(createDiagnosticStream(), history);
    for (let click = 0; click < 5; click += 1) stream = loadMore(stream, history);
    const loaded = ids(stream.events);
    expect(loaded).toHaveLength(6 * PAGE);

    for (let count = 0; count < 800; count += 1) {
      history.append(10);
      stream = poll(stream, history);
      // One more for the line that marks the gap.
      expect(stream.events.length).toBeLessThanOrEqual(LIMIT + loaded.length + 1);
    }
    // The rows they were reading are still there, still in one piece.
    expect(ids(stream.events).slice(-loaded.length)).toEqual(loaded);
    expect(ids(stream.events).slice(0, LIMIT)).toEqual(ids(history.rows.slice(-LIMIT)).reverse());
    expectNothingLost(stream, history);
    expectGapsMarked(stream, history);

    // What was dropped in between comes back first, then the older rows.
    while (stream.nextCursor) stream = loadMore(stream, history);
    expect(ids(stream.events)).toEqual(ids(history.rows).reverse());
  }, 30_000);

  it("gives every Load more on a full list new rows while polls continue", () => {
    const history = new History();
    history.append(5_000);
    let stream = poll(createDiagnosticStream(), history);
    for (let count = 0; count < 500; count += 1) {
      history.append(5);
      stream = poll(stream, history);
    }
    expect(stream.events).toHaveLength(LIMIT);
    for (let click = 1; click <= 5; click += 1) {
      const oldest = stream.events.at(-1)!;
      stream = loadMore(stream, history);
      expect(compareActivityRecords(stream.events.at(-1)!, oldest)).toBeLessThan(0);
      const bottom = stream.events.at(-1)!.id;
      history.append(5);
      stream = poll(stream, history);
      expect(stream.events.at(-1)!.id).toBe(bottom);
    }
    expect(stream.events).toHaveLength(LIMIT + 5 * PAGE + 5 * 5);
  });

  it("loses nothing over random bursts, polls and Load more clicks", () => {
    const random = randomFrom(7);
    const history = new History();
    history.append(300);
    let stream = createDiagnosticStream();
    const loaded = new Set<string>();
    let dropped = 0;
    for (let step = 0; step < 800; step += 1) {
      // One poll in ten follows a burst larger than a page, as after an
      // offline stretch or on a large account's tick.
      history.append(random(10) === 0 ? 80 + random(200) : random(8));
      const before = stream.events.length;
      stream = poll(stream, history);
      if (stream.events.length === before) dropped += 1;
      // Rare enough for the list to fill up and drop rows between clicks.
      if (random(200) === 0 && stream.nextCursor) {
        const page = history.load(stream.nextCursor);
        for (const row of page.events) loaded.add(row.id);
        stream = applyActivityPage(holdActivityRows(stream), page, "page");
      }
      if (step % 10 !== 0) continue;
      const shown = new Set(ids(stream.events));
      expect(shown.size).toBe(stream.events.length);
      expect([...loaded].filter((id) => !shown.has(id))).toEqual([]);
      expectNothingLost(stream, history);
    }
    expect(dropped).toBeGreaterThan(100);
    expect(loaded.size).toBeGreaterThan(PAGE);
    while (stream.nextCursor) stream = loadMore(stream, history);
    expect(ids(stream.events)).toEqual(ids(history.rows).reverse());
  }, 30_000);

  it("keeps the rows of a reader at the end, and stays bounded, over hours of polls", () => {
    const history = new History();
    history.append(LIMIT + 500);
    let stream = createDiagnosticStream();
    while (stream.events.length < LIMIT - 10) {
      history.append(10);
      stream = poll(stream, history);
    }
    // Reading the last thirty rows, and never touching the page again.
    const reading = ids(stream.events).slice(-30);
    const inUse: ActivityRowsInUse = (rows) => rows.some((row) => reading.includes(row.id));
    for (let count = 0; count < 800; count += 1) {
      history.append(10);
      stream = poll(stream, history, undefined, inUse);
      expect(stream.events.length).toBeLessThanOrEqual(2 * LIMIT + 11);
    }
    expect(ids(stream.events).slice(-30)).toEqual(reading);
    expect(stream.events.filter(isGap)).toHaveLength(1);
    expectGapsMarked(stream, history);
    expectNothingLost(stream, history);
    while (stream.nextCursor) stream = loadMore(stream, history);
    expect(ids(stream.events)).toEqual(ids(history.rows).reverse());
  }, 30_000);

  it("never takes a row away that a wandering reader sees", () => {
    const random = randomFrom(11);
    const screen = 30;
    const history = new History();
    history.append(3_000);
    let stream = poll(createDiagnosticStream(), history);
    // The first row on screen. The browser keeps it in place while rows come and
    // go elsewhere, except at the top, where new rows push the others down.
    let first = stream.events[0]!.id;
    let dropped = 0;
    for (let step = 0; step < 1_000; step += 1) {
      const shown = ids(stream.events);
      const at = shown.indexOf(first);
      const seen = shown.slice(at, at + screen);
      const near = new Set(shown.slice(Math.max(0, at - screen), at + 2 * screen));
      history.append(random(40) === 0 ? 80 + random(100) : random(40));
      const before = stream.events.length;
      stream = poll(stream, history, undefined, (rows) => rows.some((row) => near.has(row.id)));
      if (stream.events.length <= before) dropped += 1;
      const now = ids(stream.events);
      if (at > 0) expect(now.slice(now.indexOf(first), now.indexOf(first) + screen)).toEqual(seen);

      if (at === 0) first = now[0]!;
      const action = random(300);
      // Now and then to the top, to the end, anywhere, or on by a screen.
      if (action < 6) first = now[0]!;
      else if (action < 9) first = now[Math.max(0, now.length - screen)]!;
      else if (action < 12) first = now[random(now.length)]!;
      else if (action < 60)
        first = now[Math.min(now.length - 1, Math.max(0, now.indexOf(first) + screen))]!;
      else if (action === 60 && stream.nextCursor) stream = loadMore(stream, history);
      if (step % 100 === 0) expectNothingLost(stream, history);
    }
    expect(dropped).toBeGreaterThan(300);
    while (stream.nextCursor) stream = loadMore(stream, history);
    expect(ids(stream.events)).toEqual(ids(history.rows).reverse());
  }, 60_000);

  it("sorts stored rows as it did with localeCompare", () => {
    const random = randomFrom(3);
    const hex = (length: number) => Array.from({ length }, () => random(16).toString(16)).join("");
    const rows = Array.from({ length: 5_000 }, () => {
      const at = new Date(START + random(300) * 137).toISOString();
      const uuid = [8, 4, 4, 4, 12].map(hex).join("-");
      // As stored now, and as the first versions stored them.
      const id = random(5) === 0 ? uuid : `${at}-${String(random(40)).padStart(6, "0")}-${uuid}`;
      return {
        id,
        at,
        category: "diagnostic",
        level: "info",
        message: id,
      } as ActivityHistoryRecord;
    });
    const before = [...rows].sort(
      (left, right) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id),
    );
    expect(ids(mergeActivityPages([], rows))).toEqual(ids(before));
  });

  it("counts only matching rows against the limit while searching", () => {
    const history = new History();
    let stream = createDiagnosticStream();
    history.append(3, "needle found");
    history.append(500);
    stream = poll(stream, history, "needle");
    for (let count = 0; count < 1_000; count += 1) {
      history.append(4);
      if (count % 400 === 0) history.append(1, "needle found");
      stream = poll(stream, history, "needle");
    }
    // Far more than the limit has passed by; the few matches all still show.
    expect(stream.events).toHaveLength(6);
    expect(stream.nextCursor).toBeUndefined();
  });

  it("returns the current stream for an unchanged poll of a full list", () => {
    const history = new History();
    let stream = createDiagnosticStream();
    for (let count = 0; count < 600; count += 1) {
      history.append(4);
      stream = poll(stream, history);
    }
    expect(stream.events).toHaveLength(LIMIT);
    expect(poll(stream, history)).toBe(stream);
  });

  it("leaves the activity timeline without a limit", () => {
    const history = new History();
    let stream = createActivityStream();
    for (let count = 0; count < 600; count += 1) {
      history.append(4);
      stream = poll(stream, history);
    }
    expect(stream.events).toHaveLength(2_400);
  });
});
