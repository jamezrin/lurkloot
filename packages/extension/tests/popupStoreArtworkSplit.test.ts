import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The store artwork (and its copy in every locale) is drawn only by the
// listing capture scripts. It loads on demand from its own subpath; a static
// import anywhere in the popup's graph would put it back in every popup open.
describe("store artwork code split", () => {
  const popupUi = join(__dirname, "../../popup-ui/src");

  it("is not re-exported from the popup-ui barrel", () => {
    expect(readFileSync(join(popupUi, "index.ts"), "utf8")).not.toMatch(/["']\.\/storeArtwork["']/);
  });

  it("is imported by the popup entry only dynamically", () => {
    const app = readFileSync(join(__dirname, "../entrypoints/popup/app.tsx"), "utf8");
    expect(app).toMatch(/import\(["']@lurkloot\/popup-ui\/storeArtwork["']\)/);
    expect(app).not.toMatch(/^import[^;]*["']@lurkloot\/popup-ui\/storeArtwork["']/m);
  });
});
