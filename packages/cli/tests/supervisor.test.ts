import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineSettings, Platform, PlatformAuthHealth } from "@lurkloot/shared/models";
import { overlaySettingsPatch } from "@lurkloot/shared/settings";
import type { Account, AccountsReading, CheckedIdentity } from "../src/accountRegistry";
import { createActivityHistory } from "../src/activityStore";
import type { Logger } from "../src/logger";
import { type AccountEngine, createAccountEngine } from "../src/runtime/accountEngine";
import type { SettingsStore } from "../src/runtime/run";
import { createSettingsHub, SETTINGS_TURN_MS } from "../src/runtime/settingsHub";
import {
  AccountUnavailableError,
  createSupervisor,
  ENGINE_RETRY_MS,
  ENGINE_START_OFFSET_MS,
  REGISTRY_CHECK_MS,
  UnknownAccountError,
} from "../src/runtime/supervisor";
import {
  type AccountDocuments,
  openRuntimeStorage,
  type RuntimeStorage,
} from "../src/runtimeStorage";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { deferred } from "./helpers/deferred";
import { idleTransport, memoryRuntimeStorage } from "./helpers/fakeFarming";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-13T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

const account = (id: string, extra: Partial<Account> = {}): Account => ({
  id,
  platform: id.split("-")[0] as Platform,
  recorded: true,
  ...extra,
});

function recordingLogger() {
  const lines: string[] = [];
  const add = (level: string) => (message: string, scope?: string) =>
    void lines.push(`${level} [${scope}] ${message}`);
  const logger: Logger = {
    level: "debug",
    log: () => undefined,
    debug: add("debug"),
    info: add("info"),
    warn: add("warn"),
    error: add("error"),
  };
  return { logger, lines, about: (text: string | RegExp) => lines.filter((l) => l.match(text)) };
}

function settingsMemory() {
  const initial = structuredClone(DEFAULT_CLI_SETTINGS);
  initial.pollIntervalMinutes = 1;
  initial.autoClaim = true;
  initial.platform.twitch.enabled = true;
  initial.platform.kick.enabled = true;
  const memory = { current: toEngineSettings(initial) };
  const store: SettingsStore = {
    load: async () => structuredClone(memory.current),
    save: async (next: EngineSettings) => {
      memory.current = next;
    },
    applyPatch: overlaySettingsPatch,
  };
  return { memory, store };
}

// One engine as the supervisor got it, with the real controller in it.
interface Built {
  engine: AccountEngine;
  transport: ReturnType<typeof idleTransport>;
  refresh: ReturnType<typeof vi.spyOn>;
  health: { current: Partial<PlatformAuthHealth> };
}

function setup(ids: string[] = ["twitch", "twitch-2", "kick"], backing?: RuntimeStorage) {
  const registry = {
    accounts: ids.map((id) => account(id)),
    removed: {} as Record<string, string>,
    failure: undefined as string | undefined,
    // Fails the reading of the removals only, as a passing failure can.
    removalsFailure: undefined as string | undefined,
    idle: [] as Account[],
  };
  const readAccounts = vi.fn(
    (): AccountsReading =>
      registry.failure
        ? { accounts: [], lookupFailed: true, failure: registry.failure }
        : {
            accounts: registry.accounts.map((each) => ({ ...each })),
            lookupFailed: false,
            idle: registry.idle,
          },
  );
  const log = recordingLogger();
  const { memory, store } = settingsMemory();
  const hub = createSettingsHub(store, log.logger);
  const write = vi.spyOn(hub, "write");
  const storage = Object.assign(memoryRuntimeStorage(), backing);
  const steps: string[] = [];
  const removeAccount = storage.removeAccount;
  storage.removeAccount = vi.fn(async (id: string) => {
    steps.push(`delete ${id}`);
    await removeAccount(id);
  });
  const built: Record<string, Built[]> = {};
  const build = async (
    { id, platform }: Account,
    settings: SettingsStore,
    documents: AccountDocuments,
  ): Promise<AccountEngine> => {
    const transport = idleTransport();
    const health = { current: { status: "healthy" } as Partial<PlatformAuthHealth> };
    vi.spyOn(transport.adapters[platform], "checkAuthHealth").mockImplementation(async () => ({
      status: "healthy",
      checkedAt: new Date().toISOString(),
      ...health.current,
    }));
    const engine = createAccountEngine({
      label: id,
      platforms: [platform],
      settings,
      storage: { ...documents, activityHistory: createActivityHistory(documents.activity) },
      transport,
      logger: log.logger,
      notificationEnv: [],
      checkCredentialAvailability: async () => ({ status: "available" }),
      saveExtensionSettings: (send) => hub.write(id, send),
    });
    const stop = engine.stop;
    engine.stop = vi.fn(async () => {
      await stop();
      steps.push(`stopped ${id}`);
    });
    const refresh = vi.spyOn(transport.adapters[platform], "refreshCampaigns");
    (built[id] ??= []).push({ engine, transport, refresh, health });
    return engine;
  };
  const createEngine = vi.fn(build);
  const recordIdentity = vi.fn((_id: string, _identity: CheckedIdentity) => undefined);
  const supervisor = createSupervisor({
    readAccounts,
    removedAt: (id) => {
      if (registry.failure || registry.removalsFailure)
        throw new Error(registry.failure ?? registry.removalsFailure);
      return registry.removed[id];
    },
    recordIdentity,
    storage,
    settings: hub,
    createEngine,
    logger: log.logger,
  });
  supervisors.push(supervisor);
  return {
    supervisor,
    registry,
    storage,
    memory,
    write,
    createEngine,
    build,
    recordIdentity,
    steps,
    ...log,
    last: (id: string) => built[id]!.at(-1)!,
    count: (id: string) => built[id]?.length ?? 0,
    ticks: (id: string) => built[id]?.at(-1)?.refresh.mock.calls.length ?? 0,
    remove(id: string) {
      registry.accounts = registry.accounts.filter((each) => each.id !== id);
      registry.removed[id] = new Date().toISOString();
    },
    seed(id: string, text = marker(0, registry.removed[id])) {
      storage.stored.set(`account/${id}/seeded`, text);
      storage.stored.set(`account/${id}/lane`, '"kept"');
    },
    async run() {
      await supervisor.open();
      const started = supervisor.start();
      await flush();
      return { started };
    },
  };
}

const laneMemory = () => ({
  version: 1,
  knownComplete: {},
  completedUntil: { nopixel: Date.now() + 60 * MINUTE },
  unavailableUntil: {},
  identityRequiredUntil: {},
});

const marker = (ms: number, removedAt?: string) =>
  JSON.stringify({ version: 1, at: at(ms), removedAt });

const flush = () => vi.advanceTimersByTimeAsync(0);
const supervisors: { stop(): Promise<void> }[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) {
    const stopped = supervisor.stop().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await stopped;
  }
  vi.useRealTimers();
});

describe("farming several accounts", () => {
  it("farms all of them, starting those of one platform apart", async () => {
    const farm = setup();
    const { started } = await farm.run();
    expect([farm.ticks("twitch"), farm.ticks("twitch-2"), farm.ticks("kick")]).toEqual([1, 0, 1]);
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS - 1);
    expect(farm.ticks("twitch-2")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await started;
    await flush();
    expect(farm.ticks("twitch-2")).toBe(1);
    expect(farm.supervisor.accounts()).toEqual(
      ["twitch", "twitch-2", "kick"].map((id) => ({
        account: account(id),
        engine: farm.last(id).engine,
        failed: false,
      })),
    );
    await vi.advanceTimersByTimeAsync(MINUTE);
    for (const id of ["twitch", "twitch-2", "kick"]) expect(farm.ticks(id)).toBeGreaterThan(1);
  });

  it("goes on without an engine that cannot be created, and tries it again", async () => {
    const farm = setup();
    farm.createEngine.mockImplementation(async (...args) => {
      if (args[0].id === "twitch") throw new Error("No transport");
      return farm.build(...args);
    });
    await farm.run();
    expect([farm.ticks("twitch-2"), farm.ticks("kick")]).toEqual([1, 1]);
    expect(farm.supervisor.accounts()[0]).toEqual({ account: account("twitch"), failed: true });
    await expect(farm.supervisor.send("twitch", { type: "getSnapshot" })).rejects.toBeInstanceOf(
      AccountUnavailableError,
    );
    expect(farm.about("No transport")).toHaveLength(1);
    farm.createEngine.mockImplementation(farm.build);
    await vi.advanceTimersByTimeAsync(ENGINE_RETRY_MS - 1);
    expect(farm.count("twitch")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(farm.ticks("twitch")).toBe(1);
    expect(farm.supervisor.accounts()[0]!.failed).toBe(false);
    await expect(farm.supervisor.send("twitch", { type: "getSnapshot" })).resolves.toBeDefined();
  });

  it.each(["open", "start"] as const)("stops an engine that fails to %s first", async (step) => {
    const farm = setup(["twitch", "kick"]);
    const stopping = deferred<void>();
    farm.createEngine.mockImplementation(async (...args) => {
      const engine = await farm.build(...args);
      if (args[0].id !== "twitch" || farm.count("twitch") > 1) return engine;
      engine[step] = async () => {
        throw new Error("Broken");
      };
      const stop = engine.stop;
      engine.stop = async () => {
        await stopping.promise;
        await stop();
      };
      return engine;
    });
    await farm.run();
    expect(farm.supervisor.accounts()[0]).toEqual({ account: account("twitch"), failed: true });
    expect(farm.ticks("kick")).toBe(1);
    // Never a second engine beside one that has not gone yet.
    await vi.advanceTimersByTimeAsync(5 * ENGINE_RETRY_MS);
    expect(farm.count("twitch")).toBe(1);
    expect(farm.about("Trying again")).toEqual([]);
    stopping.resolve();
    await flush();
    expect(farm.about("Trying again in 60 s")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(ENGINE_RETRY_MS);
    expect(farm.count("twitch")).toBe(2);
    expect(farm.ticks("twitch")).toBe(1);
  });

  it("creates no engine, and stores nothing, until the account's documents are ready", async () => {
    const farm = setup(["twitch", "kick"]);
    const read = vi.spyOn(farm.storage.storedState, "read").mockImplementation(async () => {
      if (!farm.storage.stored.has("account/kick/seeded")) return undefined;
      throw new Error("Disk error");
    });
    farm.storage.stored.set("account/kick/seeded", JSON.stringify({ version: 1, at: at(0) }));
    await farm.run();
    await vi.advanceTimersByTimeAsync(ENGINE_RETRY_MS - 1);
    expect(farm.count("twitch")).toBe(0);
    expect(farm.supervisor.accounts()[0]!.failed).toBe(true);
    expect([...farm.storage.stored.keys()].filter((name) => /\/twitch\//.test(name))).toEqual([]);
    expect(farm.ticks("kick")).toBeGreaterThan(0);
    read.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(farm.ticks("twitch")).toBe(1);
  });

  it.each(["rejected sign-in", "stop"])("a %s leaves the others farming", async (what) => {
    const farm = setup();
    await farm.run();
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS);
    if (what === "stop") farm.remove("twitch");
    else farm.last("twitch").health.current = { status: "invalid_credentials" };
    await vi.advanceTimersByTimeAsync(MINUTE);
    const before = farm.ticks("twitch");
    const others = [farm.ticks("twitch-2"), farm.ticks("kick")];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(farm.ticks("twitch")).toBe(before);
    expect(farm.ticks("twitch-2")).toBeGreaterThanOrEqual(others[0]! + 2);
    expect(farm.ticks("kick")).toBeGreaterThanOrEqual(others[1]! + 2);
  });

  it("a pause leaves the others ticking", async () => {
    const farm = setup();
    await farm.run();
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS);
    const pause = (enabled: boolean) =>
      farm.supervisor.send("twitch", { type: "setPlatformEnabled", platform: "twitch", enabled });
    await pause(false);
    await flush();
    const before = farm.ticks("twitch");
    const kick = farm.ticks("kick");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(farm.ticks("twitch")).toBe(before);
    expect(farm.ticks("kick")).toBeGreaterThanOrEqual(kick + 2);
    // Accounts of one platform still share its settings, so `twitch-2` has
    // nothing to farm meanwhile. Its own jobs go on, and no message reaches it:
    // only they can find that the pause is over.
    const paused = farm.ticks("twitch-2");
    await pause(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(farm.ticks("twitch-2")).toBeGreaterThan(paused);
  });

  it("ticks every account once and starts nothing else with runOnce", async () => {
    const farm = setup();
    await farm.supervisor.open();
    const ran = farm.supervisor.runOnce();
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS);
    await ran;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    for (const id of ["twitch", "twitch-2", "kick"]) expect(farm.ticks(id)).toBe(1);
  });
});

it("names an account left idle once, and keeps its data", async () => {
  const farm = setup(["twitch", "kick"]);
  farm.registry.idle = [account("twitch-2")];
  farm.seed("twitch-2");
  await farm.run();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(farm.about("twitch-2")).toEqual([
    expect.stringContaining("The account twitch-2 is not farmed, because twitch is in use"),
  ]);
  expect(farm.count("twitch-2")).toBe(0);
  expect(farm.storage.stored.get("account/twitch-2/lane")).toBe('"kept"');
});

describe("a changing account list", () => {
  it("starts an added account and stops a removed one, then deletes its documents", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    farm.registry.accounts.splice(1, 0, account("twitch-2"));
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.ticks("twitch-2")).toBe(1);
    expect(farm.supervisor.accounts().map((each) => each.account.id)).toEqual([
      "twitch",
      "twitch-2",
      "kick",
    ]);
    farm.remove("twitch-2");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.steps).toEqual(["stopped twitch-2", "delete twitch-2"]);
    expect([...farm.storage.stored.keys()].join()).not.toContain("twitch-2");
    await expect(farm.supervisor.send("twitch-2", { type: "getSnapshot" })).rejects.toBeInstanceOf(
      UnknownAccountError,
    );
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([farm.count("twitch"), farm.count("twitch-2"), farm.count("kick")]).toEqual([1, 1, 1]);
    expect([...farm.storage.stored.keys()].join()).not.toContain("twitch-2");
  });

  it("has an added account ready when reconcile answers, without waiting for its start", async () => {
    const farm = setup(["twitch"]);
    await farm.run();
    farm.registry.accounts.push(account("twitch-2"));
    // No timer is advanced, so nothing here waits for the start offset.
    await Promise.all([farm.supervisor.reconcile(), farm.supervisor.reconcile()]);
    expect(farm.count("twitch-2")).toBe(1);
    await expect(farm.supervisor.send("twitch-2", { type: "getSnapshot" })).resolves.toBeDefined();
    expect(farm.ticks("twitch-2")).toBe(0);
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS);
    expect(farm.ticks("twitch-2")).toBe(1);
  });

  it("answers reconcile while an engine of an earlier pass is still being created", async () => {
    const farm = setup(["twitch"]);
    await farm.run();
    const creating = deferred<void>();
    farm.createEngine.mockImplementationOnce(async (...args) => {
      await creating.promise;
      return farm.build(...args);
    });
    farm.registry.accounts.push(account("twitch-2"));
    const first = vi.fn();
    const second = vi.fn();
    void farm.supervisor.reconcile().then(first);
    await flush();
    farm.registry.accounts.push(account("kick"));
    void farm.supervisor.reconcile().then(second);
    await flush();
    expect(farm.count("kick")).toBe(1);
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
    creating.resolve();
    await flush();
    expect(first).toHaveBeenCalled();
  });

  it("gives an id no new engine before the old one has gone", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    const stopping = deferred<void>();
    const { engine } = farm.last("twitch");
    const stop = engine.stop;
    engine.stop = async () => {
      await stopping.promise;
      await stop();
    };
    const before = farm.registry.accounts;
    farm.remove("twitch");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    farm.registry.accounts = before;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(farm.count("twitch")).toBe(1);
    expect(farm.ticks("kick")).toBeGreaterThan(1);
    stopping.resolve();
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.steps.slice(0, 2)).toEqual(["stopped twitch", "delete twitch"]);
    expect(farm.count("twitch")).toBe(2);
    expect(farm.ticks("twitch")).toBe(1);
  });

  it("keeps the documents of an account that disappears without being removed", async () => {
    const farm = setup();
    await farm.run();
    farm.registry.accounts = farm.registry.accounts.filter(({ id }) => id !== "twitch-2");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.steps).toEqual(["stopped twitch-2"]);
  });

  it.each([
    [
      "the lookup fails during the stop",
      (farm: ReturnType<typeof setup>) => {
        farm.registry.failure = "broken";
      },
    ],
    [
      "its old removal is no longer listed",
      (farm: ReturnType<typeof setup>) => {
        delete farm.registry.removed.twitch;
      },
    ],
  ])(
    "keeps the documents of a brought back account that disappears when %s",
    async (_name, lose) => {
      const farm = setup(["twitch", "kick"]);
      farm.registry.removed.twitch = at(-1);
      farm.seed("twitch");
      await farm.run();
      const stopping = deferred<void>();
      const { engine } = farm.last("twitch");
      const stop = engine.stop;
      engine.stop = async () => {
        await stopping.promise;
        await stop();
      };
      farm.registry.accounts = farm.registry.accounts.filter(({ id }) => id !== "twitch");
      await farm.supervisor.reconcile();
      lose(farm);
      stopping.resolve();
      await flush();
      expect(farm.steps).toEqual(["stopped twitch"]);
      expect(farm.storage.stored.has("account/twitch/lane")).toBe(true);
    },
  );

  it("keeps the documents of an engine that did not stop cleanly", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    farm.last("twitch").transport.dispose = async () => {
      throw new Error("Helper still running");
    };
    farm.last("twitch").engine.stop = async () => {
      throw new Error("Helper still running");
    };
    farm.remove("twitch");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.about("Helper still running")).toHaveLength(1);
    expect(farm.steps).toEqual([]);
  });

  it("gives an id whose engine did not stop no second one, shows it as failed and still ends", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    const stop = vi.fn(async () => {
      throw new Error("Helper still running");
    });
    farm.last("twitch").engine.stop = stop;
    farm.remove("twitch");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.supervisor.accounts().map((each) => each.account.id)).toEqual(["kick"]);

    // A new sign-in takes the id.
    farm.registry.accounts.push(account("twitch", { signedInAt: new Date().toISOString() }));
    await farm.supervisor.reconcile();
    await vi.advanceTimersByTimeAsync(2 * ENGINE_RETRY_MS);
    expect(farm.count("twitch")).toBe(1);
    expect(farm.supervisor.accounts()).toMatchObject([
      { account: { id: "kick" }, failed: false },
      { account: { id: "twitch" }, failed: true, engine: undefined },
    ]);
    await expect(farm.supervisor.send("twitch", { type: "getSnapshot" })).rejects.toThrow(
      AccountUnavailableError,
    );
    expect(farm.steps).toEqual([]);

    const tries = stop.mock.calls.length;
    await expect(farm.supervisor.stop()).rejects.toThrow("Helper still running");
    expect(stop.mock.calls.length).toBeGreaterThan(tries);
    expect(farm.steps).toEqual(["stopped kick"]);
  });

  it("reports an engine that did not stop, even if its account is gone", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    farm.last("twitch").engine.stop = async () => {
      throw new Error("Helper still running");
    };
    farm.remove("twitch");
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    await expect(farm.supervisor.stop()).rejects.toThrow("Helper still running");
    expect(farm.steps).toEqual(["stopped kick"]);
  });

  it("deletes what it prepared for an account removed at that moment", async () => {
    const farm = setup(["twitch"]);
    await farm.run();
    const creating = deferred<void>();
    farm.createEngine.mockImplementationOnce(async (...args) => {
      await creating.promise;
      return farm.build(...args);
    });
    farm.registry.accounts.push(account("twitch-2"));
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    farm.remove("twitch-2");
    // Whatever the clock says, the removal came after the account was prepared.
    farm.registry.removed["twitch-2"] = at(0);
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.steps).toEqual([]);
    creating.resolve();
    await flush();
    expect(farm.steps).toEqual(["stopped twitch-2", "delete twitch-2"]);
    expect(farm.ticks("twitch-2")).toBe(0);
  });

  it("changes nothing while the list cannot be read", async () => {
    const farm = setup();
    await farm.run();
    await vi.advanceTimersByTimeAsync(ENGINE_START_OFFSET_MS);
    farm.registry.failure = "/auth/credentials.json is not valid JSON";
    const before = farm.ticks("twitch-2");
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(farm.createEngine).toHaveBeenCalledTimes(3);
    expect(farm.steps).toEqual([]);
    expect(farm.ticks("twitch-2")).toBeGreaterThan(before + 5);
    expect(farm.supervisor.accounts()).toHaveLength(3);
    expect(farm.about("is not valid JSON")).toHaveLength(1);
  });

  it("does not start at all from a list it cannot read", async () => {
    const farm = setup();
    farm.seed("twitch");
    farm.registry.failure = "/auth/credentials.json is not valid JSON";
    const before = new Map(farm.storage.stored);
    await expect(farm.supervisor.open()).rejects.toThrow("/auth/credentials.json");
    expect(farm.createEngine).not.toHaveBeenCalled();
    expect(farm.storage.stored).toEqual(before);
  });
});

describe("documents left from an earlier run", () => {
  it.each([
    ["that knows of no removal", marker(-2), true],
    // The copy began before the removal and ended after it.
    ["that knows of no removal, but is newer", marker(0), true],
    ["of an earlier removal", marker(0, at(-3)), true],
    ["damaged", "{", true],
    ["without a time", JSON.stringify({ version: 1 }), true],
    ["missing", undefined, true],
    ["written after the removal", marker(0, at(-1)), false],
  ])("of a removed id, with a marker %s", async (_name, text, deleted) => {
    const farm = setup(["twitch", "kick"]);
    farm.registry.removed["twitch-2"] = at(-1);
    farm.seed("twitch-2", text ?? "");
    if (text === undefined) farm.storage.stored.delete("account/twitch-2/seeded");
    await farm.supervisor.open();
    expect(farm.steps).toEqual(deleted ? ["delete twitch-2"] : []);
    expect(farm.storage.stored.has("account/twitch-2/lane")).toBe(!deleted);
  });

  it("that cannot be read stop their own account only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lurkloot-supervisor-"));
    const path = join(dir, "state.json");
    await mkdir(`${path}.accounts`);
    // Folders that lead to themselves: every read of them fails.
    for (const id of ["twitch-2", "twitch-3", "twitch-4"])
      await symlink(id, join(`${path}.accounts`, id));
    const storage = await openRuntimeStorage("json", path, join(dir, "config.json"));
    const farm = setup(["twitch-2", "kick"], storage);
    farm.registry.removed["twitch-3"] = at(-1);
    try {
      await farm.supervisor.open();
      expect(farm.supervisor.accounts()).toMatchObject([
        { account: { id: "twitch-2" }, failed: true },
        { account: { id: "kick" }, failed: false },
      ]);
      expect(farm.about(/^error .*twitch-2.*ELOOP/)).toHaveLength(1);
      expect(farm.about(/^warn .*removed account twitch-3.*ELOOP/)).toHaveLength(1);
      expect(farm.about(/^warn .*Kept the stored data of twitch-4/)).toHaveLength(1);
      await farm.supervisor.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("are emptied once for an id the environment brought back", async () => {
    const farm = setup(["twitch"]);
    farm.registry.accounts = [account("twitch", { recorded: false })];
    farm.registry.removed.twitch = at(-1);
    farm.seed("twitch", marker(-2));
    // The old shared documents belong to the removed account too.
    farm.storage.stored.set("twitch-extension-lane", '"old"');
    await farm.supervisor.open();
    expect(farm.steps).toEqual(["delete twitch"]);
    expect(farm.storage.stored.has("account/twitch/lane")).toBe(false);
    await farm.supervisor.stop();

    const again = setup(["twitch"]);
    again.registry.removed.twitch = at(-1);
    for (const [name, text] of farm.storage.stored) again.storage.stored.set(name, text);
    again.storage.stored.set("account/twitch/lane", '"new"');
    await again.supervisor.open();
    expect(again.steps).toEqual([]);
    expect(again.storage.stored.get("account/twitch/lane")).toBe('"new"');
  });

  it("do not reach a new sign-in when their account was removed while they were copied", async () => {
    const farm = setup(["twitch"]);
    farm.storage.stored.set("twitch-extension-lane", JSON.stringify(laneMemory()));
    const copying = deferred<void>();
    const { account: documents } = farm.storage;
    farm.storage.account = (id) => {
      const own = documents(id);
      const write: typeof own.lane.write = async (value) => {
        await copying.promise;
        await own.lane.write(value);
      };
      return { ...own, lane: { ...own.lane, write } };
    };
    const opening = farm.supervisor.open();
    await vi.advanceTimersByTimeAsync(1_000);
    // By another process, and this one stops before it sees that.
    farm.remove("twitch");
    await vi.advanceTimersByTimeAsync(1_000);
    const stopping = farm.supervisor.stop();
    copying.resolve();
    await Promise.all([opening, stopping]);
    expect(farm.storage.stored.has("account/twitch/lane")).toBe(true);

    const again = setup(["twitch"]);
    again.registry.removed = farm.registry.removed;
    for (const [name, text] of farm.storage.stored) again.storage.stored.set(name, text);
    await again.supervisor.open();
    expect(again.steps).toEqual(["delete twitch"]);
    expect(again.storage.stored.has("account/twitch/lane")).toBe(false);
    await again.supervisor.stop();

    // What the new sign-in stores is its own, at every later start.
    again.storage.stored.set("account/twitch/lane", '"new"');
    const third = setup(["twitch"]);
    third.registry.removed = farm.registry.removed;
    for (const [name, text] of again.storage.stored) third.storage.stored.set(name, text);
    await third.supervisor.open();
    expect(third.steps).toEqual([]);
    expect(third.storage.stored.get("account/twitch/lane")).toBe('"new"');
  });

  it.each(["twitch", "twitch-2"])(
    "are kept when the time their id was removed cannot be read: %s",
    async (id) => {
      const farm = setup(["twitch"]);
      farm.registry.removed[id] = "yesterday";
      farm.seed(id, marker(0));
      await farm.supervisor.open();
      expect(farm.steps).toEqual([]);
      expect(farm.storage.stored.get(`account/${id}/lane`)).toBe('"kept"');
    },
  );

  it.each([["missing"], ["damaged"]])(
    "are kept for an id never removed, with a marker %s",
    async (state) => {
      const farm = setup(["twitch"]);
      for (const id of ["twitch", "twitch-3"]) {
        farm.seed(id, "{");
        if (state === "missing") farm.storage.stored.delete(`account/${id}/seeded`);
      }
      await farm.supervisor.open();
      expect(farm.steps).toEqual([]);
      for (const id of ["twitch", "twitch-3"])
        expect(farm.storage.stored.get(`account/${id}/lane`)).toBe('"kept"');
      // Only the id the registry does not know is worth a line.
      expect(farm.about(/^warn .*twitch-3/)).toHaveLength(1);
      expect(farm.lines).toHaveLength(1);
    },
  );

  it("of a removed user are not opened when only the removals cannot be read", async () => {
    const farm = setup(["twitch"]);
    farm.seed("twitch");
    farm.registry.removed.twitch = at(-1);
    farm.registry.removalsFailure = "Could not read credentials.json (EMFILE)";
    await farm.run();
    expect(farm.createEngine).not.toHaveBeenCalled();
    expect(farm.storage.stored.get("account/twitch/lane")).toBe('"kept"');

    farm.registry.removalsFailure = undefined;
    await vi.advanceTimersByTimeAsync(ENGINE_RETRY_MS);
    expect(farm.steps).toEqual(["delete twitch"]);
    expect(farm.count("twitch")).toBe(1);
  });

  it("without an account are kept, and the others start, when the removals cannot be read", async () => {
    const farm = setup(["kick"]);
    farm.seed("twitch");
    farm.registry.removed.twitch = at(-1);
    farm.registry.removalsFailure = "Could not read credentials.json (EMFILE)";
    await expect(farm.supervisor.open()).resolves.toBeUndefined();
    expect(farm.steps).toEqual([]);
  });

  it("are not touched, nor is an engine created, when the removals cannot be read", async () => {
    const farm = setup(["twitch"]);
    farm.storage.stored.set("scheduler", "{}");
    const ids = farm.storage.accountIds;
    // The file breaks between reading the list and reading the removals.
    farm.storage.accountIds = async () => {
      const result = await ids();
      farm.registry.failure = "broken";
      return result;
    };
    await farm.supervisor.open();
    expect(farm.createEngine).not.toHaveBeenCalled();
    expect([...farm.storage.stored.keys()]).toEqual(["scheduler"]);
    farm.registry.failure = undefined;
    await vi.advanceTimersByTimeAsync(ENGINE_RETRY_MS);
    expect(farm.createEngine).toHaveBeenCalledTimes(1);
  });
});

describe("who an account is", () => {
  const signedIn = { status: "healthy", accountId: "42", login: "nightowl" } as const;

  it("is recorded once per change, with the time the check began", async () => {
    const farm = setup(["twitch"]);
    await farm.supervisor.open();
    farm.last("twitch").health.current = signedIn;
    void farm.supervisor.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(farm.recordIdentity.mock.calls).toEqual([
      ["twitch", { userId: "42", login: "nightowl", checkedAt: at(0) }],
    ]);
    expect(farm.supervisor.accounts()[0]!.account).toEqual(
      account("twitch", { userId: "42", login: "nightowl" }),
    );
    farm.last("twitch").health.current = { ...signedIn, login: "dayowl" };
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(2);
    expect(farm.supervisor.accounts()[0]!.account.login).toBe("dayowl");
  });

  it("is recorded again after a new sign-in of the same user, and not from an older check", async () => {
    const farm = setup(["twitch"]);
    await farm.supervisor.open();
    farm.last("twitch").health.current = signedIn;
    void farm.supervisor.start();
    await flush();
    expect(farm.recordIdentity).toHaveBeenCalledTimes(1);
    // The sign-in cleared the name. The check from before it says nothing.
    farm.registry.accounts = [account("twitch", { signedInAt: at(1) })];
    await vi.advanceTimersByTimeAsync(REGISTRY_CHECK_MS);
    expect(farm.supervisor.accounts()[0]!.account.login).toBeUndefined();
    farm.last("twitch").health.current = { ...signedIn, checkedAt: at(0) };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(1);
    farm.last("twitch").health.current = signedIn;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(2);
  });

  it("that cannot be saved is one warning, and farming goes on", async () => {
    const farm = setup(["twitch"]);
    farm.recordIdentity.mockImplementation(() => {
      throw new Error("EROFS: read-only file system");
    });
    await farm.supervisor.open();
    farm.last("twitch").health.current = signedIn;
    void farm.supervisor.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(farm.ticks("twitch")).toBeGreaterThan(8);
    expect(farm.about("EROFS")).toHaveLength(1);
    expect(farm.supervisor.accounts()[0]!.account.login).toBe("nightowl");
    farm.recordIdentity.mockClear().mockReturnValue(undefined);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(1);
  });

  it("that cannot be saved is tried again only with a new check", async () => {
    const farm = setup(["twitch"]);
    farm.recordIdentity.mockImplementation(() => {
      throw new Error("EROFS: read-only file system");
    });
    await farm.supervisor.open();
    const { health, engine } = farm.last("twitch");
    const commits = vi.fn();
    engine.controller.onCommit(commits);
    health.current = { ...signedIn, checkedAt: at(0) };
    void farm.supervisor.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(commits.mock.calls.length).toBeGreaterThan(5);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(1);
    health.current = { ...signedIn, checkedAt: at(1) };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(farm.recordIdentity).toHaveBeenCalledTimes(2);
    expect(farm.about("EROFS")).toHaveLength(1);
  });
});

describe("stopping", () => {
  it("does not wait for the start offset", async () => {
    const farm = setup();
    const { started } = await farm.run();
    const stopped = farm.supervisor.stop();
    await flush();
    await Promise.all([stopped, started]);
    expect(farm.steps.sort()).toEqual(["stopped kick", "stopped twitch", "stopped twitch-2"]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(farm.ticks("twitch-2")).toBe(0);
    expect(farm.createEngine).toHaveBeenCalledTimes(3);
  });

  it.each(["open", "start"] as const)("ends an engine's %s through its own stop", async (step) => {
    const farm = setup(["twitch"]);
    farm.createEngine.mockImplementationOnce(async (...args) => {
      const engine = await farm.build(...args);
      engine[step] = () => new Promise(() => undefined);
      return engine;
    });
    const settled = vi.fn();
    const opening = farm.supervisor.open();
    if (step === "start") await opening;
    void (step === "start" ? farm.supervisor.start() : opening).then(settled);
    await flush();
    expect(settled).not.toHaveBeenCalled();
    await farm.supervisor.stop();
    await flush();
    // Whoever waits for it goes on, though the engine never answers.
    expect(settled).toHaveBeenCalled();
    expect(farm.steps).toEqual(["stopped twitch"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops an engine that was still being created", async () => {
    const farm = setup(["twitch"]);
    const creating = deferred<void>();
    farm.createEngine.mockImplementationOnce(async (...args) => {
      await creating.promise;
      return farm.build(...args);
    });
    const opening = farm.supervisor.open();
    await flush();
    const stopped = farm.supervisor.stop();
    creating.resolve();
    await Promise.all([opening, stopped]);
    expect(farm.steps).toEqual(["stopped twitch"]);
  });

  it("cancels a retry", async () => {
    const farm = setup(["twitch"]);
    farm.createEngine.mockRejectedValue(new Error("No transport"));
    await farm.run();
    await farm.supervisor.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("announces no retry for an engine that fails once the jobs have stopped", async () => {
    const farm = setup(["twitch"]);
    const broken = deferred<void>();
    farm.createEngine.mockImplementationOnce(async (...args) => {
      const engine = await farm.build(...args);
      engine.start = async () => {
        await broken.promise;
        throw new Error("Broken");
      };
      return engine;
    });
    await farm.run();
    farm.supervisor.stopJobs();
    broken.resolve();
    await flush();
    expect(farm.about(/^error .*Broken/)).toHaveLength(1);
    expect(farm.about("Trying again")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * ENGINE_RETRY_MS);
    expect(farm.count("twitch")).toBe(1);
  });

  it("stops engines side by side", async () => {
    const farm = setup();
    farm.createEngine.mockImplementation(async (...args) => {
      const engine = await farm.build(...args);
      const stop = engine.stop;
      engine.stop = async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        await stop();
      };
      return engine;
    });
    await farm.run();
    const done = vi.fn();
    const stopped = farm.supervisor.stop().then(done);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
    await stopped;
  });

  it("stops the others and reports the failure when one cannot stop", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    farm.last("twitch").engine.stop = async () => {
      throw new Error("Helper still running");
    };
    await expect(farm.supervisor.stop()).rejects.toThrow("Helper still running");
    expect(farm.steps).toEqual(["stopped kick"]);
  });

  it("can stop the jobs first, while messages are still answered", async () => {
    const farm = setup();
    await farm.run();
    farm.supervisor.stopJobs();
    const ticks = farm.ticks("twitch");
    farm.registry.accounts.push(account("twitch-3"));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([farm.ticks("twitch"), farm.ticks("twitch-2")]).toEqual([ticks, 0]);
    expect(farm.count("twitch-3")).toBe(0);
    await expect(farm.supervisor.send("twitch", { type: "getSnapshot" })).resolves.toBeDefined();
    expect(farm.steps).toEqual([]);
    await farm.supervisor.stop();
    await expect(farm.supervisor.send("twitch", { type: "getSnapshot" })).rejects.toBeInstanceOf(
      AccountUnavailableError,
    );
  });
});

describe("messages", () => {
  it("that may save settings go through the hub, and others do not", async () => {
    const farm = setup();
    await farm.supervisor.open();
    const send = farm.supervisor.send;
    await send("twitch", { type: "getSnapshot" });
    expect(farm.write).not.toHaveBeenCalled();
    await send("twitch", { type: "saveSettings", settingsPatch: { autoClaim: false } });
    await send("kick", { type: "setPlatformEnabled", platform: "kick", enabled: false });
    await send("kick", { type: "setAutomation", platform: "kick", enabled: true });
    await send("twitch-2", {
      type: "updateIdleWatchlist",
      platform: "twitch",
      channel: "someone",
      action: "add",
    });
    expect(farm.write.mock.calls.map(([id]) => id)).toEqual(["twitch", "kick", "kick", "twitch-2"]);
    expect(farm.memory.current.platform.twitch.watchlistChannels).toEqual(["someone"]);
  });

  it("switch a Twitch Extension through the hub once, without waiting on themselves", async () => {
    const farm = setup();
    await farm.supervisor.open();
    await expect(
      farm.supervisor.send("twitch", {
        type: "setTwitchExtensionEnabled",
        provider: "nopixel",
        enabled: false,
      }),
    ).resolves.toEqual({ enabled: false });
    expect(farm.write).toHaveBeenCalledTimes(1);
  });

  it("hand a shared change to the other engines, which react to it themselves", async () => {
    const farm = setup(["twitch", "kick"]);
    const { started } = await farm.run();
    await started;
    const handled = vi.spyOn(farm.last("kick").engine.controller, "handleMessage");
    const changes: unknown[] = [];
    farm.last("kick").engine.controller.onCommit((change) => {
      if (change.kind === "settings")
        changes.push([change.previous.pollIntervalMinutes, change.settings.pollIntervalMinutes]);
    });
    await farm.supervisor.send("twitch", {
      type: "saveSettings",
      settingsPatch: { pollIntervalMinutes: 3 },
    });
    expect(handled.mock.calls).toEqual([
      [{ type: "saveSettings", settingsPatch: { pollIntervalMinutes: 3 } }],
    ]);
    await flush();
    expect(changes).toEqual([[1, 3]]);
    const ticks = farm.ticks("kick");
    await vi.advanceTimersByTimeAsync(3 * MINUTE - 1);
    expect(farm.ticks("kick")).toBe(ticks);
    await vi.advanceTimersByTimeAsync(1);
    expect(farm.ticks("kick")).toBe(ticks + 1);
    expect(farm.memory.current.pollIntervalMinutes).toBe(3);
  });

  it("that ask for a tick tick the other engines too, unless they name platforms", async () => {
    const farm = setup(["twitch", "kick"]);
    const { started } = await farm.run();
    await started;
    const handled = vi.spyOn(farm.last("kick").engine.controller, "handleMessage");
    const ticks = farm.ticks("kick");
    await farm.supervisor.send("twitch", {
      type: "saveSettings",
      settingsPatch: { tablessMode: false },
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch"],
    });
    await flush();
    expect(farm.ticks("kick")).toBe(ticks);
    await farm.supervisor.send("twitch", {
      type: "saveSettings",
      settingsPatch: { tablessMode: true },
      tickAfterSave: true,
    });
    await flush();
    expect(farm.ticks("kick")).toBe(ticks + 1);
    expect(handled.mock.calls).toEqual([
      [{ type: "saveSettings", settingsPatch: { tablessMode: false } }],
      [{ type: "saveSettings", settingsPatch: { tablessMode: true }, tickAfterSave: true }],
    ]);
  });

  it("never reach an account removed while they waited for their turn", async () => {
    const farm = setup(["twitch", "kick"]);
    await farm.run();
    farm.last("kick").engine.controller.handleMessage = () => new Promise(() => undefined);
    const handled = vi.spyOn(farm.last("twitch").engine.controller, "handleMessage");
    const settingsPatch = { autoClaim: false };
    const stuck = farm.supervisor.send("kick", { type: "saveSettings", settingsPatch });
    stuck.catch(() => undefined);
    const waiting = farm.supervisor.send("twitch", { type: "saveSettings", settingsPatch });
    const refused = expect(waiting).rejects.toBeInstanceOf(AccountUnavailableError);
    farm.remove("twitch");
    await farm.supervisor.reconcile();
    await refused;
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS);
    expect(handled).not.toHaveBeenCalled();
    expect(farm.memory.current.autoClaim).toBe(true);
  });

  it("to an account nobody has are refused", async () => {
    const farm = setup();
    await farm.supervisor.open();
    await expect(farm.supervisor.send("kick-9", { type: "getSnapshot" })).rejects.toBeInstanceOf(
      UnknownAccountError,
    );
  });

  it.each(["message", "adoption"])(
    "still save when another engine is removed, or stuck, in a settings %s",
    async (what) => {
      const farm = setup();
      await farm.run();
      const stuck = farm.last("twitch-2").engine.controller;
      stuck.handleMessage = () => new Promise(() => undefined);
      const save = (id: string, autoClaim: boolean) =>
        farm.supervisor.send(id, { type: "saveSettings", settingsPatch: { autoClaim } });
      const own = what === "message" ? save("twitch-2", true) : undefined;
      const refused = own && expect(own).rejects.toBeInstanceOf(AccountUnavailableError);
      const saved = save("kick", false);
      await vi.advanceTimersByTimeAsync(2 * SETTINGS_TURN_MS);
      await saved;
      expect(farm.memory.current.autoClaim).toBe(false);

      const done = vi.fn();
      void save("kick", true).then(done);
      farm.remove("twitch-2");
      void farm.supervisor.reconcile();
      await flush();
      await flush();
      expect(done).toHaveBeenCalled();
      expect(farm.memory.current.autoClaim).toBe(true);
      await refused;
    },
  );

  it("that an engine adopts too late do not undo a newer value", async () => {
    const farm = setup(["twitch", "kick"]);
    const loading = deferred<void>();
    let slow = false;
    farm.createEngine.mockImplementation(async (who, settings, documents) =>
      farm.build(
        who,
        who.id !== "kick"
          ? settings
          : {
              ...settings,
              load: async () => {
                if (slow) await loading.promise;
                return settings.load();
              },
            },
        documents,
      ),
    );
    await farm.supervisor.open();
    const { controller } = farm.last("kick").engine;
    const adoptions = vi.spyOn(controller, "handleMessage");
    slow = true;
    const saved = farm.supervisor.send("twitch", {
      type: "saveSettings",
      settingsPatch: { pollIntervalMinutes: 3 },
    });
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS);
    await saved;
    expect(farm.memory.current.pollIntervalMinutes).toBe(3);
    farm.memory.current = { ...farm.memory.current, pollIntervalMinutes: 5 };
    loading.resolve();
    // The controller is the real one, so this is what its own path makes of it.
    await expect(adoptions.mock.results[0]!.value).rejects.toThrow("came too late");
    expect(farm.memory.current.pollIntervalMinutes).toBe(5);
  });
});
