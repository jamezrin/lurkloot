import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

// One engine per account: the registry alone knows where credentials live, run.ts alone builds
// engines and owns the shutdown signal, and @lurkloot/core learns nothing about accounts.
const here = dirname(fileURLToPath(import.meta.url));
const cliSrc = resolve(here, "../src");
const coreSrc = resolve(here, "../../core/src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return tsFiles(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

function filesMatching(dir: string, pattern: RegExp): string[] {
  return tsFiles(dir)
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(dir, file))
    .sort();
}

describe("CLI account boundary", () => {
  it("names credentials.json only in the account registry", () => {
    expect(filesMatching(cliSrc, /["'`]credentials\.json["'`]/)).toEqual(["accountRegistry.ts"]);
  });

  it("names createAccountEngine only in accountEngine.ts and run.ts", () => {
    expect(filesMatching(cliSrc, /\bcreateAccountEngine\b/)).toEqual([
      join("runtime", "accountEngine.ts"),
      join("runtime", "run.ts"),
    ]);
  });

  it("handles shutdown signals in runtime only from run.ts", () => {
    expect(
      filesMatching(
        join(cliSrc, "runtime"),
        /process\s*\.\s*(?:once|on|addListener)\s*\(\s*["'`]SIG(?:INT|TERM)["'`]/,
      ),
    ).toEqual(["run.ts"]);
  });

  it("keeps accounts out of @lurkloot/core", () => {
    expect(filesMatching(coreSrc, /AccountEngine|accountRegistry/)).toEqual([]);
  });
});
