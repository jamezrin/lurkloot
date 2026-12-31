import {
  type FileHandle,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { documentOwner, seedAccount } from "../src/accountSeed";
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
    expect((await account.seeded.read())?.value).toEqual({
      version: 1,
      at: expect.any(String),
      removedAt,
    });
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
    ["state", "{bad", "is not valid JSON"],
    ["state", "[]", "does not have the expected form"],
    ["activity", "{bad", "is not valid JSON"],
    ["activity", '{"events":[]}', "does not have the expected form"],
    ["activity", '{"version":2,"events":[]}', "is from a newer version of Lurkloot"],
    ["diagnostics", "{bad", "is not valid JSON"],
    ["diagnostics", "{}", "does not have the expected form"],
    ["lane", "{bad", "is not valid JSON"],
    ["lane", "{}", "does not have the expected form"],
    ["lane", JSON.stringify("x".repeat(10_000)), "is larger than its limit"],
  ] as const)("starts without an unusable %s document: %.40s", async (name, body, cause) => {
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
    const warning = logger.warn.mock.calls[0]?.[0];
    expect(warning).toContain(name === "lane" ? "extension" : name);
    // The file and the cause, but none of the text.
    expect(warning).toContain(backend === "json" ? join(dir, OLD_FILES[name]) : `${path}.sqlite`);
    expect(warning).toContain(cause);
    expect(warning).not.toContain("bad");
    expect(await oldDocuments(backend)).toEqual(before);
  });

  it.each([
    ["sessions", { sessions: { twitch: null } }],
    ["sessions", { sessions: "x" }],
    ["sessions", { sessions: { twitch: { platform: "twitch" } } }],
    [
      "sessions",
      {
        sessions: {
          twitch: { platform: "twitch", status: "watching", offlineChecks: 0, channel: "x" },
        },
      },
    ],
    [
      "sessions",
      {
        sessions: {
          twitch: { platform: "twitch", status: "watching", offlineChecks: 0, startedAt: "soon" },
        },
      },
    ],
    ["campaigns", { campaigns: null }],
    ["campaigns", { campaigns: { twitch: {} } }],
    ["campaigns", { campaigns: { twitch: [null] } }],
    ["campaigns", { campaigns: { twitch: [{ id: "1", name: "n" }] } }],
    ["watchlistStatus", { watchlistStatus: { twitch: { lastCheckedAt: AT } } }],
    ["channelPointsBalances", { channelPointsBalances: { twitch: { accountId: "1" } } }],
    [
      "channelPointsBalances",
      {
        channelPointsBalances: {
          twitch: { accountId: "1", channels: { somechannel: { checkedAt: AT, points: "5" } } },
        },
      },
    ],
    ["farmingSessions", { farmingSessions: { twitch: 1 } }],
    ["deadlineInfeasibleRewardIds", { deadlineInfeasibleRewardIds: { twitch: 5 } }],
    ["obtainedRewardTimes", { obtainedRewardTimes: { twitch: 5 } }],
    ["lastTickAt", { lastTickAt: 5 }],
  ])("uses the default for a damaged part of the state: %s %j", async (part, change) => {
    await fill(storage);
    const damaged = { ...oldState(), ...change };
    await overwriteOld(backend, "state", JSON.stringify(damaged));
    const logger = recordingLogger();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });
    const empty = mergeSchedulerState(undefined);
    const state = await storage.account("twitch").state.load();
    const expected = pickPlatformState(oldState(), "twitch", empty);
    const absent = change[part as keyof typeof change] === null;
    expect(state).toEqual({
      ...mergeSchedulerState(expected),
      [part]: empty[part as keyof SchedulerState],
    });
    // Nothing is missing from a part that is not there.
    expect(logger.warn).toHaveBeenCalledTimes(absent ? 0 : 1);
    if (!absent) expect(logger.warn.mock.calls[0]?.[0]).toMatch(new RegExp(`damaged.*${part}`));
  });

  it("does not warn about the other platform's damaged part, and keeps it out", async () => {
    await fill(storage);
    await overwriteOld(
      backend,
      "state",
      JSON.stringify({ ...oldState(), campaigns: { kick: [null] } }),
    );
    const logger = recordingLogger();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });
    expect((await storage.account("twitch").state.load()).sessions.twitch.status).toBe("watching");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("leaves out only the campaigns that are damaged", async () => {
    await fill(storage);
    const reward = {
      id: "r",
      name: "Reward",
      status: "claimed",
      requiredMinutes: 60,
      watchedMinutes: 60,
      // As an earlier version stored it.
      benefitType: "BADGE",
    };
    const good = { id: "good", platform: "twitch", name: "g", status: "active", rewards: [reward] };
    const bad = { ...good, id: "bad", rewards: [{ id: 5 }] };
    await overwriteOld(
      backend,
      "state",
      JSON.stringify({ ...oldState(), campaigns: { twitch: [bad, good] } }),
    );
    const logger = recordingLogger();
    await seedAccount(storage, { id: "twitch", platform: "twitch" }, { logger });
    const { campaigns } = await storage.account("twitch").state.load();
    expect(campaigns.twitch).toMatchObject([
      { id: "good", rewards: [{ status: "claimed", benefits: [{ type: "badge" }] }] },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(["activity", "diagnostics", "lane"] as const)(
    "farms without an old %s document that cannot be read",
    async (name) => {
      await fill(storage);
      const logger = recordingLogger();
      await seedAccount(
        failingToRead(storage, name, "EACCES"),
        { id: "twitch", platform: "twitch" },
        { logger },
      );
      const account = storage.account("twitch");
      expect(await account[name].read()).toBeUndefined();
      expect((await account.state.load()).sessions.twitch.status).toBe("watching");
      expect(await account.seeded.read()).toBeDefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const warning = logger.warn.mock.calls[0]?.[0];
      expect(warning).toContain(backend === "json" ? OLD_FILES[name] : `${path}.sqlite`);
      expect(warning).toContain("EACCES");
    },
  );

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

  it.each([
    ["state", "EACCES"],
    ["activity", "EMFILE"],
    ["diagnostics", "EBUSY"],
  ] as const)("rejects without a marker when the old %s cannot be read: %s", async (name, code) => {
    await fill(storage);
    const logger = recordingLogger();
    const seeding = seedAccount(
      failingToRead(storage, name, code),
      { id: "twitch", platform: "twitch" },
      { logger },
    );
    await expect(seeding).rejects.toThrow(code);
    await expect(seeding).rejects.toThrow(
      backend === "json" ? join(dir, OLD_FILES[name]) : `${path}.sqlite`,
    );
    expect(await storage.account("twitch").seeded.read()).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("puts the copies on the disk before the marker", async () => {
    await fill(storage);
    const synced = new Set<number>();
    const probe = await open(dir);
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const sync = handles.sync;
    vi.spyOn(handles, "sync").mockImplementation(async function (this: FileHandle) {
      synced.add((await this.stat()).ino);
      return sync.call(this);
    });
    let before: Set<number> | undefined;
    const watched: RuntimeStorage = {
      ...storage,
      account: (id) => {
        const account = storage.account(id);
        return {
          ...account,
          seeded: {
            ...account.seeded,
            write: async (value) => {
              before = new Set(synced);
              await account.seeded.write(value);
            },
          },
        };
      },
    };
    try {
      await seedAccount(
        watched,
        { id: "twitch", platform: "twitch" },
        { logger: recordingLogger() },
      );
    } finally {
      vi.restoreAllMocks();
    }
    if (backend === "sqlite") {
      // Each write is a transaction of its own, on the disk once it is
      // committed: SQLite's defaults, which this must not change.
      const db = new DatabaseSync(`${path}.sqlite`);
      expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      db.close();
      return;
    }
    const account = join(`${path}.accounts`, "twitch");
    const files = ["state", "activity", "diagnostics", "lane"].map((name) => `${name}.json`);
    for (const file of [
      ...files.map((name) => join(account, name)),
      account,
      dirname(account),
      dir,
    ])
      expect(before?.has((await stat(file)).ino), file).toBe(true);
  });

  it.each([
    "{bad",
    "{}",
    "[]",
    JSON.stringify({ version: 2, at: AT }),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ version: 1, at: "soon" }),
    JSON.stringify({ version: 1, at: AT, removedAt: 5 }),
  ])("never copies over an account whose marker is damaged: %s", async (body) => {
    await fill(storage);
    const twitch = { id: "twitch", platform: "twitch" } as const;
    await seedAccount(storage, twitch, { logger: recordingLogger() });
    const account = storage.account("twitch");
    await account.state.save(mergeSchedulerState(undefined));
    if (backend === "json") {
      await writeFile(join(`${path}.accounts`, "twitch", "seeded.json"), body);
    } else {
      const db = new DatabaseSync(`${path}.sqlite`);
      try {
        db.prepare("UPDATE documents SET body = ? WHERE name = 'account/twitch/seeded'").run(body);
      } finally {
        db.close();
      }
    }
    await seedAccount(storage, twitch, { logger: recordingLogger() });
    expect((await account.state.load()).sessions.twitch.status).toBe("idle");
    const marker = (await account.seeded.read())?.value as { at: string };
    expect(marker).toEqual({ version: 1, at: expect.any(String) });
    expect(Date.parse(marker.at)).not.toBeNaN();
  });

  it("tells whose documents they are by the removal known when their copy began", async () => {
    const removed = "2026-12-01T00:00:00.000Z";
    const later = "2026-12-02T00:00:00.000Z";
    const twitch = { id: "twitch", platform: "twitch" } as const;
    const { seeded } = storage.account("twitch");
    expect(await documentOwner(seeded, undefined)).toBe("current");
    expect(await documentOwner(seeded, removed)).toBe("removed");
    // The marker's own time is after both removals.
    await seedAccount(storage, twitch, { logger: recordingLogger() });
    expect(await documentOwner(seeded, undefined)).toBe("current");
    expect(await documentOwner(seeded, removed)).toBe("removed");
    expect(await documentOwner(seeded, "yesterday")).toBe("unknown");

    await storage.removeAccount("twitch");
    await seedAccount(storage, twitch, { removedAt: removed, logger: recordingLogger() });
    expect(await documentOwner(seeded, removed)).toBe("current");
    expect(await documentOwner(seeded, later)).toBe("removed");
  });
});

// The storage with one old document whose reads fail.
function failingToRead(
  store: RuntimeStorage,
  name: keyof typeof OLD_FILES,
  code: string,
): RuntimeStorage {
  const key = name === "state" ? "storedState" : name;
  return {
    ...store,
    [key]: {
      ...store[key],
      read: async () => {
        throw Object.assign(new Error(`${code}: not now`), { code });
      },
    },
  };
}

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
