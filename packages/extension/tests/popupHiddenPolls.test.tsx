// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { POLL_MS, pollWhileVisible } from "../../ui/src/pollWhileVisible";

// The desktop app's window waits in the tray for days, and a tab in the background.
// Nothing may be asked for them there.

// A cancelled animation of happy-dom rejects with nobody to tell. Without this the
// rows move without one.
Reflect.deleteProperty(Element.prototype, "animate");

const HOUR = 3_600_000;

let root: Root | undefined;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function turn(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("pollWhileVisible", () => {
  it("never asks for a hidden page, nor twice within five seconds, nor later than that for a visible one", () => {
    // A fixed sequence that looks random, so that a failure comes back.
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    let askedAt = Date.now();
    let asked = 0;
    const stop = pollWhileVisible(() => {
      expect(visibility).toBe("visible");
      expect(Date.now() - askedAt).toBeGreaterThanOrEqual(POLL_MS);
      askedAt = Date.now();
      asked += 1;
    });
    for (let step = 0; step < 3000; step += 1) {
      turn(visibility === "visible" ? "hidden" : "visible");
      if (visibility === "visible") expect(Date.now() - askedAt).toBeLessThan(POLL_MS);
      // Mostly quick changes, and some long rests.
      const until = Date.now() + Math.ceil(random() * (random() < 0.95 ? 3000 : HOUR));
      while (Date.now() < until) {
        vi.advanceTimersByTime(Math.min(1000, until - Date.now()));
        if (visibility === "visible") expect(Date.now() - askedAt).toBeLessThanOrEqual(POLL_MS);
      }
    }
    expect(asked).toBeGreaterThan(1000);
    stop();
  }, 30_000);

  // Browsers slow or stop the timers of a hidden page, and a computer sleeps.
  it("asks at once when shown, also when the timer stood still meanwhile", () => {
    const ask = vi.fn();
    const stop = pollWhileVisible(ask);
    turn("hidden");
    vi.setSystemTime(Date.now() + 8 * HOUR);
    expect(ask).not.toHaveBeenCalled();
    turn("visible");
    expect(ask).toHaveBeenCalledTimes(1);
    stop();
  });

  it("goes on within five seconds when nothing says that the page is shown", () => {
    const ask = vi.fn();
    const stop = pollWhileVisible(ask);
    turn("hidden");
    vi.advanceTimersByTime(HOUR);
    visibility = "visible";
    vi.advanceTimersByTime(POLL_MS);
    expect(ask).toHaveBeenCalledTimes(1);
    stop();
  });

  it("asks nothing once it has ended", () => {
    const ask = vi.fn();
    pollWhileVisible(ask)();
    turn("hidden");
    vi.advanceTimersByTime(HOUR);
    turn("visible");
    vi.advanceTimersByTime(HOUR);
    expect(ask).not.toHaveBeenCalled();
  });
});

/** The popup over an engine whose watch the test can end. */
async function openPopup() {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = createDemoPopupAdapter();
  const engine = structuredClone(await demo.send<RuntimeSnapshot>({ type: "getSnapshot" }));
  engine.settings.diagnosticLogging = true;
  const asked: string[] = [];
  const adapter: PopupAdapter = {
    ...demo,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
    async send<T>(message: RuntimeMessage): Promise<T> {
      asked.push(message.type === "getActivity" ? `${message.category}` : message.type);
      return message.type === "getSnapshot" ? (structuredClone(engine) as T) : demo.send(message);
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  await pass(0);
  return {
    pass,
    engine,
    /** What was asked for since the last call. */
    asked: () => asked.splice(0).sort(),
    turn: async (state: DocumentVisibilityState) => {
      await act(async () => turn(state));
      await pass(0);
    },
    views: () =>
      [...container.querySelectorAll("button[data-view]")].map(
        (button) => (button as HTMLElement).dataset.view!,
      ),
    async click(selector: string) {
      const target = container.querySelector<HTMLElement>(selector);
      if (!target) throw new Error(`Missing ${selector}`);
      await act(async () => target.click());
      await pass(0);
    },
    async search(text: string) {
      const input = container.querySelector<HTMLInputElement>('input[type="search"]');
      if (!input) throw new Error("Missing the search");
      // React listens to its own setter, so the value is set as a browser does.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
      await pass(0);
    },
    strip: () => container.querySelector("[data-automation-state]")?.textContent,
  };
}

type OpenPopup = Awaited<ReturnType<typeof openPopup>>;

/** Hides the popup for an hour and shows it again. Any request while it is hidden
 * fails, whatever it is for: a new poll goes through `pollWhileVisible` too. */
async function hideForAnHour(popup: OpenPopup, view: string, polls: string[]): Promise<void> {
  await popup.pass(POLL_MS);
  popup.asked();
  await popup.turn("hidden");
  await popup.pass(HOUR);
  expect([view, popup.asked()]).toEqual([view, []]);
  await popup.turn("visible");
  expect([view, popup.asked()]).toEqual([view, polls]);
  await popup.pass(60_000);
  const minute = popup.asked();
  for (const poll of polls)
    expect([view, poll, minute.filter((each) => each === poll).length]).toEqual([view, poll, 12]);
}

describe("a hidden popup", () => {
  it("asks for nothing on any view, and once for what the view shows when it is back", async () => {
    const popup = await openPopup();
    const views = popup.views();
    expect(views).toContain("activity");
    expect(views).toContain("settings");
    for (const view of views) {
      await popup.click(`button[data-view="${view}"]`);
      const activity = view === "activity" ? ["activity", "getActivitySessions"] : [];
      await hideForAnHour(popup, view, [...activity, "getSnapshot"]);
    }
  });

  it("asks for no diagnostics either while they are open", async () => {
    const popup = await openPopup();
    await popup.click('button[data-view="activity"]');
    await popup.click('[data-activity-view-tab="diagnostics"]');
    await hideForAnHour(popup, "diagnostics", [
      "activity",
      "diagnostic",
      "getActivitySessions",
      "getSnapshot",
    ]);
  });

  it("asks for nothing of a diagnostics search either", async () => {
    const popup = await openPopup();
    await popup.click('button[data-view="activity"]');
    await popup.click('[data-activity-view-tab="diagnostics"]');
    popup.asked();
    await popup.search("timeout");
    await popup.pass(POLL_MS);
    expect(popup.asked()).toContain("diagnostic");
    await popup.turn("hidden");
    await popup.pass(HOUR);
    expect(popup.asked()).toEqual([]);
    await popup.turn("visible");
    expect(popup.asked()).toContain("diagnostic");
  });

  it("shows what changed meanwhile without waiting for a poll", async () => {
    const popup = await openPopup();
    const watching = popup.strip();
    await popup.turn("hidden");
    popup.engine.state.sessions.twitch = { platform: "twitch", status: "idle", offlineChecks: 0 };
    await popup.pass(8 * HOUR);
    expect(popup.strip()).toBe(watching);
    await popup.turn("visible");
    expect(popup.strip()).not.toBe(watching);
  });

  // Chromium's toolbar popup says "hidden" for its first milliseconds, and the
  // desktop app starts in the tray at login.
  it("loads when it starts hidden, and asks no second time when it shows at once", async () => {
    visibility = "hidden";
    const popup = await openPopup();
    expect(popup.strip()).toBeTruthy();
    expect(popup.asked()).toEqual(["getSnapshot"]);
    await popup.turn("visible");
    expect(popup.asked()).toEqual([]);
    await popup.turn("hidden");
    await popup.pass(HOUR);
    expect(popup.asked()).toEqual([]);
    await popup.turn("visible");
    expect(popup.asked()).toEqual(["getSnapshot"]);
  });
});
