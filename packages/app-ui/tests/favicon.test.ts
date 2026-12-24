import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The page `lurkloot serve` hosts uses the project's own icon in the browser
// tab. The files in public/ are copies of the site's, so they must not drift
// when the logo changes.
const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const site = resolve(app, "../site/public");
const html = readFileSync(resolve(app, "index.html"), "utf8");

function iconLinks(): Array<{ rel: string; href: string }> {
  return [...html.matchAll(/<link\s+rel="([^"]*icon[^"]*)"[^>]*\shref="([^"]+)"/g)].map(
    ([, rel, href]) => ({ rel: rel!, href: href! }),
  );
}

describe("app favicon", () => {
  it("links the project's icon and a PNG for home screens", () => {
    expect(iconLinks()).toEqual([
      { rel: "icon", href: "/favicon.svg" },
      { rel: "apple-touch-icon", href: "/icon-128.png" },
    ]);
  });

  it.each(iconLinks().map(({ href }) => href))("ships %s, the same as the site's", (href) => {
    const file = resolve(app, "public", href.replace(/^\//, ""));
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).equals(readFileSync(resolve(site, href.replace(/^\//, ""))))).toBe(
      true,
    );
  });
});
