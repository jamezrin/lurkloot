import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import { GUIDE_URL } from "../../ui/src/constants";
import { WorkspaceRail } from "../../ui/src/shell";
import type { AutomationPresentation } from "../../ui/src/automationStatus";
import { resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";
import { withTwitchExtensionsOn } from "./helpers/demoExtensions";

// These tests drive Fortnite as a second provider, so it is un-retired here.
// twitchExtensionRetirement.test.ts covers the retirement itself.
vi.mock("@lurkloot/shared/watchSources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lurkloot/shared/watchSources")>()),
  isTwitchExtensionProviderRetired: () => false,
}));

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

let root: Root | undefined;

afterEach(() => {
  resetCatalogTracking();
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

async function mountPopup(adapter: PopupAdapter = createDemoPopupAdapter()): Promise<HTMLElement> {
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

  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await waitForCatalog();
  return container;
}

function rail(container: Element, view: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[data-view="${view}"]`);
}

function go(container: Element, view: string): void {
  const button = rail(container, view);
  if (!button) throw new Error(`Missing rail destination: ${view}`);
  act(() => button.click());
}

function currentView(container: Element): string | null {
  return container.querySelector("main")?.getAttribute("data-view") ?? null;
}

function panelText(container: Element): string {
  return container.querySelector("#popup-platform-panel")?.textContent ?? "";
}

describe("popup workspace shell", () => {
  it("opens on the queue and lists every destination", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));

    expect(currentView(container)).toBe("queue");
    for (const view of [
      "queue",
      "completed",
      "games",
      "watchlist",
      "nopixel",
      "fortnite",
      "activity",
      "settings",
    ]) {
      expect(rail(container, view), view).not.toBeNull();
    }
  });

  it("lists no Twitch extensions, heading included, while none is switched on", async () => {
    const container = await mountPopup();

    expect(container.querySelector('[data-rail-group="navExtensions"]')).toBeNull();
    for (const view of ["nopixel", "fortnite", "alienware"]) {
      expect(rail(container, view), view).toBeNull();
    }
    expect(rail(container, "watchlist")).not.toBeNull();
  });

  it("swaps the panel for the destination that was picked", async () => {
    const container = await mountPopup();

    go(container, "watchlist");
    expect(currentView(container)).toBe("watchlist");
    // The rail and the view title already say "Watchlist", so the panel
    // itself carries the channels rather than repeating the name a third time.
    expect(container.querySelector("#idle-watchlist")).not.toBeNull();
    expect(panelText(container)).toContain("RivalsPilot");

    go(container, "settings");
    expect(currentView(container)).toBe("settings");
    expect(panelText(container)).toContain("Language");

    go(container, "queue");
    expect(currentView(container)).toBe("queue");
    expect(panelText(container)).toContain("Drops");
  });

  it("refreshes the rank reason when a daily window opens without reordering the queue", async () => {
    const adapter = createDemoPopupAdapter();
    const snapshot = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    snapshot.settings.platform.twitch.campaignPins = [];
    const first = snapshot.state.campaigns.twitch.find(({ id }) => id === "tw-marathon")!;
    const opens = Date.now() + 60_000;
    const later = { ...first, id: "later", endsAt: new Date(opens + 48 * 3_600_000).toISOString() };
    first.rewards = [
      ...first.rewards,
      {
        id: "daily",
        name: "Daily",
        requiredMinutes: 10,
        watchedMinutes: 0,
        status: "locked",
        repeat: { grantCount: 1, times: 3 },
        availableFrom: new Date(opens).toISOString(),
      },
    ];
    snapshot.state.campaigns.twitch = [first, later];
    const container = await mountPopup({
      ...adapter,
      async send<T>(message: RuntimeMessage): Promise<T> {
        return message.type === "getSnapshot" ? (snapshot as T) : adapter.send<T>(message);
      },
    });
    const card = () => container.querySelector('[data-campaign-id="tw-marathon"]')?.textContent;
    expect(card()).toContain("Ends sooner than those below");
    go(container, "games");
    const clock = vi.spyOn(Date, "now").mockReturnValue(opens);
    try {
      go(container, "queue");
    } finally {
      clock.mockRestore();
    }
    expect(card()).toContain("Today's reward can still be earned");
  });

  it("keeps the status strip above every destination", async () => {
    const container = await mountPopup();
    const statusText = () => container.querySelector("[data-automation-state]")?.textContent ?? "";

    const onQueue = statusText();
    expect(onQueue).not.toBe("");
    for (const view of ["settings", "activity", "games"]) {
      go(container, view);
      expect(statusText(), view).toBe(onQueue);
    }
  });

  // The status strip shows in every view, but only the queue can reveal the
  // farmed campaign's card: the link used to leave the user where they were.
  it("opens the queue on the farmed campaign from any destination", async () => {
    const container = await mountPopup();
    go(container, "games");
    const link = container.querySelector<HTMLButtonElement>(
      '[data-automation-state="running"] button',
    );
    expect(link).not.toBeNull();

    act(() => link!.click());

    expect(currentView(container)).toBe("queue");
    expect(
      container.querySelector(
        '[data-campaign-id="tw-marathon"] article button[aria-expanded="true"]',
      ),
    ).not.toBeNull();
  });

  it("names the watched channel's viewer count for screen readers", async () => {
    const container = await mountPopup();
    const count = container.querySelector(
      '[data-automation-state="running"] [role="img"][aria-label$="viewers"]',
    );
    expect(count?.getAttribute("aria-label")).toBe("18K viewers");
  });

  it("opens the Games view of the platform whose settings link was used", async () => {
    const container = await mountPopup();
    go(container, "settings");
    const links = [...container.querySelectorAll<HTMLButtonElement>("[data-settings-link]")].filter(
      (link) => link.textContent?.includes("Open Games"),
    );
    // One per platform, Twitch first then Kick.
    expect(links).toHaveLength(2);

    act(() => links[1]!.click());

    expect(currentView(container)).toBe("games");
    expect(
      container.querySelector('[role="tab"][aria-label="Kick"]')?.getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("shows the Twitch extension destinations without a beta badge", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));
    expect(container.querySelector("[data-rail-beta]")).toBeNull();
    expect(rail(container, "nopixel")?.getAttribute("aria-label")).toBe("NoPixel V");
  });

  it("starts the Games search afresh on the other platform", async () => {
    const container = await mountPopup();
    go(container, "games");
    const input = container.querySelector<HTMLInputElement>("[data-games-search]")!;
    const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
    input.value = "marathon";
    act(() =>
      (input as unknown as Record<string, { onChange(event: { target: HTMLInputElement }): void }>)[
        propsKey
      ]!.onChange({ target: input }),
    );
    // The search took: it narrowed the Twitch list to the one match.
    expect(
      [...container.querySelectorAll("[data-game]")].map((row) => row.getAttribute("data-game")),
    ).toEqual(["marathon legends"]);

    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Kick"]')?.click(),
    );

    expect(container.querySelector<HTMLInputElement>("[data-games-search]")?.value).toBe("");
  });

  it("hides the Twitch-only extension destinations on Kick", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));

    expect(rail(container, "nopixel")).not.toBeNull();
    expect(rail(container, "fortnite")).not.toBeNull();
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Kick"]')?.click(),
    );

    expect(rail(container, "nopixel")).toBeNull();
    expect(rail(container, "fortnite")).toBeNull();
  });

  it("leaves a Twitch-only destination when the platform changes under it", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));

    go(container, "fortnite");
    expect(currentView(container)).toBe("fortnite");

    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Kick"]')?.click(),
    );

    expect(currentView(container)).toBe("queue");
  });

  it("does not strand the rail when a Twitch-only destination is left and returned to", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));

    go(container, "nopixel");
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Kick"]')?.click(),
    );
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Twitch"]')?.click(),
    );

    // Back on Twitch the entry exists again, but the view stayed where the
    // fallback put it, so exactly one rail entry is current.
    expect(currentView(container)).toBe("queue");
    expect(rail(container, "nopixel")).not.toBeNull();
    expect([...container.querySelectorAll('[aria-current="page"]')]).toHaveLength(1);
    expect(rail(container, "queue")?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps the destination when the platform changes under a shared view", async () => {
    const container = await mountPopup();

    go(container, "watchlist");
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Kick"]')?.click(),
    );

    expect(currentView(container)).toBe("watchlist");
  });

  it("keeps the inventory link with the other bottom entries, not as a stray icon", async () => {
    const container = await mountPopup();

    const rail = container.querySelector("nav")!;
    const order = [
      ...rail.querySelectorAll<HTMLButtonElement>("button[data-view], button[data-rail-link]"),
    ].map((button) => button.dataset.view ?? `link:${button.dataset.railLink}`);

    expect(order.slice(-5)).toEqual([
      "link:inventory",
      "link:guide",
      "link:kofi",
      "activity",
      "settings",
    ]);
    // And it is a way out, never a destination that could read as current.
    expect(rail.querySelector("[data-rail-link]")?.hasAttribute("aria-current")).toBe(false);
    expect(
      container.querySelector('#popup-platform-panel button[aria-label="Open inventory"]'),
    ).toBeNull();
  });

  it("marks the live watch source on the rail, not in the status strip", async () => {
    const container = await mountPopup();

    expect(rail(container, "queue")?.querySelector("[data-rail-live]")).not.toBeNull();
    // The strip's right side belongs to account progress (Kick level and streak).
    expect(container.querySelector("[data-watch-source-chip]")).toBeNull();
  });

  it("jumps to Watch order by scrolling the panel alone, never the popup frame", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));
    const view = container.ownerDocument.defaultView as unknown as typeof globalThis;
    const scrollIntoView = vi.fn();
    const scrollTo = vi.fn();
    Object.defineProperty(view.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    Object.defineProperty(view.HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    Object.defineProperty(view.HTMLElement.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 0 }),
    });

    go(container, "fortnite");
    // Settings scrolls once it has read which sections are folded.
    await act(async () =>
      container
        .querySelector("[data-watch-source-place='fortnite']")!
        .querySelector<HTMLButtonElement>("button")!
        .click(),
    );

    expect(currentView(container)).toBe("settings");
    // scrollIntoView also scrolls every ancestor a script can scroll, which is
    // what shifted the whole popup up out of its window.
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenCalledOnce();
    expect(scrollTo.mock.contexts[0]).toBe(container.querySelector("[data-scroll-panel]"));
    // And the frame clips rather than hides, so no script can scroll it either.
    expect(container.querySelector("main")?.className).toContain("overflow-clip");
  });

  it("says where an extension sits in the watch order, and links to change it", async () => {
    const container = await mountPopup(withTwitchExtensionsOn(createDemoPopupAdapter()));
    go(container, "fortnite");

    const place = container.querySelector("[data-watch-source-place='fortnite']");
    expect(place?.textContent).toContain("3 of 5");
    expect(place?.textContent).toContain("Drops, NoPixelV");

    act(() => place!.querySelector<HTMLButtonElement>("button")!.click());
    expect(currentView(container)).toBe("settings");
  });

  it("marks the current destination for assistive technology", async () => {
    const container = await mountPopup();

    go(container, "games");

    expect(rail(container, "games")?.getAttribute("aria-current")).toBe("page");
    expect(rail(container, "queue")?.getAttribute("aria-current")).toBeNull();
  });
});

describe("workspace rail sources", () => {
  function mountRail(props: Partial<React.ComponentProps<typeof WorkspaceRail>>): HTMLElement {
    const { document, window } = parseHTML("<div id=app></div>");
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const idle = { state: "idle" } as unknown as AutomationPresentation;
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceRail
          view="queue"
          platform="twitch"
          counts={{}}
          sourceOrder={["drops", "nopixel", "fortnite", "watchlist"]}
          presentation={{ twitch: idle, kick: idle }}
          version="0.0.0"
          onViewChange={() => undefined}
          onPlatformChange={() => undefined}
          onOpenInventory={() => undefined}
          onOpenGuide={() => undefined}
          onOpenKofi={() => undefined}
          {...props}
        />,
      );
    });
    return container;
  }

  const sources = (container: Element): string[] =>
    [...container.querySelectorAll<HTMLButtonElement>("button[data-view]")]
      .map((button) => button.dataset.view!)
      .filter((view) => ["nopixel", "fortnite", "watchlist"].includes(view));

  const group = (container: Element, key: string): string[] =>
    [
      ...container.querySelectorAll<HTMLButtonElement>(
        `[data-rail-group="${key}"] button[data-view]`,
      ),
    ].map((button) => button.dataset.view!);

  it("groups the Twitch extensions apart from the other sources, each in watch order", () => {
    const container = mountRail({
      sourceOrder: ["watchlist", "drops", "fortnite", "nopixel"],
    });
    expect(group(container, "navExtensions")).toEqual(["fortnite", "nopixel"]);
    expect(group(container, "navGroupOthers")).toEqual(["watchlist"]);
    // Extensions first, then the rest, whatever the watch order.
    expect(sources(container)).toEqual(["fortnite", "nopixel", "watchlist"]);
  });

  const extensions = (on: Array<"nopixel" | "fortnite" | "alienware">) => ({
    nopixel: { enabled: on.includes("nopixel"), autoOpenPacks: false },
    fortnite: { enabled: on.includes("fortnite"), allowTakeovers: false },
    alienware: { enabled: on.includes("alienware") },
  });

  it("lists only the extensions that are switched on", () => {
    const container = mountRail({ twitchExtensions: extensions(["fortnite"]) });
    expect(group(container, "navExtensions")).toEqual(["fortnite"]);
    expect(group(container, "navGroupOthers")).toEqual(["watchlist"]);
  });

  it("leaves out the Extensions heading when none is switched on", () => {
    const container = mountRail({ twitchExtensions: extensions([]) });
    expect(container.querySelector('[data-rail-group="navExtensions"]')).toBeNull();
    expect(container.textContent).not.toContain("navExtensions");
    expect(group(container, "navGroupOthers")).toEqual(["watchlist"]);
  });

  it("keeps a switched-off extension while its page is open", () => {
    const container = mountRail({ view: "nopixel", twitchExtensions: extensions([]) });
    expect(group(container, "navExtensions")).toEqual(["nopixel"]);
    expect(rail(container, "nopixel")?.getAttribute("aria-current")).toBe("page");
  });

  it("marks only the source being watched", () => {
    const container = mountRail({ liveSource: "nopixel" });
    const live = [...container.querySelectorAll("[data-rail-live]")].map(
      (dot) => dot.closest("button")?.dataset.view,
    );
    expect(live).toEqual(["nopixel"]);
  });

  it("keeps Twitch-only sources off the Kick rail whatever the order says", () => {
    const container = mountRail({ platform: "kick", sourceOrder: ["drops", "watchlist"] });
    expect(sources(container)).toEqual(["watchlist"]);
    // With no extensions on Kick, the group and its heading are left out.
    expect(container.querySelector('[data-rail-group="navExtensions"]')).toBeNull();
  });
});

describe("links to the user guide", () => {
  function linkSpy(): { adapter: PopupAdapter; opened: string[] } {
    const opened: string[] = [];
    const adapter = createDemoPopupAdapter();
    return { adapter: { ...adapter, openLink: (url: string) => opened.push(url) }, opened };
  }

  it("opens Ko-fi only on request and keeps the current view", async () => {
    const { adapter, opened } = linkSpy();
    const container = await mountPopup(adapter);
    const view = currentView(container);
    const link = container.querySelector<HTMLButtonElement>('button[data-rail-link="kofi"]');
    expect(link?.getAttribute("aria-label")).toBe("Support via Ko-fi");
    expect(link?.textContent).toBe("Support via Ko-fi");
    expect(opened).toEqual([]);
    act(() => link?.click());
    expect(opened).toEqual(["https://ko-fi.com/jamezrin"]);
    expect(currentView(container)).toBe(view);
  });

  it("opens the guide from the rail", async () => {
    const { adapter, opened } = linkSpy();
    const container = await mountPopup(adapter);

    const link = container.querySelector<HTMLButtonElement>('button[data-rail-link="guide"]');
    expect(link?.getAttribute("aria-label")).toBe("User guide");
    act(() => link?.click());

    expect(opened).toEqual([GUIDE_URL]);
  });
});

describe("Ko-fi invitation", () => {
  async function mountInvitation(days: number, dismissed = false, githubPending = false) {
    const adapter = createDemoPopupAdapter();
    const snapshot = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    snapshot.state.installedAt = new Date(Date.now() - days * 86_400_000).toISOString();
    snapshot.settings = {
      ...snapshot.settings,
      rateNudgeStatus: "dismissed",
      githubStarNudgeStatus: githubPending ? "pending" : "dismissed",
      kofiNudgeDismissed: dismissed,
    };
    const saved: unknown[] = [];
    const container = await mountPopup({
      ...adapter,
      async send<T>(message: RuntimeMessage): Promise<T> {
        if (message.type === "getSnapshot") return snapshot as T;
        if (message.type === "saveSettings") {
          saved.push(message.settingsPatch);
          return { ...snapshot, settings: { ...snapshot.settings, ...message.settingsPatch } } as T;
        }
        return adapter.send<T>(message);
      },
    });
    return { container, saved };
  }

  const selector = 'a[href="https://ko-fi.com/jamezrin"]';
  it.each([
    [13, false],
    [30, true],
  ] as const)("stays hidden at day %i with dismissed=%s", async (days, dismissed) => {
    const { container } = await mountInvitation(days, dismissed);
    expect(container.querySelector(selector)).toBeNull();
  });

  it.each(["dismiss", "support"])("retires the invitation on %s at two weeks", async (action) => {
    const { container, saved } = await mountInvitation(14);
    const link = container.querySelector<HTMLAnchorElement>(selector);
    expect(link?.textContent).toBe("Support via Ko-fi");
    expect(link?.target).toBe("_blank");
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    await act(async () => (action === "support" ? link : button)?.click());
    expect(saved).toEqual([{ kofiNudgeDismissed: true }]);
  });

  it("does not replace a freshly dismissed GitHub card", async () => {
    const { container, saved } = await mountInvitation(30, false, true);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Not now"]')?.click(),
    );
    expect(saved).toEqual([{ githubStarNudgeStatus: "dismissed" }]);
    expect(container.querySelector(selector)).toBeNull();
  });
});
