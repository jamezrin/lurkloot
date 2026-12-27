// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoPopupAdapter,
  DEFAULT_HOST_CAPABILITIES,
  Popup,
  screenshotVariant,
  type PopupAdapter,
  type PopupHostCapabilities,
  type PopupWindowFrame,
} from "@lurkloot/ui";
import type { WatchSourceId } from "@lurkloot/shared/models";
import { HostCapabilitiesContext } from "../../ui/src/hostCapabilities";
import { WatchSourcePriority } from "../../ui/src/watchSourcePriority";
import { withTwitchExtensionsOn } from "./helpers/demoExtensions";

// These tests drive Fortnite as a second provider, so it is un-retired here.
// twitchExtensionRetirement.test.ts covers the retirement itself.
vi.mock("@lurkloot/shared/watchSources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lurkloot/shared/watchSources")>()),
  isTwitchExtensionProviderRetired: () => false,
}));

// What a UI over the headless CLI supports: no tabs, no Twitch Extension
// providers, no credential export, none of the extension's own preferences and
// no activity history, but its own language. Declared here, not in @lurkloot/ui,
// because the CLI host owns that answer (packages/app-ui declares the same).
const CLI_CAPABILITIES: PopupHostCapabilities = {
  tabs: false,
  twitchExtensions: false,
  credentialExport: false,
  extensionPreferences: false,
  language: true,
  activityHistory: false,
  notificationChannels: true,
  accountSettings: false,
};

// Settings that depend on a capability, by message key. Labels render as
// their keys, so the assertions do not depend on the English copy.
const TAB_KEYS = [
  "tablessTitle",
  "autoCloseTabsTitle",
  "muteTabsTitle",
  "keepVideosUnmutedTitle",
  "adFocusTitle",
  "pauseManualTitle",
  "tablessFallbackFailureLimitTitle",
  "kickPageContextRecoverySuccessesTitle",
];
const PREFERENCE_KEYS = [
  "autoStartTitle",
  "hideTipsTitle",
  "inPagePanelTitle",
  "diagnosticLoggingTitle",
];

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

async function mountPopup(
  hostCapabilities: PopupHostCapabilities | undefined,
  view: "settings" | "nopixel" | "queue" = "settings",
  windowFrame?: PopupWindowFrame,
): Promise<HTMLElement> {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = withTwitchExtensionsOn(createDemoPopupAdapter());
  const adapter: PopupAdapter = {
    ...demo,
    getMessage: (key) => `[${key}]`,
    requestTwitchExtensionPermission: async () => true,
    exportCredentials: vi.fn(),
    ...(hostCapabilities ? { hostCapabilities } : {}),
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <Popup
        adapter={adapter}
        initialState={{ preview: true, variant: screenshotVariant("settings"), view }}
        windowFrame={windowFrame}
      />,
    );
    await Promise.resolve();
  });
  return container;
}

// The first watch order on the page is Twitch's; Kick's follows in its section.
function shownSources(container: Element): string[] {
  const list = container.querySelector("ol:has([data-watch-source])");
  return [...(list?.querySelectorAll("[data-watch-source]") ?? [])].map(
    (item) => item.getAttribute("data-watch-source") ?? "",
  );
}

describe("popup host capabilities", () => {
  it("defaults to every capability, the extension's own", () => {
    expect(DEFAULT_HOST_CAPABILITIES).toEqual({
      tabs: true,
      twitchExtensions: true,
      credentialExport: true,
      extensionPreferences: true,
      language: true,
      activityHistory: true,
      notificationChannels: false,
      accountSettings: false,
    });
  });

  it.each([
    ["popup", undefined],
    ["window", {}],
  ])("does not say whose settings they are in the extension's %s frame", async (_, frame) => {
    const container = await mountPopup(undefined, "settings", frame);
    const marks = "[data-settings-scope], [data-settings-scope-hint], [data-settings-scope-badge]";
    expect(container.querySelector(marks)).toBeNull();
    // Their reset is the factory one.
    expect(container.textContent).not.toContain("settingsResetTitle");
    // Both platforms' settings, and everyone's, are on the one page.
    for (const id of ["general.drops", "general.notifications", "twitch", "kick"])
      expect(container.querySelector(`[id="settings-section-${id}"]`), id).not.toBeNull();

    const input = container.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "autoClaim",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[id="settings-section-twitch.rows"]')).not.toBeNull();
    expect(container.querySelector('[id="settings-section-kick.rows"]')).not.toBeNull();
    expect(container.querySelector(marks)).toBeNull();
  });

  it("shows every host-dependent control when the host declares none", async () => {
    const container = await mountPopup(undefined);
    const text = container.textContent ?? "";

    for (const key of [
      ...TAB_KEYS,
      ...PREFERENCE_KEYS,
      "settingsLanguageTitle",
      "cliExportButton",
    ]) {
      expect(text, key).toContain(`[${key}]`);
    }
    expect(container.querySelector('[id="settings-section-general.farmingTabs"]')).not.toBeNull();
    expect(container.querySelector('[id="settings-section-twitch.extensions"]')).not.toBeNull();
    expect(container.querySelector('button[data-view="nopixel"]')).not.toBeNull();
    expect(container.querySelector('button[data-view="fortnite"]')).not.toBeNull();
    expect(container.querySelector('button[data-view="alienware"]')).not.toBeNull();
    expect(shownSources(container)).toEqual([
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
      "watchlist",
    ]);
    // The extensions send to no notification channel, so their settings are CLI-only.
    expect(text).not.toContain("[notificationChannelDiscordTitle]");
    expect(container.querySelector("[data-notification-channel]")).toBeNull();
  });

  it("leaves out tab, mute, tabless, Twitch Extension and credential controls for a CLI host", async () => {
    const container = await mountPopup(CLI_CAPABILITIES);
    const text = container.textContent ?? "";

    for (const key of [...TAB_KEYS, ...PREFERENCE_KEYS, "cliExportButton", "cliExportTitle"]) {
      expect(text, key).not.toContain(`[${key}]`);
    }
    // Hidden, not disabled: the group and its rows are not in the DOM at all.
    expect(container.querySelector('[id="settings-section-general.farmingTabs"]')).toBeNull();
    expect(container.querySelector('[id="settings-section-twitch.extensions"]')).toBeNull();
    expect(container.querySelector('[data-rail-group="navExtensions"]')).toBeNull();
    expect(container.querySelector('button[data-view="nopixel"]')).toBeNull();
    expect(container.querySelector('button[data-view="fortnite"]')).toBeNull();
    expect(shownSources(container)).toEqual(["drops", "watchlist"]);

    // What the CLI does support is still there, the language among it.
    expect(text).toContain("[settingsLanguageTitle]");
    expect(text).toContain("[autoClaimTitle]");
    expect(text).toContain("[schedulerIntervalTitle]");
    expect(text).toContain("[alwaysEnterChatTitle]");
    expect(text).toContain("[notificationChannelDiscordTitle]");
  });

  it("guards the language picker with its own capability", async () => {
    const container = await mountPopup({ ...CLI_CAPABILITIES, language: false });
    expect(container.textContent).not.toContain("[settingsLanguageTitle]");
    expect(container.textContent).toContain("[autoClaimTitle]");
  });

  it("sends a Twitch Extension view the host cannot show to the Queue", async () => {
    const container = await mountPopup(CLI_CAPABILITIES, "nopixel");

    expect(container.querySelector('button[data-view="queue"]')?.getAttribute("aria-current")).toBe(
      "page",
    );
    expect(container.querySelector('section[aria-label="NoPixelV"]')).toBeNull();
  });
});

describe("Queue tips with host capabilities", () => {
  // Tips are an extension preference: a host without it has no setting to
  // turn them off, and some of them describe tab farming.
  it("shows the tips banner only to a host with extension preferences", async () => {
    const extension = await mountPopup(undefined, "queue");
    expect(extension.textContent).toMatch(/\[tip[A-Z]/);
    act(() => root?.unmount());
    root = undefined;

    const cli = await mountPopup(CLI_CAPABILITIES, "queue");
    expect(cli.querySelector('button[data-view="queue"]')?.getAttribute("aria-current")).toBe(
      "page",
    );
    expect(cli.textContent).not.toMatch(/\[tip[A-Z]/);
  });
});

describe("watch order with hidden sources", () => {
  function mountOrder(value: WatchSourceId[]) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onChange = vi.fn();
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(
        <HostCapabilitiesContext.Provider value={CLI_CAPABILITIES}>
          <WatchSourcePriority platform="twitch" value={value} onChange={onChange} />
        </HostCapabilitiesContext.Provider>,
      );
    });
    return { container, onChange };
  }

  function moveButton(container: Element, source: WatchSourceId, index: 0 | 1) {
    return container.querySelectorAll<HTMLButtonElement>(
      `li[data-watch-source="${source}"] button`,
    )[index];
  }

  it("keeps hidden sources in place when a listed one moves past them", () => {
    const { container, onChange } = mountOrder([
      "drops",
      "nopixel",
      "fortnite",
      "alienware",
      "watchlist",
    ]);

    expect(shownSources(container)).toEqual(["drops", "watchlist"]);
    // The last listed row cannot move down, though hidden rows follow none.
    expect(moveButton(container, "watchlist", 1).disabled).toBe(true);

    act(() => moveButton(container, "watchlist", 0).click());
    expect(onChange).toHaveBeenCalledWith([
      "watchlist",
      "nopixel",
      "fortnite",
      "alienware",
      "drops",
    ]);
  });
});
