import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  open as openFile,
  rm,
  stat,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, loadConfig } from "../src/config";
import { createAccountsConfigStore } from "../src/settingsStore";
import { openRuntimeReader, openRuntimeStorage } from "../src/runtimeStorage";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-backends-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.each(["json", "sqlite"] as const)("%s runtime storage", (backend) => {
  it("isolates documents and restores detached state and history after reopening", async () => {
    const path = join(dir, "state.json");
    const open = () => openRuntimeStorage(backend, path, join(dir, "config.json"));
    const first = await open();
    try {
      expect(await first.activity.read()).toBeUndefined();
      const state = await first.state.load();
      state.sessions.twitch.status = "watching";
      await first.state.save(state);
      state.sessions.twitch.status = "idle";
      await Promise.all([
        first.activity.write({ events: [1] }),
        first.diagnostics.write([{ message: "test" }]),
        first.preferences.write({ version: 1, sidebar: "expanded" }),
        first.lane.write({ deadlines: [] }),
        first.pausedAccounts.write({ version: 1, accounts: ["twitch"] }),
        first.updateCheck.write({ latest: "2.0.0" }),
      ]);
    } finally {
      await first.close();
    }
    const second = await open();
    try {
      expect((await second.state.load()).sessions.twitch.status).toBe("watching");
      expect((await second.activity.read())?.value).toEqual({ events: [1] });
      expect((await second.diagnostics.read())?.savedAt).toMatch(/^\d{4}-/);
      expect((await second.preferences.read())?.value).toEqual({
        version: 1,
        sidebar: "expanded",
      });
      expect((await second.lane.read())?.value).toEqual({ deadlines: [] });
      expect((await second.pausedAccounts.read())?.value).toEqual({
        version: 1,
        accounts: ["twitch"],
      });
      expect((await second.updateCheck.read())?.value).toEqual({ latest: "2.0.0" });
      // They are no account's documents.
      expect(await second.accountIds()).toEqual([]);
    } finally {
      await second.close();
    }
    if (backend === "sqlite") {
      expect(await readdir(dir)).toEqual(["state.json.sqlite"]);
      expect((await readFile(path + ".sqlite")).subarray(0, 15).toString()).toBe("SQLite format 3");
    }
  });

  it("keeps each account's documents apart from the others and the old ones", async () => {
    const path = join(dir, "state.json");
    const open = () => openRuntimeStorage(backend, path, join(dir, "config.json"));
    const documents = ["activity", "diagnostics", "lane", "seeded"] as const;
    const first = await open();
    try {
      expect(await first.accountIds()).toEqual([]);
      const state = await first.state.load();
      await first.state.save({ ...state, lastTickAt: "old" });
      for (const name of ["activity", "diagnostics", "lane"] as const)
        await first[name].write({ owner: "old" });
      for (const id of ["twitch", "twitch-2"]) {
        const account = first.account(id);
        expect((await account.state.load()).lastTickAt).toBeUndefined();
        await account.state.save({ ...state, lastTickAt: id });
        for (const name of documents) {
          expect(await account[name].read()).toBeUndefined();
          await account[name].write({ owner: id });
        }
      }
    } finally {
      await first.close();
    }

    if (backend === "json") {
      for (const id of ["twitch", "twitch-2"])
        expect((await readdir(join(`${path}.accounts`, id))).sort()).toEqual([
          "activity.json",
          "diagnostics.json",
          "lane.json",
          "seeded.json",
          "state.json",
        ]);
    } else {
      const db = new DatabaseSync(`${path}.sqlite`);
      try {
        expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
        const names = db.prepare("SELECT name FROM documents ORDER BY name").all();
        expect(names.map(({ name }) => name)).toEqual(
          expect.arrayContaining([
            "account/twitch-2/state",
            "account/twitch/activity",
            "account/twitch/diagnostics",
            "account/twitch/lane",
            "account/twitch/seeded",
            "account/twitch/state",
          ]),
        );
      } finally {
        db.close();
      }
    }

    const second = await open();
    try {
      expect(await second.accountIds()).toEqual(["twitch", "twitch-2"]);
      await second.removeAccount("twitch");
      await second.removeAccount("twitch");
      await second.removeAccount("kick");
      expect(await second.accountIds()).toEqual(["twitch-2"]);

      const removed = second.account("twitch");
      const kept = second.account("twitch-2");
      expect((await removed.state.load()).lastTickAt).toBeUndefined();
      expect((await kept.state.load()).lastTickAt).toBe("twitch-2");
      expect((await second.state.load()).lastTickAt).toBe("old");
      for (const name of documents) {
        expect(await removed[name].read()).toBeUndefined();
        expect((await kept[name].read())?.value).toEqual({ owner: "twitch-2" });
      }
      for (const name of ["activity", "diagnostics", "lane"] as const)
        expect((await second[name].read())?.value).toEqual({ owner: "old" });
    } finally {
      await second.close();
    }
  });

  it("refuses anything that is not an account id", async () => {
    const storage = await openRuntimeStorage(backend, join(dir, "state.json"), "unused");
    try {
      for (const id of ["", "..", "../twitch", "twitch/..", "twitch-0", "twitch-02", "Kick", "*"]) {
        expect(() => storage.account(id)).toThrow(/not an account id/);
        await expect(storage.removeAccount(id)).rejects.toThrow(/not an account id/);
      }
    } finally {
      await storage.close();
    }
  });

  it("lists only accounts that have a stored document", async () => {
    const path = join(dir, "state.json");
    const storage = await openRuntimeStorage(backend, path, "unused");
    try {
      await storage.account("kick").seeded.write({ version: 1 });
      if (backend === "json") {
        await mkdir(join(`${path}.accounts`, "twitch"));
        await mkdir(join(`${path}.accounts`, "twitch-2"));
        await writeFile(join(`${path}.accounts`, "twitch-2", ".state.json.1.tmp"), "{");
        await writeFile(join(`${path}.accounts`, "twitch-3"), "a file");
        await mkdir(join(`${path}.accounts`, "backup"));
        await writeFile(join(`${path}.accounts`, "backup", "state.json"), "{}");
      }
      expect(await storage.accountIds()).toEqual(["kick"]);
    } finally {
      await storage.close();
    }
  });

  it("keeps the backend when the settings are saved", async () => {
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({ storage: backend, uiPreferences: "server", updateCheck: false }),
    );
    await createAccountsConfigStore(configPath).update((document) => ({
      ...document,
      shared: { ...document.shared, pollIntervalMinutes: 9 },
    }));
    expect(loadConfig(configPath)).toMatchObject({
      storage: backend,
      uiPreferences: "server",
      updateCheck: false,
      document: { shared: { pollIntervalMinutes: 9 } },
    });
  });
});

it("rejects unknown backends", () => {
  expect(() => parseConfig({ storage: "typo" }, "config.json")).toThrow(/Unknown storage/);
});

it("opens a missing SQLite store for export without creating files or directories", async () => {
  const view = await openRuntimeReader(
    "sqlite",
    join(dir, "absent", "state.json"),
    join(dir, "config.json"),
  );
  try {
    expect((await view.state.load()).campaigns.twitch).toEqual([]);
    expect(await view.diagnostics.read()).toBeUndefined();
  } finally {
    await view.close();
  }
  expect(await readdir(dir)).toEqual([]);
});

it("names a damaged database, suggests recovery and leaves its bytes intact", async () => {
  const path = join(dir, "state");
  const file = path + ".sqlite";
  await writeFile(file, "damaged database bytes");
  await expect(openRuntimeStorage("sqlite", path, "config.json")).rejects.toThrow(
    /state\.sqlite.*backup/i,
  );
  expect(await readFile(file, "utf8")).toBe("damaged database bytes");
});

it("yields to timers during SQLite contention and distinguishes locked from missing", async () => {
  const path = join(dir, "state");
  const storage = await openRuntimeStorage("sqlite", path, "config.json");
  const db = new DatabaseSync(path + ".sqlite");
  try {
    await storage.activity.write({ session: "kept" });
    db.exec("BEGIN EXCLUSIVE");
    const release = setTimeout(() => db.exec("ROLLBACK"), 30);
    try {
      expect((await storage.activity.read())?.value).toEqual({ session: "kept" });
    } finally {
      clearTimeout(release);
    }
    db.exec("BEGIN EXCLUSIVE");
    await expect(storage.activity.read()).rejects.toThrow(/locked/i);
    db.exec("ROLLBACK");
    expect((await storage.activity.read())?.value).toEqual({ session: "kept" });
  } finally {
    db.close();
    await storage.close();
  }
});

describe.each(["json", "sqlite"] as const)("%s document contract", (backend) => {
  it("replaces a document and keeps failed reads distinct from missing data", async () => {
    const path = join(dir, "state");
    const storage = await openRuntimeStorage(backend, path, "unused");
    try {
      await storage.activity.write({ old: 1 });
      await storage.activity.write({ next: 2 });
      expect((await storage.activity.read())?.value).toEqual({ next: 2 });
      if (backend === "json") {
        await writeFile(path + ".activity.json", "{bad");
      } else {
        const db = new DatabaseSync(path + ".sqlite");
        try {
          db.exec("UPDATE documents SET body = '{bad' WHERE name = 'activity'");
        } finally {
          db.close();
        }
      }
      await expect(storage.activity.read()).rejects.toBeInstanceOf(SyntaxError);
      expect(await storage.lane.read()).toBeUndefined();
    } finally {
      await storage.close();
    }
  });
});

it("has the paused accounts on the disk once a JSON write resolves", async () => {
  const path = join(dir, "state.json");
  const storage = await openRuntimeStorage("json", path, "unused");
  const handle = await openFile(dir, "r");
  const files = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const synced: number[] = [];
  const { sync } = files;
  const spy = vi.spyOn(files, "sync").mockImplementation(async function (this: typeof handle) {
    synced.push((await this.stat()).ino);
    await sync.call(this);
  });
  try {
    await storage.pausedAccounts.write({ version: 1, accounts: ["twitch"] });
  } finally {
    spy.mockRestore();
    await storage.close();
  }
  // The file before it gets its name, then the folder with the name.
  expect(synced).toEqual([(await stat(`${path}.paused-accounts.json`)).ino, (await stat(dir)).ino]);
});

it("validates preference sharing independently of storage", () => {
  for (const storage of [undefined, "json", "sqlite"]) {
    expect(parseConfig({ storage }, "config.json").uiPreferences).toBeUndefined();
    expect(parseConfig({ storage, uiPreferences: "browser" }, "config.json").uiPreferences).toBe(
      "browser",
    );
  }
  expect(() => parseConfig({ uiPreferences: "sqlite" }, "config.json")).toThrow(/uiPreferences/);
});

it("takes only true or false for the update check", () => {
  expect(parseConfig({}, "config.json").updateCheck).toBeUndefined();
  for (const updateCheck of [true, false])
    expect(parseConfig({ updateCheck }, "config.json").updateCheck).toBe(updateCheck);
  for (const updateCheck of ["false", 0, null])
    expect(() => parseConfig({ updateCheck }, "config.json")).toThrow(/updateCheck must be/);
});

it("initializes SQLite schema v1 and refuses newer databases even for export", async () => {
  const path = join(dir, "state");
  const file = path + ".sqlite";
  const storage = await openRuntimeStorage("sqlite", path, "unused");
  await storage.close();
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    db.exec("PRAGMA user_version = 2");
  } finally {
    db.close();
  }
  const bytes = await readFile(file);
  for (const open of [openRuntimeReader, openRuntimeStorage]) {
    await expect(open("sqlite", path, "unused")).rejects.toThrow(/schema version 2/);
    expect(await readFile(file)).toEqual(bytes);
  }
});

it.each(["json", "sqlite"] as const)("bounds %s cooldown reads and writes", async (backend) => {
  const path = join(dir, "state.json");
  const storage = await openRuntimeStorage(backend, path, "unused");
  try {
    await storage.lane.write({ ok: true });
    const oversized = "é".repeat(5000);
    await expect(storage.lane.write(oversized)).rejects.toThrow(/size limit/);
    expect((await storage.lane.read())?.value).toEqual({ ok: true });
    if (backend === "sqlite") {
      const db = new DatabaseSync(path + ".sqlite");
      try {
        db.prepare("UPDATE documents SET body = ? WHERE name = 'twitch-extension-lane'").run(
          JSON.stringify(oversized),
        );
      } finally {
        db.close();
      }
    } else await writeFile(join(dir, "twitch-extension-lane.json"), JSON.stringify(oversized));
    const oversizedRead = storage.lane.read();
    await expect(oversizedRead).rejects.toThrow(/size limit/);
    await expect(oversizedRead).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    await storage.close();
  }
});
