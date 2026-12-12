// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createDemoPopupAdapter } from "@lurkloot/popup-ui";
import { ThemePicker, ThemeProvider } from "../../popup-ui/src/themes/appearance";
import { normalizePreferences, resolveTheme, themes } from "../../popup-ui/src/themes/registry";

it("accepts only built-in IDs for the right scheme and falls back independently", () => {
  expect(new Set(themes.map((theme) => theme.id)).size).toBe(themes.length);
  expect(normalizePreferences({ mode: "auto", light: "nord", dark: "removed" })).toEqual({
    mode: "system",
    light: "light",
    dark: "dark",
  });
  for (const theme of themes) {
    const preferences = normalizePreferences({ [theme.scheme]: theme.id });
    expect(resolveTheme(preferences, theme.scheme === "dark")).toBe(theme);
    expect(resolveTheme({ ...preferences, mode: theme.scheme }, theme.scheme !== "dark")).toBe(
      theme,
    );
  }
});

it("persists both choices locally, follows OS changes and cleans up the document", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  const adapter = createDemoPopupAdapter();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (key: string) =>
    act(async () => {
      root.render(
        <ThemeProvider key={key} adapter={adapter}>
          <ThemePicker />
        </ThemeProvider>,
      );
    });
  const click = (name: string) =>
    act(async () => {
      const button = Array.from(container.querySelectorAll("button")).find(
        (item) => item.textContent === name,
      );
      expect(button).toBeDefined();
      button?.click();
    });
  const doc = document.documentElement;
  try {
    await render("first");
    const groups = container.querySelectorAll("details:last-of-type section");
    expect(groups[0]?.querySelector("[data-art]")).toBeNull();
    expect(
      Array.from(groups[1]!.querySelectorAll("[data-art]"), (node) =>
        node.getAttribute("data-art"),
      ),
    ).toEqual(["sunset", "blocks", "industrial"]);
    await click("Catppuccin Latte");
    await click("Vice City");
    expect(doc.dataset.theme).toBe("latte");
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    });
    expect(doc.dataset.theme).toBe("vice-city");
    expect(doc.dataset.decoration).toBe("sunset");
    await click("themeAlwaysLight");
    await render("second");
    expect(doc.dataset.theme).toBe("latte");
    expect(doc.dataset.decoration).toBeUndefined();
    await click("themeSystem");
    expect(doc.dataset.theme).toBe("vice-city");
    expect(await adapter.getStorage("popup:appearance")).toEqual({
      "popup:appearance": { mode: "system", light: "latte", dark: "vice-city" },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(doc.dataset.theme).toBeUndefined();
  expect(doc.style.getPropertyValue("--theme-accent")).toBe("");
});
