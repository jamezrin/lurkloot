import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineSettings, Platform } from "@lurkloot/shared/models";
import {
  DEFAULT_ENGINE_SETTINGS,
  overlaySettingsPatch,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger";
import type { SettingsStore } from "../src/runtime/run";
import { createSettingsHub, SETTINGS_TURN_MS, type SettingsHub } from "../src/runtime/settingsHub";
import { CliSettingsStoreError, createCliSettingsStore } from "../src/settingsStore";

const SECRET = "AbC_def-1234567890123456";
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${SECRET}`;

function settingsWith(patch: SettingsPatch = {}): EngineSettings {
  return structuredClone(overlaySettingsPatch(DEFAULT_ENGINE_SETTINGS, patch));
}

// Hands out the object it holds and replaces it on save.
function memoryStore(initial: EngineSettings, { patches = true } = {}) {
  let current = initial;
  const store: SettingsStore = {
    load: async () => current,
    save: async (settings) => {
      current = settings;
    },
    ...(patches ? { applyPatch: overlaySettingsPatch } : {}),
  };
  return {
    store,
    get current() {
      return current;
    },
    edit(patch: SettingsPatch) {
      current = settingsWith(overlaySettingsPatch(current, patch));
    },
  };
}

function recordingLogger() {
  const lines: string[] = [];
  const add = (message: string, scope?: string) => void lines.push(`${scope}: ${message}`);
  const logger: Logger = {
    level: "debug",
    log: (_level, message, scope) => add(message, scope),
    debug: add,
    info: add,
    warn: add,
    error: add,
  };
  return { logger, lines };
}

// Commits a patch the way the controller does: one at a time, load, patch, save.
function fakeEngine(hub: SettingsHub, id: string, platform: Platform) {
  const view = hub.view(id, platform);
  const reactions: Array<{ before: EngineSettings; patch: SettingsPatch; after: EngineSettings }> =
    [];
  const commit = async (patch: SettingsPatch) => {
    const before = await view.load();
    const after = view.applyPatch!(before, patch);
    await view.save(after);
    reactions.push({ before, patch, after });
  };
  const adopt = vi.fn(commit);
  const unregister = hub.register(id, adopt);
  return {
    view,
    commit,
    adopt,
    reactions,
    unregister,
    write: (patch: SettingsPatch) => hub.write(id, () => commit(patch)),
  };
}

function setup(patch: SettingsPatch = {}) {
  const memory = memoryStore(
    settingsWith({ platform: { twitch: { enabled: true }, kick: { enabled: true } }, ...patch }),
  );
  const log = recordingLogger();
  const hub = createSettingsHub(memory.store, log.logger);
  return {
    memory,
    hub,
    lines: log.lines,
    twitch: fakeEngine(hub, "twitch", "twitch"),
    kick: fakeEngine(hub, "kick", "kick"),
  };
}

describe("a settings hub view", () => {
  it("shows the other platform switched off, whatever the store holds", async () => {
    const { memory, twitch, kick } = setup();
    expect((await twitch.view.load()).platform).toMatchObject({
      twitch: { enabled: true },
      kick: { enabled: false },
    });
    expect((await kick.view.load()).platform).toMatchObject({
      twitch: { enabled: false },
      kick: { enabled: true },
    });
    expect(memory.current.platform.kick.enabled).toBe(true);
  });

  it("gives each load its own copy", async () => {
    const { memory, twitch } = setup();
    (await twitch.view.load()).platform.twitch.watchlistChannels.push("someone");
    expect((await twitch.view.load()).platform.twitch.watchlistChannels).toEqual([]);
    expect(memory.current.platform.twitch.watchlistChannels).toEqual([]);
  });

  it("leaves the other platform's block alone when it saves", async () => {
    const { memory, twitch } = setup({
      platform: {
        twitch: { enabled: true },
        kick: { enabled: true, watchlistChannels: ["streamer"] },
      },
    });
    const kickBlock = structuredClone(memory.current.platform.kick);
    const settings = await twitch.view.load();
    settings.platform.twitch.enabled = false;
    settings.platform.kick.watchlistChannels = [];
    await twitch.view.save(settings);
    expect(memory.current.platform.twitch.enabled).toBe(false);
    expect(memory.current.platform.kick).toEqual(kickBlock);
  });

  it("refuses a patch to the other platform", async () => {
    const { twitch } = setup();
    const current = await twitch.view.load();
    let error: unknown;
    try {
      twitch.view.applyPatch!(current, { platform: { kick: { enabled: true } } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect(error).toMatchObject({ code: "unrepresentable", paths: ["platform.kick"] });
  });

  it("writes only what its engine changed, not shared values it loaded earlier", async () => {
    const { memory, twitch, kick } = setup();
    const stale = await twitch.view.load();
    const fresh = await kick.view.load();
    await kick.view.save({
      ...fresh,
      autoClaim: false,
      compatibility: {
        ...fresh.compatibility,
        kick: { ...fresh.compatibility.kick, profile: "changed" },
      },
    });
    await twitch.view.save({
      ...stale,
      priorityMode: "lowest_availability",
      compatibility: {
        ...stale.compatibility,
        twitch: { ...stale.compatibility.twitch, profile: "changed" },
      },
    });
    expect(memory.current).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
      compatibility: { twitch: { profile: "changed" }, kick: { profile: "changed" } },
    });
  });

  it("judges a patched save by the settings it patched, not a later load", async () => {
    const { memory, twitch } = setup();
    const current = await twitch.view.load();
    const patched = twitch.view.applyPatch!(current, { priorityMode: "lowest_availability" });
    memory.edit({ autoClaim: false });
    await twitch.view.load(); // a tick reading in the middle of the commit
    await twitch.view.save(patched);
    expect(memory.current).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
    });
  });

  it("lands saves of two views at the same time", async () => {
    const { memory, twitch, kick } = setup();
    const [first, second] = await Promise.all([twitch.view.load(), kick.view.load()]);
    await Promise.all([
      twitch.view.save({ ...first, autoClaim: false }),
      kick.view.save({ ...second, offlineRetryLimit: 7 }),
    ]);
    expect(memory.current).toMatchObject({ autoClaim: false, offlineRetryLimit: 7 });
  });

  it("can save a value and then put it back without loading again", async () => {
    const { memory, twitch } = setup();
    const settings = await twitch.view.load();
    await twitch.view.save({ ...settings, autoClaim: false });
    await twitch.view.save({ ...settings, autoClaim: true });
    expect(memory.current.autoClaim).toBe(true);
  });

  it("sees a change made directly in the store", async () => {
    const { memory, twitch, kick } = setup();
    await Promise.all([twitch.view.load(), kick.view.load()]);
    memory.edit({ autoClaim: false });
    expect((await twitch.view.load()).autoClaim).toBe(false);
    expect((await kick.view.load()).autoClaim).toBe(false);
  });

  it("passes on a failed save and keeps working", async () => {
    const { memory, hub, kick, twitch } = setup();
    vi.spyOn(memory.store, "save").mockRejectedValueOnce(new Error("disk full"));
    await expect(twitch.write({ autoClaim: false })).rejects.toThrow("disk full");
    expect(kick.adopt).not.toHaveBeenCalled();
    expect((await hub.view("kick", "kick").load()).autoClaim).toBe(true);
    await twitch.write({ autoClaim: false });
    expect(memory.current.autoClaim).toBe(false);
  });

  it("has no applyPatch when the store has none, and still saves", async () => {
    const memory = memoryStore(settingsWith(), { patches: false });
    const hub = createSettingsHub(memory.store, recordingLogger().logger);
    const view = hub.view("twitch", "twitch");
    expect(view.applyPatch).toBeUndefined();
    const settings = await view.load();
    settings.platform.twitch.enabled = true;
    await view.save(settings);
    expect(memory.current.platform.twitch.enabled).toBe(true);
  });
});

describe("a settings hub write", () => {
  it("returns what the message answered", async () => {
    const { hub } = setup();
    await expect(hub.write("twitch", async () => "answer")).resolves.toBe("answer");
  });

  // A hub whose lock the engines' own loads and saves waited for would never
  // finish this.
  it("lands two engines' changes made at the same time, and settles both alike", async () => {
    const { memory, twitch, kick } = setup();
    await Promise.all([
      twitch.write({ autoClaim: false }),
      kick.write({ priorityMode: "lowest_availability" }),
    ]);
    expect(memory.current).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
      platform: { twitch: { enabled: true }, kick: { enabled: true } },
    });
    expect(kick.adopt.mock.calls).toEqual([[{ autoClaim: false }, false]]);
    expect(twitch.adopt.mock.calls).toEqual([[{ priorityMode: "lowest_availability" }, false]]);

    const { platform: twitchPlatform, ...twitchShared } = await twitch.view.load();
    const { platform: kickPlatform, ...kickShared } = await kick.view.load();
    expect(twitchShared).toEqual(kickShared);
    expect(twitchPlatform.twitch).toEqual(memory.current.platform.twitch);
    expect(kickPlatform.kick).toEqual(memory.current.platform.kick);
  });

  it("runs messages one at a time", async () => {
    const { hub } = setup();
    const order: string[] = [];
    let finish!: () => void;
    const first = hub.write("twitch", async () => {
      order.push("first starts");
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      order.push("first ends");
    });
    const second = hub.write("kick", async () => void order.push("second"));
    await vi.waitFor(() => expect(order).toEqual(["first starts"]));
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(["first starts", "first ends", "second"]);
  });

  it("shows another engine the old value until it adopts the new one", async () => {
    const { memory, hub, twitch } = setup();
    const view = hub.view("kick", "kick");
    const seen: boolean[] = [];
    const adopt = vi.fn(async (patch: SettingsPatch) => {
      const before = await view.load();
      seen.push(before.autoClaim, (await view.load()).autoClaim);
      await view.save(view.applyPatch!(before, patch));
      seen.push((await view.load()).autoClaim);
    });
    hub.register("kick", adopt);
    await hub.write("twitch", async () => {
      await twitch.commit({ autoClaim: false });
      // Between the save and the adoption, a tick of the other engine reads.
      seen.push((await view.load()).autoClaim);
    });
    expect(adopt.mock.calls).toEqual([[{ autoClaim: false }, false]]);
    expect(seen).toEqual([true, true, true, false]);
    expect((await view.load()).autoClaim).toBe(false);
    expect(memory.current.autoClaim).toBe(false);
    expect(twitch.adopt).not.toHaveBeenCalled();
  });

  it("keeps the old value for an engine through a save that does not adopt it", async () => {
    const { hub, memory, twitch, kick } = setup();
    await hub.write("twitch", async () => {
      await twitch.commit({ autoClaim: false });
      await kick.commit({ platform: { kick: { enabled: false } } });
    });
    expect(kick.reactions.at(-1)).toMatchObject({
      before: { autoClaim: true },
      patch: { autoClaim: false },
      after: { autoClaim: false },
    });
    expect(memory.current).toMatchObject({
      autoClaim: false,
      platform: { kick: { enabled: false } },
    });
  });

  it("gives every other engine its own old value, whichever adopts first", async () => {
    const { hub, twitch, kick } = setup();
    const third = fakeEngine(hub, "twitch-2", "twitch");
    await twitch.write({ autoClaim: false });
    for (const engine of [kick, third]) {
      expect(engine.adopt).toHaveBeenCalledTimes(1);
      expect(engine.reactions[0].before.autoClaim).toBe(true);
      expect(engine.reactions[0].after.autoClaim).toBe(false);
    }
  });

  it("gives only the changed keys of a nested block", async () => {
    const { twitch, kick } = setup();
    await twitch.write({
      offlineRetryLimit: DEFAULT_ENGINE_SETTINGS.offlineRetryLimit,
      watchPauseSchedule: structuredClone(DEFAULT_ENGINE_SETTINGS.watchPauseSchedule),
      twitchExtensions: { fortnite: { enabled: true, allowTakeovers: false } },
      platform: { twitch: { alwaysEnterChat: true } },
    });
    expect(kick.adopt.mock.calls).toEqual([
      [{ twitchExtensions: { fortnite: { enabled: true } } }, false],
    ]);
  });

  it("does not undo an edit of the same key made while an engine adopts", async () => {
    const { memory, twitch, kick } = setup({ pollIntervalMinutes: 5, autoClaim: true });
    kick.adopt.mockImplementationOnce(async (patch) => {
      const after = kick.view.applyPatch!(await kick.view.load(), patch);
      memory.edit({ pollIntervalMinutes: 9 });
      // What the engine changes besides is still its own to save.
      after.autoClaim = false;
      await kick.view.save(after);
    });
    await twitch.write({ pollIntervalMinutes: 3 });
    expect(kick.adopt.mock.calls[0]?.[0]).toEqual({ pollIntervalMinutes: 3 });
    expect(memory.current).toMatchObject({ pollIntervalMinutes: 9, autoClaim: false });
    expect(await kick.view.load()).toMatchObject({ pollIntervalMinutes: 9, autoClaim: false });
  });

  it("passes on a tick with the changed keys, or alone when there are none", async () => {
    const { hub, twitch, kick } = setup();
    const save = (patch: SettingsPatch) => () => twitch.commit(patch);
    await hub.write("twitch", save({ pollIntervalMinutes: 3 }), { tick: true });
    await hub.write("twitch", save({ platform: { twitch: { enabled: false } } }), { tick: true });
    await hub.write("twitch", save({ platform: { twitch: { enabled: true } } }));
    const failing = hub.write(
      "twitch",
      async () => {
        await twitch.commit({ pollIntervalMinutes: 4 });
        throw new Error("after the save");
      },
      { tick: true },
    );
    await expect(failing).rejects.toThrow("after the save");
    expect(kick.adopt.mock.calls).toEqual([
      [{ pollIntervalMinutes: 3 }, true],
      [{}, true],
      [{ pollIntervalMinutes: 4 }, false],
    ]);
    expect(twitch.adopt).not.toHaveBeenCalled();
  });

  it("asks nobody to adopt a change of one platform, or no change", async () => {
    const { memory, hub, twitch, kick } = setup();
    await twitch.write({ platform: { twitch: { watchlistChannels: ["streamer"] } } });
    await twitch.write({ autoClaim: true });
    await hub.write("twitch", async () => {
      await twitch.commit({ autoClaim: false });
      await twitch.commit({ autoClaim: true });
    });
    expect(memory.current.platform.twitch.watchlistChannels).toEqual(["streamer"]);
    expect(kick.adopt).not.toHaveBeenCalled();
    expect(twitch.adopt).not.toHaveBeenCalled();
  });

  it("stops asking an engine that unregistered", async () => {
    const { twitch, kick } = setup();
    kick.unregister();
    await twitch.write({ autoClaim: false });
    expect(kick.adopt).not.toHaveBeenCalled();
    expect((await kick.view.load()).autoClaim).toBe(false);
  });

  it("keeps an engine registered again under its id", async () => {
    const { hub, twitch, kick } = setup();
    const restarted = fakeEngine(hub, "kick", "kick");
    kick.unregister();
    await twitch.write({ autoClaim: false });
    expect(kick.adopt).not.toHaveBeenCalled();
    expect(restarted.adopt).toHaveBeenCalledTimes(1);
  });

  it("survives an engine that fails to adopt, and logs no value", async () => {
    const { memory, hub, twitch, lines } = setup();
    const view = hub.view("kick", "kick");
    hub.register("kick", async () => {
      throw new Error(`cannot use ${WEBHOOK}`);
    });
    await twitch.write({ notifications: { discord: { webhookUrl: WEBHOOK } } });
    expect(memory.current.notifications.discord.webhookUrl).toBe(WEBHOOK);
    expect((await view.load()).notifications.discord.webhookUrl).toBe(WEBHOOK);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("kick");
    expect(lines[0]).toContain("notifications");
    expect(lines[0]).not.toContain(SECRET);
  });

  it("still hands on what a message saved before it failed", async () => {
    const { hub, twitch, kick } = setup();
    await expect(
      hub.write("twitch", async () => {
        await twitch.commit({ autoClaim: false });
        throw new Error("reschedule failed");
      }),
    ).rejects.toThrow("reschedule failed");
    expect(kick.adopt.mock.calls).toEqual([[{ autoClaim: false }, false]]);
    await twitch.write({ autoClaim: true });
    expect(kick.adopt).toHaveBeenLastCalledWith({ autoClaim: true }, false);
  });
});

describe("an engine that never settles", () => {
  const never = () => new Promise<never>(() => undefined);
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds up the next message for a limited time with its own", async () => {
    const { hub, twitch, kick, memory, lines } = setup({ autoClaim: true });
    void hub.write("twitch", never);
    const next = kick.write({ autoClaim: false });
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS - 1);
    expect(memory.current.autoClaim).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(memory.current.autoClaim).toBe(false);
    expect(twitch.adopt).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([expect.stringMatching(/^settings: .*twitch/)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still answers a message that took too long", async () => {
    const { hub } = setup();
    const slow = hub.write("twitch", async () => {
      await new Promise((resolve) => setTimeout(resolve, 2 * SETTINGS_TURN_MS));
      return "answer";
    });
    await vi.advanceTimersByTimeAsync(2 * SETTINGS_TURN_MS);
    await expect(slow).resolves.toBe("answer");
  });

  it("holds up the next message for a limited time with an adoption, which then changes nothing", async () => {
    const { twitch, kick, memory } = setup({ autoClaim: true });
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let late: Promise<void> | undefined;
    twitch.adopt.mockImplementationOnce((patch) => {
      late = blocked.then(() => twitch.commit(patch));
      return late;
    });
    const first = kick.write({ autoClaim: false });
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS);
    await first;
    await kick.write({ autoClaim: true });
    resume();
    await expect(late).rejects.toThrow(/too late/);
    expect(memory.current.autoClaim).toBe(true);
  });

  it.each(["message", "adoption"])("ends its %s at once when it unregisters", async (what) => {
    const { hub, twitch, kick, memory, lines } = setup({ autoClaim: true });
    if (what === "message") void hub.write("twitch", never);
    else twitch.adopt.mockImplementationOnce(never);
    const next = kick.write({ autoClaim: false });
    await vi.advanceTimersByTimeAsync(0);
    twitch.unregister();
    await next;
    expect(memory.current.autoClaim).toBe(false);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a settings hub over config.json", () => {
  let directory: string | undefined;
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("saves both engines' changes to one file", async () => {
    directory = await mkdtemp(join(tmpdir(), "lurkloot-settings-hub-"));
    const path = join(directory, "config.json");
    await writeFile(path, JSON.stringify({ settings: { platform: { kick: { enabled: true } } } }));
    const { logger, lines } = recordingLogger();
    const hub = createSettingsHub(createCliSettingsStore(path), logger);
    const twitch = fakeEngine(hub, "twitch", "twitch");
    const kick = fakeEngine(hub, "kick", "kick");
    await Promise.all([
      twitch.write({ platform: { twitch: { enabled: true } }, autoClaim: false }),
      kick.write({ priorityMode: "lowest_availability" }),
    ]);
    expect(JSON.parse(await readFile(path, "utf8")).settings).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
      platform: { twitch: { enabled: true }, kick: { enabled: true } },
    });
    expect(kick.adopt.mock.calls).toEqual([[{ autoClaim: false }, false]]);
    expect(lines).toEqual([]);
  });
});
