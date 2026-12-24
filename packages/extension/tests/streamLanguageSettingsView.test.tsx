// @vitest-environment happy-dom
// The menus are Base UI selects, which need real mouse and keyboard events.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamLanguage } from "@lurkloot/shared/streamLanguages";
import { I18nContext } from "../../ui/src/context";
import { PreferredStreamLanguagesRow } from "../../ui/src/streamLanguageSettings";
import en from "../../locales/messages/en.json";
import zhCN from "../../locales/messages/zh_CN.json";

type Messages = Record<string, { message: string }>;
const translator = (messages: Messages) => (key: string, value?: string | string[]) =>
  (messages[key]?.message ?? key).replace("$1", String(value));
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount(languages: StreamLanguage[], locale = "en", messages: Messages = en) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn();
  const t = translator(messages);
  act(() => {
    root = createRoot(document.getElementById("app")!);
    root.render(
      <I18nContext.Provider value={{ t, dir: "ltr", locale }}>
        <PreferredStreamLanguagesRow languages={languages} onChange={onChange} />
      </I18nContext.Provider>,
    );
  });
  const menus = () => [...document.querySelectorAll<HTMLElement>("[role=combobox]")];
  const open = (place: number) => {
    const trigger = menus()[place - 1]!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      trigger.click();
    });
    return [...document.querySelectorAll<HTMLElement>("[role=option]")];
  };
  const pick = async (place: number, value: string) => {
    const option = open(place).find((entry) => entry.dataset.value === value)!;
    await act(async () => {
      option.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      option.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      option.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return { onChange, menus, open, pick };
}

describe("preferred stream languages control", () => {
  it("shows a menu per language and an empty one while there is room", () => {
    expect(mount([]).menus()).toHaveLength(1);
    act(() => root?.unmount());
    const { menus } = mount(["fr", "es"]);
    expect(menus().map((menu) => menu.textContent)).toEqual(["French", "Spanish", "None"]);
    expect(menus().map((menu) => menu.getAttribute("aria-label"))).toEqual([
      "Preferred language 1",
      "Preferred language 2",
      "Preferred language 3",
    ]);
    act(() => root?.unmount());
    expect(mount(["fr", "es", "de"]).menus()).toHaveLength(3);
  });

  it("names the languages in the popup's language", () => {
    const { menus } = mount(["ja", "zh-HK"], "pt_BR");
    expect(menus()[0]!.textContent).toBe("Japonês");
  });

  it("names American Sign Language where the browser cannot", () => {
    expect(mount(["ase"], "zh_CN", zhCN).menus()[0]!.textContent).toBe("美国手语");
  });

  it.each([
    ["adds", 3, "de", ["fr", "es", "de"]],
    ["replaces", 1, "ja", ["ja", "es"]],
    ["removes", 1, "none", ["es"]],
    ["moves a listed one last with", 3, "fr", ["es", "fr"]],
  ] as const)("%s a language", async (_name, place, value, expected) => {
    const view = mount(["fr", "es"]);
    await view.pick(place, value);
    expect(view.onChange.mock.calls).toEqual([[expected]]);
  });

  it("swaps two places when a language is picked again", async () => {
    const view = mount(["fr", "es", "de"]);
    await view.pick(1, "de");
    expect(view.onChange).toHaveBeenLastCalledWith(["de", "es", "fr"]);
  });
});
