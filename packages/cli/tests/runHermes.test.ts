import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLI_CAPABILITIES,
  createBackgroundController,
  TWITCH_CHANNEL_POINTS_ALARM_NAME,
} from "@lurkloot/core/controller";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { resolveCompatibility } from "@lurkloot/core";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import type { WebSocketLike } from "@lurkloot/core/webSocket";
import type { EngineEvent, EventEmitter } from "@lurkloot/shared/events";
import type {
  ChannelCandidate,
  ChannelCheck,
  DropCampaign,
  EngineSettings,
  Platform,
  PlatformAuthHealth,
} from "@lurkloot/shared/models";
import {
  loadAccountCredentials,
  refreshAccountCredentials,
  type PlatformCredentials,
} from "../src/accountRegistry";
import { signIn } from "./helpers/accounts";
import { accountsOn } from "./helpers/fakeFarming";
import { createLogger } from "../src/logger";
import { runLoop } from "../src/runtime/run";
import { DEFAULT_CLI_SETTINGS, toEngineSettings, type CliSettings } from "../src/settings";
import { createCredentialRefreshingTransport, type TransportHandle } from "../src/transport";
import { createCliAdapters } from "../src/transport/common";
import {
  createNodeTwitchHermesWebSocketFactory,
  type HermesSocketOptions,
} from "../src/transport/twitchHermes";
import {
  TWITCH_ANDROID_CLIENT_ID,
  TWITCH_SMARTBOX_CLIENT_ID,
  TWITCH_WEB_CLIENT_ID,
} from "../src/twitch";
import { settingsDocument } from "./helpers/settings";

const HEALTHY: PlatformAuthHealth = {
  status: "healthy",
  message: { key: "authHealthy" },
  accountId: "123",
};

class FakeHermesSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.readyState = 3;
    this.listeners.get("close")?.forEach((listener) => listener({}));
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const existing = this.listeners.get(type) ?? [];
    this.listeners.set(type, [...existing, listener]);
  }

  message(frame: Record<string, unknown>): void {
    this.listeners.get("message")?.forEach((listener) => listener({ data: JSON.stringify(frame) }));
  }

  authenticate(result = "ok"): void {
    this.readyState = 1;
    this.message({ type: "welcome" });
    this.message({
      type: "authenticateResponse",
      parentId: this.sent.at(-1)?.id,
      authenticateResponse: { result },
    });
  }

  requestedSubscription(topicPrefix: string): Record<string, unknown> | undefined {
    return this.sent.find((message) => {
      const subscription = message.subscribe as { pubsub?: { topic: string } } | undefined;
      return subscription?.pubsub?.topic.startsWith(topicPrefix);
    });
  }

  respondToSubscription(topicPrefix: string, result: "ok" | "denied" = "ok"): void {
    const frame = this.requestedSubscription(topicPrefix);
    expect(frame).toBeDefined();
    const subscription = frame!.subscribe as { id: string };
    this.message({
      type: "subscribeResponse",
      parentId: frame!.id,
      subscribeResponse:
        result === "ok" ? { result, subscription: { id: subscription.id } } : { result },
    });
  }

  payWatchStreak(channelId: string, userId: string): void {
    const frame = this.requestedSubscription(`community-points-user-v1.${userId}`)!;
    const subscription = frame.subscribe as { id: string };
    this.message({
      type: "notification",
      notification: {
        subscription: { id: subscription.id },
        type: "pubsub",
        pubsub: JSON.stringify({
          type: "points-earned",
          data: {
            point_gain: {
              user_id: userId,
              channel_id: channelId,
              reason_code: "WATCH_STREAK",
              total_points: 450,
            },
          },
        }),
      },
    });
  }
}

function fakeAdapter(platform: Platform): PlatformAdapter {
  return {
    platform,
    checkAuthHealth: async () => HEALTHY,
    refreshCampaigns: async () => [],
    listCandidateChannels: async () => [],
    checkChannel: async (candidate: ChannelCandidate): Promise<ChannelCheck> => ({
      live: false,
      categoryMatches: false,
      candidate,
    }),
    claimReward: async () => false,
  };
}

const WEB: PlatformCredentials = {
  twitch: { authToken: "web-token", clientId: TWITCH_WEB_CLIENT_ID, deviceId: "device" },
};
const ANDROID: PlatformCredentials = {
  twitch: { authToken: "android-token", clientId: TWITCH_ANDROID_CLIENT_ID },
};
const SMART_TV: PlatformCredentials = {
  twitch: { authToken: "tv-token", clientId: TWITCH_SMARTBOX_CLIENT_ID },
};

const CAMPAIGN: DropCampaign = {
  id: "campaign",
  platform: "twitch",
  name: "Test campaign",
  status: "active",
  rewards: [
    {
      id: "reward",
      name: "Test reward",
      requiredMinutes: 60,
      watchedMinutes: 0,
      status: "in_progress",
    },
  ],
};

// Discovery is offline, but the push factory and credential reload path are
// the same ones used in run and serve.
function hermesTransport(
  creds: PlatformCredentials = WEB,
  createSocket?: (url: string, options: HermesSocketOptions) => WebSocketLike,
  isLive = () => false,
  campaign?: DropCampaign,
) {
  const sockets: FakeHermesSocket[] = [];
  const pointClaims: unknown[] = [];
  const viewerId = () => (creds.twitch?.authToken === "new-web-token" ? "456" : "123");
  const cli = createCliAdapters(creds, {
    twitchFetcher: () => ({
      fetchJson: async <T>(_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        switch (body.operationName) {
          case "ChannelPointsContext":
            return {
              data: {
                community: {
                  channel: {
                    id: "22",
                    self: { communityPoints: { availableClaim: { id: "bonus" } } },
                  },
                },
              },
            } as T;
          case "ClaimCommunityPoints":
            pointClaims.push(body.variables.input);
            return { data: { claimCommunityPoints: { status: "CLAIMED" } } } as T;
          default:
            return { data: { currentUser: { id: viewerId(), login: "viewer" } } } as T;
        }
      },
    }),
    twitchHeartbeat: () => ({
      heartbeatFetchText: async () => "",
      heartbeatPost: async () => ({ status: 200 }),
      heartbeatExchange: async () => ({ status: 200, body: "" }),
    }),
    kickFetcher: () => ({ fetchJson: async <T>() => ({}) as T }),
    twitchHermesWebSocketFactory: () =>
      createNodeTwitchHermesWebSocketFactory(
        createSocket
          ?? ((url) => {
            const socket = new FakeHermesSocket(url);
            sockets.push(socket);
            return socket;
          }),
      ),
  });
  const twitch = fakeAdapter("twitch");
  const kick = fakeAdapter("kick");
  const build = (platform: Platform, emit: EventEmitter, settings: EngineSettings) => {
    const built = cli.createAdapter(platform, emit, settings).adapter;
    if (platform === "kick") return kick;
    return {
      ...twitch,
      ...(campaign
        ? {
            refreshCampaigns: async () => [campaign],
            listCandidateChannels: async (): Promise<ChannelCandidate[]> => [
              { platform: "twitch", username: "ordinary", url: "https://www.twitch.tv/ordinary" },
            ],
          }
        : {}),
      checkAuthHealth: async () => ({ ...HEALTHY, accountId: viewerId() }),
      createChannelPointsPushController: built.createChannelPointsPushController,
      channelPointsPushRevision: built.channelPointsPushRevision,
      claimChannelPoints: built.claimChannelPoints?.bind(built),
      checkChannel: async (candidate: ChannelCandidate) => ({
        live: isLive(),
        categoryMatches: true,
        candidate: { ...candidate, channelId: "22", broadcastId: "33" },
      }),
      supportsTabless: true,
      createTablessWatcher: built.createTablessWatcher?.bind(built),
    };
  };
  const compatibility = resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility, {
    host: "cli",
    twitchIdentity: "web",
  });
  const transport: TransportHandle = {
    adapters: { twitch, kick },
    createAdapter: (platform, emit, settings) => ({
      adapter: build(platform, emit, settings),
      ...compatibility,
    }),
    createAdapters: (emit, settings) => ({
      adapters: { twitch: build("twitch", emit, settings), kick: build("kick", emit, settings) },
      ...compatibility,
    }),
    dispose: async () => {},
  };
  return { transport, sockets, pointClaims };
}

function controllerFor(transport: TransportHandle, config = SETTINGS) {
  const settings = toEngineSettings(config);
  let state = structuredClone(DEFAULT_STATE);
  const events: EngineEvent[] = [];
  const controller = createBackgroundController({
    // A bare controller: it drives Hermes only, without the Twitch Extensions lane.
    capabilities: { ...CLI_CAPABILITIES, supplementalSources: false, notificationChannels: false },
    storage: {
      loadSettings: async () => settings,
      saveSettings: async () => {},
      loadState: async () => state,
      saveState: async (next) => {
        state = next;
      },
    },
    adapters: transport,
    events: {
      report: async (batch) => {
        events.push(...batch);
      },
      notify: async () => {},
    },
    jobs: { ensure: async () => {}, cancel: async () => false, get: async () => undefined },
    twitch: {},
  });
  return { controller, events, state: () => state };
}

// A kept watch streak wants the channel-points topic whatever the claim
// settings say, so the push starts once the tick commits healthy auth.
const SETTINGS: CliSettings = {
  ...DEFAULT_CLI_SETTINGS,
  platform: {
    twitch: {
      ...DEFAULT_CLI_SETTINGS.platform.twitch,
      enabled: true,
      watchlistChannels: ["ordinary", "streaker"],
      watchStreakChannels: ["streaker"],
    },
    kick: { ...DEFAULT_CLI_SETTINGS.platform.kick, enabled: false },
  },
};

const CLAIMING_DISABLED: CliSettings = {
  ...DEFAULT_CLI_SETTINGS,
  platform: {
    ...DEFAULT_CLI_SETTINGS.platform,
    twitch: { ...DEFAULT_CLI_SETTINGS.platform.twitch, autoClaimChannelPoints: false },
  },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-run-hermes-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe("runLoop and the Twitch Hermes socket", () => {
  it("closes the socket a one-shot run opened before it returns", async () => {
    const sockets: FakeHermesSocket[] = [];
    const { transport } = hermesTransport(WEB, (url) => {
      const socket = new FakeHermesSocket(url);
      const close = socket.close.bind(socket);
      socket.close = () => {
        socket.readyState = WebSocket.CLOSING;
        setTimeout(close, 10);
      };
      sockets.push(socket);
      return socket;
    });
    await runLoop({
      settings: settingsDocument(SETTINGS),
      statePath: join(dir, "state.json"),
      ...accountsOn(transport),
      logger: createLogger("error"),
      once: true,
      checkCredentialAvailability: async () => ({ status: "available" }),
    });

    expect(sockets.map((socket) => socket.url)).toEqual([
      `wss://hermes.twitch.tv/v1?clientId=${TWITCH_WEB_CLIENT_ID}`,
    ]);
    expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
  });

  it.each(["SIGTERM", "stdin EOF"])("waits for a real socket to close on %s", async (reason) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (peer) => peer.pause());
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    let socket: WebSocket | undefined;
    const { transport } = hermesTransport(WEB, (_url, options) => {
      socket = new WebSocket(`ws://127.0.0.1:${port}/v1`, options);
      return socket as unknown as WebSocketLike;
    });
    const stop = new AbortController();
    const running = runLoop({
      settings: settingsDocument(SETTINGS),
      statePath: join(dir, "state.json"),
      ...accountsOn(transport),
      logger: createLogger("error"),
      stopSignal: stop.signal,
      checkCredentialAvailability: async () => ({ status: "available" }),
    });
    try {
      await vi.waitFor(() => expect(socket?.readyState).toBe(WebSocket.OPEN));
      if (reason === "SIGTERM") process.emit("SIGTERM");
      else stop.abort("stdin EOF");
      await running;
      expect(socket?.readyState).toBe(WebSocket.CLOSED);
    } finally {
      stop.abort();
      await running;
      for (const peer of server.clients) {
        peer.terminate();
        peer.resume();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    {
      name: "web to new web account",
      initial: WEB,
      next: { twitch: { ...WEB.twitch, authToken: "new-web-token" } },
      userId: "456",
    },
    {
      name: "Android to web",
      initial: ANDROID,
      next: { twitch: { ...WEB.twitch, authToken: "new-web-token" } },
      userId: "456",
    },
    { name: "web to Android", initial: WEB, next: ANDROID, userId: "123" },
  ])("follows the new credentials on reload ($name)", async ({ initial, next, userId }) => {
    signIn(dir, initial);
    const creds = loadAccountCredentials(dir, "twitch", {});
    const { transport, sockets } = hermesTransport(creds);
    const { controller } = controllerFor(
      createCredentialRefreshingTransport(transport, () =>
        refreshAccountCredentials(creds, dir, "twitch", {}),
      ),
    );
    try {
      await controller.tick(["twitch"]);
      expect(sockets).toHaveLength(1);
      const original = sockets[0]!;
      original.authenticate();
      original.respondToSubscription("community-points-user-v1.");
      await controller.tick(["twitch"]);
      expect(sockets).toHaveLength(1);
      signIn(dir, next);
      await controller.tick(["twitch"]);
      expect(sockets).toHaveLength(2);
      expect(original.readyState).toBe(WebSocket.CLOSED);
      const current = sockets.at(-1)!;
      expect(new URL(current.url).searchParams.get("clientId")).toBe(next.twitch?.clientId);
      current.authenticate();
      expect(current.sent).toContainEqual(
        expect.objectContaining({
          type: "authenticate",
          authenticate: { token: next.twitch?.authToken },
        }),
      );
      expect(current.sent).toContainEqual(
        expect.objectContaining({
          type: "subscribe",
          subscribe: expect.objectContaining({
            pubsub: { topic: `community-points-user-v1.${userId}` },
          }),
        }),
      );
    } finally {
      await controller.shutdown();
    }
  });

  it.each(
    (["upgrade", "authenticate", "points subscription"] as const).flatMap((failure) =>
      [
        { name: "web", creds: WEB },
        { name: "Android", creds: ANDROID },
        { name: "Smart TV", creds: SMART_TV },
      ].flatMap((signIn) =>
        [
          { mode: "defaults", settings: DEFAULT_CLI_SETTINGS },
          { mode: "claiming disabled", settings: CLAIMING_DISABLED },
          { mode: "kept streaks", settings: SETTINGS },
        ].map((config) => ({ ...signIn, ...config, failure })),
      ),
    ),
  )(
    "handles hours of $failure refusals for $name with $mode",
    async ({ creds, failure, mode, settings }) => {
      vi.useFakeTimers();
      const keepsStreaks = mode === "kept streaks";
      let refused = true;
      let playbackConfirmations = 0;
      const sockets: FakeHermesSocket[] = [];
      const { transport, pointClaims } = hermesTransport(
        creds,
        (url) => {
          const socket = new FakeHermesSocket(url);
          sockets.push(socket);
          setTimeout(() => {
            if (socket.readyState === WebSocket.CLOSED) return;
            if (refused && failure === "upgrade") {
              socket.close();
              return;
            }
            socket.authenticate(refused && failure === "authenticate" ? "denied" : "ok");
            if (refused && failure === "points subscription") {
              // There is no playback topic until the ordinary Watchlist channel starts.
              if (socket.requestedSubscription("video-playback-by-id.")) {
                socket.respondToSubscription("video-playback-by-id.");
                playbackConfirmations += 1;
              }
              socket.respondToSubscription("community-points-user-v1.", "denied");
            }
          }, 0);
          return socket;
        },
        () => true,
        CAMPAIGN,
      );
      const { controller, events, state } = controllerFor(transport, settings);
      const streaks = () => state().watchStreaks?.twitch;
      try {
        await controller.reconcileStartup();
        await controller.tick(["twitch"]);
        for (let minute = 0; minute < 180; minute += 1) {
          await vi.advanceTimersByTimeAsync(60_000);
          await controller.tick(["twitch"]);
        }
        expect(sockets.length).toBeGreaterThanOrEqual(3);
        expect(sockets.length).toBeLessThanOrEqual(13);
        if (failure === "points subscription") expect(playbackConfirmations).toBeGreaterThan(0);
        expect(state().sessions.twitch.channel?.username).toBe("ordinary");
        expect(state().authHealth.twitch).toEqual(HEALTHY);
        const claimsBeforePoll = pointClaims.length;
        await controller.runJob(TWITCH_CHANNEL_POINTS_ALARM_NAME);
        expect(pointClaims.slice(claimsBeforePoll)).toEqual(
          settings.platform.twitch.autoClaimChannelPoints
            ? [{ claimID: "bonus", channelID: "22" }]
            : [],
        );
        const unavailable = events.filter(
          (event) =>
            event.category === "diagnostic"
            && event.message.includes("Twitch channel-points push is unavailable"),
        );
        expect(unavailable).toEqual([
          expect.objectContaining({
            level: "debug",
            message: expect.not.stringMatching(/streak/i),
          }),
        ]);
        if (!keepsStreaks) return;

        refused = false;
        const attemptsBeforeRecovery = sockets.length;
        for (
          let elapsed = 0;
          elapsed < 30 * 60_000 && sockets.length === attemptsBeforeRecovery;
          elapsed += 10_000
        ) {
          await vi.advanceTimersByTimeAsync(10_000);
        }
        expect(sockets).toHaveLength(attemptsBeforeRecovery + 1);
        const recovered = sockets.at(-1)!;
        recovered.respondToSubscription("video-playback-by-id.");
        recovered.respondToSubscription("community-points-user-v1.");
        await controller.tick(["twitch"]);
        // An attempt the streak lane has running.
        const at = new Date().toISOString();
        state().watchStreaks = {
          twitch: {
            attempts: [
              {
                accountId: "123",
                channelId: "22",
                broadcastId: "b1",
                username: "streaker",
                outcome: "pending",
                startCount: 3,
                sent: 4,
                lastSentAt: at,
                startedAt: at,
                updatedAt: at,
              },
            ],
          },
        };
        recovered.payWatchStreak("22", "123");
        await controller.settleBackgroundWork();
        expect(streaks()?.attempts).toEqual([
          expect.objectContaining({ username: "streaker", outcome: "credited" }),
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            category: "activity",
            code: "watch_streak_ended",
            data: { channel: "streaker", outcome: "credited" },
          }),
        );
      } finally {
        await controller.shutdown();
      }
    },
  );
});
