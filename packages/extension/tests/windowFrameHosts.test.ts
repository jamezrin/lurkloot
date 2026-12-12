import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appTabWindowFrame } from "../src/core/appTab";

const PACKAGES = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(PACKAGES, path), "utf8");

// The extension's app tab and the CLI's app UI draw the same views in the same
// window frame, so one must not be sized or laid out differently from the other.
describe("the window frame's hosts", () => {
  it.each([
    ["the extension's app tab", "extension/entrypoints/app/main.tsx"],
    ["the app UI", "app-ui/src/styles.css"],
  ])("sizes the page with the shared window.css in %s", (_, path) => {
    expect(read(path)).toContain("@lurkloot/popup-ui/window.css");
  });

  it("leaves the page zoom to window.css", () => {
    expect(read("app-ui/src/styles.css")).not.toMatch(/\bzoom:/);
  });

  it("keeps a dragged row out of the zoom, so it stays under the pointer", () => {
    expect(read("popup-ui/src/window.css")).toMatch(
      /\[data-dnd-dragging\] \{\s*zoom: calc\(1 \/ var\(--window-zoom\)\);/,
    );
  });

  it("combines the drops views in both", () => {
    expect(appTabWindowFrame(localStorageStub).combineDropViews).toBe(true);
    expect(read("app-ui/src/App.tsx")).toMatch(/combineDropViews: true/);
  });
});

const localStorageStub = { getItem: () => null, setItem: () => undefined };
