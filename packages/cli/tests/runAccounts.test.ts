import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineSettings, SchedulerState } from "@lurkloot/shared/models";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import {
  type Account,
  farmAccounts,
  readAccounts,
  recordIdentity,
  removedAt,
  signInAccount,
} from "../src/accountRegistry";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import type { AccountEngineOptions } from "../src/runtime/accountEngine";
import { type RunOptions, runLoop } from "../src/runtime/run";
import type { Supervisor } from "../src/runtime/supervisor";
import type { RuntimeStorage } from "../src/runtimeStorage";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import {
  accountsOn,
  controllerOf,
  idleTransport,
  memoryRuntimeStorage,
} from "./helpers/fakeFarming";
import { settingsDocument } from "./helpers/settings";

// What the run loop does with several accounts. supervisor.test.ts covers the
// supervisor itself.

// The options each engine was built with. `refuse` names one that cannot be.
const engines = vi.hoisted(() => ({ built: [] as unknown[], refuse: undefined as unknown }));
vi.mock("../src/runtime/accountEngine", async (load) => {
  const actual = await load<typeof import("../src/runtime/accountEngine")>();
  return {
    ...actual,
    createAccountEngine: (options: AccountEngineOptions) => {
      engines.built.push(options);
      if (options.label === engines.refuse) throw new Error("no engine");
      return actual.createAccountEngine(options);
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  engines.built = [];
  engines.refuse = undefined;
});

const quiet = { ...createLogger("error"), log: () => {}, error: () => {} };
const IDS = ["twitch", "twitch-2", "kick"];

function options(overrides: Partial<RunOptions> = {}): RunOptions & { storage: RuntimeStorage } {
  return {
    settings: settingsDocument(DEFAULT_CLI_SETTINGS),
    statePath: "/nonexistent-lurkloot-state.json",
    storage: memoryRuntimeStorage(),
    ...accountsOn(idleTransport(), IDS),
    logger: quiet,
    checkCredentialAvailability: async () => ({ status: "available" }),
    ...overrides,
  } as RunOptions & { storage: RuntimeStorage };
}

const savedAuth = async (storage: RuntimeStorage, id: string) => {
  const state: SchedulerState = await storage.account(id).state.load();
  return state.authHealth[id.startsWith("kick") ? "kick" : "twitch"].status;
};

// Engines of one platform start a few seconds apart.
async function runOnceFast(run: RunOptions): Promise<void> {
  vi.useFakeTimers();
  let settled = false;
  const running = runLoop({ ...run, once: true }).finally(() => {
    settled = true;
  });
  running.catch(() => undefined);
  while (!settled) await vi.advanceTimersByTimeAsync(1_000);
  return running;
}

describe("a single run over several accounts", () => {
  it("ticks each account with its own transport and state", async () => {
    const transports = new Map(IDS.map((id) => [id, idleTransport()]));
    const run = options({
      createTransport: async ({ id }) => transports.get(id)!,
    });
    await runOnceFast(run);
    for (const id of IDS) {
      expect([id, await savedAuth(run.storage, id)]).toEqual([id, "healthy"]);
      expect(transports.get(id)!.dispose).toHaveBeenCalledOnce();
    }
    const built = engines.built as AccountEngineOptions[];
    expect(Object.fromEntries(built.map(({ label, platforms }) => [label, platforms]))).toEqual({
      twitch: ["twitch"],
      "twitch-2": ["twitch"],
      kick: ["kick"],
    });
  });

  it("asks for the credentials of the engine's own account only", async () => {
    const checkCredentialAvailability = vi.fn(async (_account: Account) => ({
      status: "available" as const,
    }));
    await runOnceFast(options({ checkCredentialAvailability }));
    const built = engines.built as AccountEngineOptions[];
    const check = built.find(({ label }) => label === "twitch-2")!.checkCredentialAvailability!;
    checkCredentialAvailability.mockClear();
    expect(await check("kick")).toEqual({ status: "missing" });
    expect(checkCredentialAvailability).not.toHaveBeenCalled();
    expect(await check("twitch")).toEqual({ status: "available" });
    expect(checkCredentialAvailability).toHaveBeenCalledWith(
      expect.objectContaining({ id: "twitch-2" }),
    );
  });

  it("rejects, naming the accounts that could not start, after the others ran", async () => {
    const run = options({
      createTransport: async ({ id }) => {
        if (id === "twitch-2") throw new Error("no transport");
        return idleTransport();
      },
    });
    await expect(runOnceFast(run)).rejects.toThrow("Could not start twitch-2");
    expect(await savedAuth(run.storage, "twitch")).toBe("healthy");
    expect(await savedAuth(run.storage, "kick")).toBe("healthy");
  });
});

describe("two sign-ins of one user", () => {
  let authDir: string | undefined;
  afterEach(async () => {
    if (authDir) await rm(authDir, { recursive: true, force: true });
    authDir = undefined;
  });

  it("farms an account an SA_* variable supplies by the user its check found", async () => {
    const dir = (authDir = await mkdtemp(join(tmpdir(), "lurkloot-run-accounts-")));
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    const credentials = { twitch: { authToken: "stored" } };
    // The variable signs in the user of `twitch-2`, and not the one stored.
    signInAccount(dir, "twitch", "twitch", credentials, { userId: "7", login: "other" });
    signInAccount(dir, "twitch-2", "twitch", credentials, { userId: "42", login: "owl" });
    signInAccount(dir, "twitch-3", "twitch", credentials, { userId: "7", login: "other" });
    const ticked: string[] = [];
    const run = options({
      readAccounts: () => farmAccounts(dir, env),
      removedAt: (id) => removedAt(dir, id),
      recordIdentity: (id, identity) => recordIdentity(dir, id, identity, env),
      createTransport: async ({ id, platform }) => {
        const transport = idleTransport();
        const adapter = transport.adapters[platform];
        adapter.checkAuthHealth = async () => ({
          status: "healthy",
          checkedAt: new Date().toISOString(),
          accountId: id === "twitch-3" ? "7" : "42",
        });
        adapter.refreshCampaigns = async () => {
          ticked.push(id);
          return [];
        };
        return transport;
      },
    });
    await runOnceFast(run);
    expect(ticked.sort()).toEqual(["kick", "twitch", "twitch-3"]);
    // Whose sign-in is stored stays as it was.
    expect(readAccounts(dir, env).accounts.map(({ userId }) => userId)).toEqual(["7", "42", "7"]);
  });
});

describe("the settings of a run", () => {
  let directory: string | undefined;
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const version = `"schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION}`;
  it.each([
    [
      "old",
      `{
  // The old layout: \`twitch\` and \`kick\` share what is not in their block.
  "settings": { ${version}, "pollIntervalMinutes": 7, "autoClaim": false,
    "platform": { "twitch": { "watchlistChannels": ["alpha"] }, "kick": { "enabled": false } } }
}
`,
      {
        twitch: [7, false, true, ["alpha"]],
        "twitch-2": [7, true, true, []],
        kick: [7, false, false, []],
      },
    ],
    [
      "accounts",
      `{
  "settings": { ${version}, "pollIntervalMinutes": 7 },
  "accounts": { // One entry each.
    "twitch": { "watchlistChannels": ["alpha"], "autoClaim": false },
    "twitch-2": { "enabled": false, "watchlistChannels": ["beta"] }
  }
}
`,
      {
        twitch: [7, false, true, ["alpha"]],
        "twitch-2": [7, true, false, ["beta"]],
        kick: [7, true, true, []],
      },
    ],
  ])("are each account's own, and the %s layout stays as written", async (_name, text, own) => {
    directory = await mkdtemp(join(tmpdir(), "lurkloot-run-settings-"));
    const configPath = join(directory, "config.json");
    await writeFile(configPath, text);
    const stop = new AbortController();
    let supervisor: Supervisor | undefined;
    const running = runLoop(
      options({
        settings: loadConfig(configPath).document,
        configPath,
        stopSignal: stop.signal,
        startHost: async (started) => {
          supervisor = started;
          return { close: async () => {} };
        },
      }),
    );
    try {
      await vi.waitFor(() => expect(supervisor).toBeDefined());
      const found: Record<string, unknown> = {};
      for (const id of IDS) {
        const { settings } = (await supervisor!.send(id, { type: "getSnapshot" })) as {
          settings: EngineSettings;
        };
        const platform = id === "kick" ? "kick" : "twitch";
        const { enabled, watchlistChannels } = settings.platform[platform];
        found[id] = [settings.pollIntervalMinutes, settings.autoClaim, enabled, watchlistChannels];
        expect(settings.platform[platform === "kick" ? "twitch" : "kick"].enabled).toBe(false);
        // A run takes no settings, from any account.
        await expect(
          supervisor!.send(id, { type: "saveSettings", settingsPatch: { autoClaim: false } }),
        ).rejects.toThrow(/applySettingsPatch/);
      }
      expect(found).toEqual(own);
    } finally {
      stop.abort();
      await running;
    }
    expect(await readFile(configPath, "utf8")).toBe(text);
    expect(await readdir(directory)).toEqual(["config.json"]);
  });
});

describe("an engine that cannot be created", () => {
  it("gives its transport back, and does not stop the other accounts", async () => {
    engines.refuse = "twitch-2";
    const transports = new Map(IDS.map((id) => [id, idleTransport()]));
    const stop = new AbortController();
    let supervisor: Supervisor | undefined;
    const run = options({
      createTransport: async ({ id }) => transports.get(id)!,
      stopSignal: stop.signal,
      startHost: async (started) => {
        supervisor = started;
        return { close: async () => {} };
      },
    });
    const running = runLoop(run);
    try {
      await vi.waitFor(() => expect(supervisor).toBeDefined());
      expect(transports.get("twitch-2")!.dispose).toHaveBeenCalledOnce();
      expect(controllerOf(supervisor, "twitch-2")).toBeUndefined();
      await vi.waitFor(async () => {
        expect(await savedAuth(run.storage, "twitch")).toBe("healthy");
        expect(await savedAuth(run.storage, "kick")).toBe("healthy");
      });
      expect(transports.get("twitch")!.dispose).not.toHaveBeenCalled();
    } finally {
      stop.abort();
      await running;
    }
  });
});

describe("the account list", () => {
  it("stops the loop, with no host, when it cannot be read at the start", async () => {
    const startHost = vi.fn();
    const run = options({
      readAccounts: () => ({ accounts: [], lookupFailed: true, failure: "broken file" }),
      startHost,
    });
    await expect(runLoop(run)).rejects.toThrow("broken file");
    expect(startHost).not.toHaveBeenCalled();
  });
});

describe("shutdown", () => {
  it("stops the jobs of every engine, then the host, the engines and the storage", async () => {
    const order: string[] = [];
    const storage = memoryRuntimeStorage();
    const close = storage.close.bind(storage);
    storage.close = () => {
      order.push("storage");
      return close();
    };
    const stop = new AbortController();
    const started = vi.fn();
    const running = runLoop(
      options({
        storage,
        createTransport: async ({ id }) => ({
          ...idleTransport(),
          dispose: async () => {
            order.push(id);
          },
        }),
        stopSignal: stop.signal,
        startHost: async (supervisor) => ({
          ready: started,
          close: async () => {
            // Messages are still answered while the host closes.
            for (const id of IDS)
              expect(await supervisor.send(id, { type: "getSnapshot" })).toHaveProperty("state");
            order.push("host");
          },
        }),
      }),
    );
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    stop.abort();
    await running;
    expect(order[0]).toBe("host");
    expect(order.slice(1, -1).sort()).toEqual([...IDS].sort());
    expect(order.at(-1)).toBe("storage");
  });
});
