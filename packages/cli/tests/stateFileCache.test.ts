import { accountFile, accountsOn, loopStorage } from "./helpers/fakeFarming";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCompatibility } from "@lurkloot/core";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import type { ChannelCandidate, Platform, SchedulerState } from "@lurkloot/shared/models";
import { createLogger } from "../src/logger";
import { runLoop } from "../src/runtime/run";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import { createStateFile, loadState, saveState } from "../src/storage";
import type { TransportHandle } from "../src/transport";
import { settingsDocument } from "./helpers/settings";

// Counts reads of state files and lets a test fail the next rename.
const io = vi.hoisted(() => ({ reads: [] as string[], failRename: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: ((path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
      io.reads.push(String(path));
      return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readFile,
    rename: (async (from: string, to: string) => {
      if (io.failRename) {
        io.failRename = false;
        throw new Error("synthetic rename failure");
      }
      return actual.rename(from, to);
    }) as typeof actual.rename,
  };
});

let dir: string;
let path: string;
const readsOfState = (of = path) => io.reads.filter((read) => read === of).length;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "lurkloot-state-cache-"));
  path = join(dir, "state.json");
  io.reads = [];
  io.failRename = false;
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function stateWithStatus(status: SchedulerState["sessions"]["twitch"]["status"]): SchedulerState {
  const state = structuredClone(DEFAULT_STATE);
  state.sessions.twitch.status = status;
  return state;
}

describe("state file cache", () => {
  it("reads the file once for repeated loads and returns what loadState returns", async () => {
    await saveState(path, stateWithStatus("watching"));
    const file = createStateFile(path);

    const loads = [];
    for (let index = 0; index < 5; index += 1) loads.push(await file.load());

    expect(readsOfState()).toBe(1);
    const expected = await loadState(path);
    for (const loaded of loads) expect(loaded).toEqual(expected);
  });

  it("hands every caller its own copy", async () => {
    await saveState(path, stateWithStatus("watching"));
    const file = createStateFile(path);

    const first = await file.load();
    first.sessions.twitch.status = "paused";
    first.campaigns.twitch.push({ id: "mutated" } as never);
    const second = await file.load();

    expect(second).not.toBe(first);
    expect(second.sessions.twitch.status).toBe("watching");
    expect(second.campaigns.twitch).toEqual([]);
  });

  it("answers the load after a save from memory, normalized as a read would be", async () => {
    const file = createStateFile(path);
    await file.load();
    // A partial document: the load after the save fills it in like loadState.
    await file.save({ sessions: { twitch: stateWithStatus("watching").sessions.twitch } } as never);
    const reads = readsOfState();

    const loaded = await file.load();

    expect(readsOfState()).toBe(reads);
    expect(loaded).toEqual(await loadState(path));
    expect(loaded.sessions.kick).toBeDefined();
    expect(loaded.sessions.twitch.status).toBe("watching");
  });

  it("picks up a file replaced by another writer", async () => {
    const file = createStateFile(path);
    await file.save(stateWithStatus("watching"));
    expect((await file.load()).sessions.twitch.status).toBe("watching");

    // A second process on the same --state replaces the file by rename.
    await saveState(path, stateWithStatus("paused"));

    expect((await file.load()).sessions.twitch.status).toBe("paused");
  });

  it("picks up a same-size edit in place once its modification time moves", async () => {
    const file = createStateFile(path);
    await file.save(stateWithStatus("watching"));
    expect((await file.load()).sessions.twitch.status).toBe("watching");

    const text = await fs.readFile(path, "utf8");
    const edited = text.replace('"status": "watching"', '"status": "stopped" ');
    expect(edited.length).toBe(text.length);
    await fs.writeFile(path, edited);
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(path, later, later);

    expect((await file.load()).sessions.twitch.status).toBe("stopped");
  });

  it("reads the file again after a failed save", async () => {
    const file = createStateFile(path);
    await file.save(stateWithStatus("watching"));
    await file.load();

    io.failRename = true;
    // Most of the state is new, so this writes state.json and not the changes.
    const paused = stateWithStatus("paused");
    paused.campaigns.twitch.push({ id: "x".repeat(10_000), rewards: [] } as never);
    await expect(file.save(paused)).rejects.toThrow("synthetic rename failure");
    const reads = readsOfState();

    expect((await file.load()).sessions.twitch.status).toBe("watching");
    expect(readsOfState()).toBe(reads + 1);
    expect(await fs.readdir(dir)).toEqual(["state.json"]);

    // The same for a save that writes the changes.
    io.failRename = true;
    await expect(file.save(stateWithStatus("paused"))).rejects.toThrow("synthetic rename failure");
    expect((await file.load()).sessions.twitch.status).toBe("watching");
    expect(await fs.readdir(dir)).toEqual(["state.json"]);
  });

  it("does not cache a missing file or one that does not parse", async () => {
    const file = createStateFile(path);
    expect(await file.load()).toEqual(await loadState(path));

    await saveState(path, stateWithStatus("watching"));
    expect((await file.load()).sessions.twitch.status).toBe("watching");

    await fs.rm(path);
    expect((await file.load()).sessions.twitch.status).toBe(DEFAULT_STATE.sessions.twitch.status);

    await fs.writeFile(path, "{ not json");
    await expect(file.load()).rejects.toThrow();
    await expect(file.load()).rejects.toThrow();

    await saveState(path, stateWithStatus("paused"));
    expect((await file.load()).sessions.twitch.status).toBe("paused");
  });
});

// An adapter that finds nothing, so the tick runs its full path offline.
function idleAdapter(platform: Platform): PlatformAdapter {
  return {
    platform,
    checkAuthHealth: async () => ({ status: "healthy", message: { key: "authHealthy" } }),
    refreshCampaigns: async () => [],
    listCandidateChannels: async () => [],
    checkChannel: async (candidate: ChannelCandidate) => ({
      live: false,
      categoryMatches: false,
      candidate,
    }),
    claimReward: async () => false,
  };
}

describe("run loop state I/O", () => {
  it("reads state.json at most once in a tick that loads it many times", async () => {
    await saveState(path, stateWithStatus("idle"));
    const adapters = { twitch: idleAdapter("twitch"), kick: idleAdapter("kick") };
    const resolution = () =>
      resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility as never, {
        host: "cli",
        twitchIdentity: "web",
      });
    const transport: TransportHandle = {
      adapters,
      createAdapter: (platform) => ({ adapter: adapters[platform], ...resolution() }),
      createAdapters: () => ({ adapters, ...resolution() }),
      dispose: async () => undefined,
    };
    let loads = 0;
    const counting = createStateFile(path);
    // Same file, counted: how often the controller asks for the state.
    const spy = vi.fn(() => {
      loads += 1;
      return counting.load();
    });

    await runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: path,
      ...accountsOn(transport),
      logger: createLogger("error"),
      once: true,
      storage: loopStorage({ state: { load: spy, save: (state) => counting.save(state) } }),
    });
    const injectedReads = readsOfState();
    io.reads = [];
    await runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: path,
      ...accountsOn(transport),
      logger: createLogger("error"),
      once: true,
    });

    expect(loads).toBeGreaterThan(3);
    expect(injectedReads).toBeLessThanOrEqual(1);
    expect(readsOfState(accountFile(path, "twitch", "state"))).toBeLessThanOrEqual(1);
  });
});
