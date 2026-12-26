import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { EngineSettings, Platform, SchedulerState } from "@lurkloot/shared/models";
import type { EngineEvent } from "@lurkloot/shared/events";
import { createLogger, type Logger } from "../src/logger";
import { type AccountEngineOptions, createAccountEngine } from "../src/runtime/accountEngine";
import { runLoop, type SettingsStore } from "../src/runtime/run";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { deferred } from "./helpers/deferred";
import {
  accountsOn,
  idleTransport,
  loopStorage,
  memoryStateStore,
  testStorage,
} from "./helpers/fakeFarming";
import { memorySettings, settingsDocument } from "./helpers/settings";

function settingsStore(): SettingsStore & { current: EngineSettings } {
  const initial = structuredClone(DEFAULT_CLI_SETTINGS);
  initial.pollIntervalMinutes = 1;
  initial.platform.twitch.enabled = true;
  initial.platform.kick.enabled = true;
  const store = {
    current: toEngineSettings(initial),
    load: async () => store.current,
    save: async (next: EngineSettings) => {
      store.current = next;
    },
    applyPatch: (
      current: EngineSettings,
      patch: Parameters<NonNullable<SettingsStore["applyPatch"]>>[1],
    ) =>
      ({
        ...current,
        ...patch,
        platform: current.platform,
        twitchExtensions: { ...current.twitchExtensions, ...patch.twitchExtensions },
      }) as EngineSettings,
  };
  return store;
}

function quietLogger(): Logger {
  const logger = createLogger("error");
  logger.log = vi.fn();
  logger.info = vi.fn();
  logger.warn = vi.fn();
  logger.error = vi.fn();
  return logger;
}

function setup(overrides: Partial<AccountEngineOptions> = {}) {
  const transport = idleTransport();
  const logger = quietLogger();
  const refresh = {
    twitch: vi.spyOn(transport.adapters.twitch, "refreshCampaigns"),
    kick: vi.spyOn(transport.adapters.kick, "refreshCampaigns"),
  };
  const engine = createAccountEngine({
    platforms: ["twitch", "kick"],
    settings: settingsStore(),
    storage: testStorage(),
    transport,
    logger,
    checkCredentialAvailability: async () => ({ status: "available" }),
    ...overrides,
  });
  return { engine, transport, logger, refresh };
}

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createAccountEngine", () => {
  it.each(["runtime_restart", "platform_disabled"] as const)(
    "shows Starting during first discovery without changing the saved %s pause",
    async (reasonCode) => {
      const state = memoryStateStore();
      const initial = structuredClone(await state.load());
      initial.sessions.twitch = { ...initial.sessions.twitch, status: "paused", reasonCode };
      await state.save(initial);
      const { engine, refresh } = setup({ platforms: ["twitch"], storage: testStorage({ state }) });
      const pending = deferred<[]>();
      refresh.twitch.mockImplementation(() => pending.promise);
      const session = async () => {
        const snapshot = (await engine.controller.handleMessage({ type: "getSnapshot" })) as {
          state: SchedulerState;
        };
        return snapshot.state.sessions.twitch;
      };
      await engine.open();
      await engine.start();
      try {
        await vi.waitFor(() => expect(refresh.twitch).toHaveBeenCalledOnce());
        expect(await session()).toMatchObject({
          status: "starting",
          reasonCode: "no_existing_session",
        });
        expect((await state.load()).sessions.twitch).toMatchObject({
          status: "paused",
          reasonCode,
        });
        pending.resolve([]);
        await vi.waitFor(async () => expect((await session()).status).not.toBe("starting"));
      } finally {
        pending.resolve([]);
        await engine.stop();
      }
    },
  );

  it("stops while its tick is blocked, leaving another engine's next tick running", async () => {
    const blocked = setup();
    const other = setup();
    const pending = deferred<[]>();
    blocked.refresh.twitch.mockImplementation(() => pending.promise);
    for (const { engine } of [blocked, other]) {
      await engine.open();
      await engine.start();
    }
    await vi.waitFor(() => {
      expect(blocked.refresh.twitch).toHaveBeenCalledTimes(1);
      expect(other.refresh.twitch).toHaveBeenCalledTimes(1);
    });

    const stopping = blocked.engine.stop();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await stopping;
    expect(blocked.transport.dispose).toHaveBeenCalledTimes(1);
    expect(blocked.refresh.twitch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(other.refresh.twitch).toHaveBeenCalledTimes(2));
    expect(other.transport.dispose).not.toHaveBeenCalled();

    await expect(blocked.engine.stop()).resolves.toBeUndefined();
    expect(blocked.transport.dispose).toHaveBeenCalledTimes(1);
    pending.resolve([]);
    await other.engine.stop();
  });

  it("runs one teardown for two stops at once", async () => {
    const { engine, transport } = setup();
    await engine.open();
    await engine.start();
    await Promise.all([engine.stop(), engine.stop()]);
    expect(transport.dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["before open", "between open and start"])("stops %s, and never starts", async (when) => {
    const read = vi.fn(async () => undefined);
    const storage = testStorage({ diagnostics: { read, write: async () => {} } });
    const settings = settingsStore();
    const { engine, transport, refresh } = setup({ settings, storage });
    if (when !== "before open") await engine.open();
    await engine.stop();
    const reads = read.mock.calls.length;
    const load = vi.spyOn(settings, "load");
    await engine.open();
    await engine.start();
    await engine.runOnce();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(transport.dispose).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(load).not.toHaveBeenCalled();
    expect(refresh.twitch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for an open in progress and keeps what the teardown reports", async () => {
    const reading = deferred<undefined>();
    const write = vi.fn(async (_value: unknown) => {});
    const storage = testStorage({ diagnostics: { read: () => reading.promise, write } });
    const { engine, transport } = setup({ storage });
    vi.mocked(transport.dispose).mockImplementation(async () => {
      await engine.controller.reportEvents([
        { category: "diagnostic", level: "info", message: "Transport closed" },
      ]);
    });
    const opening = engine.open();
    const stopping = engine.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.dispose).not.toHaveBeenCalled();
    reading.resolve(undefined);
    await Promise.all([opening, stopping]);
    expect(engine.recentDiagnostics().map(({ message }) => message)).toContain("Transport closed");
    expect(JSON.stringify(write.mock.calls.at(-1))).toContain("Transport closed");
  });

  it("waits for startup reconciliation, then runs no first job", async () => {
    // Held before reconciliation has written anything, so only joining it, not
    // draining writes, can keep its save ahead of the teardown.
    const loading = deferred<void>();
    const settings = settingsStore();
    const state = memoryStateStore();
    const initial = structuredClone(await state.load());
    // A watch the previous process left running, which reconciliation pauses.
    initial.sessions.twitch = { ...initial.sessions.twitch, status: "watching" };
    await state.save(initial);
    const { engine, transport, refresh } = setup({ settings, storage: testStorage({ state }) });
    await engine.open();
    const load = vi.spyOn(settings, "load").mockImplementationOnce(async () => {
      await loading.promise;
      return settings.current;
    });
    const starting = engine.start();
    expect(load).toHaveBeenCalledTimes(1);
    const stopping = engine.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.dispose).not.toHaveBeenCalled();
    loading.resolve();
    await Promise.all([starting, stopping]);
    expect(transport.dispose).toHaveBeenCalledTimes(1);
    expect((await state.load()).sessions.twitch.status).not.toBe("watching");
    expect(refresh.twitch).not.toHaveBeenCalled();
    expect(refresh.kick).not.toHaveBeenCalled();
  });

  it("runs no job after stopJobs but still answers messages until it stops", async () => {
    const { engine, transport, refresh } = setup();
    await engine.open();
    await engine.start();
    await vi.waitFor(() => expect(refresh.twitch).toHaveBeenCalledTimes(1));
    engine.stopJobs();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(refresh.twitch).toHaveBeenCalledTimes(1);
    expect(transport.dispose).not.toHaveBeenCalled();
    await expect(engine.controller.handleMessage({ type: "getSnapshot" })).resolves.toHaveProperty(
      "state",
    );
    await engine.stop();
    expect(transport.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["start", "twitch", "kick"],
    ["runOnce", "kick", "twitch"],
  ] as const)("%s first ticks only its own platforms", async (entry, platform, other) => {
    const { engine, refresh } = setup({ platforms: [platform as Platform] });
    await engine.open();
    await engine[entry]();
    await vi.waitFor(() => expect(refresh[platform]).toHaveBeenCalledTimes(1));
    expect(refresh[other]).not.toHaveBeenCalled();
    await engine.stop();
  });

  // Its controller still ticks the other platform, switched off by the settings.
  it("reports nothing about a platform it does not farm", async () => {
    const append = vi.fn(async (_events: readonly EngineEvent[]) => undefined);
    const log = vi.fn();
    const activityHistory = { ...testStorage().activityHistory, append };
    const { engine } = setup({
      label: "kick",
      platforms: ["kick"],
      logger: { ...createLogger("error"), log },
      storage: testStorage({ activityHistory }),
    });
    await engine.open();
    const about = (platform?: Platform) =>
      ({ category: "diagnostic", level: "info", message: `about ${platform}`, platform }) as const;
    await engine.controller.reportEvents([about("twitch"), about("kick"), about()]);
    await engine.controller.reportEvents([about("twitch")]);
    const abouts = (messages: (string | undefined)[]) =>
      messages.filter((line) => line?.startsWith("about "));
    const expected = ["about kick", "about undefined"];
    const recent = engine.recentDiagnostics().map(({ message }) => message);
    expect(abouts(recent).sort()).toEqual(expected);
    expect(abouts(log.mock.calls.map(([, message]) => message))).toEqual(expected);
    const kept = append.mock.calls.flatMap(([events]) => events.map(({ message }) => message));
    expect(abouts(kept)).toEqual(expected);
    await engine.stop();
  });

  // It sees the other platform off too, so core takes all of farming to be off.
  it("says everywhere that its own platform was turned off, and says it once", async () => {
    const settings = settingsStore();
    settings.current.platform.twitch.enabled = false;
    settings.current.platform.kick.enabled = false;
    const state = memoryStateStore();
    const initial = structuredClone(await state.load());
    const reward = { id: "r", name: "Reward", requiredMinutes: 60, watchedMinutes: 1 };
    initial.campaigns.kick = [
      {
        id: "c",
        platform: "kick",
        name: "Campaign",
        status: "active",
        rewards: [{ ...reward, status: "in_progress" }],
      },
    ];
    initial.sessions.kick = {
      ...initial.sessions.kick,
      status: "watching",
      campaignId: "c",
      rewardId: "r",
      channel: { platform: "kick", username: "old", url: "https://kick.com/old" },
    };
    await state.save(initial);
    const events: EngineEvent[] = [];
    const log = vi.fn();
    const activityHistory = {
      ...testStorage().activityHistory,
      append: async (added: readonly EngineEvent[]) => void events.push(...added),
    };
    const { engine } = setup({
      label: "kick",
      platforms: ["kick"],
      settings,
      logger: { ...createLogger("error"), log },
      storage: testStorage({ state, activityHistory }),
    });
    await engine.open();
    await engine.controller.tick(["kick"], "alarm");
    await engine.controller.tick(["kick"], "alarm");

    expect((await state.load()).sessions.kick.reasonCode).toBe("platform_disabled");
    const snapshot = (await engine.controller.handleMessage({ type: "getSnapshot" })) as {
      state: SchedulerState;
    };
    expect(snapshot.state.sessions.kick.reasonCode).toBe("platform_disabled");
    expect(events.filter(({ category }) => category === "activity")).toEqual([
      expect.objectContaining({
        code: "farming_stopped",
        data: expect.objectContaining({ reason: "platform_disabled" }),
      }),
    ]);
    const lines = log.mock.calls.map(([, message]) => message as string);
    expect(lines).toContain("Stopped farming Reward from Campaign: platform disabled");
    expect(lines.filter((line) => line === "Platform disabled")).toHaveLength(1);
    const shown = JSON.stringify([events, lines, engine.recentDiagnostics(), snapshot]);
    expect(shown).toContain("reason=platform_disabled");
    expect(shown).not.toMatch(/reason=automation_disabled|"automation_disabled"/);
    expect(lines.join()).not.toMatch(/automation disabled/i);
    await engine.stop();
  });

  it("leaves shared storage and the process's signals alone", async () => {
    const close = vi.fn();
    const signals = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = signals();
    const { engine } = setup({ storage: Object.assign(testStorage(), { close }) });
    await engine.open();
    await engine.start();
    expect(signals()).toEqual(before);
    await engine.stop();
    expect(close).not.toHaveBeenCalled();
    const source = readFileSync(
      new URL("../src/runtime/accountEngine.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bprocess\.\w/);
    expect(source).not.toMatch(/from\s+["'][^"']*(controlPlane|settingsStore|node:http)["']/);
  });

  it.each([
    [undefined, "twitch"],
    ["twitch-2", "twitch-2"],
  ])(
    "with label %s, logs platform events under %s and keeps other scopes",
    async (label, scope) => {
      const { engine, logger } = setup(label ? { label } : {});
      const events: EngineEvent[] = [
        { category: "diagnostic", level: "info", platform: "twitch", message: "About Twitch" },
        { category: "diagnostic", level: "info", message: "About no platform" },
      ];
      await engine.open();
      await engine.controller.reportEvents(events);
      expect(logger.log).toHaveBeenCalledWith("info", "About Twitch", scope);
      expect(logger.log).toHaveBeenCalledWith("info", "About no platform", "diagnostic");
      await engine.stop();
    },
  );

  it.each([
    [undefined, ""],
    ["twitch-2", "twitch-2/"],
  ])('with label %s, starts its own log scopes with "%s"', async (label, prefix) => {
    const own = { platforms: ["twitch"] as const, ...(label ? { label } : {}) };
    const scopes = ({ logger }: ReturnType<typeof setup>, level: "info" | "warn" | "error") =>
      new Set(vi.mocked(logger[level]).mock.calls.map(([, scope]) => scope));

    const settings = settingsStore();
    const failing = setup({ ...own, settings });
    await failing.engine.open();
    vi.spyOn(settings, "load").mockRejectedValue(new Error("No settings"));
    await failing.engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scopes(failing, "error")).toEqual(
      new Set([`${prefix}run`, `${prefix}tick`, `${prefix}heartbeat`]),
    );
    await failing.engine.stop();

    const write = async () => {
      throw new Error("Read-only");
    };
    const storage = testStorage({ diagnostics: { read: async () => undefined, write } });
    const blocked = setup({ ...own, storage });
    blocked.refresh.twitch.mockImplementation(() => new Promise(() => undefined));
    await blocked.engine.open();
    await blocked.engine.start();
    await vi.waitFor(() => expect(blocked.refresh.twitch).toHaveBeenCalledTimes(1));
    const stopping = blocked.engine.stop();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await stopping;
    expect(scopes(blocked, "warn")).toEqual(new Set([`${prefix}run`, `${prefix}diagnostics`]));
  });

  it("starts once, however often it is asked", async () => {
    const { engine, refresh } = setup({ platforms: ["twitch"] });
    await engine.open();
    await Promise.all([engine.start(), engine.start()]);
    await engine.start();
    await vi.waitFor(() => expect(refresh.twitch).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh.twitch).toHaveBeenCalledTimes(1);
    await engine.stop();
  });

  it("saves a Twitch Extension switch through the injected function only", async () => {
    const settings = settingsStore();
    const saveExtensionSettings = vi.fn((send: () => Promise<void>) => send());
    const { engine } = setup({ settings, saveExtensionSettings });
    await engine.open();
    const toggle = {
      type: "setTwitchExtensionEnabled",
      provider: "nopixel",
      enabled: false,
    } as const;
    await expect(engine.controller.handleMessage(toggle)).resolves.toEqual({ enabled: false });
    expect(saveExtensionSettings).toHaveBeenCalledTimes(1);
    expect(settings.current.twitchExtensions.nopixel.enabled).toBe(false);
    await engine.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
    });
    expect(saveExtensionSettings).toHaveBeenCalledTimes(1);
    await engine.stop();
  });
});

describe("runLoop", () => {
  it("fires no job while the host is closing", async () => {
    const transport = idleTransport();
    const refresh = vi.spyOn(transport.adapters.twitch, "refreshCampaigns");
    const closing = deferred<void>();
    const close = vi.fn(() => closing.promise);
    const stop = new AbortController();
    const running = runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: "unused",
      settingsStore: memorySettings(settingsStore().current).store,
      storage: loopStorage(),
      ...accountsOn(transport),
      logger: quietLogger(),
      stopSignal: stop.signal,
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async () => ({ close }),
    });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    stop.abort();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(close).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport.dispose).not.toHaveBeenCalled();
    closing.resolve();
    await running;
    expect(transport.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["until they are done", 2_000, 2_000, 0],
    ["for five seconds at most", Infinity, 5_000, 1],
  ])("waits for the requests of a closed host %s", async (_, takes, waited, warnings) => {
    const transport = idleTransport();
    const logger = quietLogger();
    const warn = vi.spyOn(logger, "warn");
    const storage = loopStorage();
    const stop = new AbortController();
    let done = false;
    const running = runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: "unused",
      settingsStore: memorySettings(settingsStore().current).store,
      storage,
      ...accountsOn(transport),
      logger,
      stopSignal: stop.signal,
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async () => ({
        close: async () => {},
        settled: () =>
          new Promise((resolve) => {
            // The engines have stopped by now.
            expect(transport.dispose).toHaveBeenCalledTimes(1);
            if (Number.isFinite(takes)) setTimeout(resolve, takes);
          }),
      }),
    }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    stop.abort();
    await vi.advanceTimersByTimeAsync(waited - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(warn.mock.calls.filter(([message]) => /Timed out/.test(message))).toHaveLength(warnings);
  });
});
