import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "playwright";
import { build } from "vite";
import { Toggle } from "../../popup-ui/src/primitives";

const stylesPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../popup-ui/src/styles.css",
);

// Compiles the popup's stylesheet exactly as the build does: Tailwind scans the
// popup's sources for candidate classes and emits the utilities they name.
async function buildPopupCss(): Promise<string> {
  const base = dirname(stylesPath);
  const compiler = await compile(await readFile(stylesPath, "utf8"), {
    base,
    onDependency: () => undefined,
  });
  const scanner = new Scanner({ sources: compiler.sources });
  return compiler.build(scanner.scan());
}

// Then lowers it the way the extension build does. Vite minifies CSS with
// Lightning CSS for its default browser targets, which rewrites some selectors:
// :dir(rtl) becomes a :lang() list, which never matches a popup that sets only
// `dir`. Raw Tailwind output would hide that.
async function lowerAsBuilt(css: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lurkloot-popup-css-"));
  try {
    const entry = join(root, "popup.css");
    await writeFile(entry, css);
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      build: { write: false, rollupOptions: { input: entry } },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((bundle) =>
      "output" in bundle ? bundle.output : [],
    );
    const sheet = outputs.find((output) => output.fileName.endsWith(".css"));
    if (!sheet || sheet.type !== "asset") throw new Error("Vite must emit the stylesheet");
    return String(sheet.source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("popup stylesheet", () => {
  // An extension popup is re-measured after every layout by laying the
  // document out at a tiny width and back. A width media query flips on each of
  // those passes and forces a full style recalculation and relayout of the
  // popup — the regression behind a sluggish popup, brought in by Tailwind's
  // .container utility after a comment mentioned a "container query".
  it("has no viewport-width media queries", async () => {
    const css = await buildPopupCss();

    expect(css).toContain(".\\@container");
    expect(css.match(/@media[^{]*(width|height)[^{]*\{/g) ?? []).toEqual([]);
  });

  // Firefox Add-ons reviewers rebuild the add-on from a sources archive that
  // leaves out tests and store tooling. With automatic source detection on,
  // words in those files became utilities, so the rebuild emitted a different
  // stylesheet than the release. Only the popup-ui sources may be scanned.
  it("scans only the popup-ui sources", async () => {
    const compiler = await compile(await readFile(stylesPath, "utf8"), {
      base: dirname(stylesPath),
      onDependency: () => undefined,
    });

    expect(compiler.root).toBe("none");
    expect(compiler.sources.filter((source) => !source.negated)).toEqual([
      { base: dirname(stylesPath), pattern: "./**/*.{ts,tsx}", negated: false },
    ]);
  });
});

describe("rendered popup styles", () => {
  let browser: Browser | undefined;
  let page: Page;
  let css: string;

  beforeAll(async () => {
    css = await lowerAsBuilt(await buildPopupCss());
    browser = await chromium.launch({ executablePath: process.env.CWS_CHROME_BINARY });
    page = await browser.newPage({ viewport: { width: 320, height: 160 } });
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  afterAll(async () => browser?.close());

  it("keeps its own typeface over the stylesheet Chrome gives extension pages", async () => {
    // Chrome adds this unlayered rule to every extension page. It beat the
    // base layer, so the extension read in the system font and the app UI,
    // which is no extension page, in Geist.
    await page.setContent("<p>text</p>");
    await page.addStyleTag({ content: css });
    await page.addStyleTag({ content: "body { font-family: Arial, sans-serif; font-size: 75%; }" });
    const text = await page.evaluate(() => {
      const style = getComputedStyle(document.querySelector("p")!);
      return { family: style.fontFamily, size: style.fontSize };
    });
    expect(text.family).toMatch(/^"?Geist Variable/);
    expect(text.size).toBe("16px");
  });

  // The site draws the popup in a shadow root, where the tokens come from
  // :host. A shadow host matches no compound such as :host:not([data-scheme]),
  // so a dark selector written for the document root left the site with light
  // tokens under dark utilities: a white header with white text.
  it.each([
    { system: "dark", scheme: undefined, root: "dark", host: "dark" },
    { system: "light", scheme: undefined, root: "light", host: "light" },
    { system: "dark", scheme: "light", root: "light", host: "dark" },
    { system: "light", scheme: "dark", root: "dark", host: "light" },
  ] as const)(
    "gives the document and a shadow root their tokens with a $system system and scheme $scheme",
    async ({ system, scheme, root, host }) => {
      const tokens = {
        light: { surface: "#fff", ink: "#0a0a0a", accent: "#0a0a0a" },
        dark: { surface: "#111", ink: "#fafafa", accent: "#fafafa" },
      };
      await page.emulateMedia({ colorScheme: system });
      try {
        await page.setContent("<div id='host'></div>");
        await page.addStyleTag({ content: css });
        const read = await page.evaluate(
          ({ css, scheme }) => {
            if (scheme) document.documentElement.dataset.scheme = scheme;
            const host = document.querySelector("#host")!;
            const style = document.createElement("style");
            style.textContent = css;
            host.attachShadow({ mode: "open" }).append(style);
            const tokensOf = (element: Element) => {
              const computed = getComputedStyle(element);
              return {
                surface: computed.getPropertyValue("--surface"),
                ink: computed.getPropertyValue("--ink"),
                accent: computed.getPropertyValue("--accent"),
              };
            };
            return { root: tokensOf(document.documentElement), host: tokensOf(host) };
          },
          { css, scheme },
        );
        expect(read).toEqual({ root: tokens[root], host: tokens[host] });
      } finally {
        await page.emulateMedia({ colorScheme: null });
      }
    },
  );

  // The site's demo lets a visitor pick a theme, so it themes an element inside
  // the shadow root. It must win over the host, which only follows the system.
  it.each([
    { system: "dark", scheme: "light", surface: "#fff", accent: "#0a0a0a" },
    { system: "light", scheme: "dark", surface: "#111", accent: "#fafafa" },
  ] as const)(
    "gives a theme root in a shadow root the $scheme tokens with a $system system",
    async ({ system, scheme, surface, accent }) => {
      await page.emulateMedia({ colorScheme: system });
      try {
        await page.setContent("<div id='host'></div>");
        const read = await page.evaluate(
          ({ css, scheme }) => {
            const shadow = document.querySelector("#host")!.attachShadow({ mode: "open" });
            shadow.innerHTML = `<div data-theme-root data-scheme="${scheme}" data-theme="${scheme}"><p class="text-zinc-900 dark:text-zinc-100">text</p><p class="text-zinc-900">light</p><p class="text-zinc-100">dark</p></div>`;
            const style = document.createElement("style");
            style.textContent = css;
            shadow.append(style);
            const root = getComputedStyle(shadow.querySelector("div")!);
            const [text, light, dark] = Array.from(
              shadow.querySelectorAll("p"),
              (node) => getComputedStyle(node).color,
            );
            return {
              surface: root.getPropertyValue("--surface"),
              accent: root.getPropertyValue("--accent"),
              colorScheme: root.colorScheme,
              text: text === light ? "light" : text === dark ? "dark" : text,
            };
          },
          { css, scheme },
        );
        expect(read).toEqual({ surface, accent, colorScheme: scheme, text: scheme });
      } finally {
        await page.emulateMedia({ colorScheme: null });
      }
    },
  );

  it("paints an immersive theme inside a shadow root", async () => {
    await page.setContent("<div id='host'></div>");
    const read = await page.evaluate((css) => {
      const shadow = document.querySelector("#host")!.attachShadow({ mode: "open" });
      shadow.innerHTML =
        '<div data-theme-root data-scheme="dark" data-theme="night-city" data-decoration="scene-night-city" style="--theme-surface:#123456;--theme-accent:#fedcba"><nav class="rail"></nav></div>';
      const style = document.createElement("style");
      style.textContent = css;
      shadow.append(style);
      const root = getComputedStyle(shadow.querySelector("div")!);
      return {
        surface: root.getPropertyValue("--surface"),
        accent: root.getPropertyValue("--accent"),
        scene: getComputedStyle(shadow.querySelector("nav")!).backgroundImage.includes("url("),
      };
    }, css);
    expect(read).toEqual({ surface: "#123456", accent: "#fedcba", scene: true });
  });

  it.each([
    { direction: "ltr", parentDirection: "ltr", size: "sm", distance: 13 },
    { direction: "ltr", parentDirection: "ltr", size: "md", distance: 16 },
    { direction: "rtl", parentDirection: "rtl", size: "sm", distance: -13 },
    { direction: "rtl", parentDirection: "rtl", size: "md", distance: -16 },
    { direction: "ltr", parentDirection: "rtl", size: "sm", distance: 13 },
    { direction: "ltr", parentDirection: "rtl", size: "md", distance: 16 },
    { direction: "rtl", parentDirection: "ltr", size: "sm", distance: -13 },
    { direction: "rtl", parentDirection: "ltr", size: "md", distance: -16 },
  ] as const)(
    "keeps the $size thumb inside its $direction track under $parentDirection",
    async ({ direction, parentDirection, size, distance }) => {
      // Exercise the real component and compiled utilities: a DOM emulator cannot
      // measure flex positioning or the resulting physical translation.
      await page.setContent(
        renderToStaticMarkup(
          createElement(
            "section",
            { dir: parentDirection },
            createElement(
              "div",
              { dir: direction },
              ...[false, true].map((checked) =>
                createElement(Toggle, {
                  key: String(checked),
                  checked,
                  onChange: () => undefined,
                  label: checked ? "On" : "Off",
                  size,
                }),
              ),
            ),
          ),
        ),
      );
      await page.addStyleTag({ content: css });

      const offsets: number[] = [];
      for (const checked of [false, true]) {
        const control = page.getByRole("switch", { name: checked ? "On" : "Off", exact: true });
        expect(await control.getAttribute("aria-checked")).toBe(String(checked));
        const track = await control.boundingBox();
        const thumb = await control.locator("span").first().boundingBox();
        if (!track || !thumb) throw new Error("Toggle must render a visible track and thumb");

        expect(thumb.x).toBeGreaterThanOrEqual(track.x + 1.5);
        expect(thumb.x + thumb.width).toBeLessThanOrEqual(track.x + track.width - 1.5);
        expect(thumb.y).toBeGreaterThanOrEqual(track.y + 1.5);
        expect(thumb.y + thumb.height).toBeLessThanOrEqual(track.y + track.height - 1.5);
        offsets.push(thumb.x - track.x);
      }
      expect(offsets[1] - offsets[0]).toBeCloseTo(distance, 1);
    },
  );
});
