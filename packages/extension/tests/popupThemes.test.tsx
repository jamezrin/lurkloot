// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { POPUP_SCALES } from "@lurkloot/shared/preferences";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import { ThemePicker, ThemeProvider, usePopupScalable } from "../../ui/src/themes/appearance";
import { normalizePreferences, resolveTheme, themes } from "../../ui/src/themes/registry";

it("accepts only built-in IDs for the right scheme and falls back independently", () => {
  expect(new Set(themes.map((theme) => theme.id)).size).toBe(themes.length);
  expect(normalizePreferences({ mode: "auto", light: "nord", dark: "removed" })).toEqual({
    mode: "system",
    light: "light",
    dark: "dark",
    popupScale: 1,
  });
  for (const theme of themes) {
    const preferences = normalizePreferences({ [theme.scheme]: theme.id });
    expect(resolveTheme(preferences, theme.scheme === "dark")).toBe(theme);
    expect(resolveTheme({ ...preferences, mode: theme.scheme }, theme.scheme !== "dark")).toBe(
      theme,
    );
  }
});

it("accepts only the offered popup sizes", () => {
  for (const scale of POPUP_SCALES)
    expect(normalizePreferences({ popupScale: scale }).popupScale).toBe(scale);
  for (const popupScale of [0, 3, "1.25", null, "1; zoom: 9"])
    expect(normalizePreferences({ popupScale }).popupScale).toBe(1);
});

it("puts the popup size on the document, unless a page draws the popup", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const adapter = createDemoPopupAdapter();
  await adapter.setStorage({ "popup:appearance": { popupScale: 1.25 } });
  const size = () => document.documentElement.style.getPropertyValue("--popup-scale");
  const root = createRoot(document.createElement("div"));
  let scalable: boolean | undefined;
  const Probe = () => {
    scalable = usePopupScalable();
    return null;
  };
  const render = (themeRoot?: HTMLElement) =>
    act(async () => {
      root.render(
        <ThemeProvider key={String(!themeRoot)} adapter={adapter} root={themeRoot}>
          <Probe />
        </ThemeProvider>,
      );
    });
  try {
    await render();
    expect([size(), scalable]).toEqual(["1.25", true]);
    await render(document.createElement("div"));
    expect([size(), scalable]).toEqual(["", false]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("follows a change made in another open surface, keeping its own unsaved choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  const listeners: ((value: unknown) => void)[] = [];
  const adapter = {
    ...createDemoPopupAdapter(),
    // The local edit is never confirmed, so it stays this surface's own.
    patchStorage: () => new Promise<void>(() => {}),
    watchStorage: (_key: string, listener: (value: unknown) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const doc = document.documentElement;
  try {
    await act(async () => {
      root.render(
        <ThemeProvider adapter={adapter}>
          <ThemePicker />
        </ThemeProvider>,
      );
    });
    const heard = (value: unknown) =>
      act(async () => {
        for (const listener of listeners) listener(value);
      });
    await heard({ popupScale: 1.5 });
    expect(doc.style.getPropertyValue("--popup-scale")).toBe("1.5");
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((item) => item.textContent === "Catppuccin Latte")!
        .click();
    });
    expect(doc.dataset.theme).toBe("latte");
    await heard({ light: "light", popupScale: 1.1 });
    expect([doc.dataset.theme, doc.style.getPropertyValue("--popup-scale")]).toEqual([
      "latte",
      "1.1",
    ]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(listeners).toEqual([]);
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
    ).toEqual(themes.flatMap((theme) => (theme.decoration ? [theme.decoration] : [])));
    await click("Catppuccin Latte");
    await click("Vice City");
    expect(doc.dataset.theme).toBe("latte");
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    });
    expect(doc.dataset.theme).toBe("vice-city");
    expect(doc.dataset.decoration).toBe("sunset");
    for (const theme of themes.filter((theme) => theme.decoration?.startsWith("scene-"))) {
      await click(theme.name);
      expect(doc.dataset.theme).toBe(theme.id);
      expect(doc.dataset.decoration).toBe(theme.decoration);
    }
    await click("Vice City");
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

it("themes only the element a host hands it, and leaves the document alone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const adapter = createDemoPopupAdapter();
  await adapter.setStorage({
    "popup:appearance": { mode: "dark", light: "light", dark: "vice-city" },
  });
  const doc = document.documentElement;
  // The guide sets this one itself; a popup drawn in the page must not take it.
  doc.dataset.theme = "dark";
  const themeRoot = document.createElement("div");
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => {
      root.render(
        <ThemeProvider adapter={adapter} root={themeRoot}>
          <ThemePicker />
        </ThemeProvider>,
      );
    });
    expect(themeRoot.dataset).toMatchObject({
      scheme: "dark",
      theme: "vice-city",
      decoration: "sunset",
    });
    expect({ ...doc.dataset }).toEqual({ theme: "dark" });
    expect(doc.style.getPropertyValue("--theme-accent")).toBe("");
    act(() => root.unmount());
    expect({ ...themeRoot.dataset }).toEqual({});
    expect({ ...doc.dataset }).toEqual({ theme: "dark" });
  } finally {
    delete doc.dataset.theme;
    vi.unstubAllGlobals();
  }
});

it("bundles a distinct scene for each new immersive theme and its picker sample", () => {
  const base = "../ui/src/themes/";
  const css = readFileSync(base + "collection.css", "utf8");
  const collection = themes.filter((theme) => theme.decoration?.startsWith("scene-"));
  expect(collection).toHaveLength(14);
  for (const { id, decoration } of collection) {
    expect(decoration).toBe(`scene-${id}`);
    expect(css).toContain(`[data-decoration="${decoration}"]`);
    expect(css).toContain(`[data-art="${decoration}"]`);
    expect(css).toContain(`url("./scenes/${id}.svg")`);
    const svg = readFileSync(`${base}scenes/${id}.svg`, "utf8");
    expect(svg).not.toMatch(/<script|(?:href|src)="(?!#)/i);
  }
});

it("retries failed theme fields without overwriting another surface's choices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const adapter = createDemoPopupAdapter();
  const patch = vi.spyOn(adapter, "patchStorage").mockRejectedValueOnce(new Error("quota"));
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (name: string) =>
    act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((item) => item.textContent === name)!
        .click();
    });
  try {
    await act(async () =>
      root.render(
        <ThemeProvider adapter={adapter}>
          <ThemePicker />
        </ThemeProvider>,
      ),
    );
    await click("themeAlwaysDark");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await adapter.setStorage({ "popup:appearance": { light: "latte" } });
    await click("Vice City");
    expect(patch).toHaveBeenLastCalledWith("popup:appearance", { mode: "dark", dark: "vice-city" });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(await adapter.getStorage("popup:appearance")).toEqual({
      "popup:appearance": { mode: "dark", dark: "vice-city", light: "latte" },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
