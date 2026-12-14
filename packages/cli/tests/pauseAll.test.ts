import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/accountRegistry";
import { loadConfig } from "../src/config";
import type { Logger } from "../src/logger";
import { createPauseAll, type PauseAll, SWITCH_WAIT_MS } from "../src/runtime/pauseAll";
import { runLoop } from "../src/runtime/run";
import { startAccountControlPlane } from "../src/runtime/serve";
import type { Supervisor } from "../src/runtime/supervisor";
import { type DocumentStore, openRuntimeStorage, type StorageBackend } from "../src/runtimeStorage";
import { createAccountsConfigStore } from "../src/settingsStore";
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

// The memory alone, over accounts whose switches a test sets and holds back.
async function unit(initial: Switches, document?: DocumentStore) {
  const { logger, lines } = recordingLogger();
  const on = new Map(Object.entries(initial));
  const steps: string[] = [];
  const store = document ?? memoryRuntimeStorage().pausedAccounts;
  const send = vi.fn(async (id: string, message: { enabled: boolean }): Promise<unknown> => {
    steps.push(`${message.enabled ? "resume" : "pause"} ${id}`);
    on.set(id, message.enabled);
    return undefined;
  });
  const pauseAll = await createPauseAll({
    supervisor: {
      accounts: () =>
        [...on.keys()].map((id) => ({
          account: testAccount(id),
          engine: {} as never,
          failed: false,
        })),
      send: send as unknown as Supervisor["send"],
    },
    isEnabled: async ({ id }) => on.get(id)!,
    document: store,
    logger,
  });
  return { pauseAll, send, steps, on, lines, store };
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
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(steps).toEqual(["pause twitch", "pause kick"]);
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
    const { pauseAll, send } = await unit({ twitch: true, kick: true });
    send.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const paused = pauseAll.pause();
      await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS);
      expect(await paused).toEqual({ changed: ["kick"], failed: ["twitch"] });
    } finally {
      vi.useRealTimers();
    }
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
      pause: vi.fn(async () => answer),
      resume: vi.fn(async () => answer),
    };
    const { logger } = recordingLogger();
    const plane = await startAccountControlPlane(
      {
        accounts: () => [],
        send: async () => undefined,
        reconcile: async () => {},
        remove: async () => {},
      },
      {
        binding: { host: "127.0.0.1", port: 0 },
        logger,
        settingsWritable,
        loadSettings: async () => Promise.reject(new Error("unused")),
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
    return { post, pauseAll, answer };
  }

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
