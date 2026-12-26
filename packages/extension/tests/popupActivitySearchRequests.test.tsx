import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityPage, RuntimeMessage } from "@lurkloot/shared/messages";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import { HISTORY_SLICE_ROWS } from "../../ui/src/diagnosticReader";
import { CountedHistory, diagnosticRow } from "./helpers/countedHistory";
import { resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";

vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

let root: Root | undefined;

afterEach(() => {
  resetCatalogTracking();
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setSearchQuery(input: HTMLInputElement, value: string): void {
  input.value = value;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  const props = propsKey
    ? (
        input as unknown as Record<
          string,
          { onChange?(event: { target: HTMLInputElement; currentTarget: HTMLInputElement }): void }
        >
      )[propsKey]
    : undefined;
  props?.onChange?.({ target: input, currentTarget: input });
}

type DiagnosticRead = Extract<RuntimeMessage, { type: "getActivity" }>;

function onePage(message: DiagnosticRead): ActivityPage {
  if (message.cursor) return { events: [] };
  return {
    events: [
      {
        id: "diagnostic-1",
        at: "2026-08-01T12:00:00.000Z",
        category: "diagnostic",
        level: "warn",
        platform: "twitch",
        message: "timeout while fetching inventory",
      },
    ],
    nextCursor: "diagnostic-next",
  };
}

async function waitForMessage(
  sent: RuntimeMessage[],
  predicate: (message: RuntimeMessage) => boolean,
): Promise<RuntimeMessage> {
  // The popup waits for a pause in typing before it asks.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const message = sent.find(predicate);
    if (message) return message;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error("Popup did not send the expected message");
}

async function waitForElement<T extends Element>(find: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const element = find();
    if (element) return element;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error("Popup did not render the expected element");
}

async function mount(
  answer: (message: DiagnosticRead) => ActivityPage | Promise<ActivityPage> = onePage,
): Promise<{ container: HTMLElement; sent: RuntimeMessage[]; input: HTMLInputElement }> {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(Date.now());
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));

  const demo = createDemoPopupAdapter();
  const sent: RuntimeMessage[] = [];
  const adapter: PopupAdapter = {
    ...demo,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      sent.push(message);
      if (message.type === "getActivity" && message.category === "diagnostic") {
        return (await answer(message)) as T;
      }
      return demo.send<T>(message);
    },
  };
  const container = document.getElementById("app")!;

  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await waitForCatalog();

  const openActivity = container.querySelector<HTMLButtonElement>('button[data-view="activity"]');
  if (!openActivity) throw new Error("Missing activity button");
  await act(async () => openActivity.click());

  const diagnosticsTab = await waitForElement(
    () =>
      container.querySelector<HTMLButtonElement>('[data-activity-view-tab="diagnostics"]')
      ?? undefined,
  );
  await act(async () => diagnosticsTab.click());
  const input = container.querySelector<HTMLInputElement>('input[type="search"]');
  if (!input) throw new Error("Missing diagnostics search input");

  return { container, sent, input };
}

describe("popup diagnostic search requests", () => {
  it("trims the query in the initial diagnostic request", async () => {
    const { sent, input } = await mount();
    sent.splice(0);

    act(() => setSearchQuery(input, " timeout "));

    const request = await waitForMessage(
      sent,
      (message) =>
        message.type === "getActivity"
        && message.category === "diagnostic"
        && message.query != null,
    );
    expect(request).toEqual({
      type: "getActivity",
      platform: "twitch",
      category: "diagnostic",
      query: "timeout",
      limit: 80,
      scanLimit: HISTORY_SLICE_ROWS,
    });
  });

  it("trims the query in a cursor diagnostic request", async () => {
    const { container, sent, input } = await mount();
    act(() => setSearchQuery(input, " timeout "));
    await waitForMessage(
      sent,
      (message) =>
        message.type === "getActivity"
        && message.category === "diagnostic"
        && message.query != null
        && !message.cursor,
    );
    sent.splice(0);

    const loadMore = await waitForElement(
      () =>
        [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent === "Load more",
        )
        ?? [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent === "loadMoreActivity",
        ),
    );
    await act(async () => loadMore.click());

    const request = await waitForMessage(
      sent,
      (message) =>
        message.type === "getActivity"
        && message.category === "diagnostic"
        && message.cursor != null,
    );
    expect(request).toEqual({
      type: "getActivity",
      platform: "twitch",
      category: "diagnostic",
      query: "timeout",
      cursor: "diagnostic-next",
      limit: 80,
      scanLimit: HISTORY_SLICE_ROWS,
    });
  });
});

const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

// 7,000 rows of which only the two oldest have a word to look for.
function longHistory(): CountedHistory {
  return new CountedHistory(
    Array.from({ length: 7_000 }, (_, index) =>
      diagnosticRow(
        index,
        index === 0 ? "zebra failure" : index === 1 ? "yak failure" : `row ${index}`,
      ),
    ),
  );
}

const listText = (container: HTMLElement) =>
  container.querySelector('[data-tour="activity-list"]')?.parentElement?.textContent ?? "";

const listedRows = (container: HTMLElement) =>
  container.querySelectorAll('[data-tour="activity-list"] li').length;

async function waitForText(container: HTMLElement, text: string): Promise<void> {
  await waitForElement(() => (listText(container).includes(text) ? container : undefined));
}

const loadMoreButton = (container: HTMLElement) =>
  waitForElement(() =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Load more",
    ),
  );

describe("popup diagnostic search of a long history", () => {
  it("reads the history once for a word, and shows every letter at once", async () => {
    const history = longHistory();
    const { container, input } = await mount((message) => history.load(message));
    history.reads = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    for (const typed of ["z", "ze", "zeb", "zebr", "zebra"]) {
      act(() => setSearchQuery(input, typed));
      expect(input.value).toBe(typed);
      expect(listText(container)).toContain("Searching…");
      // No row that does not have it.
      expect(listText(container)).not.toContain("row ");
      await act(() => vi.advanceTimersByTimeAsync(200));
    }
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(listText(container)).toContain("zebra failure");

    const searches = history.reads.filter(({ query }) => query.query);
    expect(new Set(searches.map(({ query }) => query.query))).toEqual(new Set(["zebra"]));
    expect(history.rowsReadFor("zebra")).toBe(7_000);
    expect(listText(container)).not.toContain("Searching…");
  });

  it("says there is no match only once the whole history was read", async () => {
    const history = longHistory();
    const held: Array<() => void> = [];
    const { container, input } = await mount(async (message) => {
      const page = history.load(message);
      if (message.query) await new Promise<void>((resolve) => held.push(resolve));
      return page;
    });

    act(() => setSearchQuery(input, "nowhere"));
    let answers = 0;
    while (answers < 4) {
      expect(listText(container)).toContain("Searching…");
      expect(listText(container)).not.toContain("No diagnostics match");
      await wait(5);
      if (held.length > answers) {
        held[answers]?.();
        answers += 1;
      }
    }
    await waitForText(container, "No diagnostics match");
    expect(listText(container)).not.toContain("Searching…");
    expect(history.rowsReadFor("nowhere")).toBe(7_000);
  });

  it("shows a match while it reads on, and says that it does", async () => {
    const history = longHistory();
    history.rows.push(diagnosticRow(7_001, "zebra again"));
    const held: Array<() => void> = [];
    const { container, input } = await mount(async (message) => {
      const page = history.load(message);
      if (message.cursor) await new Promise<void>((resolve) => held.push(resolve));
      return page;
    });

    act(() => setSearchQuery(input, "zebra"));
    await waitForText(container, "zebra again");
    expect(listText(container)).toContain("Searching…");
    expect(listText(container)).not.toContain("Load more");
    while (!listText(container).includes("zebra failure")) {
      held.shift()?.();
      await wait(5);
    }
    expect(listText(container)).not.toContain("Searching…");
    expect(listText(container)).not.toContain("Load more");
  });

  it("stops reading for a word once another one is typed", async () => {
    const history = longHistory();
    let release = () => undefined as void;
    const { container, input } = await mount(async (message) => {
      const page = history.load(message);
      if (message.query === "zebra")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return page;
    });

    act(() => setSearchQuery(input, "zebra"));
    await waitForElement(() => (history.rowsReadFor("zebra") > 0 ? container : undefined));
    act(() => setSearchQuery(input, "yak"));
    await waitForText(container, "yak failure");
    await act(async () => release());
    await wait(20);

    expect(history.rowsReadFor("zebra")).toBeLessThanOrEqual(HISTORY_SLICE_ROWS);
    expect(history.rowsReadFor("yak")).toBe(7_000);
    expect(listText(container)).not.toContain("zebra failure");
  });

  it("reads only the newest rows on each poll while a search stays open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const history = longHistory();
    const { container, input } = await mount((message) => history.load(message));
    act(() => setSearchQuery(input, "zebra"));
    await waitForText(container, "zebra failure");
    await wait(20);

    history.reads = [];
    history.rows.push(diagnosticRow(7_001, "zebra again"));
    for (let poll = 0; poll < 12; poll += 1) {
      act(() => void vi.advanceTimersByTime(5_000));
      await wait(1);
    }
    expect(history.reads).toHaveLength(12);
    expect(history.rowsReadFor("zebra")).toBeLessThanOrEqual(12 * HISTORY_SLICE_ROWS);
    expect(listText(container)).toContain("zebra again");
    expect(listText(container)).toContain("zebra failure");
  });

  it("goes back to the whole list as soon as the field is emptied", async () => {
    const history = longHistory();
    const { container, input } = await mount((message) => history.load(message));
    act(() => setSearchQuery(input, "zebra"));
    await waitForText(container, "zebra failure");
    act(() => setSearchQuery(input, ""));
    await waitForText(container, "row 6999");
    // What was searched for before does not come back with the next letter.
    history.reads = [];
    act(() => setSearchQuery(input, "y"));
    expect(listText(container)).toContain("Searching…");
    await waitForText(container, "yak failure");
    expect(history.rowsReadFor("zebra")).toBe(0);
  });

  it("ends the search when the other platform or view is chosen", async () => {
    const history = longHistory();
    let release = () => undefined as void;
    const { container, input } = await mount(async (message) => {
      const page = history.load(message);
      if (message.query)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return page;
    });
    act(() => setSearchQuery(input, "zebra"));
    await waitForElement(() => (history.rowsReadFor("zebra") > 0 ? container : undefined));
    const activityTab = container.querySelector<HTMLButtonElement>(
      '[data-activity-view-tab="activity"]',
    );
    await act(async () => activityTab?.click());
    await act(async () => release());
    await wait(300);
    expect(history.rowsReadFor("zebra")).toBe(HISTORY_SLICE_ROWS);
    expect(listText(container)).not.toContain("Searching…");
  });

  it("loads the next page of matches in slices, and says that it searches", async () => {
    const history = new CountedHistory(
      Array.from({ length: 9_000 }, (_, index) =>
        diagnosticRow(index, index % 50 === 0 ? `zebra ${index}.` : `row ${index}`),
      ),
    );
    const { container, input } = await mount((message) => history.load(message));
    act(() => setSearchQuery(input, "zebra"));
    const more = await loadMoreButton(container);
    expect(listedRows(container)).toBe(80);
    act(() => more.click());
    expect(listText(container)).toContain("Searching…");
    await waitForElement(() => (listedRows(container) === 160 ? container : undefined));
    expect(listText(container)).toContain("Load more");
    expect(Math.max(...history.reads.map((read) => read.rowsRead))).toBeLessThanOrEqual(
      HISTORY_SLICE_ROWS,
    );
  });
});

// The popup shows Twitch, and only the oldest `count` of the 7,000 rows are Twitch's.
function otherPlatformsHistory(count: number): CountedHistory {
  return new CountedHistory(
    Array.from({ length: 7_000 }, (_, index) =>
      diagnosticRow(index, `row ${index}.`, undefined, index < count ? "twitch" : "kick"),
    ),
  );
}

describe("popup diagnostics of a platform with few rows in a long history", () => {
  const NONE = "No diagnostics recorded yet";

  it.each([0, 20, 79])("lists its %i rows, and says that it reads until then", async (count) => {
    const history = otherPlatformsHistory(count);
    const held: Array<() => void> = [];
    const { container } = await mount(async (message) => {
      const page = history.load(message);
      await new Promise<void>((resolve) => held.push(resolve));
      return page;
    });

    for (let answers = 0; answers < 4; answers += 1) {
      await waitForElement(() => (held.length > answers ? container : undefined));
      expect(listText(container)).toContain("Loading");
      expect(listText(container)).not.toContain(NONE);
      await act(async () => held[answers]!());
    }
    await wait(20);
    expect(listText(container)).not.toContain("Loading");
    expect(listText(container)).not.toContain("Load more");
    expect(listText(container).includes(NONE)).toBe(count === 0);
    if (count > 0) expect(listedRows(container)).toBe(count);
    expect(history.rowsReadFor()).toBe(7_000);
  });

  it("reads only the newest rows on each poll, and shows new and late ones", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const history = otherPlatformsHistory(20);
    const { container } = await mount((message) => history.load(message));
    await waitForText(container, "row 0.");
    await wait(20);

    history.reads = [];
    history.rows.push(diagnosticRow(7_001, "new row"), diagnosticRow(6_500.5, "late row"));
    for (let poll = 0; poll < 12; poll += 1) {
      act(() => void vi.advanceTimersByTime(5_000));
      expect(listText(container)).not.toContain("Loading");
      await wait(1);
    }
    expect(history.reads.map((read) => read.rowsRead)).toEqual(
      Array.from({ length: 12 }, () => HISTORY_SLICE_ROWS),
    );
    expect(listText(container)).toContain("new row");
    expect(listText(container)).toContain("late row");
    expect(listedRows(container)).toBe(22);
  });

  it("goes on at the next poll when the background is stopped in the middle", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const history = otherPlatformsHistory(20);
    const { container } = await mount((message) => {
      const page = history.load(message);
      if (history.reads.length === 3) throw new Error("The message channel closed");
      return page;
    });
    await wait(20);
    expect(history.reads).toHaveLength(3);
    expect(listText(container)).toContain("Loading");
    act(() => void vi.advanceTimersByTime(5_000));
    await waitForText(container, "row 0.");
    await wait(20);
    expect(listedRows(container)).toBe(20);
    expect(listText(container)).not.toContain("Loading");
    expect(history.rowsReadFor()).toBe(9_000);
  });

  it.each(["platform", "view", "clear"])("stops when the %s is changed", async (what) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const history = otherPlatformsHistory(20);
    const release: Array<() => void> = [];
    const { container, sent } = await mount(async (message) => {
      const page = history.load(message);
      if (release.length < 2) await new Promise<void>((resolve) => release.push(resolve));
      return page;
    });
    await waitForElement(() => (release.length === 1 ? container : undefined));
    release[0]!();
    await waitForElement(() => (release.length === 2 ? container : undefined));

    if (what === "clear") history.rows = [];
    const click = (selector: string) =>
      act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    if (what === "platform") await click('[role="tab"][aria-label="Kick"]');
    if (what === "view") await click('[data-activity-view-tab="activity"]');
    if (what === "clear") {
      const clearButton = () =>
        [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
          /clear/i.test(`${button.textContent}${button.getAttribute("aria-label")}`),
        )!;
      await act(async () => clearButton().click());
      await act(async () => clearButton().click());
      expect(sent.some((message) => message.type === "clearActivity")).toBe(true);
    }
    release[1]!();
    await wait(20);
    act(() => void vi.advanceTimersByTime(5_000));
    await wait(20);

    const twitchReads = history.reads.filter(({ query }) => query.platform === "twitch");
    if (what === "clear") {
      // The two of before, and what is left of the history since.
      expect(twitchReads.slice(2).every((read) => read.rowsRead === 0)).toBe(true);
      expect(listText(container)).toContain(NONE);
    } else expect(twitchReads).toHaveLength(2);
    expect(listText(container)).not.toContain("row ");
    expect(listText(container)).not.toContain("Loading");
  });

  it("takes the whole page of a host that does not read in slices", async () => {
    const history = otherPlatformsHistory(20);
    const { container } = await mount(({ scanLimit: _ignored, ...query }) => history.load(query));
    await waitForText(container, "row 0.");
    await wait(20);
    expect(history.reads).toHaveLength(1);
    expect(listedRows(container)).toBe(20);
    expect(listText(container)).not.toContain("Loading");
  });
});

describe("popup diagnostics of a platform with many rows", () => {
  it("fills the first page with one request, and Load more with one", async () => {
    const history = longHistory();
    const { container } = await mount((message) => history.load(message));
    const more = await loadMoreButton(container);
    expect(listedRows(container)).toBe(80);
    expect(listText(container)).not.toContain("Loading");
    expect(history.reads.map((read) => read.rowsRead)).toEqual([81]);
    act(() => more.click());
    // The button waits, as it does in the Activity view.
    expect(listText(container)).toContain("Load more");
    await waitForElement(() => (listedRows(container) === 160 ? container : undefined));
    expect(history.reads.map((read) => read.rowsRead)).toEqual([81, 81]);
  });
});
