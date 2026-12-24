import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/accountRegistry";
import { loadConfig } from "../src/config";
import type { Logger } from "../src/logger";
import type { AccountEngine } from "../src/runtime/accountEngine";
import { createPauseAll, type PauseAll, SWITCH_WAIT_MS } from "../src/runtime/pauseAll";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { runLoop } from "../src/runtime/run";
import { startAccountControlPlane } from "../src/runtime/serve";
import { AccountUnavailableError, type Supervisor } from "../src/runtime/supervisor";
import { type DocumentStore, openRuntimeStorage, type StorageBackend } from "../src/runtimeStorage";
import { createAccountsConfigStore, createQueue } from "../src/settingsStore";
import { deferred } from "./helpers/deferred";
import {
  accountsOn,
  idleTransport,
  memoryRuntimeStorage,
  noCredentials,
  testAccount,
} from "./helpers/fakeFarming";

function recordingLogger() {
  const lines: string[] = [];
  const add = (level: string) => (message: string, scope?: string) =>
    void lines.push(`${level} [${scope}] ${message}`);
  const logger: Logger = {
    level: "warn",
    log: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: add("warn"),
    error: add("error"),
  };
  return { logger, lines };
}

let dir: string;
let configPath: string;
const stops: Array<() => Promise<void>> = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-pause-all-"));
  configPath = join(dir, "config.json");
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await rm(dir, { recursive: true, force: true });
});

type Switches = Record<string, boolean>;

async function writeConfig(switches: Switches): Promise<void> {
  const accounts = Object.fromEntries(
    Object.entries(switches).map(([id, enabled]) => [id, { enabled }]),
  );
  await writeFile(
    configPath,
    JSON.stringify({
      settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION },
      accounts,
    }),
  );
}

async function switches(): Promise<Switches> {
  const { accounts } = JSON.parse(await readFile(configPath, "utf8")) as {
    accounts: Record<string, { enabled?: boolean }>;
  };
  return Object.fromEntries(
    Object.entries(accounts).map(([id, { enabled }]) => [id, enabled ?? true]),
  );
}

interface Running {
  supervisor: Supervisor;
  pauseAll: PauseAll;
  lines: string[];
  // The accounts in the stored memory.
  remembered(): Promise<unknown>;
  stop(): Promise<void>;
}

// The real farming loop on a real config file and store, offline.
async function farm(
  backend: StorageBackend,
  options: {
    accounts?: Account[];
    // Runs before each save of an account's settings.
    beforeSave?: (id: string, remembered: () => Promise<unknown>) => Promise<void>;
    // Runs before the load inside each save of an account's settings, which
    // tells the hub the value from before the save.
    beforeLoadInSave?: (id: string) => Promise<void>;
    brokenTransport?: string;
  } = {},
): Promise<Running> {
  const { logger, lines } = recordingLogger();
  const accounts = options.accounts ?? ["twitch", "twitch-2", "kick"].map((id) => testAccount(id));
  const storage = await openRuntimeStorage(backend, join(dir, "state.json"), configPath);
  const store = createAccountsConfigStore(configPath);
  const remembered = async () =>
    ((await storage.pausedAccounts.read())?.value as { accounts: string[] } | undefined)?.accounts;
  const stop = new AbortController();
  // Accounts whose engine worked out a save. Its next load is the one inside it.
  const saving = new Set<string>();
  const started = deferred<[Supervisor, PauseAll]>();
  const running = runLoop({
    ...accountsOn(idleTransport()),
    createTransport: async ({ id }) => {
      if (id === options.brokenTransport) throw new Error("no transport");
      return idleTransport();
    },
    readAccounts: () => ({ accounts, lookupFailed: false }),
    settings: loadConfig(configPath).document,
    statePath: join(dir, "state.json"),
    storage,
    logger,
    checkCredentialAvailability: async () => ({ status: "available" }),
    settingsStore: {
      ...store,
      load: async (account) => {
        if (saving.delete(account.id)) await options.beforeLoadInSave?.(account.id);
        return store.load(account);
      },
      applyPatch: (account, current, patch) => {
        saving.add(account.id);
        return store.applyPatch!(account, current, patch);
      },
      save: async (account, changes) => {
        await options.beforeSave?.(account.id, remembered);
        await store.save(account, changes);
      },
    },
    stopSignal: stop.signal,
    startHost: async (supervisor, _preferences, pauseAll) => {
      started.resolve([supervisor, pauseAll]);
      return { close: async () => {} };
    },
  });
  running.catch(() => undefined);
  const stopLoop = async () => {
    stop.abort();
    await running;
  };
  stops.push(stopLoop);
  const [supervisor, pauseAll] = await Promise.race([
    started.promise,
    running.then(() => Promise.reject(new Error("The loop ended"))),
  ]);
  return { supervisor, pauseAll, lines, remembered, stop: stopLoop };
}

const byHand = (running: Running, id: string, enabled: boolean) =>
  running.supervisor.send(id, {
    type: "setPlatformEnabled",
    platform: id.startsWith("kick") ? "kick" : "twitch",
    enabled,
  });

// Lets time pass for code that also waits for the disk, until `done` settles.
// Only timers set from here on are affected.
async function passTimeUntil<T>(start: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const done = start().finally(() => (settled = true));
    done.catch(() => undefined);
    while (!settled) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return await done;
  } finally {
    vi.useRealTimers();
  }
}

describe.each(["json", "sqlite"] as const)("pausing every account, with %s storage", (backend) => {
  it("brings back only the accounts it paused", async () => {
    await writeConfig({ twitch: true, "twitch-2": false, kick: true });
    const { pauseAll, remembered, lines } = await farm(backend);
    expect(await pauseAll.pause()).toEqual({ changed: ["twitch", "kick"], failed: [] });
    expect(await switches()).toEqual({ twitch: false, "twitch-2": false, kick: false });
    expect(await remembered()).toEqual(["kick", "twitch"]);
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch", "kick"], failed: [] });
    expect(await switches()).toEqual({ twitch: true, "twitch-2": false, kick: true });
    await vi.waitFor(async () => expect(await remembered()).toEqual([]));
    expect(lines).toEqual([]);
  });

  it("remembers them across a restart", async () => {
    await writeConfig({ twitch: true, "twitch-2": false, kick: true });
    const first = await farm(backend);
    await first.pauseAll.pause();
    await first.stop();
    const second = await farm(backend);
    expect(await second.pauseAll.resume()).toEqual({ changed: ["twitch", "kick"], failed: [] });
    expect(await switches()).toEqual({ twitch: true, "twitch-2": false, kick: true });
  });

  it("leaves an account paused that was resumed and paused by hand meanwhile", async () => {
    await writeConfig({ twitch: true, "twitch-2": true, kick: true });
    const first = await farm(backend);
    await first.pauseAll.pause();
    await byHand(first, "twitch-2", true);
    await byHand(first, "twitch-2", false);
    await first.stop();
    const second = await farm(backend);
    expect(await second.pauseAll.resume()).toEqual({ changed: ["twitch", "kick"], failed: [] });
    expect((await switches())["twitch-2"]).toBe(false);
  });

  it("consumes an exhausted selection once, even across a restart", async () => {
    await writeConfig({ twitch: true, "twitch-2": false, kick: false });
    const first = await farm(backend);
    await first.pauseAll.pause();
    await byHand(first, "twitch", true);
    await byHand(first, "twitch", false);
    await first.stop();
    const second = await farm(backend);
    expect(await second.pauseAll.resume()).toEqual({ changed: [], failed: [] });
    expect((await switches()).twitch).toBe(false);
    expect((await second.pauseAll.resume()).changed).toContain("twitch");
  });

  it("adds to what it remembers when everything is paused again", async () => {
    await writeConfig({ twitch: true, "twitch-2": true, kick: false });
    const running = await farm(backend);
    await running.pauseAll.pause();
    await byHand(running, "kick", true);
    expect(await running.pauseAll.pause()).toEqual({ changed: ["kick"], failed: [] });
    expect(await running.remembered()).toEqual(["kick", "twitch", "twitch-2"]);
    expect((await running.pauseAll.resume()).changed).toEqual(["twitch", "twitch-2", "kick"]);
  });

  it("writes what it remembers before it pauses the first account", async () => {
    await writeConfig({ twitch: true, "twitch-2": false, kick: true });
    const atSave: unknown[] = [];
    const { pauseAll } = await farm(backend, {
      beforeSave: async (_id, remembered) => void atSave.push(await remembered()),
    });
    await pauseAll.pause();
    expect(atSave).toEqual([
      ["kick", "twitch"],
      ["kick", "twitch"],
    ]);
  });

  it("forgets an account that a crash left on", async () => {
    // `kick` was still to be paused when the process ended.
    await writeConfig({ twitch: false, "twitch-2": false, kick: true });
    const storage = await openRuntimeStorage(backend, join(dir, "state.json"), configPath);
    await storage.pausedAccounts.write({ version: 1, accounts: ["kick", "twitch"] });
    await storage.close();
    const running = await farm(backend);
    await byHand(running, "kick", false);
    expect(await running.pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
    expect((await switches()).kick).toBe(false);
  });

  it("remembers every account it paused when the loop stops on the way", async () => {
    const all = { twitch: true, "twitch-2": true, kick: true };
    await writeConfig(all);
    const reached = deferred<void>();
    const held = deferred<void>();
    const first = await farm(backend, {
      beforeSave: async (id) => {
        if (id !== "twitch-2") return;
        reached.resolve();
        await held.promise;
      },
    });
    const pausing = first.pauseAll.pause();
    await reached.promise;
    const stopping = first.stop();
    held.resolve();
    await Promise.all([pausing, stopping]);
    const paused = Object.values(await switches()).filter((on) => !on);
    expect(paused.length).toBeGreaterThan(0);
    const second = await farm(backend);
    expect((await second.pauseAll.resume()).changed).toHaveLength(paused.length);
    expect(await switches()).toEqual(all);
  });

  it("brings back an account whose save was still reading the settings at a stop", async () => {
    // `twitch-2` was paused by hand. With an empty memory it would come back too.
    const before = { twitch: true, "twitch-2": false, kick: true };
    await writeConfig(before);
    const reached = deferred<void>();
    const held = deferred<void>();
    const first = await farm(backend, {
      beforeLoadInSave: async (id) => {
        if (id !== "twitch") return;
        reached.resolve();
        await held.promise;
      },
    });
    const pausing = first.pauseAll.pause();
    await reached.promise;
    const stopping = first.stop();
    expect((await pausing).failed).toContain("twitch");
    held.resolve();
    await stopping;
    expect((await switches()).twitch).toBe(false);
    const second = await farm(backend);
    expect((await second.pauseAll.resume()).changed).toContain("twitch");
    expect(await switches()).toEqual(before);
  });

  it("brings back accounts whose saves land after their time is up", async () => {
    const all = { twitch: true, "twitch-2": true, kick: true };
    await writeConfig(all);
    const held = deferred<void>();
    const running = await farm(backend, {
      beforeSave: async (id) => {
        if (id === "twitch") await held.promise;
      },
    });
    const answer = await passTimeUntil(() => running.pauseAll.pause());
    expect(answer).toEqual({ changed: [], failed: ["twitch", "twitch-2", "kick"] });
    held.resolve();
    await vi.waitFor(async () =>
      expect(await switches()).toEqual({ twitch: false, "twitch-2": false, kick: false }),
    );
    expect(await running.remembered()).toEqual(["kick", "twitch", "twitch-2"]);
    expect((await running.pauseAll.resume()).changed).toEqual(["twitch", "twitch-2", "kick"]);
    expect(await switches()).toEqual(all);
    await vi.waitFor(async () => expect(await running.remembered()).toEqual([]));
  });

  it("pauses accounts that a slow Resume all would still switch on", async () => {
    const none = { twitch: false, "twitch-2": false, kick: false };
    await writeConfig(none);
    const held = deferred<void>();
    const running = await farm(backend, {
      beforeSave: async (id) => {
        if (id === "twitch") await held.promise;
      },
    });
    const resumed = await passTimeUntil(() => running.pauseAll.resume());
    expect(resumed).toEqual({ changed: [], failed: ["twitch", "twitch-2", "kick"] });
    const pausing = running.pauseAll.pause();
    held.resolve();
    expect(await pausing).toEqual({ changed: ["twitch", "twitch-2", "kick"], failed: [] });
    expect(await switches()).toEqual(none);
    expect(await running.remembered()).toEqual(["kick", "twitch", "twitch-2"]);
  });

  it("names an account that cannot save, and pauses the others", async () => {
    await writeConfig({ twitch: true, "twitch-2": true, kick: true });
    const { pauseAll, remembered, lines } = await farm(backend, {
      beforeSave: async (id) => {
        if (id === "twitch-2") throw new Error("disk full");
      },
    });
    expect(await pauseAll.pause()).toEqual({ changed: ["twitch", "kick"], failed: ["twitch-2"] });
    expect(await switches()).toEqual({ twitch: false, "twitch-2": true, kick: false });
    expect(await remembered()).toEqual(["kick", "twitch"]);
    expect(lines).toEqual(["warn [twitch-2] Could not pause the account: disk full"]);
  });

  it.each([
    ["a list", ["twitch"]],
    ["a newer version", { version: 2, accounts: ["twitch"] }],
    ["something that is no id", { version: 1, accounts: ["twitch", "../secret"] }],
  ])("takes %s for an empty memory, and says so", async (_name, value) => {
    await writeConfig({ twitch: false, "twitch-2": false, kick: false });
    const storage = await openRuntimeStorage(backend, join(dir, "state.json"), configPath);
    await storage.pausedAccounts.write(value);
    await storage.close();
    const { pauseAll, lines } = await farm(backend);
    expect((await pauseAll.resume()).changed).toEqual(["twitch", "twitch-2", "kick"]);
    expect(lines).toEqual([
      "warn [storage] Could not read which accounts Pause all paused, so it starts with none: the document is damaged or from a newer version",
    ]);
  });
});

describe("an account switched on by hand", () => {
  const ways: Array<[string, (running: Running) => Promise<unknown>]> = [
    ["setPlatformEnabled", (running) => byHand(running, "twitch-2", true)],
    [
      "setAutomation",
      ({ supervisor }) =>
        supervisor.send("twitch-2", { type: "setAutomation", platform: "twitch", enabled: true }),
    ],
    [
      "saveSettings",
      ({ supervisor }) =>
        supervisor.send("twitch-2", {
          type: "saveSettings",
          settingsPatch: { platform: { twitch: { enabled: true } } },
        }),
    ],
    [
      "an edit of the config file",
      async ({ supervisor }) => {
        await writeConfig({ ...(await switches()), "twitch-2": true });
        await supervisor.send("twitch-2", { type: "getSnapshot" });
      },
    ],
  ];
  it.each(ways)("is no longer remembered, after %s", async (_name, switchOn) => {
    await writeConfig({ twitch: true, "twitch-2": true, kick: true });
    const running = await farm("json");
    await running.pauseAll.pause();
    await switchOn(running);
    await vi.waitFor(async () => expect(await running.remembered()).toEqual(["kick", "twitch"]));
  });
});

describe("the accounts Pause all and Resume all touch", () => {
  it("are the signed-in ones when nothing is remembered", async () => {
    const user = { userId: "7" };
    await writeConfig({ twitch: false, "twitch-2": false, "twitch-3": false, kick: false });
    const { pauseAll } = await farm("json", {
      accounts: [
        testAccount("twitch", user),
        testAccount("twitch-2", user),
        testAccount("twitch-3", { signedOut: true }),
        testAccount("kick", { placeholder: true, signedOut: true }),
      ],
    });
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
    expect(await switches()).toEqual({
      twitch: true,
      "twitch-2": false,
      "twitch-3": false,
      kick: false,
    });
  });

  it("are no placeholders and no repeated accounts when pausing", async () => {
    const user = { userId: "7" };
    await writeConfig({ twitch: true, "twitch-2": true, "twitch-3": true, kick: true });
    const { pauseAll } = await farm("json", {
      accounts: [
        testAccount("twitch", user),
        testAccount("twitch-2", user),
        testAccount("twitch-3", { signedOut: true }),
        testAccount("kick", { placeholder: true, signedOut: true }),
      ],
    });
    // One that is signed out is on as well.
    expect(await pauseAll.pause()).toEqual({ changed: ["twitch", "twitch-3"], failed: [] });
    expect(await switches()).toEqual({
      twitch: false,
      "twitch-2": true,
      "twitch-3": false,
      kick: true,
    });
  });

  it("are none when only accounts are remembered that may not farm now", async () => {
    const user = { userId: "7" };
    await writeConfig({ twitch: true, "twitch-2": false, kick: false });
    const storage = await openRuntimeStorage("json", join(dir, "state.json"), configPath);
    await storage.pausedAccounts.write({ version: 1, accounts: ["twitch-2"] });
    await storage.close();
    const { pauseAll, remembered } = await farm("json", {
      accounts: [testAccount("twitch", user), testAccount("twitch-2", user), testAccount("kick")],
    });
    // Pause all never paused `kick`.
    expect(await pauseAll.resume()).toEqual({ changed: [], failed: [] });
    expect(await switches()).toEqual({ twitch: true, "twitch-2": false, kick: false });
    expect(await remembered()).toEqual(["twitch-2"]);
  });

  it("do not include a removed one, which is forgotten", async () => {
    await writeConfig({ twitch: false, "twitch-2": false, kick: false });
    const storage = await openRuntimeStorage("json", join(dir, "state.json"), configPath);
    await storage.pausedAccounts.write({ version: 1, accounts: ["twitch-9", "kick"] });
    await storage.close();
    const { pauseAll, remembered } = await farm("json");
    expect(await pauseAll.resume()).toEqual({ changed: ["kick"], failed: [] });
    expect(await remembered()).toEqual([]);
    expect(Object.keys(await switches())).not.toContain("twitch-9");
  });

  it("fail when they have no engine", async () => {
    await writeConfig({ twitch: true, "twitch-2": true, kick: false });
    const { pauseAll, remembered } = await farm("json", { brokenTransport: "twitch-2" });
    expect(await pauseAll.pause()).toEqual({ changed: ["twitch"], failed: ["twitch-2"] });
    expect(await remembered()).toEqual(["twitch"]);
  });
});

// The memory alone, over accounts whose switches a test sets and holds back. Like
// the hub, whoever switches one on there reports it.
async function unit(initial: Switches, document?: DocumentStore) {
  const { logger, lines } = recordingLogger();
  const on = new Map(Object.entries(initial));
  const steps: string[] = [];
  const store = document ?? memoryRuntimeStorage().pausedAccounts;
  const engines = new Map([...on.keys()].map((id) => [id, {} as AccountEngine]));
  const send = vi.fn(async (id: string, message: { enabled: boolean }): Promise<unknown> => {
    steps.push(`${message.enabled ? "resume" : "pause"} ${id}`);
    on.set(id, message.enabled);
    if (message.enabled) pauseAll.accountResumed(id);
    return undefined;
  });
  const pauseAll: PauseAll = await createPauseAll({
    supervisor: {
      accounts: () =>
        [...on.keys()].map((id) => ({
          account: testAccount(id),
          engine: engines.get(id),
          failed: false,
        })),
      send: send as unknown as Supervisor["send"],
    },
    isEnabled: async ({ id }) => on.get(id)!,
    document: store,
    logger,
  });
  const stored = async () => ((await store.read())?.value as { accounts: string[] }).accounts;
  return { pauseAll, send, steps, on, engines, lines, store, stored };
}

describe("the pause-all memory", () => {
  it("runs one request at a time", async () => {
    const { pauseAll, send, steps, on } = await unit({ twitch: true, kick: true });
    const held = deferred<void>();
    send.mockImplementationOnce(async (id) => {
      steps.push(`pause ${id}`);
      await held.promise;
      on.set(id, false);
    });
    const answers = Promise.all([pauseAll.pause(), pauseAll.pause(), pauseAll.resume()]);
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // One account at a time, too.
    expect(steps).toEqual(["pause twitch"]);
    held.resolve();
    expect(await answers).toEqual([
      { changed: ["twitch", "kick"], failed: [] },
      { changed: [], failed: [] },
      { changed: ["twitch", "kick"], failed: [] },
    ]);
  });

  it("keeps an account that is seen on while it is being paused", async () => {
    const { pauseAll, send, on, store } = await unit({ twitch: true });
    send.mockImplementationOnce(async (id) => {
      // A tick that loads the settings before the save.
      pauseAll.accountResumed(id);
      on.set(id, false);
    });
    await pauseAll.pause();
    expect((await store.read())?.value).toEqual({ version: 1, accounts: ["twitch"] });
  });

  it("pauses nothing when it cannot be written", async () => {
    const read = async () => undefined;
    const write = async () => Promise.reject(new Error("disk full"));
    const { pauseAll, send } = await unit({ twitch: true }, { read, write });
    await expect(pauseAll.pause()).rejects.toThrow("disk full");
    expect(send).not.toHaveBeenCalled();
  });

  it("is empty when it cannot be read, and quotes nothing of it", async () => {
    const read = async () => Promise.reject(new SyntaxError('Unexpected token "secret"'));
    const { pauseAll, lines } = await unit({ twitch: false }, { read, write: async () => {} });
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("secret");
  });

  it("counts an account as paused when the message failed after its save", async () => {
    const { pauseAll, send, on, store } = await unit({ twitch: true });
    send.mockImplementationOnce(async (id) => {
      on.set(id, false);
      throw new Error("later");
    });
    expect(await pauseAll.pause()).toEqual({ changed: ["twitch"], failed: [] });
    expect((await store.read())?.value).toEqual({ version: 1, accounts: ["twitch"] });
  });

  it("does not wait forever for an engine that does not answer", async () => {
    const { pauseAll, send, stored } = await unit({ twitch: true, kick: true });
    send.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const paused = pauseAll.pause();
      await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS);
      expect(await paused).toEqual({ changed: ["kick"], failed: ["twitch"] });
    } finally {
      vi.useRealTimers();
    }
    // It may still save the pause, so seeing it on says nothing yet.
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    expect(await stored()).toEqual(["kick", "twitch"]);
  });

  it("reports an outstanding resume even when a failed pause sees the account off", async () => {
    const { pauseAll, send, on } = await unit({ twitch: false });
    const held = deferred<void>();
    send.mockImplementationOnce(async (id) => {
      await held.promise;
      on.set(id, true);
    });
    vi.useFakeTimers();
    try {
      const resumed = pauseAll.resume();
      await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS);
      expect((await resumed).failed).toEqual(["twitch"]);
      send.mockRejectedValueOnce(new Error("pause failed"));
      expect((await pauseAll.pause()).failed).toEqual(["twitch"]);
      expect(on.get("twitch")).toBe(false);
      expect(pauseAll.switchPending("twitch")).toBe(true);
      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(on.get("twitch")).toBe(true);
      expect(pauseAll.switchPending("twitch")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every account its own time", async () => {
    const { pauseAll, send, on } = await unit({ twitch: true, "twitch-2": true, kick: true });
    const inTurn = createQueue();
    send.mockImplementation((id) =>
      inTurn(async () => {
        await new Promise((resolve) => setTimeout(resolve, SWITCH_WAIT_MS - 1));
        on.set(id, false);
      }),
    );
    vi.useFakeTimers();
    try {
      const paused = pauseAll.pause();
      await vi.advanceTimersByTimeAsync(3 * SWITCH_WAIT_MS);
      expect(await paused).toEqual({ changed: ["twitch", "twitch-2", "kick"], failed: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an account whose engine was stopped on the way until it has another", async () => {
    const { pauseAll, send, engines, stored } = await unit({ twitch: true });
    send.mockRejectedValueOnce(new AccountUnavailableError("twitch"));
    expect(await pauseAll.pause()).toEqual({ changed: [], failed: ["twitch"] });
    // The old engine may still save until it has stopped.
    pauseAll.accountResumed("twitch");
    engines.delete("twitch");
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    expect(await stored()).toEqual(["twitch"]);
    engines.set("twitch", {} as AccountEngine);
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    expect(await stored()).toEqual([]);
  });

  it("resumes an account whose pause may still be saved, and does not forget it", async () => {
    const { pauseAll, send, steps, on, stored } = await unit({ twitch: true });
    send.mockRejectedValueOnce(new AccountUnavailableError("twitch"));
    await pauseAll.pause();
    // It is still on, and the pause is saved after Resume all.
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
    expect(steps).toEqual(["resume twitch"]);
    on.set("twitch", false);
    expect(await stored()).toEqual(["twitch"]);
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
  });

  // A store whose writes fail while `broken` is set.
  function failingDocument() {
    const { read, write } = memoryRuntimeStorage().pausedAccounts;
    const disk = { broken: false, writes: 0 };
    const document: DocumentStore = {
      read,
      write: async (value) => {
        disk.writes += 1;
        if (disk.broken) throw new Error("disk full");
        await write(value);
      },
    };
    return { disk, document };
  }

  it("saves a resumed account again after a failed write, and warns once", async () => {
    const { disk, document } = failingDocument();
    const { pauseAll, lines, stored } = await unit({ twitch: true, kick: true }, document);
    await pauseAll.pause();
    disk.broken = true;
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    expect(await stored()).toEqual(["kick", "twitch"]);
    expect(lines).toEqual([
      "warn [storage] Could not save which accounts Pause all paused: disk full",
    ]);
    disk.broken = false;
    // Any report will do. This one changes nothing itself.
    pauseAll.accountResumed("twitch");
    await vi.waitFor(async () => expect(await stored()).toEqual(["kick"]));
    const { writes } = disk;
    pauseAll.accountResumed("twitch");
    await pauseAll.settled();
    expect(disk.writes).toBe(writes);
  });

  it("saves a resumed account again before the storage closes", async () => {
    const { disk, document } = failingDocument();
    const { pauseAll, stored } = await unit({ twitch: true, kick: true }, document);
    await pauseAll.pause();
    disk.broken = true;
    pauseAll.accountResumed("twitch");
    await vi.waitFor(() => expect(disk.writes).toBe(2));
    disk.broken = false;
    await pauseAll.settled();
    expect(await stored()).toEqual(["kick"]);
  });

  it("keeps what it remembered before a Pause all that could not write it", async () => {
    const { disk, document } = failingDocument();
    const { pauseAll, on, stored } = await unit({ twitch: true, kick: false }, document);
    await pauseAll.pause();
    on.set("kick", true);
    disk.broken = true;
    await expect(pauseAll.pause()).rejects.toThrow("disk full");
    disk.broken = false;
    await pauseAll.settled();
    expect(await stored()).toEqual(["twitch"]);
  });

  it("keeps an account that could not be resumed for the next try", async () => {
    const { pauseAll, send } = await unit({ twitch: true, kick: true });
    await pauseAll.pause();
    send.mockRejectedValueOnce(new Error("busy"));
    expect(await pauseAll.resume()).toEqual({ changed: ["kick"], failed: ["twitch"] });
    expect(await pauseAll.resume()).toEqual({ changed: ["twitch"], failed: [] });
  });
});

describe("the pause-all routes", () => {
  async function serve(settingsWritable: boolean) {
    const answer = { changed: ["twitch"], failed: ["kick"] };
    const pauseAll = {
      switchPending: vi.fn(() => false),
      pause: vi.fn(async () => answer),
      resume: vi.fn(async () => answer),
    };
    const { logger } = recordingLogger();
    const plane = await startAccountControlPlane(
      {
        accounts: () => [{ account: testAccount("twitch"), failed: false }],
        send: async () => undefined,
        reconcile: async () => {},
        remove: async () => {},
      },
      {
        binding: { host: "127.0.0.1", port: 0 },
        logger,
        settingsWritable,
        loadSettings: async () => {
          // Simulate the pending write finishing during the settings read.
          pauseAll.switchPending.mockReturnValue(false);
          return toEngineSettings(DEFAULT_CLI_SETTINGS);
        },
        describeCredentials: noCredentials,
        // The sign-in routes have paths with an account id in the same place.
        auth: { authDir: join(dir, "auth"), identify: async () => ({ userId: "7" }), env: {} },
        pauseAll,
      },
    );
    stops.push(() => plane.close());
    const post = (action: string) =>
      fetch(`http://127.0.0.1:${plane.port}/v1/accounts/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    const list = async () => (await fetch(`http://127.0.0.1:${plane.port}/v1/accounts`)).json();
    return { post, list, pauseAll, answer };
  }

  it("keeps a switch pending for the poll whose settings read overlapped it", async () => {
    const { list, pauseAll } = await serve(true);
    pauseAll.switchPending.mockReturnValue(true);
    expect(await list()).toMatchObject({ accounts: [{ id: "twitch", switchPending: true }] });
    expect(await list()).not.toHaveProperty("accounts.0.switchPending");
  });

  it("answer with what changed and what failed", async () => {
    const { post, pauseAll, answer } = await serve(true);
    const paused = await post("pause-all");
    expect([paused.status, await paused.json()]).toEqual([200, answer]);
    expect(pauseAll.resume).not.toHaveBeenCalled();
    const resumed = await post("resume-all");
    expect([resumed.status, await resumed.json()]).toEqual([200, answer]);
    expect(pauseAll.pause).toHaveBeenCalledOnce();
  });

  it.each(["pause-all", "resume-all"])("refuse %s when settings are read-only", async (action) => {
    const { post, pauseAll } = await serve(false);
    const refused = await post(action);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "settings_read_only" } });
    expect(pauseAll.pause).not.toHaveBeenCalled();
    expect(pauseAll.resume).not.toHaveBeenCalled();
  });
});
