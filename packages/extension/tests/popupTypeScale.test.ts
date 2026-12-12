import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const PACKAGES = join(__dirname, "../..");
const POPUP_UI_SRC = join(PACKAGES, "popup-ui/src");
const APP_UI_SRC = join(PACKAGES, "app-ui/src");
// The app UI's boot screen draws before any window frame exists.
const OUTSIDE_FRAME = new Set(["App.tsx"]);
// Marketing art and store artwork are drawn at fixed sizes for images, not
// for the popup or the window frame.
const FIXED_ART = new Set(["marketing.tsx", "storeArtwork.tsx"]);
// Any raw px size up to the largest step, fractional ones included. Larger
// sizes (view titles, the brand) are display type, outside the scale.
const LARGEST_STEP_PX = 13;
const RAW_PX_SIZE = /\btext-\[(\d+(?:\.\d+)?)px\]/g;
// Tailwind's text-xs is a fixed 12px too.
const TEXT_XS = /\btext-xs\b/g;
const STEPS = ["micro", "meta", "body", "label", "title"] as const;

function componentFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .filter((path) => {
      const name = path.split("/").at(-1)!;
      return !FIXED_ART.has(name) && !OUTSIDE_FRAME.has(name);
    })
    .map((path) => join(dir, path));
}

function stepValues(css: string, selector: RegExp): Record<string, number> {
  const block = css.match(selector)?.[0] ?? "";
  return Object.fromEntries(
    STEPS.map((step) => [
      step,
      Number(block.match(new RegExp(`--fs-${step}: (\\d+(?:\\.\\d+)?)px;`))?.[1] ?? Number.NaN),
    ]),
  );
}

describe("the popup type scale", () => {
  it("sizes component text with the named steps, never a raw small px size", () => {
    // A raw text-[11px] stays 11px in the window frame, where the named steps
    // (text-micro … text-title) read one size up through --fs-*.
    const offenders = [...componentFiles(POPUP_UI_SRC), ...componentFiles(APP_UI_SRC)].flatMap(
      (file) => {
        const source = readFileSync(file, "utf8");
        const where = relative(PACKAGES, file);
        return [
          ...[...source.matchAll(RAW_PX_SIZE)]
            .filter((match) => Number(match[1]) <= LARGEST_STEP_PX)
            .map((match) => `${where}: ${match[0]}`),
          ...[...source.matchAll(TEXT_XS)].map((match) => `${where}: ${match[0]}`),
        ];
      },
    );
    expect(offenders).toEqual([]);
  });

  it("defines every step for the popup and reads each one larger in the window frame", () => {
    const css = readFileSync(join(POPUP_UI_SRC, "styles.css"), "utf8");
    const popup = stepValues(css, /:root, :host, \[data-frame="popup"\] \{[^}]*\}/);
    const windowFrame = stepValues(
      css,
      /:root\[data-frame="window"\], \[data-frame="window"\] \{[^}]*\}/,
    );
    let previous = { popup: 0, windowFrame: 0 };
    for (const step of STEPS) {
      expect(css).toContain(`--text-${step}: var(--fs-${step});`);
      expect(windowFrame[step], step).toBeGreaterThan(popup[step]!);
      // The steps climb in order in both scales.
      expect(popup[step], step).toBeGreaterThan(previous.popup);
      expect(windowFrame[step], step).toBeGreaterThan(previous.windowFrame);
      previous = { popup: popup[step]!, windowFrame: windowFrame[step]! };
    }
  });
});
