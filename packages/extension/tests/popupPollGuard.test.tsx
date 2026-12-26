import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { createPollGuard } from "../../ui/src/pollGuard";

const POLL_MS = 5000;

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createPollGuard", () => {
  it("waits for a request until it is answered or fails", async () => {
    const guard = createPollGuard(true);
    expect(guard.waiting()).toBe(false);
    let answer!: () => void;
    void guard.follow(new Promise<void>((resolve) => (answer = resolve)));
    expect(guard.waiting()).toBe(true);
    answer();
    await settle();
    expect(guard.waiting()).toBe(false);

    const failure = guard.follow(Promise.reject(new Error("lost")));
    expect(guard.waiting()).toBe(true);
    await expect(failure).rejects.toThrow("lost");
    await settle();
    expect(guard.waiting()).toBe(false);
  });

  it("waits for none on a host that cannot promise an end", () => {
    const guard = createPollGuard(false);
    void guard.follow(new Promise(() => {}));
    expect(guard.waiting()).toBe(false);
  });

  it("waits for the newest request alone", async () => {
    const guard = createPollGuard(true);
    let first!: () => void;
    let second!: () => void;
    void guard.follow(new Promise<void>((resolve) => (first = resolve)));
    void guard.follow(new Promise<void>((resolve) => (second = resolve)));
    first();
    await settle();
    expect(guard.waiting()).toBe(true);
    second();
    await settle();
    expect(guard.waiting()).toBe(false);
  });
});

type Kind = "getSnapshot" | "activity" | "diagnostic" | "getActivitySessions";
const KINDS: Kind[] = ["getSnapshot", "activity", "diagnostic", "getActivitySessions"];

const kindOf = (message: RuntimeMessage) =>
  (message.type === "getActivity" ? message.category : message.type) as Kind;

/** The popup over a host whose answers a test can hold back. */
async function openPopup(
  view?: "activity",
  host: Pick<PopupAdapter, "readsAlwaysEnd"> = {},
  initialState?: Parameters<typeof Popup>[0]["initialState"],
) {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));

  const demo = createDemoPopupAdapter();
  const asked = Object.fromEntries(KINDS.map((kind) => [kind, 0])) as Record<Kind, number>;
  const pending = { ...asked };
  const most = { ...asked };
  // The answers held back, by kind, until they are released. A kind that is not
  // here is answered at once.
  const held = new Map<Kind, Array<() => void>>();
  // How many of the next requests of a kind fail.
  const failing = new Map<Kind, number>();
  const adapter: PopupAdapter = {
    ...demo,
    ...host,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      const kind = kindOf(message);
      if (KINDS.includes(kind)) {
        asked[kind] += 1;
        pending[kind] += 1;
        most[kind] = Math.max(most[kind], pending[kind]);
        const waiting = held.get(kind);
        if (waiting) await new Promise<void>((resolve) => waiting.push(resolve));
        pending[kind] -= 1;
        const failures = failing.get(kind) ?? 0;
        failing.set(kind, Math.max(0, failures - 1));
        if (failures > 0) throw new Error("no answer");
      }
      if (message.type === "getActivity") return { events: [] } as T;
      if (message.type === "getActivitySessions") return { sessions: [] } as T;
      const reply = await demo.send<T>(message);
      if (message.type === "getSnapshot")
        (reply as RuntimeSnapshot).settings.diagnosticLogging = true;
      return reply;
    },
  };
  const container = document.getElementById("app")!;
  const rest = async () => {
    for (let index = 0; index < 5; index += 1) await act(settle);
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} initialState={initialState} />);
  });
  await rest();
  if (view) {
    await act(async () =>
      container.querySelector<HTMLButtonElement>(`button[data-view="${view}"]`)!.click(),
    );
    await rest();
  }
  // The tips banner rotates on its own timer while visible; hide it.
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  return {
    container,
    asked,
    most,
    hold: (kind: Kind) => void held.set(kind, []),
    fail: (kind: Kind, times: number) => void failing.set(kind, times),
    /** Answers what is held, and holds nothing of this kind from now on. */
    async release(kind: Kind) {
      const waiting = held.get(kind) ?? [];
      held.delete(kind);
      await act(async () => {
        for (const answer of waiting) answer();
        await settle();
      });
    },
    /** Answers the oldest request held, and goes on holding the next. */
    releaseOne: (kind: Kind) =>
      act(async () => {
        held.get(kind)?.shift()?.();
        await settle();
      }),
    tick: (times = 1) =>
      act(async () => {
        for (let index = 0; index < times; index += 1) {
          vi.advanceTimersByTime(POLL_MS);
          await settle();
        }
      }),
  };
}

// The app of `lurkloot serve`, whose host sends a read again that gets no answer.
const app = { readsAlwaysEnd: true } as const;

describe("the polls of a host that cannot promise an answer, as the extension", () => {
  // Exactly as before there was a guard: a lost answer costs one poll.
  it("ask every five seconds, whatever became of the ones before", async () => {
    const popup = await openPopup("activity");
    const kinds = ["getSnapshot", "activity", "getActivitySessions"] as const;
    for (const answers of ["come", "never come"]) {
      if (answers === "never come") for (const kind of kinds) popup.hold(kind);
      const before = { ...popup.asked };
      await popup.tick(12);
      for (const kind of kinds)
        expect([answers, kind, popup.asked[kind] - before[kind]]).toEqual([answers, kind, 12]);
    }
  });

  // The popup shown on the site.
  it("ask for nothing in a preview", async () => {
    const popup = await openPopup(undefined, {}, { preview: true });
    const before = { ...popup.asked };
    await popup.tick(12);
    expect(popup.asked).toEqual(before);
  });
});

describe("the polls of the serve app", () => {
  it("ask every five seconds while each answer comes in time", async () => {
    const popup = await openPopup("activity", app);
    const before = { ...popup.asked };
    await popup.tick(12);
    for (const kind of ["getSnapshot", "activity", "getActivitySessions"] as const)
      expect([kind, popup.asked[kind] - before[kind]]).toEqual([kind, 12]);
  });

  it("go on after a request that failed", async () => {
    const popup = await openPopup(undefined, app);
    popup.fail("getSnapshot", 1);
    const before = popup.asked.getSnapshot;
    await popup.tick(3);
    expect(popup.asked.getSnapshot).toBe(before + 3);
  });

  it("asks for no second snapshot while the first is awaited", async () => {
    const popup = await openPopup(undefined, app);
    popup.hold("getSnapshot");
    const before = popup.asked.getSnapshot;
    await popup.tick(3);
    expect(popup.asked.getSnapshot).toBe(before + 1);

    await popup.release("getSnapshot");
    await popup.tick(2);
    expect(popup.asked.getSnapshot).toBe(before + 3);
  });

  // The regression guard of the pile-up: at a request every 5 s, answers that
  // take 12 s each used to leave one more request open every few polls.
  it("never has two snapshot requests open over a link slower than the poll", async () => {
    const popup = await openPopup(undefined, app);
    popup.hold("getSnapshot");
    const before = popup.asked.getSnapshot;
    popup.most.getSnapshot = 0;
    for (let index = 0; index < 12; index += 1) {
      await popup.tick(3);
      await popup.releaseOne("getSnapshot");
    }
    expect(popup.most.getSnapshot).toBe(1);
    expect(popup.asked.getSnapshot - before).toBe(12);
  });

  it("holds back the activity polls each on their own", async () => {
    const popup = await openPopup("activity", app);
    const before = { ...popup.asked };
    expect(before.activity).toBeGreaterThan(0);
    popup.hold("activity");
    await popup.tick(3);
    expect(popup.asked.activity).toBe(before.activity + 1);
    expect(popup.asked.getActivitySessions).toBe(before.getActivitySessions + 3);
    expect(popup.asked.getSnapshot).toBe(before.getSnapshot + 3);
    await popup.release("activity");
    popup.hold("getActivitySessions");
    await popup.tick(3);
    expect(popup.asked.activity).toBe(before.activity + 4);
    expect(popup.asked.getActivitySessions).toBe(before.getActivitySessions + 4);
  });

  it("holds back the diagnostics poll while they are shown", async () => {
    const popup = await openPopup("activity", app);
    const tab = popup.container.querySelector<HTMLButtonElement>(
      '[data-activity-view-tab="diagnostics"]',
    );
    popup.hold("diagnostic");
    await act(async () => tab!.click());
    expect(popup.asked.diagnostic).toBe(1);
    await popup.tick(3);
    expect(popup.asked.diagnostic).toBe(1);
    await popup.release("diagnostic");
    await popup.tick(2);
    expect(popup.asked.diagnostic).toBe(3);
  });
});
