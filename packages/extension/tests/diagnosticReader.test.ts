// @vitest-environment happy-dom
import { compareActivityRecords, decodeActivityCursor } from "@lurkloot/shared/activityHistory";
import type { ActivityPage } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyActivityPage,
  createActivityStream,
  DIAGNOSTIC_POLLED_ROW_LIMIT,
  type ActivityStream,
} from "../../ui/src/activity.logic";
import {
  HISTORY_SLICE_ROWS,
  historyPage,
  readHistoryPage,
  startDiagnosticReader,
  type ReadHistory,
} from "../../ui/src/diagnosticReader";
import { CountedHistory, diagnosticRow, HISTORY_START } from "./helpers/countedHistory";

const LOOK_MS = 5_000;

beforeEach(() => {
  vi.useFakeTimers({ now: HISTORY_START + 7_000 * 1_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);
const nextLook = () => vi.advanceTimersByTimeAsync(LOOK_MS);

function open(
  history: CountedHistory,
  // No word is the plain list of the platform.
  list: { query?: string; platform?: Platform },
  answer: (page: ActivityPage) => Promise<ActivityPage> = async (page) => page,
) {
  const state = { stream: createActivityStream() as ActivityStream, completed: 0, paused: false };
  const read: ReadHistory = async (part) =>
    answer(history.load({ category: "diagnostic", platform: "twitch", ...list, ...part }));
  const show = (page: ActivityPage, kind: "refresh" | "page") => {
    state.stream = applyActivityPage(state.stream, page, kind);
  };
  const stop = startDiagnosticReader({
    read,
    show,
    onComplete: () => {
      state.completed += 1;
    },
    isPaused: () => state.paused,
  });
  const loadMore = () =>
    readHistoryPage(
      read,
      (page) => show(page, "page"),
      () => true,
      historyPage(state.stream.nextCursor),
    );
  return { state, stop, loadMore, messages: () => state.stream.events.map((row) => row.message) };
}

const zebra = { query: "zebra" };

// 7,000 rows, and only the oldest has the word.
const longHistory = () =>
  new CountedHistory(
    Array.from({ length: 7_000 }, (_, index) =>
      diagnosticRow(index, index === 0 ? "zebra failure" : `row ${index}`),
    ),
  );

describe("diagnostic reader", () => {
  it("reads the history once, in slices, and calls the page complete only at the end", async () => {
    const history = longHistory();
    const completedAt: number[] = [];
    const { state, stop, messages } = open(history, zebra, async (page) => {
      await Promise.resolve();
      completedAt.push(state.completed);
      return page;
    });
    await settle();
    expect(messages()).toEqual(["zebra failure"]);
    expect(history.reads.map((read) => read.rowsRead)).toEqual([2_000, 2_000, 2_000, 1_000]);
    expect(completedAt).toEqual([0, 0, 0, 0]);
    expect(state.completed).toBe(1);
    expect(state.stream.nextCursor).toBeUndefined();
    stop();
  });

  it("then reads only the newest rows, and finds one that was stored late", async () => {
    const history = longHistory();
    const { state, stop, messages } = open(history, zebra);
    await settle();
    history.reads = [];
    history.rows.push(diagnosticRow(7_001, "zebra again"), diagnosticRow(6_500.5, "zebra late"));
    await nextLook();
    expect(messages()).toEqual(["zebra again", "zebra late", "zebra failure"]);
    for (let look = 0; look < 11; look += 1) await nextLook();
    expect(history.reads).toHaveLength(12);
    expect(Math.max(...history.reads.map((read) => read.rowsRead))).toBe(HISTORY_SLICE_ROWS);
    // A slice ends above rows that were read before: nothing is left to load.
    expect(state.stream.nextCursor).toBeUndefined();
    stop();
  });

  it("stops reading within a slice once nobody waits for it", async () => {
    const history = longHistory();
    let release = () => undefined as void;
    const { state, stop } = open(
      history,
      zebra,
      (page) =>
        new Promise((resolve) => {
          release = () => resolve(page);
        }),
    );
    await settle();
    stop();
    release();
    await nextLook();
    await nextLook();
    expect(history.reads.map((read) => read.rowsRead)).toEqual([HISTORY_SLICE_ROWS]);
    expect(state.stream.initialized).toBe(false);
    expect(state.completed).toBe(0);
  });

  it("goes on where it was when the background is stopped in the middle", async () => {
    const history = longHistory();
    let answers = 0;
    const { state, stop, messages } = open(history, zebra, async (page) => {
      answers += 1;
      if (answers === 3) throw new Error("The message channel closed");
      return page;
    });
    await settle();
    expect(state.completed).toBe(0);
    await nextLook();
    expect(state.completed).toBe(1);
    expect(messages()).toEqual(["zebra failure"]);
    // Only the slice whose answer was lost is read twice.
    expect(history.reads.map((read) => read.rowsRead)).toEqual([2_000, 2_000, 2_000, 2_000, 1_000]);
    stop();
  });

  it("sends a request again whose answer never comes, and waits for a slow one", async () => {
    const history = longHistory();
    let answers = 0;
    const { state, stop } = open(history, zebra, (page) => {
      answers += 1;
      return answers === 2 ? new Promise(() => undefined) : Promise.resolve(page);
    });
    await settle();
    for (let look = 0; look < 6; look += 1) await nextLook();
    expect(history.reads).toHaveLength(2);
    await nextLook();
    expect(state.completed).toBe(1);
    expect(history.reads).toHaveLength(5);
    stop();
  });

  it("reads what was stored while it could not look, and then a slice again", async () => {
    const history = longHistory();
    const { state, stop, messages } = open(history, zebra);
    await settle();
    // A frozen tab: no timers, while more rows are stored than one slice reads.
    state.paused = true;
    for (let index = 0; index < 5_000; index += 1)
      history.rows.push(diagnosticRow(7_000 + index, index === 1 ? "zebra missed" : "row"));
    history.reads = [];
    await vi.advanceTimersByTimeAsync(5_000 * 1_000);
    state.paused = false;
    await nextLook();
    expect(messages()).toEqual(["zebra missed", "zebra failure"]);
    expect(state.stream.nextCursor).toBeUndefined();
    // Down to ten minutes before the last look, not the 12,000 there are.
    expect(history.reads.map((read) => read.rowsRead)).toEqual([2_000, 2_000, 2_000]);
    await nextLook();
    expect(history.reads).toHaveLength(4);
    stop();
  });

  it("keeps the place of Load more, and the rows it loaded, over a long pause", async () => {
    const history = new CountedHistory(
      Array.from({ length: 7_000 }, (_, index) =>
        diagnosticRow(index, `row ${index}`, undefined, index % 40 === 0 ? "kick" : "twitch"),
      ),
    );
    const { state, stop, loadMore } = open(history, { platform: "kick" });
    await settle();
    await loadMore();
    expect(state.stream.events).toHaveLength(160);
    const place = state.stream.nextCursor;
    expect(place).toBeDefined();
    state.paused = true;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    history.rows.push(diagnosticRow(10_000, "new row", undefined, "kick"));
    state.paused = false;
    await nextLook();
    expect(state.stream.events).toHaveLength(161);
    expect(state.stream.nextCursor).toBe(place);
    await loadMore();
    expect(state.stream.events).toHaveLength(176);
    expect(state.stream.nextCursor).toBeUndefined();
    stop();
  });

  it("lets Load more go first, and loses nothing it had read by then", async () => {
    const history = longHistory();
    const { state, stop, messages } = open(history, zebra, async (page) => {
      await Promise.resolve();
      // Clicked while the last slice, which has the match, is on its way.
      if (history.reads.length === 4) state.paused = true;
      return page;
    });
    await settle();
    await nextLook();
    expect(state.completed).toBe(0);
    expect(history.reads).toHaveLength(4);
    state.paused = false;
    await nextLook();
    expect(messages()).toEqual(["zebra failure"]);
    expect(state.completed).toBe(1);
    expect(history.reads).toHaveLength(5);
    stop();
  });

  it("lists all rows of a check that stored more than a page, and leaves Load more in place", async () => {
    const history = longHistory();
    const { state, stop, loadMore, messages } = open(history, {});
    await settle();
    for (let page = 0; page < 4; page += 1) await loadMore();
    const place = state.stream.nextCursor;
    history.reads = [];
    for (let index = 0; index < 180; index += 1)
      history.rows.push(diagnosticRow(7_000 + index / 100, `new ${index}`));
    await nextLook();
    expect(messages().filter((message) => message?.startsWith("new"))).toHaveLength(180);
    expect(history.reads).toHaveLength(3);
    expect(state.stream.nextCursor).toBe(place);
    // One click brings older rows, not the ones that are already there.
    await loadMore();
    expect(state.stream.events).toHaveLength(180 + 6 * 80);
    history.reads = [];
    await nextLook();
    expect(history.reads).toHaveLength(1);
    stop();
  });

  it("starts over at the newest rows when more were stored than an open list keeps", async () => {
    const history = longHistory();
    const { state, stop } = open(history, {});
    await settle();
    history.reads = [];
    for (let index = 0; index < 3_000; index += 1)
      history.rows.push(diagnosticRow(7_000 + index / 1_000, `new ${index}`));
    await nextLook();
    expect(history.reads).toHaveLength(DIAGNOSTIC_POLLED_ROW_LIMIT / 80);
    expect(state.stream.events).toHaveLength(80 + DIAGNOSTIC_POLLED_ROW_LIMIT);
    expect(decodeActivityCursor(state.stream.nextCursor!)[1]).toBe(
      state.stream.events[DIAGNOSTIC_POLLED_ROW_LIMIT - 1]!.id,
    );
    stop();
  });

  it.each([{}, { query: "row" }])(
    "fills the page of %o, which every row belongs to, with one request",
    async (list) => {
      const history = longHistory();
      const { state, stop, loadMore } = open(history, list);
      await settle();
      expect(history.reads.map((read) => read.rowsRead)).toEqual([81]);
      expect(state.stream.events).toHaveLength(80);
      await nextLook();
      expect(history.reads.map((read) => read.rowsRead)).toEqual([81, 81]);
      await loadMore();
      expect(state.stream.events).toHaveLength(160);
      stop();
    },
  );

  it.each([0, 20, 79])("lists a platform that has %i of the rows", async (count) => {
    const history = new CountedHistory(
      Array.from({ length: 7_000 }, (_, index) =>
        diagnosticRow(index, `row ${index}`, undefined, index < count ? "kick" : "twitch"),
      ),
    );
    const { state, stop } = open(history, { platform: "kick" });
    await settle();
    expect(state.completed).toBe(1);
    expect(state.stream.events).toHaveLength(count);
    expect(state.stream.nextCursor).toBeUndefined();
    expect(history.rowsReadFor()).toBe(7_000);
    history.reads = [];
    history.rows.push(diagnosticRow(7_001, "new row", undefined, "kick"));
    await nextLook();
    expect(state.stream.events).toHaveLength(count + 1);
    expect(history.reads.map((read) => read.rowsRead)).toEqual([HISTORY_SLICE_ROWS]);
    stop();
  });

  it("takes the whole page of a host that does not read in slices", async () => {
    const history = longHistory();
    const whole = new CountedHistory([]);
    whole.load = ({ scanLimit: _ignored, ...query }) => history.load(query);
    const { state, stop, messages } = open(whole, zebra);
    await settle();
    expect(history.reads).toHaveLength(1);
    expect(state.completed).toBe(1);
    expect(messages()).toEqual(["zebra failure"]);
    stop();
  });

  it("finds on a history cleared or pruned in the middle what is still there", async () => {
    const history = longHistory();
    let answers = 0;
    const { state, stop, messages } = open(history, zebra, async (page) => {
      answers += 1;
      if (answers === 1) history.rows = history.rows.slice(4_500);
      return page;
    });
    await settle();
    expect(state.completed).toBe(1);
    expect(messages()).toEqual([]);
    expect(state.stream.nextCursor).toBeUndefined();
    stop();
  });

  // Random histories, with rows stored, requests lost and long pauses in between,
  // against the answer that one scan of everything gives.
  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    "lists what a scan of the whole history lists (seed %i)",
    async (seed) => {
      let state = seed + 1;
      const random = () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return state / 2_147_483_648;
      };
      const share = [0, 0.0005, 0.005, 0.05, 1][seed % 5]!;
      let stored = 0;
      const list = seed % 2 ? { query: "[zebra] (100%)" } : { platform: "kick" as const };
      const isListed = (row: { message?: string; platform?: Platform }) =>
        seed % 2 ? Boolean(row.message?.includes("Zebra")) : row.platform === "kick";
      const newRow = (seconds: number) => {
        const wanted = random() < share;
        return diagnosticRow(
          seconds,
          wanted ? "a [Zebra] (100%)" : "other",
          `${seconds}-${stored++}-${random()}`,
          wanted && seed % 2 === 0 ? "kick" : "twitch",
        );
      };
      const history = new CountedHistory(
        Array.from({ length: Math.floor(random() * 9_000) }, (_, index) =>
          newRow(4_000 + Math.floor(index / 3)),
        ),
      );
      const late = new Set<string>();
      const store = () => {
        const now = Math.floor((Date.now() - HISTORY_START) / 1_000);
        for (let count = Math.floor(random() * 40); count > 0; count -= 1) {
          const isLate = random() < 0.2;
          const row = newRow(isLate ? now - Math.floor(random() * 60) : now);
          if (isLate) late.add(row.id);
          history.rows.push(row);
        }
      };
      let calm = false;
      const run = open(history, list, async (page) => {
        if (calm) return page;
        if (random() < 0.3) store();
        if (random() < 0.1) throw new Error("The background was stopped");
        return page;
      });
      for (let look = 0; look < 30; look += 1) {
        await nextLook();
        if (random() < 0.1) {
          run.state.paused = true;
          for (let pause = Math.floor(random() * 300); pause > 0; pause -= 1) {
            await vi.advanceTimersByTimeAsync(60_000);
            store();
          }
          run.state.paused = false;
        }
        if (random() < 0.2 && run.state.completed && run.state.stream.nextCursor) {
          run.state.paused = true;
          await run.loadMore().catch(() => undefined);
          run.state.paused = false;
        }
      }
      calm = true;
      await nextLook();
      run.stop();

      expect(run.state.completed).toBe(1);
      const { events, nextCursor } = run.state.stream;
      const listed = events.map((row) => row.id);
      const top = history.load({ category: "diagnostic", ...list }).events;
      expect(listed.slice(0, top.length)).toEqual(top.map((row) => row.id));
      // Further down, every match above the place "Load more" starts from. Only a
      // late row that sorts below the newest page is missing, as in any open list.
      const [at, id] = nextCursor ? decodeActivityCursor(nextCursor) : ["", ""];
      const matches = history.rows.filter(isListed).sort((a, b) => compareActivityRecords(b, a));
      const missing = matches.filter(
        (row) => compareActivityRecords(row, { at, id }) >= 0 && !listed.includes(row.id),
      );
      expect(missing.filter((row) => !late.has(row.id))).toEqual([]);
      expect(events.every((row) => matches.includes(row))).toBe(true);
    },
  );
});
