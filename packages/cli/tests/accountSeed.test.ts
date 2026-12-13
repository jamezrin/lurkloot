import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";
import { seedAccount } from "../src/accountSeed";
import type { Logger } from "../src/logger";
import { openRuntimeStorage, type RuntimeStorage } from "../src/runtimeStorage";

const BACKENDS = ["json", "sqlite"] as const;
const AT = new Date().toISOString();

let dir: string;
let path: string;
let storage: RuntimeStorage;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-seed-"));
  path = join(dir, "state.json");
});
afterEach(async () => {
  await storage.close();
  await rm(dir, { recursive: true, force: true });
});

function recordingLogger(): Logger & { warn: Mock<Logger["warn"]> } {
  return {
    level: "info",
    log: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn<Logger["warn"]>(),
    error: vi.fn(),
  };
}

const event = (id: string, platform?: Platform) => ({
  id,
  at: AT,
  category: "activity",
  code: "session_started",
  level: "info",
  data: {},
  ...(platform ? { platform } : {}),
});
const session = (platform: Platform) => ({
  id: `${platform}-session`,
  platform,
  startedAt: AT,
  tallies: {},
  rewardCounts: {},
});
const row = (id: string, platform?: Platform) => ({
  id,
  at: AT,
  category: "diagnostic",
  level: "info",
  message: id,
  ...(platform ? { platform } : {}),
});

const lane = () => ({
  version: 1,
  knownComplete: {},
  completedUntil: { nopixel: Date.now() + 60_000 },
  unavailableUntil: {},
  identityRequiredUntil: {},
});

function oldState(): SchedulerState {
  const state = mergeSchedulerState(undefined);
  return {
    ...state,
    sessions: {
      twitch: { platform: "twitch", offlineChecks: 0, status: "watching" },
      kick: { platform: "kick", offlineChecks: 2, status: "watching" },
    },
    farmingSessions: {
      twitch: { id: "twitch-session", startedAt: AT },
      kick: { id: "kick-session", startedAt: AT },
    },
    lastTickAt: AT,
  };
}

async function fill(store: RuntimeStorage): Promise<void> {
  await store.state.save(oldState());
  await store.activity.write({
    version: 1,
    events: [event("t", "twitch"), event("k", "kick"), event("both")],
    sessions: [session("twitch"), session("kick")],
  });
  await store.diagnostics.write([row("both"), row("k", "kick"), row("t", "twitch")]);
  await store.lane.write(lane());
}

const OLD_ROWS = {
  state: "scheduler",
  activity: "activity",
  diagnostics: "diagnostics",
  lane: "twitch-extension-lane",
};
const OLD_FILES = {
  state: "state.json",
  activity: "state.json.activity.json",
  diagnostics: "state.json.diagnostics.json",
  lane: "twitch-extension-lane.json",
};

// The old documents exactly as stored, write times included.
async function oldDocuments(backend: (typeof BACKENDS)[number]): Promise<unknown> {
  if (backend === "json")
    return Promise.all(Object.values(OLD_FILES).map((name) => readFile(join(dir, name), "utf8")));
  const db = new DatabaseSync(`${path}.sqlite`);
  try {
    return db.prepare("SELECT * FROM documents WHERE name NOT LIKE 'account/%'").all();
  } finally {
    db.close();
  }
}

async function overwriteOld(
  backend: (typeof BACKENDS)[number],
  name: keyof typeof OLD_FILES,
  body: string,
): Promise<void> {
  if (backend === "json") return writeFile(join(dir, OLD_FILES[name]), body);
  const db = new DatabaseSync(`${path}.sqlite`);
  try {
    db.prepare("UPDATE documents SET body = ? WHERE name = ?").run(body, OLD_ROWS[name]);
  } finally {
    db.close();
  }
}

const ids = (value: unknown) => (value as { id: string }[]).map(({ id }) => id);

describe.each(BACKENDS)("seedAccount on %s storage", (backend) => {
  beforeEach(async () => {
    storage = await openRuntimeStorage(backend, path, join(dir, "config.json"));
  });

  it("gives each first account its own platform's part and leaves the old documents alone", async () => {
    await fill(storage);
    const before = await oldDocuments(backend);
    const logger = recordingLogger();
    const started = new Date().toISOString();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });
    await seedAccount(storage, { id: "kick", platform: "kick" }, { logger });

    const empty = mergeSchedulerState(undefined);
    for (const [platform, other, own] of [
      ["twitch", "kick", "t"],
      ["kick", "twitch", "k"],
    ] as const) {
      const account = storage.account(platform);
      const state = await account.state.load();
      expect(state.sessions[platform]).toEqual(oldState().sessions[platform]);
      expect(state.sessions[other]).toEqual(empty.sessions[other]);
      expect(state.farmingSessions).toEqual({
        [platform]: oldState().farmingSessions?.[platform],
      });
      const activity = (await account.activity.read())?.value as {
        version: number;
        events: unknown[];
        sessions: unknown[];
      };
      expect(activity.version).toBe(1);
      expect(ids(activity.events)).toEqual([own, "both"]);
      expect(activity.sessions).toEqual([session(platform)]);
      expect(ids((await account.diagnostics.read())?.value)).toEqual(["both", own]);
      const marker = (await account.seeded.read())?.value as { version: number; at: string };
      expect(marker).toEqual({ version: 1, at: expect.any(String) });
      expect(marker.at >= started && marker.at <= new Date().toISOString()).toBe(true);
    }
    expect((await storage.account("twitch").lane.read())?.value).toMatchObject({
      completedUntil: { nopixel: expect.any(Number) },
    });
    expect(await storage.account("kick").lane.read()).toBeUndefined();
    expect(await oldDocuments(backend)).toEqual(before);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("copies once, even after the account's state was emptied", async () => {
    await fill(storage);
    const logger = recordingLogger();
    const twitch = { id: "twitch", platform: "twitch" } as const;
    await seedAccount(storage, twitch, { logger });
    const account = storage.account("twitch");
    const marker = await account.seeded.read();
    await account.state.save(mergeSchedulerState(undefined));
    await account.activity.write({ version: 1, events: [], sessions: [] });
    await seedAccount(storage, twitch, { logger });

    expect((await account.state.load()).sessions.twitch.status).toBe("idle");
    expect((await account.activity.read())?.value).toEqual({
      version: 1,
      events: [],
      sessions: [],
    });
    expect(await account.seeded.read()).toEqual(marker);
  });

  it.each([
    ["a later account", "twitch-2", undefined],
    ["an id that was removed once", "twitch", "2026-12-01T00:00:00.000Z"],
  ])("copies nothing to %s, but marks it", async (_name, id, removedAt) => {
    await fill(storage);
    await seedAccount(
      storage,
      { id, platform: "twitch" },
      { removedAt, logger: recordingLogger() },
    );
    const account = storage.account(id);
    expect((await account.state.load()).sessions.twitch.status).toBe("idle");
    for (const name of ["activity", "diagnostics", "lane"] as const)
      expect(await account[name].read()).toBeUndefined();
    expect((await account.seeded.read())?.value).toEqual({ version: 1, at: expect.any(String) });
  });

  it("marks a first account when there is nothing to copy", async () => {
    const logger = recordingLogger();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });
    const account = storage.account("twitch");
    for (const name of ["activity", "diagnostics", "lane"] as const)
      expect(await account[name].read()).toBeUndefined();
    expect(await account.seeded.read()).toBeDefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["state", "{bad"],
    ["state", "[]"],
    ["state", '{"campaigns":{"twitch":[null]}}'],
    ["activity", "{bad"],
    ["activity", '{"events":[]}'],
    ["activity", '{"version":2,"events":[]}'],
    ["diagnostics", "{bad"],
    ["diagnostics", "{}"],
    ["lane", "{bad"],
    ["lane", "{}"],
    ["lane", JSON.stringify("x".repeat(10_000))],
  ] as const)("starts without an unusable %s document: %.40s", async (name, body) => {
    await fill(storage);
    await overwriteOld(backend, name, body);
    const before = await oldDocuments(backend);
    const logger = recordingLogger();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });

    const account = storage.account("twitch");
    const copied = {
      state: (await account.state.load()).sessions.twitch.status === "watching",
      activity: Boolean(await account.activity.read()),
      diagnostics: Boolean(await account.diagnostics.read()),
      lane: Boolean(await account.lane.read()),
    };
    expect(copied).toEqual({
      state: true,
      activity: true,
      diagnostics: true,
      lane: true,
      [name]: false,
    });
    expect(await account.seeded.read()).toBeDefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain(name === "lane" ? "extension" : name);
    expect(await oldDocuments(backend)).toEqual(before);
  });

  it.each(["state", "activity", "diagnostics", "lane", "seeded"] as const)(
    "rejects without a marker when writing the %s document fails, and then succeeds",
    async (name) => {
      await fill(storage);
      const twitch = { id: "twitch", platform: "twitch" } as const;
      const logger = recordingLogger();
      const fail = async () => {
        throw new Error("disk full");
      };
      const failing: RuntimeStorage = {
        ...storage,
        account: (id) => {
          const account = storage.account(id);
          return name === "state"
            ? { ...account, state: { ...account.state, save: fail } }
            : { ...account, [name]: { ...account[name], write: fail } };
        },
      };
      await expect(seedAccount(failing, twitch, { logger })).rejects.toThrow("disk full");
      const account = storage.account("twitch");
      expect(await account.seeded.read()).toBeUndefined();

      await seedAccount(storage, twitch, { logger });
      expect((await account.state.load()).sessions.twitch.status).toBe("watching");
      expect(await account.activity.read()).toBeDefined();
      expect(await account.seeded.read()).toBeDefined();
    },
  );

  it("rejects without a marker when an old document cannot be read", async () => {
    await fill(storage);
    const unreadable: RuntimeStorage = {
      ...storage,
      activity: {
        ...storage.activity,
        read: async () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      },
    };
    const logger = recordingLogger();
    await expect(
      seedAccount(unreadable, { id: "twitch", platform: "twitch" }, { logger }),
    ).rejects.toThrow("permission denied");
    expect(await storage.account("twitch").seeded.read()).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("never copies over an account whose marker is damaged", async () => {
    await fill(storage);
    const twitch = { id: "twitch", platform: "twitch" } as const;
    await seedAccount(storage, twitch, { logger: recordingLogger() });
    const account = storage.account("twitch");
    await account.state.save(mergeSchedulerState(undefined));
    if (backend === "json") {
      await writeFile(join(`${path}.accounts`, "twitch", "seeded.json"), "{bad");
    } else {
      const db = new DatabaseSync(`${path}.sqlite`);
      try {
        db.exec("UPDATE documents SET body = '{bad' WHERE name = 'account/twitch/seeded'");
      } finally {
        db.close();
      }
    }
    await seedAccount(storage, twitch, { logger: recordingLogger() });
    expect((await account.state.load()).sessions.twitch.status).toBe("idle");
    expect((await account.seeded.read())?.value).toEqual({ version: 1, at: expect.any(String) });
  });
});

it("leaves no temporary files behind", async () => {
  storage = await openRuntimeStorage("json", path, join(dir, "config.json"));
  await fill(storage);
  await seedAccount(storage, { id: "kick", platform: "kick" }, { logger: recordingLogger() });
  expect((await readdir(join(`${path}.accounts`, "kick"))).sort()).toEqual([
    "activity.json",
    "diagnostics.json",
    "seeded.json",
    "state.json",
  ]);
});
