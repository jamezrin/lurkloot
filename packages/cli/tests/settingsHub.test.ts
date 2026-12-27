import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import type { DropCampaign, EngineSettings, Platform } from "@lurkloot/shared/models";
import { splitSettingsPatch } from "@lurkloot/shared/settingScopes";
import {
  DEFAULT_ENGINE_SETTINGS,
  overlaySettingsPatch,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger";
import { createSettingsHub, SETTINGS_TURN_MS, type SettingsHub } from "../src/runtime/settingsHub";
import type { AccountsSettingsStore } from "../src/settingsDocument";
import { CliSettingsStoreError, createAccountsConfigStore } from "../src/settingsStore";
import { createStateTransaction } from "../../core/src/background/stateTransaction";
import { memorySettings } from "./helpers/settings";

const SECRET = "AbC_def-1234567890123456";
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${SECRET}`;

function settingsWith(patch: SettingsPatch = {}): EngineSettings {
  return structuredClone(overlaySettingsPatch(DEFAULT_ENGINE_SETTINGS, patch));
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
  const memory = memorySettings(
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
    second: fakeEngine(hub, "twitch-2", "twitch"),
  };
}

describe("a settings hub view", () => {
  it("gives each load its own copy", async () => {
    const { memory, twitch } = setup();
    (await twitch.view.load()).platform.twitch.watchlistChannels.push("someone");
    expect((await twitch.view.load()).platform.twitch.watchlistChannels).toEqual([]);
    expect(memory.of("twitch").platform.twitch.watchlistChannels).toEqual([]);
  });

  it("leaves the other platform's block alone when it saves", async () => {
    const { memory, twitch } = setup({
      platform: {
        twitch: { enabled: true },
        kick: { enabled: true, watchlistChannels: ["streamer"] },
      },
    });
    const kick = memory.of("kick");
    const settings = await twitch.view.load();
    settings.platform.twitch.enabled = false;
    settings.platform.kick.watchlistChannels = [];
    settings.platform.kick.enabled = true;
    await twitch.view.save(settings);
    expect(memory.of("twitch").platform.twitch.enabled).toBe(false);
    expect(memory.of("kick")).toEqual(kick);
  });

  it("writes only what its engine changed, not shared values it loaded earlier", async () => {
    const { memory, twitch, kick } = setup();
    const stale = await twitch.view.load();
    const fresh = await kick.view.load();
    await kick.view.save({
      ...fresh,
      criticalFailurePromptEnabled: false,
      compatibility: {
        ...fresh.compatibility,
        kick: { ...fresh.compatibility.kick, profile: "changed" },
      },
    });
    await twitch.view.save({
      ...stale,
      offlineRetryLimit: 7,
      compatibility: {
        ...stale.compatibility,
        twitch: { ...stale.compatibility.twitch, profile: "changed" },
      },
    });
    expect(memory.of("twitch")).toMatchObject({
      criticalFailurePromptEnabled: false,
      offlineRetryLimit: 7,
      compatibility: { twitch: { profile: "changed" }, kick: { profile: "changed" } },
    });
  });

  // A token is only good for the address it was saved with (#1450), so neither is
  // ever written beside another version of the other.
  it("writes a notification channel as a whole", async () => {
    const channel = (topicUrl: string, accessToken: string) => ({
      notifications: { ntfy: { topicUrl, accessToken } },
    });
    const { memory, twitch } = setup(channel("https://old.example/t", ""));
    const patched = twitch.view.applyPatch!(await twitch.view.load(), {
      notifications: { ntfy: { topicUrl: "https://new.example/t" } },
    });
    // Meanwhile the file gets a token for the old server.
    memory.edit(channel("https://old.example/t", "tk_old"));
    memory.edit({ notifications: { webhook: { url: "https://hooks.example/" } } });
    await twitch.view.save(patched);
    expect(memory.of("twitch").notifications).toMatchObject({
      ntfy: { topicUrl: "https://new.example/t", accessToken: "" },
      webhook: { url: "https://hooks.example/" },
    });
  });

  it("judges a patched save by the settings it patched, not a later load", async () => {
    const { memory, twitch } = setup();
    const current = await twitch.view.load();
    const patched = twitch.view.applyPatch!(current, { priorityMode: "lowest_availability" });
    memory.edit({ criticalFailurePromptEnabled: false });
    await twitch.view.load(); // a tick reading in the middle of the commit
    await twitch.view.save(patched);
    expect(memory.of("twitch")).toMatchObject({
      criticalFailurePromptEnabled: false,
      priorityMode: "lowest_availability",
    });
  });

  it("lands saves of two views at the same time", async () => {
    const { memory, twitch, kick } = setup();
    const [first, second] = await Promise.all([twitch.view.load(), kick.view.load()]);
    await Promise.all([
      twitch.view.save({ ...first, criticalFailurePromptEnabled: false }),
      kick.view.save({ ...second, offlineRetryLimit: 7 }),
    ]);
    expect(memory.of("kick")).toMatchObject({
      criticalFailurePromptEnabled: false,
      offlineRetryLimit: 7,
    });
  });

  it("can save a value and then put it back without loading again", async () => {
    const { memory, twitch } = setup();
    const settings = await twitch.view.load();
    const shown = { autoClaim: true, criticalFailurePromptEnabled: true };
    await twitch.view.save({
      ...settings,
      autoClaim: false,
      criticalFailurePromptEnabled: false,
    });
    expect(memory.of("twitch")).not.toMatchObject(shown);
    await twitch.view.save({ ...settings, ...shown });
    expect(memory.of("twitch")).toMatchObject(shown);
  });

  it("sees a change made directly in the store", async () => {
    const { memory, twitch, kick } = setup();
    await Promise.all([twitch.view.load(), kick.view.load()]);
    memory.edit({ pollIntervalMinutes: 9 });
    expect((await twitch.view.load()).pollIntervalMinutes).toBe(9);
    expect((await kick.view.load()).pollIntervalMinutes).toBe(9);
  });

  it("passes on a failed save and keeps working", async () => {
    const { memory, hub, kick, twitch } = setup({ pollIntervalMinutes: 5 });
    vi.spyOn(memory.store, "save").mockRejectedValueOnce(new Error("disk full"));
    await expect(twitch.write({ pollIntervalMinutes: 3 })).rejects.toThrow("disk full");
    expect(kick.adopt).not.toHaveBeenCalled();
    expect((await hub.view("kick", "kick").load()).pollIntervalMinutes).toBe(5);
    await twitch.write({ pollIntervalMinutes: 3 });
    expect(memory.of("kick").pollIntervalMinutes).toBe(3);
  });

  it("has no applyPatch when the store has none, and still saves", async () => {
    const memory = memorySettings(settingsWith(), { patches: false });
    const hub = createSettingsHub(memory.store, recordingLogger().logger);
    const view = hub.view("twitch", "twitch");
    expect(view.applyPatch).toBeUndefined();
    const settings = await view.load();
    settings.platform.twitch.enabled = true;
    await view.save(settings);
    expect(memory.of("twitch").platform.twitch.enabled).toBe(true);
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
      twitch.write({ pollIntervalMinutes: 3 }),
      kick.write({ offlineRetryLimit: 7 }),
    ]);
    expect(kick.adopt.mock.calls).toEqual([[{ pollIntervalMinutes: 3 }, false]]);
    expect(twitch.adopt.mock.calls).toEqual([[{ offlineRetryLimit: 7 }, false]]);

    const [ofTwitch, ofKick] = await Promise.all([twitch.view.load(), kick.view.load()]);
    expect(splitSettingsPatch(ofTwitch).all).toMatchObject({
      pollIntervalMinutes: 3,
      offlineRetryLimit: 7,
    });
    expect(splitSettingsPatch(ofTwitch).all).toEqual(splitSettingsPatch(ofKick).all);
    expect(ofTwitch).toEqual(memory.of("twitch"));
    expect(ofKick).toEqual(memory.of("kick"));
    expect(ofTwitch.platform.twitch.enabled && ofKick.platform.kick.enabled).toBe(true);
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
    const { memory, hub, twitch } = setup({ pollIntervalMinutes: 5 });
    const view = hub.view("kick", "kick");
    const seen: number[] = [];
    const adopt = vi.fn(async (patch: SettingsPatch) => {
      const before = await view.load();
      seen.push(before.pollIntervalMinutes, (await view.load()).pollIntervalMinutes);
      await view.save(view.applyPatch!(before, patch));
      seen.push((await view.load()).pollIntervalMinutes);
    });
    hub.register("kick", adopt);
    await hub.write("twitch", async () => {
      await twitch.commit({ pollIntervalMinutes: 3 });
      // Between the save and the adoption, a tick of the other engine reads.
      seen.push((await view.load()).pollIntervalMinutes);
    });
    expect(adopt.mock.calls).toEqual([[{ pollIntervalMinutes: 3 }, false]]);
    expect(seen).toEqual([5, 5, 5, 3]);
    expect((await view.load()).pollIntervalMinutes).toBe(3);
    expect(memory.of("kick").pollIntervalMinutes).toBe(3);
    expect(twitch.adopt).not.toHaveBeenCalled();
  });

  it("keeps the old value for an engine through a save that does not adopt it", async () => {
    const { hub, memory, twitch, kick } = setup({ pollIntervalMinutes: 5 });
    await hub.write("twitch", async () => {
      await twitch.commit({ pollIntervalMinutes: 3 });
      await kick.commit({ platform: { kick: { enabled: false } } });
    });
    expect(kick.reactions.at(-1)).toMatchObject({
      before: { pollIntervalMinutes: 5 },
      patch: { pollIntervalMinutes: 3 },
      after: { pollIntervalMinutes: 3 },
    });
    expect(memory.of("kick")).toMatchObject({
      pollIntervalMinutes: 3,
      platform: { kick: { enabled: false } },
    });
  });

  it("gives every other engine its own old value, whichever adopts first", async () => {
    const { twitch, kick, second } = setup({ pollIntervalMinutes: 5 });
    await twitch.write({ pollIntervalMinutes: 3 });
    for (const engine of [kick, second]) {
      expect(engine.adopt).toHaveBeenCalledTimes(1);
      expect(engine.reactions[0].before.pollIntervalMinutes).toBe(5);
      expect(engine.reactions[0].after.pollIntervalMinutes).toBe(3);
    }
  });

  it("gives only the changed keys of a nested block", async () => {
    const { twitch, kick } = setup();
    const { heartbeatTransport } = DEFAULT_ENGINE_SETTINGS.compatibility.twitch;
    await twitch.write({
      offlineRetryLimit: DEFAULT_ENGINE_SETTINGS.offlineRetryLimit,
      watchPauseSchedule: structuredClone(DEFAULT_ENGINE_SETTINGS.watchPauseSchedule),
      compatibility: { twitch: { profile: "changed", heartbeatTransport } },
      platform: { twitch: { alwaysEnterChat: true } },
    });
    expect(kick.adopt.mock.calls).toEqual([
      [{ compatibility: { twitch: { profile: "changed" } } }, false],
    ]);
  });

  it("keeps an account's own settings from every other account", async () => {
    const { memory, twitch, kick, second } = setup({ autoClaim: true });
    // Values of their own, so that one from `twitch` would be a change.
    const { platform } = memory.of("twitch-2");
    await kick.write({ autoClaim: false, priorityMode: "lowest_availability" });
    await second.write({
      autoClaim: false,
      twitchExtensions: { nopixel: { enabled: true } },
      platform: { twitch: { alwaysEnterChat: !platform.twitch.alwaysEnterChat } },
    });
    const others = [memory.of("kick"), memory.of("twitch-2")];
    const own: SettingsPatch[] = [
      { autoClaim: false },
      { priorityMode: "lowest_availability", skipUnfinishableRewards: false },
      { twitchExtensions: { nopixel: { enabled: true } } },
      // A pause.
      { platform: { twitch: { enabled: false } } },
    ];
    for (const patch of own) {
      await twitch.write(patch);
      expect(memory.of("twitch")).toMatchObject(patch);
    }
    expect(twitch.adopt).not.toHaveBeenCalled();
    expect(kick.adopt).not.toHaveBeenCalled();
    expect(second.adopt).not.toHaveBeenCalled();
    expect([memory.of("kick"), memory.of("twitch-2")]).toEqual(others);
    expect(await kick.view.load()).toEqual(others[0]);
    expect(await second.view.load()).toEqual(others[1]);
  });

  it("gives the others only the shared part of a change that has both", async () => {
    const { memory, twitch, kick, second } = setup({ autoClaim: false });
    await twitch.write({ autoClaim: true });
    await twitch.write({
      autoClaim: false,
      pollIntervalMinutes: 3,
      platform: { twitch: { watchlistChannels: ["streamer"] } },
    });
    for (const [id, engine] of [
      ["kick", kick],
      ["twitch-2", second],
    ] as const) {
      expect(engine.adopt.mock.calls).toEqual([[{ pollIntervalMinutes: 3 }, false]]);
      expect(memory.of(id)).toMatchObject({ autoClaim: false, pollIntervalMinutes: 3 });
      expect(memory.of(id).platform.twitch.watchlistChannels).toEqual([]);
    }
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
    expect(memory.of("kick")).toMatchObject({ pollIntervalMinutes: 9, autoClaim: false });
    expect(memory.of("twitch").autoClaim).toBe(true);
    expect(await kick.view.load()).toMatchObject({ pollIntervalMinutes: 9, autoClaim: false });
  });

  // The same through the engine's own commit, which brings the skipped rewards
  // up to date on the way: the hub knows the patched settings by identity.
  it("does not undo it when the adopting engine also forgets a skipped reward", async () => {
    const { memory, hub, twitch } = setup();
    const gone = { campaignId: "gone", rewardId: "reward", endsAt: "2020-01-01T00:00:00Z" };
    const listed: DropCampaign = {
      id: "listed",
      platform: "kick",
      name: "Listed",
      status: "active",
      rewards: [],
    };
    const view = hub.view("kick-2", "kick");
    await view.save(
      overlaySettingsPatch(await view.load(), { platform: { kick: { skippedRewards: [gone] } } }),
    );
    const transaction = createStateTransaction<EngineSettings>({
      loadSettings: view.load,
      saveSettings: view.save,
      applySettingsPatch: view.applyPatch,
      loadState: async () => ({
        ...structuredClone(DEFAULT_STATE),
        campaigns: { twitch: [], kick: [listed] },
      }),
      saveState: async () => {},
      tabRegistry: createTabRegistry(),
    });
    hub.register("kick-2", (patch) =>
      transaction.withSettingsLock(async () => {
        const commit = await transaction.prepareSettingsCommit(() => patch);
        memory.edit({ pollIntervalMinutes: 9 });
        await transaction.saveSettingsCommit(commit);
      }),
    );
    await twitch.write({ pollIntervalMinutes: 3 });
    expect(memory.of("kick-2").pollIntervalMinutes).toBe(9);
    expect(memory.of("kick-2").platform.kick.skippedRewards).toEqual([]);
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

  it("asks nobody to adopt a change of one account, or no change", async () => {
    const { memory, hub, twitch, kick } = setup();
    await twitch.write({ platform: { twitch: { watchlistChannels: ["streamer"] } } });
    await twitch.write({ criticalFailurePromptEnabled: true });
    await hub.write("twitch", async () => {
      await twitch.commit({ criticalFailurePromptEnabled: false });
      await twitch.commit({ criticalFailurePromptEnabled: true });
    });
    expect(memory.of("twitch").platform.twitch.watchlistChannels).toEqual(["streamer"]);
    expect(kick.adopt).not.toHaveBeenCalled();
    expect(twitch.adopt).not.toHaveBeenCalled();
  });

  it("stops asking an engine that unregistered", async () => {
    const { twitch, kick } = setup();
    kick.unregister();
    await twitch.write({ criticalFailurePromptEnabled: false });
    expect(kick.adopt).not.toHaveBeenCalled();
    expect((await kick.view.load()).criticalFailurePromptEnabled).toBe(false);
  });

  it("keeps an engine registered again under its id", async () => {
    const { hub, twitch, kick } = setup();
    const restarted = fakeEngine(hub, "kick", "kick");
    kick.unregister();
    await twitch.write({ criticalFailurePromptEnabled: false });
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
    expect(memory.of("kick").notifications.discord.webhookUrl).toBe(WEBHOOK);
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
        await twitch.commit({ criticalFailurePromptEnabled: false });
        throw new Error("reschedule failed");
      }),
    ).rejects.toThrow("reschedule failed");
    expect(kick.adopt.mock.calls).toEqual([[{ criticalFailurePromptEnabled: false }, false]]);
    await twitch.write({ criticalFailurePromptEnabled: true });
    expect(kick.adopt).toHaveBeenLastCalledWith({ criticalFailurePromptEnabled: true }, false);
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
    const { hub, twitch, kick, memory, lines } = setup({ criticalFailurePromptEnabled: true });
    void hub.write("twitch", never);
    const next = kick.write({ criticalFailurePromptEnabled: false });
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS - 1);
    expect(memory.of("kick").criticalFailurePromptEnabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(memory.of("kick").criticalFailurePromptEnabled).toBe(false);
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
    const { twitch, kick, memory } = setup({ criticalFailurePromptEnabled: true });
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let late: Promise<void> | undefined;
    twitch.adopt.mockImplementationOnce((patch) => {
      late = blocked.then(() => twitch.commit(patch));
      return late;
    });
    const first = kick.write({ criticalFailurePromptEnabled: false });
    await vi.advanceTimersByTimeAsync(SETTINGS_TURN_MS);
    await first;
    await kick.write({ criticalFailurePromptEnabled: true });
    resume();
    await expect(late).rejects.toThrow(/too late/);
    expect(memory.of("kick").criticalFailurePromptEnabled).toBe(true);
  });

  it.each(["message", "adoption"])("ends its %s at once when it unregisters", async (what) => {
    const { hub, twitch, kick, memory, lines } = setup({ criticalFailurePromptEnabled: true });
    if (what === "message") void hub.write("twitch", never);
    else twitch.adopt.mockImplementationOnce(never);
    const next = kick.write({ criticalFailurePromptEnabled: false });
    await vi.advanceTimersByTimeAsync(0);
    twitch.unregister();
    await next;
    expect(memory.of("kick").criticalFailurePromptEnabled).toBe(false);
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

  async function fileHub(config: object) {
    directory = await mkdtemp(join(tmpdir(), "lurkloot-settings-hub-"));
    const path = join(directory, "config.json");
    await writeFile(path, JSON.stringify(config));
    const { logger, lines } = recordingLogger();
    const store: AccountsSettingsStore = createAccountsConfigStore(path);
    const hub = createSettingsHub(store, logger);
    return {
      lines,
      read: async () => JSON.parse(await readFile(path, "utf8")),
      twitch: fakeEngine(hub, "twitch", "twitch"),
      second: fakeEngine(hub, "twitch-2", "twitch"),
      kick: fakeEngine(hub, "kick", "kick"),
    };
  }

  it("shows each account its own settings, with the other platform switched off", async () => {
    const { twitch, second, kick } = await fileHub({
      accounts: { twitch: { autoClaim: false }, "twitch-2": { enabled: false } },
    });
    const shown = async ({ view }: typeof twitch) => {
      const { autoClaim, platform } = await view.load();
      return [autoClaim, platform.twitch.enabled, platform.kick.enabled];
    };
    expect(await shown(twitch)).toEqual([false, true, false]);
    expect(await shown(second)).toEqual([true, false, false]);
    expect(await shown(kick)).toEqual([true, false, true]);
  });

  it("refuses a patch to what the account has no place for", async () => {
    const { twitch, kick } = await fileHub({});
    const refusal = async ({ view }: typeof twitch, patch: SettingsPatch) => {
      const current = await view.load();
      try {
        view.applyPatch!(current, patch);
      } catch (error) {
        return error;
      }
      return undefined;
    };
    for (const [engine, patch, path] of [
      [twitch, { platform: { kick: { enabled: true } } }, "platform.kick"],
      [kick, { platform: { twitch: { enabled: true } } }, "platform.twitch"],
      [kick, { twitchExtensions: { nopixel: { enabled: true } } }, "twitchExtensions"],
    ] as const) {
      const error = await refusal(engine, patch);
      expect(error).toBeInstanceOf(CliSettingsStoreError);
      expect(error).toMatchObject({ code: "unrepresentable", paths: [path] });
    }
  });

  it("saves the engines' changes, made at once, to one file", async () => {
    const { lines, read, twitch, second, kick } = await fileHub({
      settings: { platform: { kick: { enabled: true }, twitch: { enabled: false } } },
    });
    const watchPauseSchedule = { enabled: true, start: "22:30", end: "06:15", timeZone: "UTC" };
    await Promise.all([
      twitch.write({ platform: { twitch: { enabled: true } }, pollIntervalMinutes: 3 }),
      second.write({ priorityMode: "lowest_availability" }),
      kick.write({ watchPauseSchedule }),
    ]);
    const { settings, accounts } = await read();
    expect(settings).toMatchObject({ pollIntervalMinutes: 3, watchPauseSchedule });
    expect(accounts).toEqual({
      twitch: { enabled: true },
      kick: { enabled: true },
      "twitch-2": { priorityMode: "lowest_availability" },
    });
    expect(kick.adopt.mock.calls).toEqual([[{ pollIntervalMinutes: 3 }, false]]);
    expect(second.adopt.mock.calls).toEqual([
      [{ pollIntervalMinutes: 3 }, false],
      [{ watchPauseSchedule }, false],
    ]);
    expect(lines).toEqual([]);
  });
});
