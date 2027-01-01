import type * as FsPromises from "node:fs/promises";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { SchedulerState } from "@lurkloot/shared/models";
import { openRuntimeStorage, type DocumentStore, type StorageBackend } from "../src/runtimeStorage";
import { OversizedDocumentError } from "../src/storage";
import {
  snapshotDocument as documentOf,
  SNAPSHOT_MAX_AGE_MS,
  type TextStore,
} from "../src/snapshotDocument";

// Called before and after every rename, which is what a save does to a file.
const hooks = vi.hoisted(() => ({ aroundRename: async () => {} }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await hooks.aroundRename();
      await actual.rename(...args);
      await hooks.aroundRename();
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  hooks.aroundRename = async () => {};
});

// A text in memory that counts its writes.
function memoryText(read: () => void = () => {}) {
  let stored: { text: string; savedAt: string } | undefined;
  const store = {
    writes: 0,
    get text() {
      return stored?.text;
    },
    set: (text: string) => {
      stored = { text, savedAt: new Date().toISOString() };
    },
    remove: () => {
      stored = undefined;
    },
    read: async () => {
      const found = stored;
      read();
      return found;
    },
    write: async (value: unknown) => {
      store.writes += 1;
      store.set(JSON.stringify(value));
    },
  };
  return store satisfies TextStore & Record<string, unknown>;
}

type Text = ReturnType<typeof memoryText>;

let documents = 0;
const snapshotDocument = (snapshot: Text, changes: Text) =>
  documentOf(`document ${(documents += 1)}`, snapshot, changes);

// About 5 KB, so a small change is far below the limit.
const large = (tick: number, filler = "x") => ({ tick, filler: filler.repeat(5_000) });

describe("a snapshot and the changes since", () => {
  it("rewrites the snapshot only when it must", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const snapshot = memoryText();
    const changes = memoryText();
    const document = snapshotDocument(snapshot, changes);
    const save = async (value: unknown) => {
      await document.write(value);
      expect((await document.read())?.value).toEqual(value);
      return [snapshot.writes, changes.writes];
    };

    expect(await document.read()).toBeUndefined();
    expect(await save(large(1))).toEqual([1, 0]);
    expect(await save(large(2))).toEqual([1, 1]);
    // All changes since the snapshot, not only those since the last save.
    expect(await save({ ...large(2), more: 1 })).toEqual([1, 2]);
    expect(JSON.parse(snapshot.text!)).toEqual(large(1));
    // Most of it changed.
    expect(await save(large(3, "y"))).toEqual([2, 2]);
    expect(await save(large(4, "y"))).toEqual([2, 3]);
    // The snapshot is old, also by a clock that was set back.
    vi.advanceTimersByTime(SNAPSHOT_MAX_AGE_MS);
    expect(await save(large(5, "y"))).toEqual([3, 3]);
    vi.setSystemTime(Date.parse("2025-01-01T00:00:00Z"));
    // The other write drops the changes for the snapshot before.
    expect(await save(large(6, "y"))).toEqual([4, 4]);
  });

  it("takes a new snapshot once the changes written come to its size", async () => {
    const snapshot = memoryText();
    const changes = memoryText();
    const document = snapshotDocument(snapshot, changes);
    await document.write(large(0));
    // A fifth of the snapshot, in every change until the next one.
    const grown = { ...large(0), added: "z".repeat(1_000) };
    for (let tick = 1; tick <= 20; tick += 1) await document.write({ ...grown, tick });
    expect([snapshot.writes, changes.writes]).toEqual([2, 19]);
    expect(changes.text!.length).toBeLessThan(150);
    expect((await document.read())?.value).toEqual({ ...grown, tick: 20 });
  });

  // A file's text ends with a line break, which the size of a change leaves out.
  it("writes a change only while it is shorter than the snapshot", async () => {
    const base = { text: "x".repeat(900) };
    const save = async (length: number) => {
      const snapshot = memoryText();
      const changes = memoryText();
      const document = snapshotDocument(snapshot, changes);
      await document.write(base);
      const size = snapshot.text!.length;
      await document.write({ ...base, more: "y".repeat(length) });
      return { size, change: changes.text?.length };
    };
    const { size, change } = await save(1);
    const room = size - change!;
    expect((await save(room)).change).toBe(size - 1);
    expect((await save(room + 1)).change).toBeUndefined();
  });

  it("dates the document by its latest save", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const document = snapshotDocument(memoryText(), memoryText());
    await document.write(large(1));
    vi.advanceTimersByTime(60_000);
    await document.write(large(2));
    expect((await document.read())?.savedAt).toBe("2026-01-01T00:01:00.000Z");
  });

  it.each<[string, (snapshot: Text, changes: Text) => void, number]>([
    [
      "was replaced by something else",
      (snapshot) => snapshot.set(snapshot.text!.replace('"tick":1', '"tick":7')),
      7,
    ],
    ["has damaged changes", (_, changes) => changes.set('{"snapshot":"'), 1],
    // Each names the right snapshot.
    ...[
      "[]",
      "[1,2]",
      "null",
      '{"in":{}}',
      '{"in":[["tick"]]}',
      '{"in":[["tick",[]]]}',
      '{"in":[],"without":[1]}',
      '{"ahead":{},"keep":1}',
      '{"ahead":[],"keep":-1}',
    ].map((damaged): [string, (snapshot: Text, changes: Text) => void, number] => [
      `has ${damaged} for its changes`,
      (_, changes) =>
        changes.set(`${changes.text!.slice(0, changes.text!.indexOf('"change":') + 9)}${damaged}}`),
      1,
    ]),
    [
      "has changes in a form of a later version",
      (_, changes) => changes.set(changes.text!.replace('"in"', '"later"')),
      1,
    ],
  ])("reads the snapshot alone when it %s", async (_, edit, tick) => {
    const snapshot = memoryText();
    const changes = memoryText();
    const document = snapshotDocument(snapshot, changes);
    await document.write(large(1));
    await document.write(large(2));
    edit(snapshot, changes);

    expect((await document.read())?.value).toEqual(large(tick));
    await document.write(large(9));
    expect((await document.read())?.value).toEqual(large(9));
  });

  it.each<[string, (document: DocumentStore, snapshot: Text, changes: Text) => unknown]>([
    ["right after a change", () => {}],
    ["after another snapshot", (document) => document.write(large(3, "y"))],
    [
      "after another snapshot and its changes",
      async (document) => {
        await document.write(large(3, "y"));
        await document.write(large(4, "y"));
      },
    ],
    ["once the snapshot is old", () => vi.advanceTimersByTime(SNAPSHOT_MAX_AGE_MS)],
    ["after the snapshot was removed", (_, snapshot) => snapshot.remove()],
    ["after the snapshot was damaged", (_, snapshot) => snapshot.set("{")],
    ["after an edit by hand", (_, snapshot) => snapshot.set(JSON.stringify(large(7, "y")))],
  ])("does not bring an old change back when the value returns %s", async (_, between) => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const snapshot = memoryText();
    const changes = memoryText();
    const document = snapshotDocument(snapshot, changes);
    await document.write(large(1));
    await document.write(large(2));
    await between(document, snapshot, changes);
    await document.write(large(1));
    expect((await document.read())?.value).toEqual(large(1));
  });

  it("counts the changes in bytes, as the limit on reading a text does", async () => {
    const snapshot = memoryText();
    const changes = memoryText();
    const document = snapshotDocument(snapshot, changes);
    await document.write(large(1));
    // Fewer characters than the snapshot has, and more bytes.
    await document.write({ ...large(1), more: "\u20ac".repeat(2_500) });
    expect([snapshot.writes, changes.writes]).toEqual([2, 0]);
  });

  it.each(["snapshot", "changes"] as const)(
    "fails a save and keeps both texts when the %s cannot be read",
    async (which) => {
      vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
      const texts = { snapshot: memoryText(), changes: memoryText() };
      const document = snapshotDocument(texts.snapshot, texts.changes);
      await document.write(large(1));
      await document.write(large(2));
      const before = [texts.snapshot.text, texts.changes.text];
      // A new snapshot is due, so the save reads both.
      vi.advanceTimersByTime(SNAPSHOT_MAX_AGE_MS);
      const { read } = texts[which];
      texts[which].read = async () => {
        throw Object.assign(new Error("I/O error"), { code: "EIO" });
      };
      await expect(document.write(large(3))).rejects.toThrow("I/O error");
      expect([texts.snapshot.text, texts.changes.text]).toEqual(before);

      texts[which].read = read;
      expect((await document.read())?.value).toEqual(large(2));
      await document.write(large(3));
      expect((await document.read())?.value).toEqual(large(3));
    },
  );

  // No later read can do better with these, so they are replaced.
  it.each(["snapshot", "changes"] as const)("replaces %s over the size limit", async (which) => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const texts = { snapshot: memoryText(), changes: memoryText() };
    const document = snapshotDocument(texts.snapshot, texts.changes);
    await document.write(large(1));
    await document.write(large(2));
    vi.advanceTimersByTime(SNAPSHOT_MAX_AGE_MS);
    const { read } = texts[which];
    texts[which].read = async () => {
      throw new OversizedDocumentError("too large");
    };
    if (which === "changes") expect((await document.read())?.value).toEqual(large(1));
    await document.write(large(3));
    texts[which].read = read;
    expect((await document.read())?.value).toEqual(large(3));
  });

  it("reads again when the snapshot is replaced between its two reads", async () => {
    let afterRead = () => {};
    const snapshot = memoryText(() => afterRead());
    const changes = memoryText();
    const writer = snapshotDocument(snapshot, changes);
    await writer.write(large(1));
    await writer.write(large(2));
    const other = { snapshot: memoryText(), changes: memoryText() };
    const next = snapshotDocument(other.snapshot, other.changes);
    await next.write(large(3, "y"));
    await next.write(large(4, "y"));

    afterRead = () => {
      afterRead = () => {};
      snapshot.set(other.snapshot.text!);
      changes.set(other.changes.text!);
    };
    expect((await snapshotDocument(snapshot, changes).read())?.value).toEqual(large(4, "y"));
  });
});

describe.each<StorageBackend>(["json", "sqlite"])("the scheduler state in %s", (backend) => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lurkloot-snapshot-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const open = (folder = dir) =>
    openRuntimeStorage(backend, join(folder, "state.json"), join(folder, "config.json"));

  // The state after the n-th minute of farming. Every fifth earns a reward.
  function farmed(minute: number): SchedulerState {
    const state = structuredClone(DEFAULT_STATE);
    state.lastTickAt = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    state.sessions.twitch.lastWatchedMinutes = minute;
    state.campaigns.twitch = Array.from({ length: 40 }, (_, index) => ({
      id: `campaign-${index}`,
      name: "x".repeat(200),
      rewards: [{ id: "reward", watchedMinutes: index === 0 ? minute : 0 }],
    })) as never;
    state.obtainedRewardTimes = {
      twitch: { "campaign-0": { reward: `2026-01-01T00:0${Math.floor(minute / 5)}:00.000Z` } },
    } as never;
    return state;
  }

  it("has what cannot be fetched again in the snapshot, which an older version reads", async () => {
    const storage = await open();
    const { state } = storage.account("twitch");
    // What an older version would load: the first document alone.
    const snapshot = async (): Promise<SchedulerState> => {
      if (backend === "json")
        return JSON.parse(
          await readFile(join(dir, "state.json.accounts", "twitch", "state.json"), "utf8"),
        );
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(join(dir, "state.json.sqlite"), { readOnly: true });
      const found = db
        .prepare("SELECT body FROM documents WHERE name = 'account/twitch/state'")
        .get();
      db.close();
      return JSON.parse(String(found?.body));
    };
    for (let minute = 0; minute < 12; minute += 1) {
      await state.save(farmed(minute));
      const older = await snapshot();
      expect(older.obtainedRewardTimes).toEqual(farmed(minute).obtainedRewardTimes);
      // As of the last reward, and whole.
      expect(older.sessions.twitch.lastWatchedMinutes).toBe(minute - (minute % 5));
      expect(older.campaigns.twitch).toHaveLength(40);
    }
    await storage.close();
  });

  it("loses at most the save in flight when it is killed at any step", async () => {
    const storage = await open();
    const { state } = storage.account("twitch");
    const loaded: number[] = [];
    const kill = async () => {
      // What is on the disk now, opened as the next start would.
      const copy = await mkdtemp(join(tmpdir(), "lurkloot-killed-"));
      const live = hooks.aroundRename;
      hooks.aroundRename = async () => {};
      await cp(dir, copy, { recursive: true });
      const restarted = await open(copy);
      const found = await restarted.account("twitch").state.load();
      loaded.push(found.sessions.twitch.lastWatchedMinutes ?? 0);
      expect(found.campaigns.twitch[0]?.rewards[0]?.watchedMinutes ?? 0).toBe(loaded.at(-1));
      await restarted.close();
      await rm(copy, { recursive: true, force: true });
      hooks.aroundRename = live;
    };
    hooks.aroundRename = kill;
    for (let minute = 1; minute <= 12; minute += 1) {
      loaded.length = 0;
      await state.save(farmed(minute));
      await kill();
      // Before the rename the earlier save is there, and after it this one.
      expect(loaded).toEqual(backend === "json" ? [minute - 1, minute, minute] : [minute]);
    }
    await storage.close();
  });

  it("keeps the last of several saves at once, by any handle", async () => {
    const storage = await open();
    const handles = [storage.account("twitch").state, storage.account("twitch").state];
    await handles[0]!.save(farmed(1));
    // Every fifth needs a new snapshot, the others only a change.
    for (let minute = 2; minute < 22; minute += 2) {
      await Promise.all([0, 1].map((later) => handles[later]!.save(farmed(minute + later))));
      for (const handle of handles)
        expect((await handle.load()).sessions.twitch.lastWatchedMinutes).toBe(minute + 1);
    }
    await storage.close();
  });

  it("goes back to the state it had", async () => {
    const storage = await open();
    const { state } = storage.account("twitch");
    for (const minute of [1, 2, 5, 1]) await state.save(farmed(minute));
    expect((await state.load()).sessions.twitch.lastWatchedMinutes).toBe(1);
    await storage.close();
  });

  it("adds rows to a full diagnostics history without rewriting it", async () => {
    const storage = await open();
    const { diagnostics } = storage.account("twitch");
    const rows = Array.from({ length: 510 }, (_, index) => ({ id: 510 - index, text: "x" }));
    const sizes: number[] = [];
    for (let ahead = 10; ahead >= 0; ahead -= 5) {
      await diagnostics.write(rows.slice(ahead, ahead + 500));
      expect((await diagnostics.read())?.value).toEqual(rows.slice(ahead, ahead + 500));
      if (backend === "json") {
        const folder = join(dir, "state.json.accounts", "twitch");
        sizes.push((await readFile(join(folder, "diagnostics.json"))).length);
        if (ahead < 10)
          expect((await readFile(join(folder, "diagnostics.changes.json"))).length).toBeLessThan(
            sizes[0] / 20,
          );
      }
    }
    expect(new Set(sizes).size).toBeLessThanOrEqual(1);
    await storage.close();
  });

  it("goes on with the changes of an earlier process", async () => {
    for (let minute = 1; minute <= 3; minute += 1) {
      const storage = await open();
      await storage.account("twitch").state.save(farmed(minute));
      await storage.close();
    }
    const storage = await open();
    const { state } = storage.account("twitch");
    expect((await state.load()).sessions.twitch.lastWatchedMinutes).toBe(3);
    await storage.removeAccount("twitch");
    expect((await state.load()).sessions.twitch.lastWatchedMinutes).toBeUndefined();
    expect(await storage.accountIds()).toEqual([]);
    await storage.close();
  });
});

it("starts from the default state when only the changes are left", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lurkloot-snapshot-"));
  const folder = join(dir, "state.json.accounts", "twitch");
  const storage = await openRuntimeStorage("json", join(dir, "state.json"), join(dir, "c.json"));
  const { state } = storage.account("twitch");
  await state.save(structuredClone(DEFAULT_STATE));
  await writeFile(join(folder, "state.changes.json"), '{"snapshot":"x","change":{"in":[]}}');
  await rm(join(folder, "state.json"));
  expect(await state.load()).toEqual(await storage.account("kick").state.load());
  expect(await readdir(folder)).toEqual(["state.changes.json"]);
  await rm(dir, { recursive: true, force: true });
});
