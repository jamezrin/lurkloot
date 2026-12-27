import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRuntimeReader, openRuntimeStorage } from "../src/runtimeStorage";

const calls = vi.hoisted(() => [] as string[]);

// Records the order of syncs and renames.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      const sync = file.sync.bind(file);
      file.sync = () => {
        calls.push("sync");
        return sync();
      };
      return file;
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      calls.push("rename");
      return actual.rename(...args);
    },
  };
});

let dir: string;
let folder: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-durable-"));
  folder = join(dir, "state.json.accounts", "twitch");
  path = join(folder, "state.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const open = () => openRuntimeStorage("json", join(dir, "state.json"), join(dir, "config.json"));

describe("CLI state.json after a power cut", () => {
  it("syncs the contents before the rename", async () => {
    const storage = await open();
    const state = await storage.account("twitch").state.load();
    calls.length = 0;
    await storage.account("twitch").state.save(state);
    expect(calls).toEqual(["sync", "rename"]);
  });

  it.each([
    ["empty", ""],
    ["cut-off", '{"sessions": {"twi'],
  ])("starts with an %s file, keeps it and logs an error", async (_, text) => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await mkdir(folder, { recursive: true });
    await writeFile(path, text);

    const state = await (await open()).account("twitch").state.load();

    expect(state.sessions.twitch).toBeDefined();
    const [kept] = await readdir(folder);
    expect(kept).toMatch(/^state\.json\.damaged-\d+$/);
    expect(await readFile(join(folder, kept), "utf8")).toBe(text);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("is damaged");
  });

  it("leaves a damaged file alone for a read-only reader", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(path, "");
    const reader = await openRuntimeReader(
      "json",
      join(dir, "state.json"),
      join(dir, "config.json"),
    );
    await expect(reader.account("twitch").state.load()).rejects.toThrow(SyntaxError);
    expect(await readdir(folder)).toEqual(["state.json"]);
  });
});
