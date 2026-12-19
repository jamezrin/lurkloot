import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const packagesDir = resolve(import.meta.dirname, "../..");
const contract = readFileSync(join(packagesDir, "shared/src/controlPlane.ts"), "utf8");

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => join(dir, name));
}

// The `/v1` contract between `lurkloot serve` and the app UI (#1232).
describe("control plane contract", () => {
  it("holds types only", () => {
    expect(contract).not.toMatch(/^\s*(export\s+)?(const|let|function|class|enum)\b/m);
    expect(contract).not.toMatch(/^import (?!type )/m);
  });

  it("is declared once, not again in the CLI or the app UI", () => {
    const names = [...contract.matchAll(/^(?:export )?(?:interface|type) (\w+)/gm)].map(
      ([, name]) => name!,
    );
    expect(names).toContain("AccountsAnswer");
    // The routes that answered with these are gone.
    expect(names.filter((name) => name.startsWith("Session"))).toEqual([]);
    const declared = new RegExp(
      `\\b(?:interface|type) (?:${names.join("|")})\\b(?:<[^=]*>)?\\s*[={e]`,
    );
    const copies = ["cli/src", "app-ui/src", "app-ui/fixture"]
      .flatMap((dir) => sources(join(packagesDir, dir)))
      .filter((file) => declared.test(readFileSync(file, "utf8")));
    expect(copies).toEqual([]);
  });

  // The app joins the accounts' answers itself: serve sees one account at a
  // time, and the extension has one set of settings.
  it("keeps the app's account fields out of the extension, the engine and the CLI", () => {
    const users = ["extension/entrypoints", "extension/src", "core/src", "cli/src"]
      .flatMap((dir) => sources(join(packagesDir, dir)))
      .filter((file) =>
        /\b(accountPlatform|accountSettings|accountKeys)\b/.test(readFileSync(file, "utf8")),
      );
    expect(users).toEqual([]);
  });
});
