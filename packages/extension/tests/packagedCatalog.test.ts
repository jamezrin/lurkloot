import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadPackagedCatalog } from "../src/core/packagedCatalog";

const messagesDir = join(__dirname, "../../locales/messages");

function packagedFiles(path: string): Promise<Response> {
  const match = /^\/_locales\/([A-Za-z_]+)\/messages\.json$/.exec(path);
  if (!match) return Promise.resolve(new Response(null, { status: 404 }));
  try {
    return Promise.resolve(
      new Response(readFileSync(join(messagesDir, `${match[1]}.json`), "utf8")),
    );
  } catch {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
}

describe("packaged message catalogs", () => {
  it("reads a locale from its packaged _locales copy", async () => {
    const catalog = await loadPackagedCatalog("pt_BR", packagedFiles);
    const source = JSON.parse(readFileSync(join(messagesDir, "pt_BR.json"), "utf8"));
    expect(catalog).toEqual(source);
  });

  it("asks only for supported locales", async () => {
    const fetchFile = vi.fn(packagedFiles);
    expect(await loadPackagedCatalog("../popup", fetchFile)).toBeUndefined();
    expect(await loadPackagedCatalog("browser", fetchFile)).toBeUndefined();
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("answers nothing when the file is missing or unreadable", async () => {
    expect(
      await loadPackagedCatalog("es", async () => new Response(null, { status: 404 })),
    ).toBeUndefined();
    expect(
      await loadPackagedCatalog("es", async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBeUndefined();
    expect(await loadPackagedCatalog("es", async () => new Response("{"))).toBeUndefined();
  });

  // The background is bundled as one file, so @lurkloot/locales' per-locale
  // dynamic imports would be inlined into it: every catalog, on every start.
  it("keeps @lurkloot/locales out of the background", () => {
    const background = readFileSync(join(__dirname, "../entrypoints/background.ts"), "utf8");
    expect(background).not.toMatch(/["']@lurkloot\/locales["']/);
  });
});
