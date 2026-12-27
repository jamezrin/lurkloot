import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "@tailwindcss/node";
import { describe, expect, it } from "vitest";

// The store artwork (and its copy in every locale) is drawn only by the
// listing capture scripts. It loads on demand from its own subpath; a static
// import anywhere in the popup's graph would put it back in every popup open.
describe("store artwork code split", () => {
  const ui = join(__dirname, "../../ui/src");

  it("is not re-exported from the @lurkloot/ui barrel", () => {
    expect(readFileSync(join(ui, "index.ts"), "utf8")).not.toMatch(/["']\.\/storeArtwork["']/);
  });

  it("is imported by the popup entry only dynamically", () => {
    const app = readFileSync(join(__dirname, "../entrypoints/popup/app.tsx"), "utf8");
    expect(app).toMatch(/import\(["']@lurkloot\/ui\/storeArtwork["']\)/);
    expect(app).not.toMatch(/^import[^;]*["']@lurkloot\/ui\/storeArtwork["']/m);
  });

  it("brings its own stylesheet", () => {
    expect(readFileSync(join(ui, "storeArtwork.tsx"), "utf8")).toMatch(
      /^import "\.\/storeArtwork\.css";$/m,
    );
  });

  // The camera rules hide parts of the popup with :has(). They match nothing in
  // an ordinary popup, yet with them in its stylesheet the browser restyled the
  // whole popup whenever a node came or went, such as on expanding a card.
  it("keeps its rules out of the stylesheet every host loads", async () => {
    const files: string[] = [];
    const compiler = await compile(readFileSync(join(ui, "styles.css"), "utf8"), {
      base: ui,
      onDependency: (path) => files.push(path),
    });
    const css = compiler.build([]);

    // The imports were followed: the themes are in, the artwork is not.
    expect(css).toContain('[data-theme="');
    expect(files.filter((path) => path.includes("storeArtwork"))).toEqual([]);
    expect(css.match(/\.store-[\w-]+|\[data-(?:store|artwork)-[\w-]+/g) ?? []).toEqual([]);
  });
});
