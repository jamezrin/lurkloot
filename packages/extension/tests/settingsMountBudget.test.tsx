// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { I18nContext, PopupRuntimeContext } from "../../popup-ui/src/context";
import { FIRST_PAINT_SETTINGS, SettingsView } from "../../popup-ui/src/settings";
import type { PopupAdapter } from "../../popup-ui/src/types";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const t = (key: string) => key;
const i18n = { t, dir: "ltr" as const, locale: "en" };

// The page's top-level sections, in order, and its settings rows, per commit.
type Commit = { sections: string[]; rows: number };

function mount(props: { focusGroupId?: string } = {}) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  const snapshot = (): Commit => ({
    sections: [...container.querySelectorAll<HTMLElement>("section[id^='settings-section-']")]
      .filter((section) => !section.parentElement?.closest("section[id^='settings-section-']"))
      .map((section) => section.id.replace("settings-section-", "")),
    rows: container.querySelectorAll(".divide-y > *").length,
  });
  const commits: Commit[] = [];
  act(() => {
    root = createRoot(container);
    root.render(
      <PopupRuntimeContext.Provider value={{ adapter: {} as PopupAdapter, preview: true }}>
        <I18nContext.Provider value={i18n}>
          <Profiler id="settings" onRender={() => commits.push(snapshot())}>
            <SettingsView
              suggestions={{ twitch: [], kick: [] }}
              onSearchCategories={async () => []}
              settings={DEFAULT_SETTINGS}
              onSettingsChange={async () => undefined}
              onReset={async () => undefined}
              exportConfirmationResetKey={0}
              version="1.2.3"
              {...props}
            />
          </Profiler>
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  });
  return { container, commits, snapshot };
}

describe("settings mount budget", () => {
  it("paints the first rows, then mounts every section", () => {
    const { commits, snapshot } = mount();
    const first = commits[0]!;
    // The general groups lead the page; nothing past the first screenful is
    // mounted yet.
    expect(first.sections[0]).toBe("general.appearance");
    expect(first.rows).toBeLessThanOrEqual(FIRST_PAINT_SETTINGS);
    for (const later of ["kick", "general.advanced", "actions", "about"])
      expect(first.sections).not.toContain(later);

    const settled = snapshot();
    expect(settled.sections).toEqual(
      expect.arrayContaining([
        ...first.sections,
        "twitch",
        "kick",
        "general.advanced",
        "actions",
        "about",
      ]),
    );
    expect(settled.sections.indexOf("twitch")).toBeLessThan(settled.sections.indexOf("kick"));
    expect(settled.rows).toBeGreaterThan(first.rows * 3);
  });

  it("mounts every section at once when a group is to be scrolled to", () => {
    const { commits } = mount({ focusGroupId: "kick" });
    // The scroll runs after the first commit, so the target is in it.
    expect(commits[0]!.sections).toEqual(
      expect.arrayContaining(["twitch", "kick", "general.advanced", "actions", "about"]),
    );
  });

  it("still shows every search match", () => {
    const { container, snapshot } = mount();
    const all = snapshot().rows;
    const input = container.querySelector<HTMLInputElement>("input[type='search']")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "e");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // A one-letter query matches most rows, more than the first screenful.
    expect(snapshot().rows).toBeGreaterThan(FIRST_PAINT_SETTINGS);
    expect(snapshot().rows).toBeLessThanOrEqual(all);
  });
});
