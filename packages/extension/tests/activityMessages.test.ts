import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import { describe, expect, it, vi } from "vitest";
import type { ActivityHistoryRecord, EngineEvent } from "@lurkloot/shared/events";
import {
  createActivityEventReporter,
  createActivityMessageHandler as createHistoryMessageHandler,
} from "@lurkloot/shared/activityHistory";
import {
  createActivityMessageHandler,
  createRuntimeMessageDispatcher,
} from "../src/core/activityMessages";

describe("activity message routing", () => {
  it("handles history messages through the extension repository", async () => {
    const page = { events: [], nextCursor: undefined };
    const load = vi.fn(async () => page);
    const exportDiagnostics = vi.fn();
    const clear = vi.fn(async () => undefined);
    const handler = createActivityMessageHandler({
      load,
      loadSessions: vi.fn(),
      exportDiagnostics,
      clear,
    });

    await expect(
      handler({ type: "getActivity", category: "activity", platform: "twitch", limit: 80 }),
    ).resolves.toBe(page);
    await expect(handler({ type: "clearActivity" })).resolves.toBeUndefined();

    expect(load).toHaveBeenCalledWith({ category: "activity", platform: "twitch", limit: 80 });
    expect(clear).toHaveBeenCalledOnce();
  });

  it("never empties both platforms' history for a message that names one", async () => {
    const clear = vi.fn(async () => undefined);
    const repository = { load: vi.fn(), loadSessions: vi.fn(), exportDiagnostics: vi.fn(), clear };
    const message = { type: "clearActivity", platform: "kick" } as const;
    await expect(createActivityMessageHandler(repository)(message)).rejects.toThrow();
    expect(clear).not.toHaveBeenCalled();
    // The shared handler leaves it to the repository, which is told.
    await createHistoryMessageHandler(repository)(message);
    expect(clear).toHaveBeenCalledWith("kick");
  });

  it("answers the farming sessions of one platform", async () => {
    const sessions: FarmingSessionSummary[] = [
      { id: "s1", platform: "twitch", startedAt: "x", tallies: {}, rewardCounts: {} },
    ];
    const loadSessions = vi.fn(async () => sessions);
    const handler = createActivityMessageHandler({
      load: vi.fn(),
      loadSessions,
      exportDiagnostics: vi.fn(),
      clear: vi.fn(),
    });

    await expect(handler({ type: "getActivitySessions", platform: "twitch" })).resolves.toEqual({
      sessions,
    });
    expect(loadSessions).toHaveBeenCalledWith("twitch");
  });

  it("returns undefined without using the repository for non-activity messages", async () => {
    const load = vi.fn();
    const exportDiagnostics = vi.fn();
    const clear = vi.fn();
    const handler = createActivityMessageHandler({
      load,
      loadSessions: vi.fn(),
      exportDiagnostics,
      clear,
    });

    await expect(handler({ type: "getSnapshot" })).resolves.toBeUndefined();

    expect(load).not.toHaveBeenCalled();
    expect(exportDiagnostics).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it("exports diagnostics through the extension repository", async () => {
    const events: ActivityHistoryRecord[] = [
      {
        id: "d1",
        at: "2026-08-16T00:00:00.000Z",
        category: "diagnostic",
        level: "info",
        message: "hello",
        data: { cookie: "private-cookie-value" },
      },
      {
        id: "d2",
        at: "2026-08-16T00:00:01.000Z",
        category: "diagnostic",
        level: "debug",
        message: 'Received {"Authorization": "Bearer private-header-value"}',
      },
    ];
    const exportDiagnostics = vi.fn(async () => events);
    const handler = createActivityMessageHandler({
      load: vi.fn(),
      loadSessions: vi.fn(),
      clear: vi.fn(),
      exportDiagnostics,
    });

    await expect(handler({ type: "exportDiagnostics", platform: "kick" })).resolves.toEqual({
      events: [
        { ...events[0], data: undefined },
        { ...events[1], message: "[redacted]" },
      ],
    });
    expect(exportDiagnostics).toHaveBeenCalledWith("kick");
  });
});

describe("activity event reporting", () => {
  const activity: EngineEvent = {
    category: "activity",
    code: "interruption",
    level: "warn",
    data: { reason: "runtime_restart" },
  };
  const diagnostic: EngineEvent = {
    category: "diagnostic",
    level: "debug",
    message: "detail",
  };

  it("stores tab open and close only as their diagnostic mirror", async () => {
    const opened = {
      category: "activity",
      code: "page_context_opened",
      level: "info",
      platform: "kick",
      data: { host: "kick.com", reason: "background_rejected" },
    } satisfies EngineEvent;
    const mirror: EngineEvent = {
      category: "diagnostic",
      level: "info",
      platform: "kick",
      message: "Opened managed page context on kick.com: reason=background_rejected",
      mirroredActivity: true,
    };
    const appendWith = vi.fn(async () => undefined);
    await createActivityEventReporter({
      loadDiagnosticLogging: async () => true,
      append: appendWith,
    })([opened, mirror, activity]);
    expect(appendWith).toHaveBeenCalledWith([mirror, activity]);

    const appendWithout = vi.fn(async () => undefined);
    await createActivityEventReporter({
      loadDiagnosticLogging: async () => false,
      append: appendWithout,
    })([opened, mirror, activity]);
    expect(appendWithout).toHaveBeenCalledWith([activity]);
  });

  it("always persists activity and omits diagnostics when logging is disabled", async () => {
    const append = vi.fn(async () => undefined);
    const report = createActivityEventReporter({
      loadDiagnosticLogging: async () => false,
      append,
    });

    await report([diagnostic, activity]);

    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith([activity]);
  });

  it("persists one ordered batch when diagnostic logging is enabled", async () => {
    const append = vi.fn(async () => undefined);
    const report = createActivityEventReporter({
      loadDiagnosticLogging: async () => true,
      append,
    });

    await report([diagnostic, activity]);

    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith([diagnostic, activity]);
  });

  it("retains ordered activity when loading diagnostic logging fails", async () => {
    const laterActivity: EngineEvent = {
      category: "activity",
      code: "interruption",
      level: "error",
      data: { reason: "platform_error" },
    };
    const append = vi.fn(async () => undefined);
    const report = createActivityEventReporter({
      loadDiagnosticLogging: async () => {
        throw new Error("settings unavailable");
      },
      append,
    });

    await expect(
      report([diagnostic, activity, diagnostic, laterActivity]),
    ).resolves.toBeUndefined();

    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith([activity, laterActivity]);
  });

  it("does not append a diagnostic-only batch when loading diagnostic logging fails", async () => {
    const append = vi.fn(async () => undefined);
    const report = createActivityEventReporter({
      loadDiagnosticLogging: async () => {
        throw new Error("settings unavailable");
      },
      append,
    });

    await expect(report([diagnostic])).resolves.toBeUndefined();

    expect(append).not.toHaveBeenCalled();
  });
});

describe("runtime message dispatch", () => {
  const extensionOrigin = "chrome-extension://lurkloot";
  const popup = { url: `${extensionOrigin}/popup.html` };

  function setup() {
    const exportCliCredentials = vi.fn(async () => "credentials");
    const resetExtension = vi.fn(async () => "reset");
    const handleActivityMessage = vi.fn(async () => "activity");
    const handleCoreMessage = vi.fn(async () => "core");
    return {
      exportCliCredentials,
      resetExtension,
      handleActivityMessage,
      handleCoreMessage,
      dispatch: createRuntimeMessageDispatcher({
        extensionOrigin,
        exportCliCredentials,
        resetExtension,
        handleActivityMessage,
        handleCoreMessage,
      }),
    };
  }

  it("routes credential export before every other handler", async () => {
    const env = setup();

    await expect(env.dispatch({ type: "exportCliCredentials" }, popup)).resolves.toBe(
      "credentials",
    );

    expect(env.exportCliCredentials).toHaveBeenCalledOnce();
    expect(env.handleActivityMessage).not.toHaveBeenCalled();
    expect(env.handleCoreMessage).not.toHaveBeenCalled();
  });

  it("routes factory reset to the extension coordinator", async () => {
    const env = setup();

    await expect(env.dispatch({ type: "resetExtension" }, popup)).resolves.toBe("reset");

    expect(env.resetExtension).toHaveBeenCalledOnce();
    expect(env.handleActivityMessage).not.toHaveBeenCalled();
    expect(env.handleCoreMessage).not.toHaveBeenCalled();
  });

  it.each([
    { type: "getActivity", category: "activity" } as const,
    { type: "exportDiagnostics", platform: "twitch" } as const,
    { type: "clearActivity" } as const,
  ])("routes $type without calling core", async (message) => {
    const env = setup();

    await expect(env.dispatch(message, popup)).resolves.toBe("activity");

    expect(env.handleActivityMessage).toHaveBeenCalledOnce();
    expect(env.handleActivityMessage).toHaveBeenCalledWith(message);
    expect(env.handleCoreMessage).not.toHaveBeenCalled();
  });

  it("delegates a normal message to core exactly once", async () => {
    const env = setup();
    const message = { type: "getSnapshot" } as const;
    const sender = { ...popup, tab: { id: 42, url: popup.url } };

    await expect(env.dispatch(message, sender)).resolves.toBe("core");

    expect(env.exportCliCredentials).not.toHaveBeenCalled();
    expect(env.handleActivityMessage).not.toHaveBeenCalled();
    expect(env.handleCoreMessage).toHaveBeenCalledOnce();
    expect(env.handleCoreMessage).toHaveBeenCalledWith(message, sender);
  });

  const tab = { id: 7, url: "https://www.twitch.tv/creator" };
  const content = { url: tab.url, tab };
  const panel = { url: `${extensionOrigin}/inpagePanel.html`, tab };
  const appTab = { url: `${extensionOrigin}/app.html?from=popup#drops`, tab: { id: 8 } };
  const telemetry = {
    type: "playbackTelemetry",
    platform: "twitch",
    telemetry: {},
  } as unknown as RuntimeMessage;

  it.each([
    ["a content script", content],
    ["the in-page panel", panel],
    ["a sender with no address", { tab }],
    ["no sender", undefined],
    ["a site whose address starts like the extension's", { url: `${extensionOrigin}x/popup.html` }],
    ["another extension page", { url: `${extensionOrigin}/socketHost.html` }],
  ])("refuses credential export and reset from %s", async (_name, sender) => {
    const env = setup();

    await expect(env.dispatch({ type: "exportCliCredentials" }, sender)).rejects.toThrow();
    await expect(env.dispatch({ type: "resetExtension" }, sender)).rejects.toThrow();

    expect(env.exportCliCredentials).not.toHaveBeenCalled();
    expect(env.resetExtension).not.toHaveBeenCalled();
  });

  it("gives the app tab every action the popup has", async () => {
    const env = setup();

    await expect(env.dispatch({ type: "exportCliCredentials" }, appTab)).resolves.toBe(
      "credentials",
    );
    await expect(env.dispatch({ type: "resetExtension" }, appTab)).resolves.toBe("reset");
    await expect(env.dispatch({ type: "getSnapshot" }, appTab)).resolves.toBe("core");
  });

  it("keeps the panel's own actions working", async () => {
    const env = setup();

    await expect(env.dispatch({ type: "getSnapshot" }, panel)).resolves.toBe("core");
    await expect(env.dispatch({ type: "getActivity", category: "activity" }, panel)).resolves.toBe(
      "activity",
    );
  });

  it("answers the panel's Watchlist change in full, and refuses it a diagnostics export", async () => {
    const env = setup();

    await expect(
      env.dispatch(
        { type: "updateIdleWatchlist", platform: "twitch", channel: "creator", action: "add" },
        panel,
      ),
    ).resolves.toBe("core");
    await expect(
      env.dispatch({ type: "exportDiagnostics", platform: "twitch" }, panel),
    ).rejects.toThrow();
  });

  it("refuses a type that only reads as an allowed one", async () => {
    const env = setup();
    const message = {
      type: ["updateIdleWatchlist"],
      platform: "twitch",
      channel: "",
      action: "add",
    } as unknown as Parameters<typeof env.dispatch>[0];

    await expect(env.dispatch(message, content)).rejects.toThrow("may not send");
  });

  it("lets a content script send only what the content scripts send", async () => {
    const env = setup();

    await expect(env.dispatch({ type: "getTabId" }, content)).resolves.toBe(7);
    await expect(env.dispatch(telemetry, content)).resolves.toBe("core");
    await expect(
      env.dispatch({ type: "getPlaybackControl", platform: "twitch" }, content),
    ).resolves.toBe("core");
    await expect(
      env.dispatch(
        { type: "updateIdleWatchlist", platform: "twitch", channel: "creator", action: "add" },
        content,
      ),
    ).resolves.toBeUndefined();
    expect(env.handleCoreMessage).toHaveBeenCalledTimes(3);

    env.handleCoreMessage.mockClear();
    await expect(env.dispatch({ type: "getSnapshot" }, content)).rejects.toThrow();
    await expect(
      env.dispatch({ type: "saveSettings", settingsPatch: {} }, content),
    ).rejects.toThrow();
    await expect(env.dispatch({ type: "clearActivity" }, content)).rejects.toThrow();
    expect(env.handleCoreMessage).not.toHaveBeenCalled();
    expect(env.handleActivityMessage).not.toHaveBeenCalled();
  });

  it("refuses a message type it does not know", async () => {
    const env = setup();

    await expect(
      env.dispatch({ type: "toString" } as unknown as RuntimeMessage, popup),
    ).rejects.toThrow();
  });
});
