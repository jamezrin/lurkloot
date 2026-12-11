import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const POPUP_UI_SRC = join(__dirname, "../../popup-ui/src");
const APP_UI_SRC = join(__dirname, "../../app-ui/src");
// The app UI's boot screen draws before any window frame exists.
const OUTSIDE_FRAME = new Set(["App.tsx"]);
// Marketing art and store artwork are drawn at fixed sizes for images, not
// for the popup or the window frame.
const FIXED_ART = new Set(["marketing.tsx", "storeArtwork.tsx"]);
// Tailwind's text-xs is a fixed 12px too.
const SMALL_PX_SIZE = /text-\[(?:9|9\.5|10|10\.5|11|11\.5|12|12\.5|13)px\]|\btext-xs\b/g;

function componentFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /\.tsx?$/.test(name) && !FIXED_ART.has(name) && !OUTSIDE_FRAME.has(name))
    .map((name) => join(dir, name));
}

describe("the popup type scale", () => {
  it("sizes component text with the named steps, never a raw small px size", () => {
    // A raw text-[11px] stays 11px in the window frame, where the named steps
    // (text-micro … text-title) read one size up through --fs-*.
    const offenders = [...componentFiles(POPUP_UI_SRC), ...componentFiles(APP_UI_SRC)].flatMap(
      (file) =>
        [...readFileSync(file, "utf8").matchAll(SMALL_PX_SIZE)].map(
          (match) => `${file.split("/packages/")[1]}: ${match[0]}`,
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("defines every step for the popup and retunes it for the window frame", () => {
    const css = readFileSync(join(POPUP_UI_SRC, "styles.css"), "utf8");
    const popup = css.match(/:root, :host \{\s*--fs-micro[^}]*\}/)?.[0] ?? "";
    const windowFrame = css.match(/:root\[data-frame="window"\] \{[^}]*\}/)?.[0] ?? "";
    for (const step of ["micro", "meta", "body", "label", "title"]) {
      expect(css).toContain(`--text-${step}: var(--fs-${step});`);
      expect(popup).toContain(`--fs-${step}:`);
      expect(windowFrame).toContain(`--fs-${step}:`);
    }
  });
});
