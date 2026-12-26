import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("wxt/browser", () => ({
  browser: {
    runtime: { sendMessage: vi.fn(async () => 42), getURL: vi.fn() },
    storage: {
      local: { get: vi.fn(async () => ({ settings: { showInPagePanel: false } })), set: vi.fn() },
      onChanged: { addListener: vi.fn() },
    },
  },
}));

const { resolveAnchorFor } = await import("../src/core/inPagePanel");

// linkedom has no layout, so getClientRects cannot tell the responsive twins
// apart the way a browser does. The predicate stands in for that: a nav marked
// with one of Tailwind's hidden-at-this-breakpoint classes is the one the
// viewport is not rendering.
function renderedAtDesktopWidth(element: Element | null | undefined): boolean {
  if (!element) return false;
  const nav = element.closest("header, nav") ?? element;
  return !nav.className.includes("lg:hidden") || nav.className.includes("max-lg:hidden");
}

function setDocument(html: string): void {
  globalThis.document = parseHTML(`<html><body>${html}</body></html>`)
    .document as unknown as Document;
}

// Kick renders both bars at all times and hides one with a media query. The
// mobile bar comes first in document order, which is the whole bug.
const KICK_NAVS = `
  <nav class="fixed top-0 z-navbar flex h-[var(--navbar-height)] lg:hidden">
    <div id="mobile-left"></div>
    <div id="mobile-cluster"></div>
  </nav>
  <nav class="relative top-0 z-[402] flex h-(--navbar-height) max-lg:hidden">
    <div id="desktop-left"></div>
    <div id="desktop-cluster"></div>
  </nav>
`;

// Kick's redesigned header (#1409): both bars are <header>s now, and the one
// <nav> left is the row of page links in the middle of the desktop bar.
const KICK_HEADERS = `
  <header data-mobile-header class="fixed inset-x-0 top-0 z-[402] flex h-(--navbar-height) lg:hidden">
    <div id="mobile-left"><a href="/" title="Home"></a></div>
    <div id="mobile-cluster"><button data-testid="login">Log in</button></div>
  </header>
  <header data-home-scroll-route="true" class="fixed inset-x-0 top-0 z-[402] grid h-(--navbar-height) max-lg:hidden">
    <div id="desktop-left"></div>
    <nav aria-label="Home" data-header-scroll-nav="true" class="relative flex min-w-0 items-center">
      <a href="/following" id="following-link"></a>
    </nav>
    <div id="desktop-cluster"></div>
  </header>
`;

describe("in-page panel anchor", () => {
  beforeEach(() => {
    setDocument("");
  });

  it("skips Kick's hidden mobile nav and takes the rendered desktop one", () => {
    setDocument(KICK_NAVS);

    const resolved = resolveAnchorFor("kick", renderedAtDesktopWidth);

    expect(resolved).not.toBe("noneRendered");
    expect(resolved).not.toBe("noMatch");
    expect((resolved as { element: Element }).element.id).toBe("desktop-cluster");
    expect((resolved as { place: string }).place).toBe("prepend");
  });

  it("finds the right-hand cluster in Kick's redesigned <header> bars", () => {
    setDocument(KICK_HEADERS);

    const resolved = resolveAnchorFor("kick", renderedAtDesktopWidth);

    expect((resolved as { element: Element }).element.id).toBe("desktop-cluster");
    expect((resolved as { place: string }).place).toBe("prepend");
  });

  it("takes Kick's mobile <header> bar when it is the rendered one", () => {
    setDocument(KICK_HEADERS);

    const resolved = resolveAnchorFor(
      "kick",
      (element) => element?.closest("header")?.hasAttribute("data-mobile-header") ?? false,
    );

    expect((resolved as { element: Element }).element.id).toBe("mobile-cluster");
  });

  it("reports no rendered anchor when every nav is collapsed", () => {
    setDocument(KICK_NAVS);

    expect(resolveAnchorFor("kick", () => false)).toBe("noneRendered");
  });

  it("reports no match when the nav is gone entirely", () => {
    setDocument(`<div id="unrelated"></div>`);

    expect(resolveAnchorFor("kick", renderedAtDesktopWidth)).toBe("noMatch");
    expect(resolveAnchorFor("twitch", renderedAtDesktopWidth)).toBe("noMatch");
  });

  it("still places the Twitch button before the Prime crown", () => {
    setDocument(`
      <nav class="top-nav">
        <div class="top-nav__menu">
          <div class="top-nav__prime" id="prime"></div>
        </div>
      </nav>
    `);

    const resolved = resolveAnchorFor("twitch", renderedAtDesktopWidth);

    expect((resolved as { element: Element }).element.id).toBe("prime");
    expect((resolved as { place: string }).place).toBe("before");
  });

  it("keeps the Prime anchor when another extension hides the crown", () => {
    // 7TV's "Hide Prime offers" sets .top-nav__prime to display:none (#1008).
    setDocument(`
      <nav class="top-nav">
        <div class="top-nav__menu">
          <div id="left"></div>
          <div id="search"></div>
          <div id="cluster">
            <div class="top-nav__prime" id="prime"></div>
            <div id="avatar"></div>
          </div>
        </div>
      </nav>
    `);

    const resolved = resolveAnchorFor(
      "twitch",
      (element) => element != null && element.id !== "prime",
    );

    expect((resolved as { element: Element }).element.id).toBe("prime");
    expect((resolved as { place: string }).place).toBe("before");
  });

  it("falls back to the start of Twitch's icon cluster when the Prime crown is absent", () => {
    setDocument(`
      <nav class="top-nav">
        <div class="top-nav__menu" id="menu">
          <div id="left"></div>
          <div id="search"></div>
          <div id="cluster"><div id="avatar"></div></div>
        </div>
      </nav>
    `);

    const resolved = resolveAnchorFor("twitch", renderedAtDesktopWidth);

    expect((resolved as { element: Element }).element.id).toBe("cluster");
    expect((resolved as { place: string }).place).toBe("prepend");
  });

  it("never leaves the button as the last child of Twitch's nav menu", () => {
    // 7TV inserts its settings button before the last child of
    // `.top-nav__menu.lastChild`; that node must stay Twitch's cluster.
    for (const prime of [`<div class="top-nav__prime"></div>`, ""]) {
      setDocument(`
        <nav class="top-nav">
          <div class="top-nav__menu" id="menu">
            <div id="left"></div>
            <div id="cluster">${prime}<div id="avatar"></div></div>
          </div>
        </nav>
      `);
      const resolved = resolveAnchorFor("twitch", renderedAtDesktopWidth) as {
        element: Element;
        place: string;
      };
      const button = document.createElement("button");
      if (resolved.place === "before")
        resolved.element.parentElement?.insertBefore(button, resolved.element);
      else if (resolved.place === "prepend") resolved.element.prepend(button);
      else resolved.element.append(button);

      const menu = document.getElementById("menu");
      expect(menu?.lastElementChild?.id).toBe("cluster");
      expect(menu?.lastElementChild?.lastElementChild?.id).toBe("avatar");
    }
  });
});

async function withPanelPage(
  run: (view: { innerWidth: number; innerHeight: number }) => Promise<void>,
) {
  const { document, window } = parseHTML(
    '<html><body><nav><div class="top-nav__prime"></div></nav></body></html>',
  );
  Object.assign(window.Element.prototype, {
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  });
  const view = { innerWidth: 1920, innerHeight: 1080, addEventListener: vi.fn() };
  vi.useFakeTimers();
  try {
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", view);
    vi.stubGlobal("Element", window.Element);
    vi.stubGlobal("MutationObserver", window.MutationObserver);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    await run(view);
  } finally {
    Reflect.deleteProperty(window.Element.prototype, "getClientRects");
    Reflect.deleteProperty(window.Element.prototype, "getBoundingClientRect");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

// Until the first save after an update, and for a state too large to split, only
// the whole document names the managed tabs. A split state's kept document is not
// worth reading on every page load.
it.each([
  ["whole", { schedulerState: { managedWatchTabs: { twitch: { tabId: 42 } } } }, 2],
  [
    "split",
    {
      schedulerState: { managedWatchTabs: { twitch: { tabId: 7 } } },
      "schedulerState:live": { managedWatchTabs: { twitch: { tabId: 42 } } },
    },
    1,
  ],
])("finds its managed tab in a %s state", async (_layout, state, reads) => {
  vi.resetModules();
  const { browser } = await import("wxt/browser");
  const { mountInPagePanel } = await import("../src/core/inPagePanel");
  const get = vi.mocked(browser.storage.local.get);
  const listeners = vi.mocked(browser.storage.onChanged.addListener);
  const values: Record<string, unknown> = { settings: { showInPagePanel: true }, ...state };
  try {
    await withPanelPage(async () => {
      get.mockImplementation((async (keys: string | string[]) =>
        Object.fromEntries([keys].flat().map((key) => [key, values[key]]))) as never);
      mountInPagePanel("twitch");
      await vi.advanceTimersByTimeAsync(300);
      const button = () => document.querySelector("#lurkloot-nav-button");
      expect(button()).toBeNull();
      expect(get).toHaveBeenCalledTimes(reads);

      const change = listeners.mock.calls.at(-1)![0];
      // A key that is only removed says nothing about the tabs.
      change({ "schedulerState:live": { oldValue: {} } }, "local");
      expect(button()).toBeNull();
      change({ schedulerState: { newValue: {} } }, "local");
      expect(button()).toBeTruthy();
    });
  } finally {
    get.mockReset();
    vi.resetModules();
  }
});

it("keeps a popup size chosen while the panel opens", async () => {
  vi.resetModules();
  const { browser } = await import("wxt/browser");
  const { mountInPagePanel } = await import("../src/core/inPagePanel");
  const get = vi.mocked(browser.storage.local.get);
  try {
    await withPanelPage(async () => {
      let answer!: () => void;
      get.mockImplementation(((keys: unknown) =>
        keys === "popup:appearance"
          ? new Promise((resolve) => {
              answer = () => resolve({ "popup:appearance": { popupScale: 1 } });
            })
          : Promise.resolve({
              settings: { showInPagePanel: true },
              "schedulerState:live": {},
              inPagePanelUi: { open: true },
            })) as never);
      mountInPagePanel("twitch");
      await vi.advanceTimersByTimeAsync(300);
      expect(answer).toBeDefined();
      // The read began at 100%, and 150% was chosen before it answered.
      const change = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
      change({ "popup:appearance": { newValue: { popupScale: 1.5 } } }, "local");
      answer();
      await vi.advanceTimersByTimeAsync(300);
      expect(document.querySelector("iframe")!.style.width).toBe("1080px");
    });
  } finally {
    get.mockReset();
    vi.resetModules();
  }
});

it("sizes the panel for the popup size chosen in Settings, within the window", async () => {
  vi.resetModules();
  const { browser } = await import("wxt/browser");
  const { mountInPagePanel } = await import("../src/core/inPagePanel");
  const get = vi.mocked(browser.storage.local.get);
  try {
    await withPanelPage(async (view) => {
      get.mockResolvedValue({
        settings: { showInPagePanel: true },
        "schedulerState:live": {},
        inPagePanelUi: { open: true },
        "popup:appearance": { popupScale: 1.25 },
      } as never);
      mountInPagePanel("twitch");
      await vi.advanceTimersByTimeAsync(300);
      const size = () => {
        const { width, height } = document.querySelector("iframe")!.style;
        return [width, height];
      };
      expect(size()).toEqual(["900px", "750px"]);
      const change = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
      const choose = (popupScale: number) =>
        change({ "popup:appearance": { newValue: { popupScale } } }, "local");
      choose(1.5);
      expect(size()).toEqual(["1080px", "900px"]);
      view.innerHeight = 768;
      view.innerWidth = 1024;
      choose(1.5);
      // Measured from where the unmoved panel opens, 56px down, so the panel
      // and its 32px titlebar end 16px above the window's edge.
      expect(size()).toEqual(["992px", "664px"]);
      view.innerWidth = 560;
      choose(1.5);
      expect(size()[0]).toBe("528px");
      view.innerWidth = 1024;
      view.innerHeight = 500;
      choose(1);
      expect(size()).toEqual(["720px", "600px"]);
    });
  } finally {
    get.mockReset();
    vi.resetModules();
  }
});

it("avoids storage rereads and layout checks but follows tab ownership and nav replacements", async () => {
  const { browser } = await import("wxt/browser");
  const { mountInPagePanel } = await import("../src/core/inPagePanel");
  const { document, window } = parseHTML(
    '<html><body><nav><div class="top-nav__prime"></div></nav></body></html>',
  );
  const rects = vi.fn(() => [{}]);
  Object.assign(window.Element.prototype, { getClientRects: rects });
  vi.useFakeTimers();
  try {
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", window);
    vi.stubGlobal("Element", window.Element);
    vi.stubGlobal("MutationObserver", window.MutationObserver);
    let resize!: (entries: { contentRect: { width: number; height: number } }[]) => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: typeof resize) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const get = vi.mocked(browser.storage.local.get);
    get.mockResolvedValueOnce({
      settings: { showInPagePanel: false },
      "schedulerState:live": {},
    } as never);
    mountInPagePanel("twitch");
    await vi.advanceTimersByTimeAsync(0);
    const change = vi.mocked(browser.storage.onChanged.addListener).mock.calls[0][0];
    const state = (newValue: unknown) => change({ "schedulerState:live": { newValue } }, "local");
    state({});
    expect(get).toHaveBeenCalledTimes(1);
    change({ settings: { newValue: { showInPagePanel: true } } }, "local");
    await vi.advanceTimersByTimeAsync(300);
    const button = () => document.querySelector("#lurkloot-nav-button");
    expect(button()).toBeTruthy();
    get.mockClear();
    rects.mockClear();
    for (let i = 0; i < 12; i++) {
      state({ lastTickAt: i });
      document.body.append(document.createElement("div"));
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(get).not.toHaveBeenCalled();
    expect(rects).not.toHaveBeenCalled();
    document.querySelector("nav")!.remove();
    const nav = document.createElement("nav");
    nav.innerHTML = '<div class="top-nav__prime"></div>';
    rects.mockReturnValue([]);
    document.body.append(nav);
    await vi.advanceTimersByTimeAsync(300);
    expect(button()).toBeNull();
    rects.mockReturnValue([{}]);
    resize([{ contentRect: { width: 120, height: 40 } }]);
    await vi.advanceTimersByTimeAsync(300);
    expect(button()?.parentElement).toBe(nav);
    state({ managedWatchTabs: { twitch: { tabId: 42 } } });
    expect(button()).toBeNull();
    state({});
    expect(button()).toBeTruthy();
    state({ managedPageContextTabs: { kick: { tabId: 42 } } });
    expect(button()).toBeNull();
  } finally {
    Reflect.deleteProperty(window.Element.prototype, "getClientRects");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
