import { browser } from "wxt/browser";
import type { ExtensionSettings, Platform, SchedulerState } from "@lurkloot/shared/models";
// Constants and a lookup, not modules with behaviour: this stays a
// dependency-free bundle.
import { APPEARANCE_KEY, type PopupScale, popupScaleOf } from "@lurkloot/shared/preferences";
import { IDLE_WATCHLIST_LIMIT } from "@lurkloot/shared/settings";

// Stage 1 of the in-page panel: an icon button in the site's own top-right nav,
// and a draggable window hosting the panel document (entrypoints/inpagePanel),
// loaded on first open.
//
// This module must stay dependency-free. WXT builds content scripts as a single
// IIFE bundle (`formats: ["iife"]` in getLibModeConfig), which forces Rollup's
// inlineDynamicImports, so anything imported here — React, @lurkloot/ui,
// Tailwind — ships on every twitch.tv and kick.com page load whether or not the
// panel is ever opened. Rendering the popup in the content script cost 1.2 MB
// per platform; behind the iframe this bundle stays in single-digit kilobytes.
// Everything here is styled with hand-written CSS for the same reason.

const BUTTON_ID = "lurkloot-nav-button";
const CARET_ID = "lurkloot-nav-caret";
const MENU_ID = "lurkloot-nav-menu";
const IDLE_BACKGROUND = "rgba(128,128,128,.22)";
const HOVER_BACKGROUND = "rgba(128,128,128,.34)";

// The window chrome is drawn here, outside the iframe, so it cannot pick up the
// panel's own theming and has to resolve its colours itself. It follows
// prefers-color-scheme rather than the host site's theme, because what it
// frames is the popup, and the popup's stylesheet sets `color-scheme: light
// dark` — matching Twitch instead would leave a light title bar bolted to a
// dark popup for anyone whose site theme and OS theme disagree.
const CHROME_SURFACE = "light-dark(#f7f7f8, #0e0e10)";
const CHROME_TEXT = "light-dark(#18181b, #efeff1)";
const CHROME_MUTED = "light-dark(#53535f, #adadb8)";
const CHROME_HOVER = "light-dark(rgba(0,0,0,.08), rgba(255,255,255,.12))";
const PANEL_SURFACE = "light-dark(#ffffff, #18181b)";
const PANEL_ID = "lurkloot-panel";
// Read raw, without the settings migrations: running them here doubled this
// bundle on every twitch.tv and kick.com page. The panel only reads
// showInPagePanel and the platform's watchlist channels. Migration 1 (July
// 2026) and migration 10 (the Watchlist rename) touched the channel key, so a
// document the background has not upgraded yet is read under its old name.
// The background upgrades the stored document on its first load. A migration
// that renames either key has to update these reads.
const SETTINGS_KEY = "settings";
// Both parts of the scheduler state that name the managed tabs
// (schedulerStateLayout.ts). The live one is small. It is missing until the first
// save after an update, and for a state too large to split.
const STATE_KEY = "schedulerState";
const LIVE_STATE_KEY = "schedulerState:live";
const UI_STATE_KEY = "inPagePanelUi";

// The panel document renders <Popup>, whose root is 600px tall and 720px wide
// at most, times the popup size chosen in Settings (popup.css). Above 100% the
// panel stays inside the window, and the popup's root fits what it gets. The frame is that width when the window has room, and narrows with
// a narrow window: the popup's root follows the frame, and below 560px its
// rail folds to icons. It never goes under the popup page's 400px minimum,
// which would bring back a horizontal scrollbar.
const PANEL_WIDTH = 720;
const PANEL_MIN_WIDTH = 400;
const PANEL_HEIGHT = 600;
const TITLEBAR_HEIGHT = 32;
const EDGE_MARGIN = 16;
// Where the panel opens until the user drags it: under the top-right nav.
const DEFAULT_TOP = EDGE_MARGIN + 40;

// Where the button goes on each site, most specific first.
//
// These deliberately avoid the generated class names sitting right beside them
// — Twitch's `Layout-sc-1xcs6mc-0`, Kick's `z-[402]` — because those are build
// output. Kick proved the point during development: its nav class went from
// `z-navbar` to `z-[402]` between two page loads on the same afternoon, so a
// selector keyed on that would already be dead. `--navbar-height` survives both
// spellings Kick emits (`h-[var(--navbar-height)]` and `h-(--navbar-height)`).
//
// Each anchor yields every element its selector matches, not just the first,
// because both sites keep responsive duplicates of the nav in the DOM at once
// and only one of them is being rendered. Kick ships two: a mobile bar marked
// `lg:hidden` and a desktop bar marked `max-lg:hidden`. The mobile one comes
// first in document order, so taking the first match put the button inside a
// `display:none` element at every desktop width — inserted, connected, and
// invisible, which is also why the "no anchor" warning never fired.
interface Anchor {
  find(): (Element | null | undefined)[];
  place: "before" | "append" | "prepend";
}

const TWITCH_PRIME = ".top-nav__prime";
const TWITCH_MENU = ".top-nav__menu";
// Kick's bar was a <nav> until its December 2026 redesign made both the mobile
// and desktop bars <header>s and gave <nav> to the page links in the middle
// (#1409). Match the bar by the layout variable on either tag.
const KICK_NAV = 'header[class*="navbar-height"], nav[class*="navbar-height"]';
const NAV_SELECTORS: Record<Platform, string> = {
  twitch: [TWITCH_MENU, TWITCH_PRIME].join(","),
  kick: KICK_NAV,
};

const ANCHORS: Record<Platform, Anchor[]> = {
  twitch: [
    // Immediately left of the Prime crown, inside the icon cluster. The crown
    // may itself be hidden — 7TV's "Hide Prime offers" sets it display:none —
    // which is fine: a "before" anchor is judged by the cluster it sits in.
    { find: () => [...document.querySelectorAll(TWITCH_PRIME)], place: "before" },
    // Without the crown, the start of the right-hand icon cluster. Never append
    // to `.top-nav__menu` itself: 7TV inserts its settings button before the
    // last child of `.top-nav__menu.lastChild`, expecting that to be Twitch's
    // cluster, and ended up inside the Lurkloot button when it was (#1008).
    {
      find: () => [...document.querySelectorAll(TWITCH_MENU)].map((menu) => menu.lastElementChild),
      place: "prepend",
    },
  ],
  kick: [
    // Kick's nav carries no semantic hooks, so this keys off the layout
    // variable and takes the bar's right-hand cluster.
    {
      find: () => [...document.querySelectorAll(KICK_NAV)].map((bar) => bar.lastElementChild),
      place: "prepend",
    },
  ],
};

// Whether an element is actually laid out. An element inside a `display:none`
// ancestor generates no boxes, which is what separates the live nav from its
// hidden responsive twin. `offsetParent` would not do: Kick's mobile nav is
// `position:fixed`, so it reads as null even when it is the visible one.
// `checkVisibility()` would not either — `applyVisibility` sets the button to
// `visibility:hidden` during fullscreen, and only display matters here.
function isRendered(element: Element | null | undefined): boolean {
  return element != null && element.getClientRects().length > 0;
}

// Matched to each site's own nav buttons, measured against the live pages.
const BUTTON_METRICS: Record<Platform, { height: number; radius: number; padding: number }> = {
  twitch: { height: 30, radius: 4, padding: 12 },
  kick: { height: 36, radius: 6, padding: 14 },
};

// The Lurkloot mark as a monochrome glyph. Drawn inline (not the packaged
// logo-ring.svg) for two reasons: referencing the file from a content script
// would mean making it a second web-accessible resource, and the nav's other
// icons are single-colour, so the gradient logo would look pasted on.
// currentColor lets it inherit the site's own nav foreground.
const SVG_NS = "http://www.w3.org/2000/svg";

// Built node by node rather than parsed from markup: a content script that
// assigns innerHTML is flagged in Firefox Add-ons review, even for a constant.
function svgElement(tag: string, attributes: Record<string, string>): SVGElement {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function createIcon(): SVGElement {
  const svg = svgElement("svg", {
    viewBox: "0 0 24 24",
    width: "18",
    height: "18",
    fill: "none",
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.append(
    svgElement("circle", {
      cx: "12",
      cy: "12",
      r: "8.5",
      stroke: "currentColor",
      "stroke-opacity": "0.35",
      "stroke-width": "2.5",
    }),
    svgElement("path", {
      d: "M12 3.5 A8.5 8.5 0 1 1 5.05 16.9",
      stroke: "currentColor",
      "stroke-width": "2.5",
      "stroke-linecap": "round",
    }),
    svgElement("path", {
      d: "M10.4 9.1 a0.7 0.7 0 0 1 1.05-0.6 l3.6 2.3 a0.7 0.7 0 0 1 0 1.2 l-3.6 2.3 a0.7 0.7 0 0 1-1.05-0.6 z",
      fill: "currentColor",
    }),
  );
  return svg;
}

interface PanelUiState {
  left?: number;
  top?: number;
  open?: boolean;
}

let platform: Platform;
let button: HTMLButtonElement | undefined;
let panel: HTMLDivElement | undefined;
let frame: HTMLIFrameElement | undefined;
let anchorObserver: MutationObserver | undefined;
let anchorSize: ResizeObserver | undefined;
let placed = false;
let ownTabId: number | undefined;
let scale: PopupScale = 1;
// Counts popup size changes heard, so that a read begun before one never
// overwrites it.
let scaleChanges = 0;
let enabled = false;

export function mountInPagePanel(forPlatform: Platform): void {
  platform = forPlatform;
  void start();
}

async function start(): Promise<void> {
  // Asked once. A content script cannot read its own tab id, and the id is
  // stable for the document's lifetime, so everything downstream re-evaluates
  // from persisted state rather than re-asking.
  ownTabId = (await browser.runtime.sendMessage({ type: "getTabId" }).catch(() => undefined)) as
    | number
    | undefined;

  // Subscribe before reading so a change during startup wins over the snapshot.
  // Keep only the two booleans. Each change already carries the next document.
  let show: boolean | undefined;
  let managed: boolean | undefined;
  const update = () => {
    if (show !== undefined && managed !== undefined) void reconcile(show && !managed);
  };
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (APPEARANCE_KEY in changes) {
      scale = popupScaleOf(changes[APPEARANCE_KEY].newValue);
      scaleChanges++;
      fitPanel();
      clampIntoViewport();
    }
    const state = (changes[LIVE_STATE_KEY]?.newValue ?? changes[STATE_KEY]?.newValue) as
      | Partial<SchedulerState>
      | undefined;
    if (!(SETTINGS_KEY in changes || state)) return;
    if (SETTINGS_KEY in changes)
      show =
        (changes[SETTINGS_KEY].newValue as Partial<ExtensionSettings> | undefined)?.showInPagePanel
        === true;
    if (state) managed = isManagedTab(state);
    update();
  });
  const stored = await browser.storage.local.get([SETTINGS_KEY, LIVE_STATE_KEY]);
  const state = stored[LIVE_STATE_KEY] ?? (await browser.storage.local.get(STATE_KEY))[STATE_KEY];
  show ??=
    (stored[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined)?.showInPagePanel === true;
  managed ??= isManagedTab(state as Partial<SchedulerState> | undefined);
  update();
}

function onFullscreenChange(): void {
  applyVisibility();
  queueEnsureButton();
}

function onResize(): void {
  fitPanel();
  clampIntoViewport();
  // Crossing a responsive breakpoint can swap navs without a DOM mutation.
  queueEnsureButton();
}

async function reconcile(next: boolean): Promise<void> {
  if (enabled === next) return;
  enabled = next;
  if (!enabled) {
    teardown();
    return;
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  window.addEventListener("resize", onResize);
  watchAnchor();
  ensureButton();
  if ((await readUi())?.open) await openPanel();
}

// The extension opens its own muted twitch.tv/kick.com tabs to farm in, and
// content scripts run there like anywhere else. Showing the button inside one
// would be noise at best, and it would invite the user to interact with a tab
// the scheduler owns and may close.
function isManagedTab(state: Partial<SchedulerState> | undefined): boolean {
  if (ownTabId === undefined || !state) return false;
  return [
    ...Object.values(state.managedWatchTabs ?? {}),
    ...Object.values(state.managedPageContextTabs ?? {}),
  ].some((tab) => tab?.tabId === ownTabId);
}

function teardown(): void {
  document.removeEventListener("fullscreenchange", onFullscreenChange);
  window.removeEventListener("resize", onResize);
  clearTimeout(queuedEnsureButton);
  queuedEnsureButton = undefined;
  closeMenu();
  anchorObserver?.disconnect();
  anchorObserver = undefined;
  anchorSize?.disconnect();
  anchorSize = undefined;
  placed = false;
  button?.remove();
  button = undefined;
  closePanel();
}

/* -------------------------------------------------------------- nav button */

function ensureButton(): void {
  // Being connected is not enough: crossing a responsive breakpoint hides the
  // nav the button sits in without detaching it, so the parent has to still be
  // laid out for the button to count as placed. Re-placing moves the existing
  // node rather than adding a second one.
  if (button?.isConnected && isRendered(button.parentElement)) {
    placed = true;
    return;
  }
  // Nothing to place while the player owns the screen; applyVisibility has
  // already hidden the button, and re-anchoring here would only churn.
  if (document.fullscreenElement) return;

  placed = false;
  button ??= createButton();
  anchorSize?.disconnect();
  const target = resolveAnchorFor(platform, (container) => {
    if (container) anchorSize?.observe(container);
    return isRendered(container);
  });
  if (typeof target === "string") {
    // Show nothing either way.
    //
    // An earlier revision fell back to a floating corner button so the feature
    // could not silently disappear. That was right while this was opt-in, and
    // wrong now that it ships on: a single Twitch nav change would put an
    // unexpected floating control on every user's screen at once, which is a
    // worse outcome than the absence it guards against. The toolbar popup still
    // works, so absence degrades rather than breaks.
    //
    // Only "noMatch" is worth a warning. "noneRendered" means the nav is there
    // but currently collapsed — Kick's theatre mode hides both of its bars —
    // and warnOnce latches for the session, so warning on a state that
    // resolves itself would burn the one message a real nav change needs.
    if (target === "noMatch")
      warnOnce(
        "could not find a place in the page nav for the Lurkloot button; the toolbar popup still works",
      );
    return;
  }
  if (target.place === "before") target.element.parentElement?.insertBefore(button, target.element);
  else if (target.place === "prepend") target.element.prepend(button);
  else target.element.append(button);
  placed = true;
}

// Paths each site owns. Anything here is a site page, not a channel, so the
// menu offers nothing for it. Exported-by-proximity like resolveAnchorFor: this
// module stays dependency-free, so its pure parts are tested from here rather
// than imported from somewhere shared.
const RESERVED_PATHS: Record<Platform, Set<string>> = {
  twitch: new Set([
    "directory",
    "videos",
    "drops",
    "settings",
    "subscriptions",
    "wallet",
    "u",
    "popout",
    "moderator",
    "downloads",
    "turbo",
    "prime",
    "jobs",
    "friends",
    "inventory",
    "payments",
    "store",
  ]),
  kick: new Set([
    "browse",
    "categories",
    "following",
    "dashboard",
    "search",
    "clips",
    "help",
    "about",
  ]),
};

// The subpaths a channel page keeps for itself. A second segment outside this
// list means the URL is something else that happens to start with a name.
const CHANNEL_SUBPATHS: Record<Platform, Set<string>> = {
  twitch: new Set(["about", "schedule", "videos", "clips", "clip", "home"]),
  kick: new Set(["videos", "clips", "about"]),
};

/** The channel a page is about, or undefined when the page is not a channel's.
 *
 * Recomputed when the menu opens rather than tracked across navigation: both
 * sites are SPAs, and a lazy read cannot go stale the way a cached one can. */
export function channelFromLocation(forPlatform: Platform, href: string): string | undefined {
  let path: string;
  try {
    path = new URL(href).pathname;
  } catch {
    return undefined;
  }
  const segments = path.split("/").filter(Boolean);
  const [name, subpath, ...rest] = segments;
  if (!name) return undefined;
  const login = name.toLowerCase();
  if (RESERVED_PATHS[forPlatform].has(login)) return undefined;
  if (subpath !== undefined && !CHANNEL_SUBPATHS[forPlatform].has(subpath.toLowerCase()))
    return undefined;
  // Only a clip carries a third segment (its slug); everything else stops here.
  if (
    rest.length > 0
    && !(forPlatform === "twitch" && subpath?.toLowerCase() === "clip" && rest.length === 1)
  ) {
    return undefined;
  }
  return login;
}

// The page console is where someone debugging a missing button would look.
// There is no diagnostic channel from a content script into the activity log,
// and adding one would cost more plumbing than this failure is worth.
let warned = false;
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[Lurkloot] ${message}`);
}

// Exported for tests, which supply their own rendered predicate: the DOM
// implementation the suite runs against has no layout, so getClientRects can
// not distinguish the two navs the way a browser does.
export type AnchorResolution =
  | { element: Element; place: Anchor["place"] }
  | "noneRendered"
  | "noMatch";

export function resolveAnchorFor(
  forPlatform: Platform,
  rendered: (element: Element | null | undefined) => boolean,
): AnchorResolution {
  let matched = false;
  for (const candidate of ANCHORS[forPlatform] ?? []) {
    for (const element of candidate.find()) {
      if (!element) continue;
      matched = true;
      // Judge the container the button will land in, not the anchor: a
      // "before" anchor can be hidden while its siblings are laid out.
      const container = candidate.place === "before" ? element.parentElement : element;
      if (rendered(container)) return { element, place: candidate.place };
    }
  }
  return matched ? "noneRendered" : "noMatch";
}

function createButton(): HTMLButtonElement {
  const metrics = BUTTON_METRICS[platform];
  const el = document.createElement("button");
  el.id = BUTTON_ID;
  el.type = "button";
  const label = document.createElement("span");
  label.textContent = "Lurkloot";
  const caret = document.createElement("span");
  caret.id = CARET_ID;
  caret.setAttribute("aria-hidden", "true");
  caret.style.cssText = "opacity:.7;font-size:9px;line-height:1";
  caret.textContent = "▾";
  el.append(createIcon(), label, caret);
  // The visible text is the accessible name, so no aria-label: adding one would
  // override what the user can actually read. Neither string is localized —
  // this module is dependency-free by design and cannot reach the locale
  // catalogs without pulling the popup bundle into every page load.
  el.title = message("inPageOpenPanel", "Open Lurkloot");
  el.setAttribute("aria-expanded", "false");
  el.style.cssText = [
    "all:unset",
    "box-sizing:border-box",
    "cursor:pointer",
    "display:inline-flex",
    "align-items:center",
    "gap:6px",
    "flex:0 0 auto",
    "white-space:nowrap",
    `height:${metrics.height}px`,
    `padding:0 ${metrics.padding}px`,
    `border-radius:${metrics.radius}px`,
    "font-weight:600",
    "font-size:13px",
    "line-height:1",
    // A neutral mid-grey rather than either site's surface colour, with the
    // text left to inherit the nav's own foreground. That pairing survives a
    // theme flip in both directions: near-white text and near-black text are
    // both legible against mid-grey, so the button does not need to know
    // whether Twitch is in its dark or light theme.
    `background:${IDLE_BACKGROUND}`,
    "color:inherit",
  ].join(";");
  el.addEventListener("mouseenter", () => {
    el.style.background = HOVER_BACKGROUND;
  });
  el.addEventListener("mouseleave", () => {
    el.style.background = IDLE_BACKGROUND;
  });
  el.addEventListener("click", (event) => {
    // The caret is a child of the button (one nav footprint, one anchor to keep
    // working on two sites that rewrite their navs), so the split is decided
    // here rather than by nesting a second button inside this one.
    if (event.target instanceof Element && event.target.closest(`#${CARET_ID}`)) {
      event.preventDefault();
      event.stopPropagation();
      void toggleMenu();
      return;
    }
    void togglePanel();
  });
  el.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" || menu) return;
    event.preventDefault();
    void toggleMenu();
  });
  return el;
}

/* -------------------------------------------------------------- nav menu */

// Localized through browser.i18n, which is a browser API: it costs this bundle
// nothing, unlike importing @lurkloot/locales. The English strings are the
// fallback for a catalog that has not materialized.
function message(key: string, fallback: string, substitution?: string): string {
  const getMessage = browser.i18n?.getMessage as
    | ((key: string, substitutions?: string[]) => string)
    | undefined;
  const value = substitution ? getMessage?.(key, [substitution]) : getMessage?.(key);
  return value || (substitution ? fallback.replace("$1", substitution) : fallback);
}

let menu: HTMLDivElement | undefined;
let openingMenu = false;

// The button carries one aria-expanded for two things it can open, so closing
// either has to report what is still open rather than "nothing".
function syncExpanded(): void {
  button?.setAttribute("aria-expanded", String(Boolean(menu) || Boolean(panel)));
}

async function toggleMenu(): Promise<void> {
  if (menu) {
    closeMenu();
    return;
  }
  // Reading the watchlist is async, so a second click before it resolves would
  // otherwise build a second menu and leak the first.
  if (openingMenu || !button) return;
  openingMenu = true;
  try {
    await buildMenu();
  } finally {
    openingMenu = false;
  }
}

async function buildMenu(): Promise<void> {
  // Recomputed on open: both sites are SPAs, so a channel captured on
  // navigation could be stale by the time the menu is used.
  const channel = channelFromLocation(platform, location.href);
  const watchlist = await readWatchlist();
  // The button can be torn down while that read is in flight (the setting
  // turned off, the scheduler claiming this tab, fullscreen).
  if (!button || !enabled || menu) return;
  const listed = channel ? watchlist.includes(channel) : false;

  menu = document.createElement("div");
  menu.id = MENU_ID;
  menu.setAttribute("role", "menu");
  menu.style.cssText = [
    "position:fixed",
    "z-index:2147483646",
    "min-width:220px",
    "padding:4px",
    "border-radius:10px",
    `background:${CHROME_SURFACE}`,
    `color:${CHROME_TEXT}`,
    "box-shadow:0 18px 40px -16px rgba(0,0,0,.55)",
    "font:500 13px/1.3 system-ui, sans-serif",
  ].join(";");

  const items: Array<{ label: string; run(): void }> = [
    {
      label: message("inPageOpenPanel", "Open Lurkloot"),
      run: () => {
        void togglePanel();
      },
    },
  ];
  // The cap is enforced in normalizeChannelList, so an add past it would be
  // silently dropped; the menu stops offering it instead.
  const atLimit = watchlist.length >= IDLE_WATCHLIST_LIMIT;
  if (channel && (listed || !atLimit)) {
    items.push(
      listed
        ? {
            label: message("inPageRemoveFromWatchlist", "Remove $1 from the watchlist", channel),
            run: () => {
              void changeWatchlist("remove", channel);
            },
          }
        : {
            label: message("inPageAddToWatchlist", "Add $1 to the watchlist", channel),
            run: () => {
              void changeWatchlist("add", channel);
            },
          },
    );
  }

  const buttons = items.map((item, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.setAttribute("role", "menuitem");
    row.dataset.menuIndex = String(index);
    row.textContent = item.label;
    row.style.cssText = [
      "all:unset",
      "box-sizing:border-box",
      "display:block",
      "width:100%",
      "cursor:pointer",
      "padding:7px 9px",
      "border-radius:7px",
      "white-space:nowrap",
      "overflow:hidden",
      "text-overflow:ellipsis",
    ].join(";");
    row.addEventListener("mouseenter", () => {
      row.style.background = CHROME_HOVER;
    });
    row.addEventListener("mouseleave", () => {
      row.style.background = "transparent";
    });
    row.addEventListener("click", () => {
      item.run();
      closeMenu();
    });
    return row;
  });
  for (const row of buttons) menu.append(row);

  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeMenu();
      button?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const current = buttons.findIndex((row) => row === document.activeElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = (current + step + buttons.length) % buttons.length;
    buttons[next]?.focus();
  });

  document.body.append(menu);
  const anchor = button.getBoundingClientRect();
  menu.style.top = `${Math.round(anchor.bottom + 6)}px`;
  menu.style.left = `${Math.round(Math.max(8, Math.min(anchor.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)))}px`;
  syncExpanded();
  buttons[0]?.focus();
  // The opening click has already passed document capture. Register now
  // so closeMenu can always remove the listener, even in the same turn.
  document.addEventListener("click", onDocumentClick, true);
}

function onDocumentClick(event: MouseEvent): void {
  if (!menu) return;
  const target = event.target;
  if (target instanceof Node && (menu.contains(target) || button?.contains(target))) return;
  closeMenu();
}

function closeMenu(): void {
  document.removeEventListener("click", onDocumentClick, true);
  menu?.remove();
  menu = undefined;
  syncExpanded();
}

async function readWatchlist(): Promise<string[]> {
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  const settings = stored[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
  const block = settings?.platform?.[platform] as Record<string, unknown> | undefined;
  const channels = block?.watchlistChannels ?? block?.idleWatchlistChannels;
  return Array.isArray(channels) ? channels : [];
}

// Sent as one add or remove, which the background applies to the list it has
// stored when it saves. The menu's copy of the list is only as fresh as the
// moment it opened: writing that copy back would undo anything the popup
// changed since. Going through the background also keeps normalization and
// the scheduler tick; writing storage.local directly would skip both.
async function changeWatchlist(action: "add" | "remove", channel: string): Promise<void> {
  await browser.runtime
    .sendMessage({ type: "updateIdleWatchlist", platform, channel, action })
    .catch(() => undefined);
}

// Twitch and Kick are both client-rendered: navigating re-renders the nav and
// drops anything inserted into it. Re-inserting on mutation is what keeps the
// button alive across route changes without polling.
function watchAnchor(): void {
  anchorObserver?.disconnect();
  // A connected button needs no layout read on unrelated page mutations.
  // ResizeObserver catches the nav being hidden without detaching the button.
  // Watch hidden containers too, including a page that started in theatre mode.
  // Ignore initial zero-size notifications while waiting for a visible anchor.
  anchorSize = new ResizeObserver((entries) => {
    if (placed || entries.some(({ contentRect }) => contentRect.width || contentRect.height))
      queueEnsureButton();
  });
  const anchors = NAV_SELECTORS[platform];
  anchorObserver = new MutationObserver((records) => {
    if (queuedEnsureButton) return;
    if (placed) {
      if (!button?.isConnected) queueEnsureButton();
      return;
    }
    for (const record of records) {
      if (record.target instanceof Element && record.target.matches(anchors))
        return queueEnsureButton();
      for (const node of record.addedNodes) {
        if (node instanceof Element && (node.matches(anchors) || node.querySelector(anchors)))
          return queueEnsureButton();
      }
    }
  });
  anchorObserver.observe(document.body, { childList: true, subtree: true });
}

// Coalesced because the check is no longer free. It reads layout, and whenever
// no anchor is rendered — Kick's theatre mode collapses both of its navs —
// there is no placed button to short-circuit on, so it would otherwise run
// against every chat message.
let queuedEnsureButton: ReturnType<typeof setTimeout> | undefined;
function queueEnsureButton(): void {
  if (queuedEnsureButton || !enabled) return;
  queuedEnsureButton = setTimeout(() => {
    queuedEnsureButton = undefined;
    if (enabled) ensureButton();
  }, 250);
}

/* ------------------------------------------------------------ panel window */

async function togglePanel(): Promise<void> {
  if (panel) closePanel();
  else await openPanel();
  await saveUi({ open: Boolean(panel) });
}

async function openPanel(): Promise<void> {
  if (panel) return;
  const heard = scaleChanges;
  const [ui, stored] = await Promise.all([readUi(), browser.storage.local.get(APPEARANCE_KEY)]);
  if (!enabled || panel) return;
  if (scaleChanges === heard) scale = popupScaleOf(stored[APPEARANCE_KEY]);

  panel = document.createElement("div");
  panel.id = PANEL_ID;
  panel.style.cssText = [
    "position:fixed",
    "z-index:2147483647",
    "border-radius:12px",
    "overflow:hidden",
    "box-shadow:0 16px 48px rgba(0,0,0,.45)",
    // Required for light-dark() below to resolve at all.
    "color-scheme:light dark",
    `background:${PANEL_SURFACE}`,
  ].join(";");

  const titlebar = document.createElement("div");
  titlebar.style.cssText = [
    "display:flex",
    "align-items:center",
    "justify-content:space-between",
    `height:${TITLEBAR_HEIGHT}px`,
    "padding:0 6px 0 12px",
    "cursor:grab",
    `background:${CHROME_SURFACE}`,
    `color:${CHROME_TEXT}`,
    "font:600 12px/1 system-ui,sans-serif",
    "user-select:none",
  ].join(";");

  const title = document.createElement("span");
  title.textContent = "Lurkloot";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "×";
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.style.cssText = [
    "all:unset",
    "cursor:pointer",
    "display:inline-flex",
    "align-items:center",
    "justify-content:center",
    "width:24px",
    "height:24px",
    "border-radius:6px",
    "font:400 18px/1 system-ui,sans-serif",
    `color:${CHROME_MUTED}`,
  ].join(";");
  close.addEventListener("mouseenter", () => {
    close.style.background = CHROME_HOVER;
  });
  close.addEventListener("mouseleave", () => {
    close.style.background = "";
  });
  close.addEventListener("click", () => {
    void togglePanel();
  });
  titlebar.append(title, close);

  // `src` is assigned here rather than at page load: this is the point where
  // the user has actually asked for the panel, and it is what keeps the popup
  // bundle off every page view.
  frame = document.createElement("iframe");
  frame.title = "Lurkloot";
  frame.src = browser.runtime.getURL("/inpagePanel.html");
  frame.style.cssText = ["border:0", "display:block", "color-scheme:normal"].join(";");

  panel.append(titlebar, frame);
  document.body.append(panel);
  fitPanel();

  position(ui?.left, ui?.top);
  makeDraggable(titlebar);
  applyVisibility();
  syncExpanded();
}

function closePanel(): void {
  panel?.remove();
  panel = undefined;
  frame = undefined;
  syncExpanded();
}

function applyVisibility(): void {
  const hidden = Boolean(document.fullscreenElement);
  if (panel) panel.style.display = hidden ? "none" : "";
  if (button) button.style.visibility = hidden ? "hidden" : "";
}

function position(left: number | undefined, top: number | undefined): void {
  if (!panel) return;
  if (left === undefined || top === undefined) {
    // Opens under the top-right nav, near the button that summoned it.
    panel.style.right = `${EDGE_MARGIN}px`;
    panel.style.top = `${DEFAULT_TOP}px`;
    return;
  }
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
  clampIntoViewport();
}

// A larger popup size never pushes the panel past the window: past the room
// there is, the popup fits what it gets, as it does at 100%.
function panelWidth(): number {
  const room = window.innerWidth - 2 * EDGE_MARGIN;
  const scaled = Math.max(PANEL_MIN_WIDTH * scale, Math.min(PANEL_WIDTH * scale, room));
  return Math.max(PANEL_MIN_WIDTH, Math.min(scaled, room));
}

// A panel the user has not moved cannot be clamped, so its room is measured
// from where it opens. A moved one is clamped back into the window.
function panelHeight(): number {
  const top = panel?.style.left ? EDGE_MARGIN : DEFAULT_TOP;
  const room = window.innerHeight - top - EDGE_MARGIN - TITLEBAR_HEIGHT;
  return Math.max(PANEL_HEIGHT, Math.min(PANEL_HEIGHT * scale, room));
}

function fitPanel(): void {
  const width = `${panelWidth()}px`;
  if (panel) panel.style.width = width;
  if (frame) {
    frame.style.width = width;
    frame.style.height = `${panelHeight()}px`;
  }
}

// A stored position can land off-screen after a resize or a monitor change.
function clampIntoViewport(): void {
  if (!panel || !panel.style.left) return;
  const rect = panel.getBoundingClientRect();
  const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - rect.width - EDGE_MARGIN);
  const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - rect.height - EDGE_MARGIN);
  panel.style.left = `${Math.min(Math.max(EDGE_MARGIN, rect.left), maxLeft)}px`;
  panel.style.top = `${Math.min(Math.max(EDGE_MARGIN, rect.top), maxTop)}px`;
}

function makeDraggable(handle: HTMLElement): void {
  let origin: { x: number; y: number; left: number; top: number } | undefined;

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !panel) return;
    if ((event.target as HTMLElement).closest("button")) return;
    const rect = panel.getBoundingClientRect();
    origin = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    handle.setPointerCapture(event.pointerId);
    handle.style.cursor = "grabbing";
    // The iframe must not swallow the pointer stream the moment the cursor
    // crosses over it; pointer events inside a frame never reach this document.
    if (frame) frame.style.pointerEvents = "none";
    // Anchor to left/top for the whole drag, so the right/top default does not
    // fight the coordinates being written.
    panel.style.right = "";
    panel.style.left = `${rect.left}px`;
    panel.style.top = `${rect.top}px`;
  });

  handle.addEventListener("pointermove", (event) => {
    if (!origin || !panel) return;
    panel.style.left = `${origin.left + event.clientX - origin.x}px`;
    panel.style.top = `${origin.top + event.clientY - origin.y}px`;
  });

  const end = (event: PointerEvent) => {
    if (!origin || !panel) return;
    origin = undefined;
    handle.releasePointerCapture(event.pointerId);
    handle.style.cursor = "grab";
    if (frame) frame.style.pointerEvents = "";
    clampIntoViewport();
    void saveUi({ left: parseFloat(panel.style.left), top: parseFloat(panel.style.top) });
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}

/* ------------------------------------------------------------- persistence */

async function readUi(): Promise<PanelUiState | undefined> {
  return (await browser.storage.local.get(UI_STATE_KEY))[UI_STATE_KEY] as PanelUiState | undefined;
}

async function saveUi(patch: PanelUiState): Promise<void> {
  await browser.storage.local.set({ [UI_STATE_KEY]: { ...(await readUi()), ...patch } });
}
