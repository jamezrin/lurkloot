// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { applySettingsPatch } from "@lurkloot/shared/settings";
import { createQuickPolls, engineWorkOf, QUICK_POLL_TIMES_MS } from "../../ui/src/quickPolls";

// The looks the popup takes after an action, between its five-second polls, so
// that what the engine made of it shows when it is there.

const LOOKS = QUICK_POLL_TIMES_MS.length;
const LAST_LOOK = QUICK_POLL_TIMES_MS.at(-1)!;

// A cancelled animation of happy-dom rejects with nobody to tell. Without this the
// rows move without one.
Reflect.deleteProperty(Element.prototype, "animate");

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
});

afterEach(() => {
  close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function close(): void {
  if (root) act(() => root?.unmount());
  root = undefined;
}

describe("createQuickPolls", () => {
  it("looks at its times and then no more", () => {
    const at: number[] = [];
    const began = Date.now();
    createQuickPolls(() => at.push(Date.now() - began)).start();
    vi.advanceTimersByTime(60_000);
    expect(at).toEqual([...QUICK_POLL_TIMES_MS]);
  });

  it("starts over instead of running twice", () => {
    const look = vi.fn();
    const polls = createQuickPolls(look);
    polls.start();
    vi.advanceTimersByTime(1000);
    const before = look.mock.calls.length;
    polls.start();
    vi.advanceTimersByTime(60_000);
    expect(look.mock.calls.length - before).toBe(LOOKS);
  });

  it("stops", () => {
    const look = vi.fn();
    const polls = createQuickPolls(look);
    polls.start();
    polls.stop();
    vi.advanceTimersByTime(60_000);
    expect(look).not.toHaveBeenCalled();
  });
});

describe("engineWorkOf", () => {
  it("takes a save by whether it asks for a check", () => {
    const save = (tickAfterSave?: boolean): RuntimeMessage => ({
      type: "saveSettings",
      settingsPatch: { showTips: false },
      tickAfterSave,
    });
    expect([save(), save(false), save(true)].map(engineWorkOf)).toEqual([
      "never",
      "never",
      "after",
    ]);
  });
});

type Session = RuntimeSnapshot["state"]["sessions"]["twitch"];

/** The popup over an engine that saves a change at once and has the result only
 * when the test says so. */
async function openPopup(
  host: Partial<PopupAdapter> = {},
  initialState?: Parameters<typeof Popup>[0]["initialState"],
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = createDemoPopupAdapter();
  let engine = structuredClone(await demo.send<RuntimeSnapshot>({ type: "getSnapshot" }));
  const farmed = engine.state.sessions.twitch;
  const setSession = (session: Partial<Session>) => {
    engine = structuredClone(engine);
    engine.state.sessions.twitch = { ...engine.state.sessions.twitch, ...session };
  };
  const asked: RuntimeMessage[] = [];
  let open = 0;
  let mostOpen = 0;
  const holds: Array<{ type: string; at: "before" | "after"; until: Promise<void> }> = [];
  const adapter: PopupAdapter = {
    ...demo,
    ...host,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
    async send<T>(message: RuntimeMessage): Promise<T> {
      asked.push(message);
      const poll = message.type === "getSnapshot";
      if (poll) mostOpen = Math.max(mostOpen, ++open);
      try {
        const index = holds.findIndex(({ type }) => type === message.type);
        const [hold] = index < 0 ? [] : holds.splice(index, 1);
        if (hold?.at === "before") await hold.until;
        if (message.type === "saveSettings")
          engine = {
            ...engine,
            settings: applySettingsPatch(engine.settings, message.settingsPatch),
          };
        if (message.type === "setAutomation") {
          engine = {
            ...engine,
            settings: applySettingsPatch(engine.settings, {
              platform: { [message.platform]: { enabled: message.enabled } },
            }),
          };
          setSession(message.enabled ? { status: "starting" } : {});
        }
        const answer = engine;
        if (hold?.at === "after") await hold.until;
        return structuredClone(answer) as T;
      } finally {
        if (poll) open -= 1;
      }
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} initialState={initialState} />);
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  const click = (selector: string) =>
    act(async () => {
      const target = container.querySelector<HTMLElement>(selector);
      if (!target) throw new Error(`Missing ${selector}`);
      target.click();
      await vi.advanceTimersByTimeAsync(0);
    });
  return {
    container,
    strip: () =>
      container
        .querySelector<HTMLElement>("[data-automation-state]")
        ?.getAttribute("data-automation-state"),
    toggle: () => click("[data-run-switch]"),
    click,
    pass: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
    /** The snapshots asked for since the last call. */
    looks: () => asked.splice(0, asked.length).filter(({ type }) => type === "getSnapshot").length,
    sent: (type: RuntimeMessage["type"]) => asked.filter((message) => message.type === type),
    mostOpen: () => mostOpen,
    /** The engine's check has its result. */
    finishCheck: () => setSession({ ...farmed, status: "watching" }),
    setSession,
    /** Holds the next message of this type until the returned call, before the
     * engine takes it or before its answer arrives. */
    hold(type: RuntimeMessage["type"], at: "before" | "after" = "after") {
      let release!: () => void;
      holds.push({ type, at, until: new Promise<void>((resolve) => (release = resolve)) });
      return () =>
        act(async () => {
          release();
          await vi.advanceTimersByTimeAsync(0);
        });
    },
  };
}

/** With the platform off, just after a five-second poll. */
async function openAndSwitchOff(host?: Partial<PopupAdapter>) {
  const popup = await openPopup(host);
  await popup.toggle();
  expect(popup.strip()).toBe("paused");
  await popup.pass(10_000);
  popup.looks();
  return popup;
}

describe("the looks after an action", () => {
  it("show the result as soon as the engine has it, not at the next poll", async () => {
    const popup = await openAndSwitchOff();
    await popup.toggle();
    expect(popup.strip()).toBe("starting");
    await popup.pass(1900);
    expect(popup.strip()).toBe("starting");
    popup.finishCheck();
    // The five-second poll is due after 3100 ms.
    await popup.pass(700);
    expect(popup.strip()).toBe("running");
  });

  // The guard on what an action costs. Over a minute the popup asks 12 times
  // without one.
  it("are eight, however long the engine takes", async () => {
    const popup = await openAndSwitchOff();
    await popup.toggle();
    await popup.pass(60_000);
    expect(LOOKS).toBe(8);
    expect(popup.looks()).toBe(12 + LOOKS);
    await popup.pass(60_000);
    expect(popup.looks()).toBe(12);
  });

  it("do not add up over ten clicks in two seconds", async () => {
    const popup = await openAndSwitchOff();
    for (let index = 0; index < 10; index += 1) {
      await popup.click("[data-queue-pin]");
      await popup.pass(200);
    }
    expect(popup.sent("saveSettings")).toHaveLength(10);
    // Each click starts them over before the first is due.
    expect(popup.looks()).toBe(0);
    await popup.pass(58_000);
    expect(popup.looks()).toBe(12 + LOOKS);
  });

  it("follow a change of what is farmed, and not one of the look or of notices", async () => {
    const popup = await openPopup();
    await popup.pass(10_000);
    popup.looks();
    await popup.click("[data-campaign-exclude-quick]");
    expect(popup.sent("saveSettings")).toMatchObject([{ tickAfterSave: true }]);
    await popup.pass(4000);
    expect(popup.looks()).toBe(6);

    await popup.pass(11_000);
    await popup.click('button[data-view="settings"]');
    popup.looks();
    await popup.click('[role="switch"][aria-label="Hide tips"]');
    expect(popup.sent("saveSettings")).toHaveLength(1);
    expect(popup.sent("saveSettings")[0]).not.toMatchObject({ tickAfterSave: true });
    await popup.pass(4000);
    expect(popup.looks()).toBeLessThanOrEqual(1);
  });

  it("wait for the action's answer, and follow none that failed", async () => {
    const popup = await openAndSwitchOff();
    const answer = popup.hold("setAutomation");
    await popup.toggle();
    await popup.pass(4000);
    expect(popup.looks()).toBe(0);
    await answer();
    await popup.pass(300);
    expect(popup.looks()).toBe(1);
  });
});

describe("a quick look that carries the old state", () => {
  it("undoes no click the engine has not saved yet", async () => {
    const popup = await openPopup();
    await popup.pass(10_000);
    const hidden = () => popup.container.querySelectorAll('[data-queue-group="skipped"] *').length;
    const rows = () => popup.container.querySelectorAll("[data-campaign-exclude-quick]").length;
    const all = rows();
    await popup.click("[data-campaign-exclude-quick]");
    // The second one is on its way while the looks of the first go on.
    const saved = popup.hold("saveSettings", "before");
    await popup.click("[data-campaign-exclude-quick]");
    const shown = [rows(), hidden()];
    expect(shown[0]).toBe(all - 2);
    popup.looks();
    for (let index = 0; index < 20; index += 1) {
      await popup.pass(100);
      expect([rows(), hidden()]).toEqual(shown);
    }
    expect(popup.looks()).toBeGreaterThan(2);
    await saved();
    expect([rows(), hidden()]).toEqual(shown);
  });

  it("keeps the switch where it was put until the engine answers", async () => {
    const popup = await openAndSwitchOff();
    await popup.click("[data-campaign-exclude-quick]");
    const saved = popup.hold("setAutomation", "before");
    await popup.toggle();
    popup.looks();
    for (let index = 0; index < 20; index += 1) {
      await popup.pass(100);
      expect(popup.strip()).toBe("starting");
    }
    expect(popup.looks()).toBeGreaterThan(2);
    await saved();
    expect(popup.strip()).toBe("starting");
  });

  it("is dropped when the action was answered since it was sent", async () => {
    const popup = await openAndSwitchOff();
    await popup.click("[data-campaign-exclude-quick]");
    popup.setSession({ status: "error" });
    const late = popup.hold("getSnapshot");
    await popup.pass(300);
    expect(popup.looks()).toBe(1);
    await popup.toggle();
    expect(popup.strip()).toBe("starting");
    await late();
    expect(popup.strip()).toBe("starting");
  });

  it("is dropped when a later one was shown", async () => {
    const popup = await openAndSwitchOff();
    await popup.pass(4600);
    await popup.toggle();
    const late = popup.hold("getSnapshot");
    await popup.pass(300);
    expect(popup.looks()).toBe(1);
    // The five-second poll asks although the look is awaited, as nothing says that
    // an answer still comes.
    popup.finishCheck();
    await popup.pass(100);
    expect(popup.strip()).toBe("running");
    await late();
    expect(popup.strip()).toBe("running");
  });
});

describe("the looks after an action stay away", () => {
  it("from a request that is still awaited", async () => {
    for (const host of [{}, { readsAlwaysEnd: true as const }]) {
      const popup = await openAndSwitchOff(host);
      popup.hold("getSnapshot");
      await popup.toggle();
      await popup.pass(4900);
      expect(popup.looks()).toBe(1);
      expect(popup.mostOpen()).toBe(1);
      close();
    }
  });

  it("while nobody sees the popup", async () => {
    const popup = await openAndSwitchOff();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await popup.toggle();
    await popup.pass(4900);
    expect(popup.looks()).toBe(0);
    visibility.mockReturnValue("visible");
    await popup.pass(LAST_LOOK - 4900);
    // The poll at five seconds and the looks at five and seven.
    expect(popup.looks()).toBe(3);
  });

  it("once it is closed, also when the answer comes later", async () => {
    const popup = await openAndSwitchOff();
    await popup.toggle();
    close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(popup.looks()).toBe(0);

    const other = await openAndSwitchOff();
    const answer = other.hold("setAutomation");
    await other.toggle();
    close();
    await answer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(other.looks()).toBe(0);
  });

  // The popup shown on the site.
  it("from a preview", async () => {
    const popup = await openPopup({}, { preview: true });
    popup.looks();
    await popup.toggle();
    await popup.click("[data-campaign-exclude-quick]");
    await popup.pass(60_000);
    expect(popup.looks()).toBe(0);
  });
});

describe("a refresh", () => {
  const REFRESH = '[aria-label="Refresh schedule"]';

  it("shows what one platform has while the other one is awaited", async () => {
    const popup = await openPopup();
    await popup.pass(10_000);
    popup.setSession({ status: "starting" });
    await popup.pass(5000);
    expect(popup.strip()).toBe("starting");
    const answer = popup.hold("tickNow");
    await popup.click(REFRESH);
    await popup.pass(2000);
    popup.finishCheck();
    await popup.pass(600);
    expect(popup.strip()).toBe("running");
    expect(popup.container.querySelector<HTMLButtonElement>(REFRESH)!.disabled).toBe(true);
    await answer();
    expect(popup.container.querySelector<HTMLButtonElement>(REFRESH)!.disabled).toBe(false);
  });

  it("looks no more once it is answered, nor for longer than after a change", async () => {
    const popup = await openAndSwitchOff();
    const answer = popup.hold("tickNow");
    await popup.click(REFRESH);
    await popup.pass(1000);
    expect(popup.looks()).toBe(2);
    await answer();
    await popup.pass(3900);
    expect(popup.looks()).toBe(0);

    popup.hold("tickNow");
    await popup.click(REFRESH);
    await popup.pass(60_000);
    expect(popup.looks()).toBe(12 + LOOKS);
  });

  // A change ends the check a refresh waits for, whose answer then comes before the
  // result of the change.
  it("leaves the looks after a change made meanwhile when it is answered", async () => {
    const popup = await openAndSwitchOff();
    const answer = popup.hold("tickNow", "before");
    await popup.click(REFRESH);
    await popup.pass(500);
    await popup.toggle();
    await answer();
    popup.looks();
    await popup.pass(1000);
    popup.finishCheck();
    await popup.pass(800);
    expect(popup.strip()).toBe("running");
    expect(popup.looks()).toBe(4);
  });
});
