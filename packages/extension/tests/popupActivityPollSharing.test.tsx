import type React from "react";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import { decodeActivityCursor } from "@lurkloot/shared/activityHistory";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import type {
  ActivityPage,
  ActivitySessionsPage,
  RuntimeMessage,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import { ActivityLog } from "../../ui/src/activity";
import {
  applyActivityPage,
  createActivityStream,
  DIAGNOSTIC_POLLED_ROW_LIMIT,
  type ActivityStream,
} from "../../ui/src/activity.logic";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { structuralShareById } from "../../ui/src/structuralShare";
import type { TFunction } from "../../ui/src/types";

vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function claimed(id: string, minute: number, platform: "twitch" | "kick" = "twitch") {
  return {
    id,
    at: `2026-08-01T12:${String(minute).padStart(2, "0")}:00.000Z`,
    category: "activity",
    code: "reward_claimed",
    level: "info",
    platform,
    sessionId: "session-1",
    data: {
      campaignId: "campaign-1",
      campaignName: "Summer Campaign",
      campaignUrl: "https://www.example.test/campaigns/summer",
      rewardId: `reward-${id}`,
      rewardName: `Reward ${id}`,
      method: "automatic",
    },
  } as ActivityHistoryRecord;
}

function started(id: string, minute: number) {
  return {
    id,
    at: `2026-08-01T12:${String(minute).padStart(2, "0")}:00.000Z`,
    category: "activity",
    code: "farming_started",
    level: "info",
    platform: "kick",
    data: {
      campaignId: "campaign-1",
      campaignName: "Summer Campaign",
      rewardId: `reward-${id}`,
      rewardName: `Reward ${id}`,
      channel: "channel",
    },
  } as ActivityHistoryRecord;
}

const SESSIONS: FarmingSessionSummary[] = [
  {
    id: "session-1",
    platform: "twitch",
    startedAt: "2026-08-01T11:00:00.000Z",
    tallies: {
      "channel_points:c1": {
        kind: "channel_points",
        subject: { id: "c1", login: "one", name: "One" },
        total: 100,
        breakdown: { WATCH: { count: 2, amount: 100 } },
      },
    },
    rewardCounts: {},
  },
];

describe("activity stream sharing", () => {
  it("returns the current stream for an unchanged refresh", () => {
    const page: ActivityPage = { events: [claimed("a", 3), claimed("b", 2)], nextCursor: "next" };
    const stream = applyActivityPage(createActivityStream(), page, "refresh");
    expect(applyActivityPage(stream, structuredClone(page), "refresh")).toBe(stream);
    expect(applyActivityPage(stream, structuredClone(page), "page")).toBe(stream);
  });

  it("keeps unchanged rows' objects when a refresh brings a new or changed row", () => {
    const stream = applyActivityPage(
      createActivityStream(),
      { events: [claimed("a", 3), claimed("b", 2), claimed("c", 1)] },
      "refresh",
    );
    const changed = claimed("b", 2);
    (changed as { level: string }).level = "warn";
    const next = applyActivityPage(
      stream,
      { events: structuredClone([claimed("new", 4), claimed("a", 3), changed, claimed("c", 1)]) },
      "refresh",
    );
    expect(next.events.map((event) => event.id)).toEqual(["new", "a", "b", "c"]);
    expect(next.events[1]).toBe(stream.events[0]);
    expect(next.events[2]).not.toBe(stream.events[1]);
    expect(next.events[2]?.level).toBe("warn");
    expect(next.events[3]).toBe(stream.events[2]);
  });

  it("shares session summaries by id even when a new one is prepended", () => {
    const previous = structuredClone(SESSIONS);
    expect(structuralShareById(previous, structuredClone(SESSIONS))).toBe(previous);
    const fresh = { ...structuredClone(SESSIONS[0]!), id: "session-2" };
    const shared = structuralShareById(previous, [fresh, ...structuredClone(SESSIONS)]);
    expect(shared).toHaveLength(2);
    expect(shared[1]).toBe(previous[0]);
    expect(shared[0]).toEqual(fresh);
  });
});

// Each row calls `t` while it renders, so the calls a key gets count renders.
function countingT(): { t: TFunction; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const t = ((key: string, substitutions?: string | string[]) => {
    const name = Array.isArray(substitutions) ? `${key}:${substitutions[0]}` : key;
    calls.set(name, (calls.get(name) ?? 0) + 1);
    return name;
  }) as TFunction;
  return { t, calls };
}

function stubDom() {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return document;
}

describe("activity rows", () => {
  const RUNTIME = {
    adapter: { openLink: () => undefined } as unknown as PopupAdapter,
    preview: false,
  };
  let i18n: { t: TFunction; dir: "ltr"; locale: string } | undefined;
  afterEach(() => {
    i18n = undefined;
  });

  function renderLog(
    container: Element,
    t: TFunction,
    stream: ActivityStream,
    sessions: readonly FarmingSessionSummary[],
    showDiagnostics: boolean,
    platform: "twitch" | "kick",
  ) {
    // The popup memoises both context values, so they stay the same objects.
    i18n ??= { t, dir: "ltr", locale: "en" };
    const element = (
      <I18nContext.Provider value={i18n}>
        <PopupRuntimeContext.Provider value={RUNTIME}>
          <ActivityLog
            activityEvents={stream.events}
            diagnosticEvents={stream.events}
            sessions={sessions}
            platform={platform}
            lastTickAt={new Date().toISOString()}
            diagnosticLogging
            showDiagnostics={showDiagnostics}
            hasMore={false}
            clearArmed={false}
            clearFailed={false}
            loadingMore={false}
            clearing={false}
            version="1.0.0"
            locale="en"
            onShowDiagnosticsChange={() => undefined}
            onLoadMore={() => undefined}
            onClear={() => undefined}
          />
        </PopupRuntimeContext.Provider>
      </I18nContext.Provider>
    );
    if (!root) root = createRoot(container);
    act(() => root?.render(element));
  }

  it("renders only the new reward row and no unchanged points row after a poll", () => {
    const container = stubDom().getElementById("app")!;
    const { t, calls } = countingT();
    const page: ActivityPage = { events: [claimed("a", 3), claimed("b", 2)] };
    let stream = applyActivityPage(createActivityStream(), page, "refresh");
    let sessions = structuralShareById([], structuredClone(SESSIONS));
    renderLog(container, t, stream, sessions, false, "twitch");
    expect(container.querySelectorAll("[data-activity-reward-layout]")).toHaveLength(2);
    expect(calls.get("viewDropPage")).toBe(2);
    expect(calls.get("pointsReasonWatch")).toBe(1);

    // A poll that brings one new row, with the rest as fresh copies, and the
    // parent re-rendering for an unrelated reason (a new lastTickAt).
    stream = applyActivityPage(
      stream,
      { events: structuredClone([claimed("c", 4), ...page.events]) },
      "refresh",
    );
    sessions = structuralShareById(sessions, structuredClone(SESSIONS));
    renderLog(container, t, stream, sessions, false, "twitch");
    expect(container.querySelectorAll("[data-activity-reward-layout]")).toHaveLength(3);
    expect(calls.get("viewDropPage")).toBe(3);
    expect(calls.get("pointsReasonWatch")).toBe(1);
  });

  it("renders only the new compact row in the diagnostics view", () => {
    const container = stubDom().getElementById("app")!;
    const { t, calls } = countingT();
    const page: ActivityPage = { events: [started("a", 3), started("b", 2)] };
    let stream = applyActivityPage(createActivityStream(), page, "refresh");
    renderLog(container, t, stream, [], true, "kick");
    expect(calls.get("activityFarmingStarted:Reward a")).toBe(1);
    expect(calls.get("activityFarmingStarted:Reward b")).toBe(1);

    stream = applyActivityPage(
      stream,
      { events: structuredClone([started("c", 4), ...page.events]) },
      "refresh",
    );
    renderLog(container, t, stream, [], true, "kick");
    expect(calls.get("activityFarmingStarted:Reward c")).toBe(1);
    expect(calls.get("activityFarmingStarted:Reward a")).toBe(1);
    expect(calls.get("activityFarmingStarted:Reward b")).toBe(1);
  });
});

// The Activity view polls its rows, its sessions and (when shown) the
// diagnostics every five seconds, and every answer is a fresh object graph
// from message passing. An unchanged poll must not re-render the popup.
// The real popup on Activity > Diagnostics, with 400 new rows in every poll and
// the list at its limit.
async function openFullDiagnostics() {
  const document = stubDom();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

  const demo = createDemoPopupAdapter();
  let written = 0;
  const newRows = () =>
    Array.from({ length: 400 }, () => {
      const at = new Date(Date.parse("2026-08-01T12:00:00.000Z") + written * 1_000).toISOString();
      const id = `${at}-${written++}`;
      return { id, at, category: "diagnostic", level: "info", platform: "twitch", message: id };
    }).reverse() as ActivityHistoryRecord[];
  const cursors: Array<string | undefined> = [];
  // Set to keep the answers to "Load more" back until it is called.
  const pages: { hold: boolean; answer?: () => void } = { hold: false };
  const adapter: PopupAdapter = {
    ...demo,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      if (message.type === "getActivity" && message.category === "diagnostic") {
        cursors.push(message.cursor);
        if (message.cursor && pages.hold)
          await new Promise<void>((resolve) => {
            pages.answer = resolve;
          });
        return { events: message.cursor ? [] : newRows() } as T;
      }
      if (message.type === "getActivity") return { events: [] } as T;
      if (message.type === "getActivitySessions") return { sessions: [] } as T;
      const reply = structuredClone(await demo.send<RuntimeSnapshot>(message));
      if (message.type === "getSnapshot") reply.settings.diagnosticLogging = true;
      return reply as T;
    },
  };
  const container = document.getElementById("app")!;
  // Where the list's rows are: 30 pixels each, from `reader.listTop` down.
  const reader: { listTop: number; selected?: string } = { listTop: 0 };
  vi.stubGlobal("innerHeight", 600);
  Object.defineProperty(document.defaultView!.HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      const index = [...(this.parentElement?.children ?? [])].indexOf(this);
      return { top: reader.listTop + index * 30, bottom: reader.listTop + index * 30 + 30 };
    },
  });
  document.getSelection = (() => ({
    isCollapsed: reader.selected === undefined,
    containsNode: (node: HTMLElement) => node.dataset.diagnosticRow === reader.selected,
  })) as unknown as typeof document.getSelection;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
  const click = async (selector: string) => {
    const button = container.querySelector<HTMLButtonElement>(selector);
    if (!button) throw new Error(`Missing ${selector}`);
    await act(async () => button.click());
    await settle();
  };
  await settle();
  await click('button[data-view="activity"]');
  await click('[data-activity-view-tab="diagnostics"]');

  const rows = () => [...container.querySelectorAll('[data-tour="activity-list"] li')];
  const poll = () =>
    act(async () => {
      vi.advanceTimersByTime(5000);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  while (rows().length < DIAGNOSTIC_POLLED_ROW_LIMIT) await poll();
  return { container, rows, poll, settle, cursors, pages, reader };
}

describe("popup activity poll", () => {
  it("does not re-render for unchanged activity and diagnostics polls", async () => {
    const document = stubDom();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(Date.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
    vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const demo = createDemoPopupAdapter();
    const activity: ActivityHistoryRecord[] = [claimed("a", 3), claimed("b", 2)];
    const diagnostics: ActivityHistoryRecord[] = [
      {
        id: "diagnostic-1",
        at: "2026-08-01T12:00:00.000Z",
        category: "diagnostic",
        level: "warn",
        platform: "twitch",
        message: "timeout while fetching inventory",
      },
    ];
    const polled = { activity: 0, sessions: 0, diagnostics: 0 };
    let frozen: RuntimeSnapshot | undefined;
    const adapter: PopupAdapter = {
      ...demo,
      getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
      send: async <T,>(message: RuntimeMessage): Promise<T> => {
        if (message.type === "getActivity") {
          const diagnostic = message.category === "diagnostic";
          polled[diagnostic ? "diagnostics" : "activity"] += 1;
          const page: ActivityPage = {
            events: structuredClone(diagnostic ? diagnostics : activity),
            nextCursor: "older",
          };
          return page as T;
        }
        if (message.type === "getActivitySessions") {
          polled.sessions += 1;
          const page: ActivitySessionsPage = { sessions: structuredClone(SESSIONS) };
          return page as T;
        }
        const reply = await demo.send<RuntimeSnapshot>(message);
        if (message.type !== "getSnapshot") return reply as T;
        // The demo advances its own progress on every read; replay one.
        frozen ??= structuredClone(reply);
        // Diagnostics show only with diagnostic logging on.
        frozen.settings.diagnosticLogging = true;
        return structuredClone(frozen) as T;
      },
    };
    let commits = 0;
    const container = document.getElementById("app")!;
    await act(async () => {
      root = createRoot(container);
      root.render(
        <Profiler id="popup" onRender={() => (commits += 1)}>
          <Popup adapter={adapter} />
        </Profiler>,
      );
      await Promise.resolve();
    });
    const settle = async () => {
      for (let index = 0; index < 5; index += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      }
    };
    await settle();
    const openActivity = container.querySelector<HTMLButtonElement>('button[data-view="activity"]');
    if (!openActivity) throw new Error("Missing activity button");
    await act(async () => openActivity.click());
    await settle();
    expect(container.querySelectorAll("[data-activity-reward-layout]")).toHaveLength(2);
    expect(container.textContent).toContain("+100");

    // The tips banner rotates on its own timer while visible; hide it.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    const poll = () =>
      act(async () => {
        vi.advanceTimersByTime(5000);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    // React may render once before its first bail-out on an identical state.
    await poll();
    let settledCommits = commits;
    let settledPolls = { ...polled };
    for (let index = 0; index < 3; index += 1) await poll();
    expect(polled.activity).toBe(settledPolls.activity + 3);
    expect(polled.sessions).toBe(settledPolls.sessions + 3);
    expect(commits).toBe(settledCommits);

    activity.unshift(claimed("c", 4));
    await poll();
    expect(commits).toBeGreaterThan(settledCommits);
    expect(container.querySelectorAll("[data-activity-reward-layout]")).toHaveLength(3);

    const diagnosticsTab = container.querySelector<HTMLButtonElement>(
      '[data-activity-view-tab="diagnostics"]',
    );
    if (!diagnosticsTab) throw new Error("Missing diagnostics tab");
    await act(async () => diagnosticsTab.click());
    await settle();
    expect(container.textContent).toContain("timeout while fetching inventory");
    await poll();
    settledCommits = commits;
    settledPolls = { ...polled };
    for (let index = 0; index < 3; index += 1) await poll();
    expect(polled.diagnostics).toBe(settledPolls.diagnostics + 3);
    expect(commits).toBe(settledCommits);

    diagnostics.unshift({
      id: "diagnostic-2",
      at: "2026-08-01T12:01:00.000Z",
      category: "diagnostic",
      level: "warn",
      platform: "twitch",
      message: "a new diagnostic",
    });
    await poll();
    expect(commits).toBeGreaterThan(settledCommits);
    expect(container.textContent).toContain("a new diagnostic");
  });

  it("bounds a Diagnostics list left open and loads on from its last row", async () => {
    const { container, rows, poll, settle, cursors, pages } = await openFullDiagnostics();
    for (let index = 0; index < 3; index += 1) {
      await poll();
      expect(rows()).toHaveLength(DIAGNOSTIC_POLLED_ROW_LIMIT);
    }

    const more = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Load more"),
    );
    if (!more) throw new Error("Missing Load more");
    // A poll that answers before the older page does leaves the rows that were
    // there at the click, although that page then comes too late to be used.
    const lastRow = rows().at(-1)?.textContent;
    pages.hold = true;
    await act(async () => more.click());
    await poll();
    expect(rows()).toHaveLength(DIAGNOSTIC_POLLED_ROW_LIMIT + 400);
    expect(rows().at(-1)?.textContent).toBe(lastRow);
    pages.hold = false;
    await act(async () => pages.answer?.());
    await settle();

    await act(async () => more.click());
    await settle();
    const [, lastId] = decodeActivityCursor(cursors.filter(Boolean).at(-1)!);
    expect(lastRow).toContain(lastId);
    expect(rows().at(-1)?.textContent).toBe(lastRow);
  }, 30_000);

  it("drops Diagnostics rows that are far from the screen", async () => {
    const { rows, poll, reader } = await openFullDiagnostics();
    // 400 rows leave, and the first of them is just over a screen below the visible part.
    reader.listTop = 1_230 - (DIAGNOSTIC_POLLED_ROW_LIMIT - 400) * 30;
    const before = rows().at(-1)?.textContent;
    await poll();
    expect(rows()).toHaveLength(DIAGNOSTIC_POLLED_ROW_LIMIT);
    expect(rows().at(-1)?.textContent).not.toBe(before);
  }, 30_000);

  it.each(["within a screen of the visible part", "in a text selection"])(
    "keeps Diagnostics rows that are %s, and stays bounded",
    async (where) => {
      const { rows, poll, reader } = await openFullDiagnostics();
      const last = () => rows().at(-1)?.textContent;
      const before = last();
      for (let index = 0; index < 8; index += 1) {
        if (where === "in a text selection")
          reader.selected = rows().at(-1)?.getAttribute("data-diagnostic-row") ?? undefined;
        else reader.listTop = 1_100 - rows().length * 30;
        await poll();
        expect(last()).toBe(before);
      }
      // What was there, one more limit of polled rows, and the line at the gap.
      expect(rows()).toHaveLength(2 * DIAGNOSTIC_POLLED_ROW_LIMIT + 400 + 1);
      expect(
        rows().filter((row) => row.textContent?.includes("Entries are missing here")),
      ).toHaveLength(1);
    },
    30_000,
  );
});
