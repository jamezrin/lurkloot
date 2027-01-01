import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRuntimeReader, openRuntimeStorage } from "../src/runtimeStorage";

const calls = vi.hoisted(() => [] as string[]);
// Lets a test hold a read or a rename at a chosen point.
const hooks = vi.hoisted(() => ({
  afterRead: async (_path: string) => {},
  beforeRename: async (_to: string) => {},
}));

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
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const data = await actual.readFile(...args);
      await hooks.afterRead(String(args[0]));
      return data;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await hooks.beforeRename(String(args[1]));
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
  hooks.afterRead = async () => {};
  hooks.beforeRename = async () => {};
  await rm(dir, { recursive: true, force: true });
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const open = () => openRuntimeStorage("json", join(dir, "state.json"), join(dir, "config.json"));

describe("CLI state.json after a power cut", () => {
  it("syncs the contents before the rename", async () => {
    const storage = await open();
    const state = await storage.account("twitch").state.load();
    calls.length = 0;
    await storage.account("twitch").state.save(state);
    // Then the folder, or the file with the next changes could outlast this one.
    expect(calls).toEqual(["sync", "rename", "sync"]);
    calls.length = 0;
    await storage.account("twitch").state.save({ ...state, lastTickAt: "2026-01-01T00:00:00Z" });
    expect(calls).toEqual(["sync", "rename"]);
    expect((await readdir(folder)).sort()).toEqual(["state.changes.json", "state.json"]);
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

  it("keeps a save made after another handle read the damaged file", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await mkdir(folder, { recursive: true });
    await writeFile(path, "{");
    const stale = (await open()).account("twitch").state;
    const other = (await open()).account("twitch").state;
    const captured = gate();
    const resume = gate();
    hooks.afterRead = async (read) => {
      if (read !== path) return;
      hooks.afterRead = async () => {};
      captured.resolve();
      await resume.promise;
    };

    const staleLoad = stale.load();
    await captured.promise;
    await other.save({ ...(await other.load()), lastTickAt: "2026-01-02T03:04:05.000Z" });
    resume.resolve();

    expect((await staleLoad).lastTickAt).toBe("2026-01-02T03:04:05.000Z");
    expect((await (await open()).account("twitch").state.load()).lastTickAt).toBe(
      "2026-01-02T03:04:05.000Z",
    );
    const damaged = (await readdir(folder)).filter((name) => name !== "state.json");
    expect(damaged).toHaveLength(1);
    expect(await readFile(join(folder, damaged[0]), "utf8")).toBe("{");
  });

  it("holds a save until the damaged file has been moved", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await mkdir(folder, { recursive: true });
    await writeFile(path, "{");
    const recovering = (await open()).account("twitch").state;
    const other = (await open()).account("twitch").state;
    let saving: Promise<void> | undefined;
    hooks.beforeRename = async (to) => {
      if (!to.includes(".damaged-")) return;
      saving = other.save({ lastTickAt: "2026-01-02T03:04:05.000Z" } as never);
      // Without the queue the save finishes here and is then moved aside.
      await Promise.race([saving, new Promise((done) => setTimeout(done, 200))]);
    };

    await recovering.load();
    await saving;

    expect(JSON.parse(await readFile(path, "utf8")).lastTickAt).toBe("2026-01-02T03:04:05.000Z");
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
