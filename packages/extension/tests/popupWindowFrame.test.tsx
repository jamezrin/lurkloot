// @vitest-environment happy-dom
import { readSidebar } from "@lurkloot/shared/preferences";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoPopupAdapter,
  Popup,
  POPUP_FRAME_CLASS,
  type PopupAdapter,
  type PopupHostCapabilities,
  type PopupWindowFrame,
  COMBINED_DROPS_MEDIA_QUERY,
} from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";

// The full-window frame the CLI app uses (#979), and the guarantee that the
// extension popup, which never passes one, keeps its own frame unchanged.

const CLI_CAPABILITIES: PopupHostCapabilities = {
  tabs: false,
  twitchExtensions: false,
  credentialExport: false,
  extensionPreferences: false,
  language: true,
  activityHistory: false,
  notificationChannels: false,
  accountSettings: false,
};

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function signedOut(snapshot: RuntimeSnapshot): RuntimeSnapshot {
  return {
    ...snapshot,
    state: {
      ...snapshot.state,
      authHealth: {
        ...snapshot.state.authHealth,
        twitch: { status: "missing_credentials" },
      },
    },
  };
}

function excludeFirstTwitch(snapshot: RuntimeSnapshot): RuntimeSnapshot {
  const first = snapshot.state.campaigns.twitch[0];
  if (!first) throw new Error("demo has no twitch campaign");
  return {
    ...snapshot,
    settings: {
      ...snapshot.settings,
      platform: {
        ...snapshot.settings.platform,
        twitch: { ...snapshot.settings.platform.twitch, excludedCampaignIds: [first.id] },
      },
    },
  };
}

async function mount(options: {
  preferences?: Pick<PopupAdapter, "getStorage" | "setStorage">;
  hostCapabilities?: PopupHostCapabilities;
  windowFrame?: PopupWindowFrame;
  signedOutTwitch?: boolean;
  excludeFirstTwitchCampaign?: boolean;
  openInTab?: () => void;
}): Promise<{
  container: HTMLElement;
  sent: RuntimeMessage[];
  openLink: ReturnType<typeof vi.fn>;
}> {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = createDemoPopupAdapter();
  const sent: RuntimeMessage[] = [];
  const openLink = vi.fn();
  const adapter: PopupAdapter = {
    ...demo,
    ...options.preferences,
    getMessage: (key) => `[${key}]`,
    openLink,
    send: async <T,>(message: RuntimeMessage) => {
      sent.push(message);
      let result = await demo.send<RuntimeSnapshot>(message);
      const isSnapshot = result && typeof result === "object" && "state" in result;
      if (isSnapshot && options.signedOutTwitch) result = signedOut(result);
      if (isSnapshot && options.excludeFirstTwitchCampaign) result = excludeFirstTwitch(result);
      return result as T;
    },
    ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
    ...(options.openInTab ? { openInTab: options.openInTab } : {}),
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} windowFrame={options.windowFrame} />);
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, sent, openLink };
}

// A second Popup in the same document, beside the one mount() drew.
async function mountAnother(options: { windowFrame?: PopupWindowFrame }): Promise<Root> {
  const container = document.createElement("div");
  document.body.append(container);
  const adapter: PopupAdapter = { ...createDemoPopupAdapter(), getMessage: (key) => `[${key}]` };
  const another = createRoot(container);
  await act(async () => {
    another.render(<Popup adapter={adapter} windowFrame={options.windowFrame} />);
    await Promise.resolve();
  });
  return another;
}

const ACCOUNTS: PopupWindowFrame = {
  hostViews: [
    {
      id: "accounts",
      labelKey: "navAccounts",
      icon: () => null,
      render: () => <p data-accounts-body>accounts body</p>,
    },
  ],
  signInView: "accounts",
};

function click(element: Element | null): Promise<void> {
  if (!element) throw new Error("element missing");
  return act(async () => {
    (element as HTMLElement).click();
    await Promise.resolve();
  });
}

describe("popup frame", () => {
  it("keeps the extension popup's own frame when no window frame is passed", async () => {
    const { container } = await mount({});
    const main = container.querySelector("main")!;
    expect(main.getAttribute("class")).toBe(POPUP_FRAME_CLASS);
    expect(main.getAttribute("data-frame")).toBe("popup");
    expect(container.querySelector('[data-rail-group="host"]')).toBeNull();
  });

  it("keeps Settings out of the popup rail's scrolling entries, in reach at any size", async () => {
    const { container } = await mount({});
    const entries = container.querySelector("[data-rail-entries]")!;
    expect(entries.className).toContain("overflow-y-auto");
    expect(entries.querySelector('button[data-view="queue"]')).not.toBeNull();
    expect(entries.querySelector('button[data-view="settings"]')).toBeNull();
    expect(
      container.querySelector('[data-tour="rail"] button[data-view="settings"]'),
    ).not.toBeNull();
  });

  it("lets a host's view open the drops and the settings", async () => {
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: {
        hostViews: [
          {
            id: "accounts",
            labelKey: "navAccounts",
            icon: () => null,
            render: ({ openView }) => (
              <>
                <button type="button" data-open="queue" onClick={() => openView("queue")} />
                <button type="button" data-open="settings" onClick={() => openView("settings")} />
              </>
            ),
          },
        ],
      },
    });
    for (const view of ["queue", "settings"]) {
      await click(container.querySelector('button[data-host-view="accounts"]'));
      await click(container.querySelector(`[data-open="${view}"]`));
      expect(container.querySelector("[data-host-view-panel]")).toBeNull();
      expect(
        container.querySelector(`button[data-view="${view}"]`)?.getAttribute("aria-current"),
      ).toBe("page");
    }
  });

  it("fills the window and lists the host's views in the rail", async () => {
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
    });
    const main = container.querySelector("main")!;
    expect(main.getAttribute("data-frame")).toBe("window");
    expect(main.getAttribute("class")).toContain("h-dvh");
    expect(main.getAttribute("class")).not.toContain("w-[720px]");

    const accounts = container.querySelector('button[data-host-view="accounts"]');
    await click(accounts);
    expect(container.querySelector("[data-accounts-body]")).not.toBeNull();
    expect(accounts?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('button[data-view="queue"]')?.getAttribute("aria-current")).toBe(
      null,
    );

    await click(container.querySelector('button[data-view="settings"]'));
    expect(container.querySelector("[data-accounts-body]")).toBeNull();
    expect(accounts?.getAttribute("aria-current")).toBe(null);
  });

  it("opens the host's sign-in view from the status line's Sign in action", async () => {
    const { container, openLink } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
      signedOutTwitch: true,
    });
    await click(container.querySelector('[data-auth-action="twitch"]'));
    expect(openLink).not.toHaveBeenCalled();
    expect(container.querySelector("[data-accounts-body]")).not.toBeNull();
  });

  it("still opens the platform's sign-in page in the extension", async () => {
    const { container, openLink } = await mount({ signedOutTwitch: true });
    await click(container.querySelector('[data-auth-action="twitch"]'));
    expect(openLink).toHaveBeenCalledWith("https://www.twitch.tv/login");
  });

  // The extension's app tab (#1237): a window frame with no sign-in view.
  it("opens the platform's sign-in page from a window frame without a sign-in view", async () => {
    const { container, openLink } = await mount({
      windowFrame: { combineDropViews: true },
      signedOutTwitch: true,
    });
    await click(container.querySelector('[data-auth-action="twitch"]'));
    expect(openLink).toHaveBeenCalledWith("https://www.twitch.tv/login");
  });
});

describe("before the first snapshot", () => {
  async function mountLoading(
    windowFrame?: PopupWindowFrame,
    overrides?: Partial<PopupAdapter>,
  ): Promise<HTMLElement> {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const adapter: PopupAdapter = {
      ...createDemoPopupAdapter(),
      getMessage: (key) => `[${key}]`,
      send: () => new Promise<never>(() => undefined),
      ...overrides,
    };
    const container = document.getElementById("app")!;
    await act(async () => {
      root = createRoot(container);
      root.render(<Popup adapter={adapter} windowFrame={windowFrame} />);
      await Promise.resolve();
    });
    return container.querySelector("main")!;
  }

  const unanswered = { getPendingOnboarding: () => new Promise<never>(() => undefined) };

  it.each([
    ["the frame", undefined],
    ["the tour host", unanswered],
  ])("fills a window with the mark and a message from %s", async (_, overrides) => {
    const main = await mountLoading({}, overrides);
    expect(main.hasAttribute("data-window-loading")).toBe(true);
    // window.css sizes main[data-frame="window"], the frame and this alike.
    expect(main.dataset.frame).toBe("window");
    expect(main.className).toContain("h-dvh");
    expect(main.className).not.toMatch(/720px|600px/);
    expect(main.querySelector("svg .lurk-mark-turning")).not.toBeNull();
    expect(main.textContent).toBe("[windowLoading]");
  });

  it.each([
    ["the frame", undefined],
    ["the tour host", unanswered],
  ])("keeps the toolbar popup at its own size from %s", async (_, overrides) => {
    const main = await mountLoading(undefined, overrides);
    expect(main.hasAttribute("data-window-loading")).toBe(false);
    expect(main.className).toContain("h-[var(--popup-height,600px)] w-[var(--popup-width,720px)]");
  });
});

describe("window frame type scale", () => {
  it("marks the root element while a window frame is drawn, and clears it after", async () => {
    // styles.css retunes the --fs-* type steps on :root[data-frame="window"],
    // so menus portalled to the body follow the frame.
    await mount({ windowFrame: {} });
    expect(document.documentElement.dataset.frame).toBe("window");
    act(() => root?.unmount());
    root = undefined;
    expect(document.documentElement.dataset.frame).toBeUndefined();
  });

  it("leaves the root element alone in the extension popup", async () => {
    await mount({});
    expect(document.documentElement.dataset.frame).toBeUndefined();
  });

  it("keeps the mark until the last window frame in the document goes", async () => {
    await mount({ windowFrame: {} });
    const second = await mountAnother({ windowFrame: {} });
    act(() => second.unmount());
    expect(document.documentElement.dataset.frame).toBe("window");
    act(() => root?.unmount());
    root = undefined;
    expect(document.documentElement.dataset.frame).toBeUndefined();
  });

  it("gives the popup size only to the compact popup, not to a window frame", async () => {
    const stored = createDemoPopupAdapter();
    await stored.setStorage({ "popup:appearance": { popupScale: 1.25 } });
    const preferences = { getStorage: stored.getStorage, setStorage: stored.setStorage };
    const size = () => document.documentElement.style.getPropertyValue("--popup-scale");
    await mount({ preferences, windowFrame: {} });
    expect(size()).toBe("");
    act(() => root?.unmount());
    await mount({ preferences });
    expect(size()).toBe("1.25");
  });

  it("marks a compact popup beside a window frame with the popup's own scale", async () => {
    await mount({ windowFrame: {} });
    const compact = await mountAnother({});
    const frames = [...document.querySelectorAll("main")].map((main) => main.dataset.frame);
    expect(frames).toEqual(["window", "popup"]);
    act(() => compact.unmount());
  });
});

describe("open in tab", () => {
  const OPEN_IN_TAB = '[aria-label="[openInTab]"]';

  it("offers the host's app tab beside the popup's name in the rail", async () => {
    const openInTab = vi.fn();
    const { container } = await mount({ openInTab });
    const button = container.querySelector(OPEN_IN_TAB);
    expect(button?.closest("nav")?.getAttribute("data-tour")).toBe("rail");
    await click(button);
    expect(openInTab).toHaveBeenCalledOnce();
  });

  it("is left out for a host without an app tab", async () => {
    const { container } = await mount({});
    expect(container.querySelector(OPEN_IN_TAB)).toBeNull();
  });

  it("is left out of a window frame, which is already the tab", async () => {
    const { container } = await mount({
      windowFrame: { combineDropViews: true },
      openInTab: vi.fn(),
    });
    expect(container.querySelector(OPEN_IN_TAB)).toBeNull();
  });
});

describe("activity without a history", () => {
  it("summarises the snapshot instead of asking a host without a history for one", async () => {
    const { container, sent } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
    });
    await click(container.querySelector('button[data-view="activity"]'));

    expect(container.querySelector("[data-activity-summary]")).not.toBeNull();
    expect(container.textContent).toContain("[activityNoHistoryTitle]");
    expect(container.querySelector('[data-activity-platform="kick"]')).not.toBeNull();
    expect(sent.map((message) => message.type)).not.toContain("getActivity");
    expect(sent.map((message) => message.type)).not.toContain("getActivitySessions");
  });

  it("still pages the extension's own history", async () => {
    const { container, sent } = await mount({});
    await click(container.querySelector('button[data-view="activity"]'));

    expect(container.querySelector("[data-activity-summary]")).toBeNull();
    expect(sent.map((message) => message.type)).toContain("getActivity");
  });
});

describe("combined drops page", () => {
  const COMBINED: PopupWindowFrame = { ...ACCOUNTS, combineDropViews: true };

  // A viewport the test can resize: only the combined-page query is asked.
  function stubViewport(initiallyWide: boolean) {
    let wide = initiallyWide;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return query === COMBINED_DROPS_MEDIA_QUERY && wide;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }));
    return (next: boolean) =>
      act(async () => {
        wide = next;
        for (const listener of listeners) listener();
        await Promise.resolve();
      });
  }

  function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
    return (
      [...container.querySelectorAll("button")].find((button) => button.textContent === text)
      ?? null
    );
  }

  const railHas = (container: HTMLElement, view: string) =>
    container.querySelector(`button[data-view="${view}"]`) !== null;

  it("shows the Watchlist's channels and streaks together only while the window is wide", async () => {
    const resize = stubViewport(true);
    const { container } = await mount({ windowFrame: { combineDropViews: true } });
    await click(container.querySelector('button[data-view="watchlist"]'));
    const panel = container.querySelector("#popup-platform-panel")!;
    expect(container.querySelector("[data-watchlist-page]")).not.toBeNull();
    expect(container.querySelector("[data-watchlist-tab]")).toBeNull();
    // The cards scroll, not the page.
    expect(panel.hasAttribute("data-scroll-panel")).toBe(false);

    await resize(false);
    expect(container.querySelector("[data-watchlist-page]")).toBeNull();
    expect(container.querySelectorAll("[data-watchlist-tab]")).toHaveLength(2);
    expect(panel.hasAttribute("data-scroll-panel")).toBe(true);
  });

  it("keeps the Watchlist's tabs in the popup whatever the viewport", async () => {
    stubViewport(true);
    const { container } = await mount({});
    await click(container.querySelector('button[data-view="watchlist"]'));
    expect(container.querySelector("[data-watchlist-page]")).toBeNull();
    expect(container.querySelectorAll("[data-watchlist-tab]")).toHaveLength(2);
  });

  it("keeps Completed and Games as rail entries of their own without the flag", async () => {
    stubViewport(true);
    const { container } = await mount({});
    expect(railHas(container, "completed")).toBe(true);
    expect(railHas(container, "games")).toBe(true);
    expect(container.querySelector("[data-drops-page]")).toBeNull();
  });

  it("keeps the popup's three views in a narrow window", async () => {
    stubViewport(false);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
    });
    expect(railHas(container, "completed")).toBe(true);
    expect(railHas(container, "games")).toBe(true);
    expect(container.querySelector("[data-drops-page]")).toBeNull();
  });

  it("shows Games and Completed beside the queue, not in the rail, in a wide window", async () => {
    stubViewport(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
    });
    expect(
      container.querySelector('nav button[data-view="queue"] + button[data-view="watchlist"]'),
    ).not.toBeNull();
    expect(railHas(container, "queue")).toBe(true);
    expect(railHas(container, "completed")).toBe(false);
    expect(railHas(container, "games")).toBe(false);

    const page = container.querySelector("[data-drops-page]")!;
    expect(
      page.querySelector('[data-drops-section="games"] [data-tour="games-mode"]'),
    ).not.toBeNull();
    expect(
      page.querySelector('[data-drops-section="completed"] [data-tour="completed-list"]'),
    ).not.toBeNull();
    // Each card's controls sit in its own header, not the page's title row.
    expect(
      page.querySelector(
        '[data-drops-section="games"] > header [data-view-toolbar] [data-tour="games-mode"]',
      ),
    ).not.toBeNull();
    expect(
      page.querySelector(
        '[data-drops-section="completed"] > header [data-view-toolbar] [data-completed-tab]',
      ),
    ).not.toBeNull();
    const titleRow = container.querySelector("[data-view-toolbar]")!;
    expect(titleRow.closest("[data-drops-page]")).toBeNull();
    expect(titleRow.querySelector('[data-tour="games-mode"]')).toBeNull();
    // The page is titled for all three, and its one rail entry with it.
    expect(container.querySelector("h1")?.textContent).toBe("[navGroupDrops]");
    expect(container.querySelector('button[data-view="queue"]')?.getAttribute("aria-label")).toBe(
      "[navGroupDrops]",
    );
  });

  it("follows the window as it is resized", async () => {
    const resize = stubViewport(false);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
    });
    await click(container.querySelector('button[data-view="games"]'));
    expect(container.querySelector('[data-tour="games-mode"]')).not.toBeNull();

    // Widened on Games: the combined page, at the Games section.
    await resize(true);
    expect(container.querySelector("[data-drops-page]")).not.toBeNull();
    expect(railHas(container, "games")).toBe(false);

    // Narrowed again: the Queue, with the three views back in the rail.
    await resize(false);
    expect(container.querySelector("[data-drops-page]")).toBeNull();
    expect(railHas(container, "games")).toBe(true);
    expect(container.querySelector('button[data-view="queue"]')?.getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("opens the queue at the Games section when asked for the games view", async () => {
    stubViewport(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
    });
    const edit = buttonByText(container, "[queueEditFavourites]");
    expect(edit).not.toBeNull();
    await click(edit);
    const games = container.querySelector('[data-drops-section="games"]');
    expect(container.querySelector("[data-drops-page]")).not.toBeNull();
    expect(document.activeElement).toBe(games);
    // Asking again, already on the page, focuses it again.
    (document.activeElement as HTMLElement).blur();
    await click(edit);
    expect(document.activeElement).toBe(games);

    await click(container.querySelector('button[data-view="settings"]'));
    expect(container.querySelector("[data-drops-page]")).toBeNull();
  });

  it("scrolls the queue and each sidebar section on its own, not the window", async () => {
    stubViewport(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
    });
    const page = container.querySelector("[data-drops-page]")!;
    const panel = container.querySelector("#popup-platform-panel")!;
    expect(panel.hasAttribute("data-scroll-panel")).toBe(false);
    expect(panel.className).toContain("overflow-hidden");
    for (const section of ["queue", "games", "completed"]) {
      const scroller = page.querySelector(
        `[data-drops-section="${section}"] > [data-scroll-panel]:not([data-queue-tail])`,
      );
      expect(scroller?.className).toContain("overflow-y-auto");
    }
  });

  it("keeps the campaigns outside the queue below its scrolling list", async () => {
    stubViewport(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: COMBINED,
      excludeFirstTwitchCampaign: true,
    });
    const column = container.querySelector('[data-drops-section="queue"]')!;
    const list = column.querySelector(":scope > [data-scroll-panel]:not([data-queue-tail])")!;
    const tail = column.querySelector("[data-queue-tail]")!;
    expect(tail.hasAttribute("data-scroll-panel")).toBe(true);
    // Skipped sits in the tail, outside the queue's own scroller.
    expect(tail.querySelector('[data-queue-group="skipped"]')).not.toBeNull();
    expect(list.querySelector('[data-queue-group="skipped"]')).toBeNull();
    expect(list.querySelector('[data-tour="queue-list"]')).not.toBeNull();
  });

  it("keeps the campaigns outside the queue after it in the popup", async () => {
    const { container } = await mount({ excludeFirstTwitchCampaign: true });
    expect(container.querySelector("[data-queue-tail]")).toBeNull();
    const panel = container.querySelector("#popup-platform-panel")!;
    expect(panel.querySelector('[data-queue-group="skipped"]')).not.toBeNull();
  });
});

describe("window shell", () => {
  const SHELL: PopupWindowFrame = {
    ...ACCOUNTS,
    accounts: {
      view: "accounts",
      entries: (["twitch", "kick"] as const).map((platform) => ({
        id: platform,
        platform,
        login: "nightowl",
        status: { labelKey: "accountFarming", tone: "ok" },
        needsUser: false,
      })),
      selected: "twitch",
      onSelect: () => true,
      onAdd: () => undefined,
    },
  };

  function stubWide(wide: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === COMBINED_DROPS_MEDIA_QUERY && wide,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  }

  it("keeps the platform switch and status strip where the popup has them", async () => {
    const { container } = await mount({});
    expect(container.querySelector('nav [data-tour="platform-switch"]')).not.toBeNull();
    expect(container.querySelector("[data-window-header]")).toBeNull();
    expect(container.querySelector("[data-sidebar-toggle]")).toBeNull();
    expect(container.querySelector("[data-account-switcher]")).toBeNull();
    expect(container.querySelector('nav [data-tour="status-strip"]')).toBeNull();
  });

  it.each([
    ["the popup", undefined],
    ["a window", SHELL],
  ] as const)("offers Refresh only with what it refreshes, in %s", async (_, windowFrame) => {
    stubWide(true);
    const { container } = await mount({ windowFrame });
    const refreshes = () => container.querySelectorAll('[aria-label="[refreshSchedule]"]').length;
    const open = (view: string) => click(container.querySelector(`button[data-view="${view}"]`));
    expect(refreshes()).toBe(1);
    await open("activity");
    expect(refreshes()).toBe(1);
    for (const view of ["watchlist", "settings"]) {
      await open(view);
      expect(refreshes(), view).toBe(0);
    }
  });

  it("keeps the farming switch at the end of the popup's strip", async () => {
    const { container } = await mount({});
    const run = container.querySelector('[data-tour="status-strip"] > [data-run-switch]')!;
    expect(run.getAttribute("role")).toBe("switch");
    expect(run.getAttribute("aria-label")).toBe("[automationTitle]");
  });

  it("puts the status and the farming switch in the header of a window", async () => {
    stubWide(true);
    const { container } = await mount({ hostCapabilities: CLI_CAPABILITIES, windowFrame: SHELL });
    const header = container.querySelector("[data-window-header]")!;
    // What is being farmed leads; the farming switch closes the row.
    expect(
      header.querySelector(
        '[data-tour="status-strip"] > :not([data-run-switch]) ~ [data-run-switch]',
      ),
    ).not.toBeNull();
    expect(container.querySelectorAll("[data-run-switch]")).toHaveLength(1);
    // The refresh is the page's, beside its title.
    expect(header.querySelector('[aria-label="[refreshSchedule]"]')).toBeNull();
    expect(container.querySelectorAll('[aria-label="[refreshSchedule]"]')).toHaveLength(1);
  });

  it("puts the platform switch above the entries of a sidebar with no account switcher", async () => {
    stubWide(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
    });
    const switches = container.querySelectorAll('[data-tour="platform-switch"]');
    expect(switches).toHaveLength(1);
    const firstEntry = container.querySelector("nav button[data-view]")!;
    expect(container.querySelector("nav")!.contains(switches[0]!)).toBe(true);
    expect(
      switches[0]!.compareDocumentPosition(firstEntry) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await click(switches[0]!.querySelector('[data-platform-status="kick"]'));
    expect(container.querySelector("main")?.getAttribute("data-platform")).toBe("kick");
  });

  it.each([true, false])(
    "leaves picking the platform to the account switcher where there is one (wide: %s)",
    async (wide) => {
      stubWide(wide);
      const { container } = await mount({ hostCapabilities: CLI_CAPABILITIES, windowFrame: SHELL });
      expect(container.querySelector('[data-tour="platform-switch"]')).toBeNull();
      expect(container.querySelectorAll("[data-account-switcher]")).toHaveLength(1);
    },
  );

  function storedPreferences(values: Record<string, unknown> = {}) {
    return {
      values,
      getStorage: async () => ({ ...values }),
      setStorage: vi.fn(async (patch: Record<string, unknown>) => {
        Object.assign(values, patch);
      }),
    };
  }
  const platformSwitchToggle = () =>
    document.querySelector('[role="switch"][aria-label="[platformSwitchTitle]"]');

  it.each([true, false])(
    "shows the platform switch beside the account switcher when the user asks for it (wide: %s)",
    async (wide) => {
      stubWide(wide);
      const { container } = await mount({
        hostCapabilities: CLI_CAPABILITIES,
        windowFrame: SHELL,
        preferences: storedPreferences({ "popup:showPlatformSwitch": true }),
      });
      const switches = container.querySelectorAll('nav [data-tour="platform-switch"]');
      expect(switches).toHaveLength(1);
      expect(container.querySelectorAll("[data-account-switcher]")).toHaveLength(1);
      // Above the entries, where a sidebar with no account switcher has it.
      const firstEntry = container.querySelector("nav button[data-view]")!;
      expect(
        switches[0]!.compareDocumentPosition(firstEntry) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      await click(switches[0]!.querySelector('[data-platform-status="kick"]'));
      expect(container.querySelector("main")?.getAttribute("data-platform")).toBe("kick");
    },
  );

  it("restores the saved switch and sidebar when a preference write fails", async () => {
    stubWide(true);
    const preferences = storedPreferences({ "popup:showPlatformSwitch": true });
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: SHELL,
      preferences,
    });
    await click(container.querySelector('button[data-view="settings"]'));
    preferences.setStorage.mockRejectedValueOnce(new Error("offline"));
    await click(platformSwitchToggle());
    expect(platformSwitchToggle()!.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelectorAll('nav [data-tour="platform-switch"]')).toHaveLength(1);
  });

  it("ignores a delayed recovery read after newer switch edits", async () => {
    stubWide(true);
    const preferences = storedPreferences();
    let resolveRecovery!: (values: Record<string, unknown>) => void;
    const recovery = new Promise<Record<string, unknown>>((resolve) => {
      resolveRecovery = resolve;
    });
    const getStorage = vi.fn(preferences.getStorage);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: SHELL,
      preferences: { ...preferences, getStorage },
    });
    await click(container.querySelector('button[data-view="settings"]'));
    preferences.setStorage.mockRejectedValueOnce(new Error("offline"));
    getStorage.mockReturnValueOnce(recovery);
    await click(platformSwitchToggle());
    await click(platformSwitchToggle());
    await click(platformSwitchToggle());
    await act(async () => resolveRecovery({ "popup:showPlatformSwitch": false }));
    expect(platformSwitchToggle()!.getAttribute("aria-checked")).toBe("true");
  });

  it("offers the platform switch in Settings beside an account switcher, and keeps the choice", async () => {
    stubWide(true);
    const preferences = storedPreferences();
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: SHELL,
      preferences,
    });
    await click(container.querySelector('button[data-view="settings"]'));
    const toggle = platformSwitchToggle()!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    await click(toggle);
    expect(preferences.setStorage).toHaveBeenCalledWith({ "popup:showPlatformSwitch": true });
    expect(platformSwitchToggle()!.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelectorAll('nav [data-tour="platform-switch"]')).toHaveLength(1);

    await click(platformSwitchToggle());
    expect(preferences.values).toEqual({ "popup:showPlatformSwitch": false });
    expect(container.querySelector('[data-tour="platform-switch"]')).toBeNull();
  });

  it.each([
    ["the popup", undefined],
    ["a window with no account switcher", ACCOUNTS],
  ] as const)("leaves the platform switch setting out of %s", async (_, windowFrame) => {
    stubWide(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame,
      // A stored choice changes nothing where the switch is always shown.
      preferences: storedPreferences({ "popup:showPlatformSwitch": false }),
    });
    await click(container.querySelector('button[data-view="settings"]'));
    expect(platformSwitchToggle()).toBeNull();
    expect(container.querySelectorAll('nav [data-tour="platform-switch"]')).toHaveLength(1);
  });

  it("names the platforms with tooltips in a collapsed sidebar", async () => {
    stubWide(false);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
    });
    const tabs = [...container.querySelectorAll("nav [data-platform-status]")];
    expect(tabs.map((tab) => tab.getAttribute("data-tooltip"))).toEqual(["Twitch", "Kick"]);
    await click(tabs[1]!);
    expect(container.querySelector("main")?.getAttribute("data-platform")).toBe("kick");
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
  });

  it("exposes the same card and progress styling hooks in both frames", async () => {
    for (const windowFrame of [undefined, SHELL]) {
      const { container } = await mount({ windowFrame });
      expect(container.querySelector('[data-ui="header"]')).not.toBeNull();
      const campaign = container.querySelector('[data-ui="campaign"]')!;
      expect(campaign.querySelector('[data-ui="progress-track"]')).not.toBeNull();
      expect(campaign.querySelector('[data-ui="progress-fill"]')).not.toBeNull();
      act(() => root?.unmount());
      root = undefined;
    }
  });

  it("keeps the toggle outside the scrolling links on one continuous rail background", async () => {
    const { container } = await mount({ windowFrame: SHELL });
    const rail = container.querySelector("#window-sidebar")!;
    const toggle = rail.querySelector("[data-sidebar-toggle]")!;
    expect(toggle.closest(".rail")).toBe(rail);
    expect(rail.querySelector(".overflow-y-auto")).not.toBeNull();
    expect(toggle.closest(".overflow-y-auto")).toBeNull();
  });

  it("leaves the account switcher out where the host has no accounts", async () => {
    stubWide(true);
    const { container } = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: ACCOUNTS,
    });
    expect(container.querySelector("[data-window-header]")).not.toBeNull();
    expect(container.querySelector("[data-account-switcher]")).toBeNull();
  });

  it("expands the sidebar in a wide window and collapses it in a narrow one", async () => {
    stubWide(true);
    const wide = await mount({ hostCapabilities: CLI_CAPABILITIES, windowFrame: SHELL });
    expect(wide.container.querySelector("nav")?.getAttribute("data-sidebar")).toBe("expanded");
    act(() => root?.unmount());

    stubWide(false);
    const narrow = await mount({ hostCapabilities: CLI_CAPABILITIES, windowFrame: SHELL });
    const nav = narrow.container.querySelector("nav")!;
    expect(nav.getAttribute("data-sidebar")).toBe("collapsed");
    const toggle = narrow.container.querySelector("[data-sidebar-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(nav.id);
  });

  it("remembers the sidebar the user chose", async () => {
    stubWide(true);
    const values: Record<string, unknown> = {};
    const preferences = {
      getStorage: async () => ({ ...values }),
      setStorage: vi.fn(async (patch: Record<string, unknown>) => {
        Object.assign(values, patch);
      }),
    };
    const first = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: SHELL,
      preferences,
    });
    await click(first.container.querySelector("[data-sidebar-toggle]"));
    expect(first.container.querySelector("nav")?.getAttribute("data-sidebar")).toBe("collapsed");
    expect(preferences.setStorage).toHaveBeenCalledWith({ "lurkloot.window.sidebar": "collapsed" });
    act(() => root?.unmount());

    // Wide as before, the stored choice wins over the window's default.
    const second = await mount({
      hostCapabilities: CLI_CAPABILITIES,
      windowFrame: { ...SHELL, initialSidebar: await readSidebar(preferences) },
      preferences,
    });
    expect(second.container.querySelector("nav")?.getAttribute("data-sidebar")).toBe("collapsed");
  });
});
