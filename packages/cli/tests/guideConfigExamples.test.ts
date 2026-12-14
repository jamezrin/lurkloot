import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PLATFORMS } from "@lurkloot/shared/models";
import { describe, expect, it } from "vitest";
import { parseConfig, parseConfigJsonc } from "../src/config";
import { createAccountsConfigStore } from "../src/settingsStore";
import { combinedSettings } from "./helpers/settings";

// The user guide (packages/site/src/content/docs/guide) shows config.json
// examples for the CLI. Each one is meant to be copied as it is, so each must
// load without errors or warnings, and every value it sets must survive
// normalization (a value the CLI drops silently is as wrong as a typo).

const GUIDE_DIR = join(import.meta.dirname, "../../site/src/content/docs/guide");
const EXAMPLE = /```jsonc? title="config\.json"\n([\s\S]*?)\n```/g;

function guideFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return guideFiles(path);
    return /\.mdx?$/.test(entry.name) ? [path] : [];
  });
}

interface RawConfig {
  settings?: Record<string, unknown>;
  accounts?: Record<string, unknown>;
}

// An example is named after its page and the heading it is under.
const examples = guideFiles(GUIDE_DIR).flatMap((file) => {
  const page = readFileSync(file, "utf8");
  return [...page.matchAll(EXAMPLE)].map((match) => ({
    name: `${relative(GUIDE_DIR, file)}: ${[...page.slice(0, match.index).matchAll(/^#+ (.+)$/gm)].at(-1)?.[1]}`,
    text: match[1],
  }));
});

// Every leaf of `expected` is present, with the same value, in `actual`.
function expectSubset(expected: unknown, actual: unknown, path: string): void {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    expect(actual, path).toBeTypeOf("object");
    for (const [key, value] of Object.entries(expected)) {
      expectSubset(value, (actual as Record<string, unknown>)[key], `${path}.${key}`);
    }
    return;
  }
  expect(actual, path).toEqual(expected);
}

// A file without `accounts` keeps working, and the CLI settings page shows one
// so that its owner can find the way around it.
const OLD_LAYOUT = ["headless/config.md: An older file"];

describe("guide config.json examples", () => {
  it("finds the examples", () => {
    expect(examples.length).toBeGreaterThan(10);
    expect(examples.map(({ name }) => name)).toEqual(expect.arrayContaining(OLD_LAYOUT));
  });

  it.each(examples)("$name loads as written", ({ name, text }) => {
    const raw = parseConfigJsonc(text, "/data/config.json") as RawConfig;
    const { document, warnings } = parseConfig(raw, "/data/config.json");
    expect(warnings).toEqual([]);
    if (OLD_LAYOUT.includes(name)) {
      expect(raw.accounts).toBeUndefined();
      expectSubset(raw.settings, combinedSettings(document), "settings");
      return;
    }
    expectSubset(raw.settings ?? {}, document.shared, "settings");
    expectSubset(raw.accounts ?? {}, document.accounts, "accounts");
  });

  // Most examples are pasted into a file that has `accounts`, where a setting of
  // one account is an error anywhere else.
  it.each(examples)("$name uses the layout of a new file", ({ name, text }) => {
    const raw = parseConfigJsonc(text, "/data/config.json") as RawConfig;
    const load = () => parseConfig({ ...raw, accounts: raw.accounts ?? {} }, "/data/config.json");
    if (OLD_LAYOUT.includes(name)) expect(load).toThrow(/"accounts/);
    else expect(load).not.toThrow();
  });

  it.each(examples)("$name keeps its text and comments when saved", async ({ name, text }) => {
    const lines = text.split("\n").map((line, index) => `${line} // note ${index + 1}`);
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-guide-example-"));
    try {
      const configPath = join(dir, "config.json");
      writeFileSync(configPath, lines.join("\n"));
      const store = createAccountsConfigStore(configPath);
      for (const platform of PLATFORMS) {
        const account = { id: platform, platform };
        await store.save(account, await store.load(account));
      }
      expect(readFileSync(configPath, "utf8")).toBe(lines.join("\n"));

      // Settings no example has, one shared and one of an account. The second
      // would move an old file's settings, and their comments go to its backup.
      const twitch = { id: "twitch", platform: "twitch" } as const;
      const before = await store.load(twitch);
      const changed = {
        ...before,
        offlineRetryLimit: 9,
        ...(!OLD_LAYOUT.includes(name) && { deadlineSafetyMarginMinutes: 9 }),
      };
      await store.save(twitch, changed);
      const notes = (content: string) => content.match(/\/\/ note \d+$/gm);
      expect(notes(readFileSync(configPath, "utf8"))).toEqual(notes(lines.join("\n")));
      expect(await store.load(twitch)).toEqual(changed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
