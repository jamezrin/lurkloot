import { readFileSync } from "node:fs";
import * as controllerModule from "@lurkloot/core/controller";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import type { EventEmitter } from "@lurkloot/shared/events";
import type { DropCampaign, ExtensionSettings, Platform } from "@lurkloot/shared/models";
import type { WebSocketLike, WebSocketMessageEventLike } from "@lurkloot/core/webSocket";
import { afterEach, describe, expect, it, vi } from "vitest";

const { createBackgroundController, tabsCreate, tabsQuery } = vi.hoisted(() => ({
  createBackgroundController: vi.fn(),
  tabsCreate: vi.fn(async () => ({ id: 9 })),
  tabsQuery: vi.fn(async () => []),
}));

vi.mock("@lurkloot/core/controller", async (importOriginal) => ({
  ...(await importOriginal()),
  createBackgroundController,
}));

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
    },
    i18n: { getMessage: vi.fn() },
    cookies: { get: vi.fn(async () => ({ value: "token" })) },
    runtime: {
      getURL: (path: string) => `moz-extension://test-extension${path}`,
      onConnect: { addListener: vi.fn() },
    },
    permissions: { contains: vi.fn(async () => true) },
    webRequest: { onBeforeSendHeaders: { addListener: vi.fn() } },
    tabs: { query: tabsQuery, create: tabsCreate },
  },
}));

class FakeSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  private readonly listeners: Record<string, Array<(event: WebSocketMessageEventLike) => void>> =
    {};

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: WebSocketMessageEventLike) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }

  open(): void {
    this.readyState = 1;
    for (const listener of this.listeners.open ?? []) listener({});
  }

  message(value: unknown): void {
    for (const listener of this.listeners.message ?? []) {
      listener({ data: typeof value === "string" ? value : JSON.stringify(value) });
    }
  }
}

interface BackgroundAdapterDependencies {
  adapters?: {
    createAdapter?: (
      platform: Platform,
      emit: EventEmitter,
      settings: ExtensionSettings,
    ) => { adapter: PlatformAdapter };
  };
}

afterEach(() => {
  createBackgroundController.mockReset();
  tabsCreate.mockClear();
  tabsQuery.mockClear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("background Twitch Extensions wiring", () => {
  it("uses the web Client-ID with the logged-in browser transport", async () => {
    let deps: controllerModule.BackgroundHostPorts<ExtensionSettings> | undefined;
    createBackgroundController.mockImplementation((nextDeps) => {
      deps = nextDeps;
      return { onCommit: vi.fn() };
    });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ data: { game: { streams: { edges: [] } } } }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("defineBackground", vi.fn());

    await import("../entrypoints/background");

    const state = structuredClone(DEFAULT_STATE);
    state.authHealth.twitch = { status: "healthy" };
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.platform.twitch.enabled = true;
    settings.twitchExtensions.nopixel.enabled = true;
    await deps!.twitch.supplementalSources!.select(state, settings, undefined, "nopixel");

    expect(fetch).toHaveBeenCalledOnce();
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe("https://gql.twitch.tv/gql");
    expect(JSON.parse(String(request.body)).operationName).toBe("ExtensionDirectory");
    const headers = new Headers(request.headers);
    expect(headers.get("Client-ID")).toBe("kimne78kx3ncx6brgo4mv6wki5h1ko");
    expect(headers.get("Authorization")).toBe("OAuth token");
  });
});

describe("background Kick channel points wiring (#1455)", () => {
  async function kickAdapter(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
    let deps: BackgroundAdapterDependencies | undefined;
    createBackgroundController.mockImplementation((nextDeps) => {
      deps = nextDeps;
      return { onCommit: vi.fn() };
    });
    vi.stubGlobal("fetch", vi.fn(fetch));
    vi.stubGlobal("defineBackground", vi.fn());
    await import("../entrypoints/background");
    return deps!.adapters!.createAdapter!("kick", () => undefined, DEFAULT_SETTINGS).adapter;
  }

  it("reads a balance from the worker with the session's own sign-in", async () => {
    const requests: Array<[string, string | null]> = [];
    const adapter = await kickAdapter(async (url, init) => {
      requests.push([url, new Headers(init?.headers).get("authorization")]);
      return Response.json({ data: { points: 5 } });
    });

    await expect(adapter.fetchChannelPointsBalance?.("someone")).resolves.toEqual({
      outcome: "balance",
      points: 5,
    });

    expect(requests).toEqual([["https://kick.com/api/v2/channels/someone/points", "Bearer token"]]);
    expect(tabsQuery).not.toHaveBeenCalled();
  });

  it("looks for an open Kick page when blocked, and opens none", async () => {
    const adapter = await kickAdapter(
      async () => new Response("<html>Just a moment...</html>", { status: 403 }),
    );

    await expect(adapter.fetchChannelPointsBalance?.("someone")).resolves.toMatchObject({
      outcome: "refused",
    });

    expect(tabsQuery).toHaveBeenCalledWith({ url: "https://kick.com/*" });
    expect(tabsCreate).not.toHaveBeenCalled();
  });
});

describe("background integrity alarm wiring", () => {
  const source = readFileSync(new URL("../entrypoints/background.ts", import.meta.url), "utf8");
  const alarmListener = source.slice(
    source.indexOf("browser.alarms.onAlarm.addListener"),
    source.indexOf("browser.tabs.onRemoved.addListener"),
  );

  it("injects the job scheduler, capabilities and integrity lifecycle ports", () => {
    expect(source).toContain("capabilities: EXTENSION_CAPABILITIES,");
    expect(source).toContain("jobs: createAlarmJobScheduler(browser.alarms),");
    expect(source).toContain("ensure: (emit, request) => ensureTwitchIntegrity(emit, request),");
    expect(source).toContain("cancelAcquisition: cancelTwitchIntegrityAcquisition,");
  });

  it("registers the behavioral named-alarm dispatcher", () => {
    expect(alarmListener).toContain(
      "browser.alarms.onAlarm.addListener(createBackgroundAlarmListener(controller));",
    );
  });

  it("behaviorally dispatches named alarms and ignores unrelated alarms", () => {
    const runner = {
      tickAndHandOff: vi.fn(async () => undefined),
      runTwitchChannelPointsClaim: vi.fn(async () => undefined),
      runWatchHeartbeat: vi.fn(async () => undefined),
      runTwitchIntegrityRefresh: vi.fn(async () => undefined),
      runDropClaims: vi.fn(async () => undefined),
      runRewardDue: vi.fn(async () => undefined),
      runKickChallengeClaims: vi.fn(async () => undefined),
      runAccountProgressPolls: vi.fn(async () => undefined),
      runWatchPauseBoundary: vi.fn(async () => undefined),
      runWatchlistStatusPolls: vi.fn(async () => undefined),
      runChannelPointsBalanceReads: vi.fn(async () => undefined),
      runWatchStreaks: vi.fn(async () => undefined),
      runRewardCodes: vi.fn(async () => undefined),
    };
    const listener = controllerModule.createBackgroundAlarmListener({
      runJob: async (name) => {
        await controllerModule.runBackgroundJob(
          name,
          runner,
          controllerModule.EXTENSION_CAPABILITIES,
        );
      },
    });

    listener({ name: "lurkloot.tick.twitch" });
    listener({ name: "lurkloot.tick.kick" });
    listener({ name: "lurkloot.tick" });
    listener({ name: "lurkloot.twitch-integrity" });
    listener({ name: "lurkloot.twitch-channel-points" });
    listener({ name: "lurkloot.account-progress" });
    listener({ name: "lurkloot.watchlist-status" });
    listener({ name: "lurkloot.channel-points-balances" });
    listener({ name: "lurkloot.watch-streaks" });
    listener({ name: "lurkloot.reward-codes" });
    listener({ name: "unrelated.alarm" });

    expect(runner.runTwitchIntegrityRefresh).toHaveBeenCalledOnce();
    expect(runner.runTwitchChannelPointsClaim).toHaveBeenCalledOnce();
    expect(runner.runAccountProgressPolls).toHaveBeenCalledOnce();
    expect(runner.runWatchlistStatusPolls).toHaveBeenCalledOnce();
    expect(runner.runChannelPointsBalanceReads).toHaveBeenCalledOnce();
    expect(runner.runWatchStreaks).toHaveBeenCalledOnce();
    expect(runner.runRewardCodes).toHaveBeenCalledOnce();
    expect(runner.tickAndHandOff).toHaveBeenNthCalledWith(1, ["twitch"], "alarm");
    expect(runner.tickAndHandOff).toHaveBeenNthCalledWith(2, ["kick"], "alarm");
    expect(runner.tickAndHandOff).toHaveBeenCalledTimes(2);
    expect(runner.runWatchHeartbeat).not.toHaveBeenCalled();
  });

  // The Twitch adapter reads strict campaign availability from settings, so a
  // construction site that stops forwarding it silently reverts every install
  // to rejecting candidates on AvailableDrops (#400). Asserted through
  // behaviour rather than the private option: what matters is whether the
  // request goes out.
  it.each([
    { strictCampaignAvailability: false, expected: [] as string[] },
    { strictCampaignAvailability: true, expected: ["DropsHighlightService_AvailableDrops"] },
  ])(
    "forwards strictCampaignAvailability=$strictCampaignAvailability to the Twitch adapter",
    async ({ strictCampaignAvailability, expected }) => {
      let deps: BackgroundAdapterDependencies | undefined;
      createBackgroundController.mockImplementation((nextDeps) => {
        deps = nextDeps;
        // background.ts registers the Twitch Extensions commit hook (#594).
        return { onCommit: vi.fn() };
      });
      const operations: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const operation = JSON.parse(String(init?.body)).operationName as string;
          operations.push(operation);
          return new Response(
            JSON.stringify({
              data: { channel: { id: "channel-id", viewerDropCampaigns: [{ id: "campaign" }] } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }),
      );
      vi.stubGlobal("defineBackground", vi.fn());

      await import("../entrypoints/background");

      const settings: ExtensionSettings = {
        ...DEFAULT_SETTINGS,
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, strictCampaignAvailability },
        },
      };
      const adapter = deps?.adapters?.createAdapter?.("twitch", () => undefined, settings).adapter;
      const selection = await adapter?.selectCandidateChannel?.(
        [
          {
            platform: "twitch",
            username: "directory-one",
            url: "https://www.twitch.tv/directory-one",
            channelId: "channel-id",
            broadcastId: "broadcast-id",
            categoryId: "game",
            live: true,
            isAclMatch: false,
          },
        ],
        { id: "campaign", name: "Campaign", categoryId: "game" } as DropCampaign,
      );

      expect(selection?.channel?.username).toBe("directory-one");
      expect(operations).toEqual(expected);
    },
  );

  // These take Firefox's path: plain sockets whose Origin the webRequest
  // listener sets (#792). Chrome's socket host has its own tests.
  it("injects the extension WebSocket into the Kick discovery observer", async () => {
    vi.stubEnv("FIREFOX", "true");
    let deps: BackgroundAdapterDependencies | undefined;
    createBackgroundController.mockImplementation((nextDeps) => {
      deps = nextDeps;
      // background.ts registers the Twitch Extensions commit hook (#594).
      return { onCommit: vi.fn() };
    });
    const sockets: FakeSocket[] = [];
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(url: string) {
          // The app the negotiation names, not a hard-coded one (#755).
          expect(url).toBe(
            "wss://ws-us2.pusher.com/app/negotiatedkey?protocol=7&client=js&version=8.4.0&flash=false",
          );
          const socket = new FakeSocket();
          sockets.push(socket);
          return socket;
        }
      },
    );
    // The worker negotiates by itself; a WAF block would retry, never open a tab.
    const negotiations: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        negotiations.push(url);
        return new Response(
          JSON.stringify({
            data: {
              connections: [
                { provider: "pusher", credentials: { app_key: "negotiatedkey", cluster: "us2" } },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    vi.stubGlobal("defineBackground", vi.fn());

    await import("../entrypoints/background");

    const observer = deps?.adapters
      ?.createAdapter?.("kick", () => undefined, DEFAULT_SETTINGS)
      .adapter.createDiscoverySignalController?.();
    await observer?.start(
      {
        platform: "kick",
        channel: {
          platform: "kick",
          username: "creator",
          url: "https://kick.com/creator",
          categoryId: "42",
        },
      },
      () => undefined,
    );
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(negotiations).toEqual(["https://web.kick.com/api/v1/realtime/connection"]);
    sockets[0]!.open();
    sockets[0]?.message({ event: "pusher:connection_established", data: {} });

    expect(observer).toBeDefined();
    expect(sockets[0]?.sent).toEqual([
      JSON.stringify({
        event: "pusher:subscribe",
        data: { auth: "", channel: "drops_category_42" },
      }),
    ]);
  });

  it("injects the extension WebSocket into the Twitch channel-points observer", async () => {
    vi.stubEnv("FIREFOX", "true");
    let deps: BackgroundAdapterDependencies | undefined;
    createBackgroundController.mockImplementation((nextDeps) => {
      deps = nextDeps;
      // background.ts registers the Twitch Extensions commit hook (#594).
      return { onCommit: vi.fn() };
    });
    const sockets: FakeSocket[] = [];
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(url: string) {
          expect(url).toBe("wss://hermes.twitch.tv/v1?clientId=kimne78kx3ncx6brgo4mv6wki5h1ko");
          const socket = new FakeSocket();
          sockets.push(socket);
          return socket;
        }
      },
    );
    vi.stubGlobal("defineBackground", vi.fn());
    const { browser } = await import("wxt/browser");

    await import("../entrypoints/background");

    const observer = deps?.adapters
      ?.createAdapter?.("twitch", () => undefined, DEFAULT_SETTINGS)
      .adapter.createChannelPointsPushController?.();
    await observer?.start({ onClaimAvailable: () => undefined });

    expect(observer).toBeDefined();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(browser.permissions.contains).toHaveBeenCalledWith({ origins: ["wss://*.twitch.tv/*"] });
    // The socket opened only after the Origin listener was in place.
    expect(browser.webRequest.onBeforeSendHeaders.addListener).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ types: ["websocket"] }),
      ["blocking", "requestHeaders"],
    );
    expect(browser.cookies.get).toHaveBeenCalledWith({
      url: "https://www.twitch.tv",
      name: "auth-token",
    });
  });

  it("registers the Chrome socket host when the background starts, not when the module is imported", async () => {
    createBackgroundController.mockImplementation(() => ({ onCommit: vi.fn() }));
    const { browser } = await import("wxt/browser");
    const addListener = browser.runtime.onConnect.addListener as ReturnType<typeof vi.fn>;
    addListener.mockClear();
    vi.stubGlobal("chrome", { offscreen: {}, runtime: {} });
    let startBackground: (() => void) | undefined;
    vi.stubGlobal("defineBackground", (main: () => void) => {
      startBackground = main;
      return { main };
    });

    await import("../entrypoints/background");

    expect(addListener).not.toHaveBeenCalled();
    // The socket host is installed first. Later listeners touch browser APIs
    // this mock does not implement, which is the prepare-time failure mode.
    try {
      startBackground?.();
    } catch {
      // Startup past the host registration is outside this test.
    }
    expect(addListener).toHaveBeenCalledOnce();
  });
});
