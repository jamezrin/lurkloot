// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { COLLAPSED_SETTINGS_SECTIONS_KEY } from "../../ui/src/constants";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { scrollIntoPanel } from "../../ui/src/primitives";
import { SettingsView } from "../../ui/src/settings";
import type { PopupAdapter } from "../../ui/src/types";

// What the page looked like each time Settings scrolled to a target.
let scrolls: { target: string | undefined; expanded: Record<string, boolean> }[] = [];

vi.mock("../../ui/src/primitives", async (load) => ({
  ...(await load<typeof import("../../ui/src/primitives")>()),
  scrollIntoPanel: vi.fn((element?: Element | null) => {
    scrolls.push({ target: element?.id, expanded: expandedSections() });
  }),
}));

function header(id: string): HTMLButtonElement {
  return document
    .getElementById(`settings-section-${id}`)!
    .querySelector<HTMLButtonElement>("header button[aria-expanded]")!;
}

function expandedSections(): Record<string, boolean> {
  return Object.fromEntries(
    ["general.drops", "twitch", "twitch.extensions", "kick"]
      .filter((id) => document.getElementById(`settings-section-${id}`))
      .map((id) => [id, header(id).getAttribute("aria-expanded") === "true"]),
  );
}

const allFolded = { "general.drops": true, twitch: true, "twitch.extensions": true, kick: true };
const i18n = { t: (key: string) => key, dir: "ltr" as const, locale: "en" };
let root: Root | undefined;
let storage: Record<string, unknown>;
let adapter: PopupAdapter;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = "<div id=app></div>";
  scrolls = [];
  storage = { [COLLAPSED_SETTINGS_SECTIONS_KEY]: allFolded };
  adapter = {
    getStorage: vi.fn(async () => ({ ...storage })),
    patchStorage: vi.fn(async (key: string, fields: Record<string, unknown>) => {
      storage[key] = { ...(storage[key] as object), ...fields };
    }),
  } as unknown as PopupAdapter;
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  vi.mocked(scrollIntoPanel).mockClear();
});

async function render(
  focusGroupId?: string,
  viewedAccount?: { platform: "twitch" | "kick" },
): Promise<void> {
  await act(async () => {
    root!.render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={i18n}>
          <SettingsView
            suggestions={{ twitch: [], kick: [] }}
            onSearchCategories={async () => []}
            settings={DEFAULT_SETTINGS}
            onSettingsChange={async () => undefined}
            onExtensionEnabledChange={async () => true}
            exportConfirmationResetKey={0}
            {...(focusGroupId ? { focusGroupId } : {})}
            {...(viewedAccount ? { viewedAccount } : {})}
          />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  });
}

describe("opening Settings at a group with sections folded", () => {
  it("opens the group's section and scrolls once the others have folded", async () => {
    await render("twitch.watchSourcePriority");
    expect(scrolls).toEqual([
      {
        target: "settings-group-twitch.watchSourcePriority",
        expanded: { "general.drops": false, twitch: true, "twitch.extensions": false, kick: false },
      },
    ]);
    // Opening it is for this visit: the stored state is the user's.
    expect(adapter.patchStorage).not.toHaveBeenCalled();
  });

  it("does the same on the page of one account", async () => {
    await render("twitch.watchSourcePriority", { platform: "twitch" });
    expect(scrolls).toEqual([
      {
        target: "settings-group-twitch.watchSourcePriority",
        expanded: { "general.drops": false, twitch: true, "twitch.extensions": false },
      },
    ]);
  });

  it("opens a target that is itself a section", async () => {
    await render("general.drops");
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]).toMatchObject({
      target: "settings-section-general.drops",
      expanded: { "general.drops": true, twitch: false },
    });
  });

  it("opens the next target when the link changes while Settings is open", async () => {
    await render("twitch.watchSourcePriority");
    act(() => header("twitch").click());
    await render("kick.watchSourcePriority");
    expect(scrolls.at(-1)).toMatchObject({
      target: "settings-group-kick.watchSourcePriority",
      expanded: { twitch: false, kick: true },
    });
  });

  it("still scrolls when the stored state cannot be read", async () => {
    vi.mocked(adapter.getStorage).mockRejectedValue(new Error("unavailable"));
    await render("twitch.watchSourcePriority");
    expect(scrolls.map(({ target }) => target)).toEqual([
      "settings-group-twitch.watchSourcePriority",
    ]);
  });

  it("stores only the section the user toggles", async () => {
    await render();
    expect(scrolls).toEqual([]);
    expect(expandedSections()).toEqual({
      "general.drops": false,
      twitch: false,
      "twitch.extensions": false,
      kick: false,
    });
    await act(async () => header("kick").click());
    expect(expandedSections().kick).toBe(true);
    expect(storage[COLLAPSED_SETTINGS_SECTIONS_KEY]).toEqual({ ...allFolded, kick: false });
  });
});
