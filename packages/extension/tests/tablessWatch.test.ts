import { describe, expect, it, vi } from "vitest";
import type { DiagnosticEvent } from "@lurkloot/shared/events";
import type { ChannelCandidate } from "@lurkloot/shared/models";
import { PendingDiscoverySignalDiagnostics } from "@lurkloot/core/discoverySignals";
import type {
  DiscoverySignalController,
  DiscoverySignalTarget,
} from "@lurkloot/core/discoverySignals";
import type { WebSocketLike, WebSocketMessageEventLike } from "@lurkloot/core/webSocket";
import { buildMinuteWatchedEvent, buildSpadeInput, gzipBase64 } from "@lurkloot/core/twitch/watch";
import { createTwitchGqlTransport } from "@lurkloot/core/twitch";
import { createKickFetcher } from "@lurkloot/core/kick";
import { KICK_GLOBAL_SETTINGS_URL, KickWatcher } from "@lurkloot/core/kick/watch";
import { PendingWatcherDiagnostics } from "@lurkloot/core/tablessWatch";
import { kickAdapter, twitchAdapter } from "./helpers/adapters";
import { testCompatibility } from "./helpers/compatibility";

const TWITCH_COMPAT = testCompatibility().twitch;

const discoveryContractFixture = (
  controller: DiscoverySignalController,
  target: DiscoverySignalTarget,
): Promise<void> => controller.start(target, () => undefined);

void discoveryContractFixture;

describe("discovery signal diagnostics", () => {
  it("retains the newest 250 pending diagnostics", () => {
    const diagnostics = new PendingDiscoverySignalDiagnostics();
    for (let index = 0; index < 260; index += 1) {
      diagnostics.push({
        category: "diagnostic",
        platform: "kick",
        level: "debug",
        message: `signal-${index}`,
      });
    }

    const drained = diagnostics.drain();

    expect(drained).toHaveLength(250);
    expect(drained[0]?.message).toBe("signal-10");
    expect(drained.at(-1)?.message).toBe("signal-259");
  });

  it("empties pending diagnostics when drained", () => {
    const diagnostics = new PendingDiscoverySignalDiagnostics();
    diagnostics.push({
      category: "diagnostic",
      platform: "kick",
      level: "debug",
      message: "signal",
    });

    expect(diagnostics.drain()).toEqual([
      { category: "diagnostic", platform: "kick", level: "debug", message: "signal" },
    ]);
    expect(diagnostics.drain()).toEqual([]);
  });
});

async function gunzipBase64(b64: string): Promise<string> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

describe("twitch minute-watched payload", () => {
  it("builds a single minute-watched event with the expected properties", () => {
    const [event] = buildMinuteWatchedEvent({
      broadcastId: "111",
      channelId: "222",
      channelLogin: "creator",
      userId: "333",
      gameId: "444",
      gameName: "Some Game",
      clientTime: "2026-06-02T00:00:00.000Z",
    });

    expect(event.event).toBe("minute-watched");
    expect(event.properties).toMatchObject({
      broadcast_id: "111",
      channel_id: "222",
      channel: "creator",
      user_id: "333",
      game: "Some Game",
      game_id: "444",
      live: true,
      logged_in: true,
      muted: false,
      hidden: false,
      minutes_logged: 1,
      client_time: "2026-06-02T00:00:00.000Z",
    });
  });

  it("gzip+base64 round-trips through the spade input encoding", async () => {
    const input = await buildSpadeInput({
      broadcastId: "111",
      channelId: "222",
      channelLogin: "creator",
      userId: "333",
    });

    expect(input.repository).toBe("twilight");
    expect(input.encoding).toBe("GZIP_B64");

    const decoded = JSON.parse(await gunzipBase64(input.data));
    expect(decoded[0].event).toBe("minute-watched");
    expect(decoded[0].properties.channel).toBe("creator");
  });

  it("gzipBase64 decompresses back to the original string", async () => {
    const original = JSON.stringify({ hello: "world", n: 42 });
    expect(await gunzipBase64(await gzipBase64(original))).toBe(original);
  });
});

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

  emit(type: "open" | "message" | "close" | "error"): void {
    (this.listeners[type] ?? []).forEach((listener) => listener({}));
  }

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((value) => JSON.parse(value));
  }
}

class AsyncCloseSocket extends FakeSocket {
  override close(): void {
    super.close();
    queueMicrotask(() => this.emit("close"));
  }
}

const kickChannel: ChannelCandidate = {
  platform: "kick",
  username: "creator",
  url: "https://kick.com/creator",
};

describe("kick viewer watcher", () => {
  it("routes later adapter-created watcher fetch diagnostics through its pending queue", async () => {
    const socket = new FakeSocket();
    const creationEvents: DiagnosticEvent[] = [];
    const background = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } };
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } };
      throw new Error(`unexpected url ${url}`);
    });
    const adapter = kickAdapter(
      createKickFetcher({
        background,
        pageFetch: async () => {
          throw new Error("page fallback not expected");
        },
      }),
      () => socket,
      (event) => creationEvents.push(event as DiagnosticEvent),
    );
    const watcher = adapter.createTablessWatcher?.();
    expect(watcher).toBeDefined();

    await watcher?.start({ ...kickChannel, categoryId: "10" }, {});
    watcher?.drainEvents();
    socket.emit("open");
    watcher?.drainEvents();
    socket.emit("close");
    await watcher?.tick({});

    const reconnectEvents = watcher?.drainEvents() ?? [];
    const refreshFetches = reconnectEvents.filter((event) => event.code === "kick_fetch_summary");
    expect(refreshFetches).toHaveLength(1);
    expect(refreshFetches[0].data).toEqual({
      "kick.com.background": 1,
      "websockets.kick.com.background": 1,
    });
    expect(reconnectEvents).toContainEqual(
      expect.objectContaining({ message: "Kick viewer connection closed for creator" }),
    );
    expect(creationEvents.filter((event) => event.message.includes("Kick fetch kick.com"))).toEqual(
      [],
    );
    await watcher?.stop();
  });

  it("opens the viewer socket and sends a watch event on connect", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => 1000,
    });

    await watcher.start(kickChannel, {});
    socket.emit("open");

    const watchEvent = socket.parsed().find((message) => message.type === "user_event");
    expect(watchEvent).toBeDefined();
    expect((watchEvent?.data as { message?: Record<string, unknown> })?.message).toMatchObject({
      name: "tracking.user.watch.livestream",
      channel_id: 123,
      livestream_id: 456,
    });
    expect(socket.parsed().some((message) => message.type === "channel_handshake")).toBe(true);

    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    await watcher.stop();
  });

  it("reads the channel by its address when that is not its name", async () => {
    const urls: string[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => new FakeSocket(),
      now: () => 1000,
    });

    await watcher.start(
      { platform: "kick", username: "better_voice", url: "https://kick.com/better-voice" },
      {},
    );
    await watcher.stop();

    expect(urls.filter((url) => url.includes("/api/v2/channels/"))).toEqual([
      "https://kick.com/api/v2/channels/better-voice/info",
    ]);
  });

  it("tracks on Kick's interval with the VOD id, and keeps handshake and ping on their own timers", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const urls: string[] = [];
      const fetchJson = vi.fn(async (url: string) => {
        urls.push(url);
        if (url === KICK_GLOBAL_SETTINGS_URL)
          return { events: { "tracking.user.watch.livestream": { interval: 90 } } } as unknown;
        if (url.includes("/api/v2/channels/"))
          return { id: 123, livestream: { id: 456, is_live: true, vod_id: "vod-uuid" } } as unknown;
        if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
        throw new Error(`unexpected url ${url}`);
      });
      const watcher = new KickWatcher({
        fetcher: { fetchJson: fetchJson as never },
        createWebSocket: () => socket,
        now: () => Date.now(),
      });

      await watcher.start(kickChannel, {});
      socket.emit("open");
      const count = (type: string) =>
        socket.parsed().filter((message) => message.type === type).length;
      expect(urls).toContain("https://kick.com/api/v2/channels/creator/info");
      expect(
        (
          socket.parsed().find((message) => message.type === "user_event")?.data as {
            message?: unknown;
          }
        )?.message,
      ).toEqual({
        name: "tracking.user.watch.livestream",
        channel_id: 123,
        livestream_id: 456,
        vod_id: "vod-uuid",
      });
      expect([count("user_event"), count("channel_handshake"), count("ping")]).toEqual([1, 1, 1]);

      await vi.advanceTimersByTimeAsync(89_000);
      expect([count("user_event"), count("channel_handshake"), count("ping")]).toEqual([1, 6, 3]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([count("user_event"), count("channel_handshake"), count("ping")]).toEqual([2, 7, 4]);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(count("user_event")).toBe(3);
      await watcher.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(count("user_event")).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps Kick's interval and falls back to 120 s when it cannot be read", async () => {
    const intervals = new Map<string, unknown>([
      ["short", 1],
      ["missing", undefined],
      ["fails", "throw"],
    ]);
    for (const [label, interval] of intervals) {
      const socket = new FakeSocket();
      const fetchJson = vi.fn(async (url: string) => {
        if (url === KICK_GLOBAL_SETTINGS_URL) {
          if (interval === "throw") throw new Error("blocked");
          return { events: { "tracking.user.watch.livestream": { interval } } } as unknown;
        }
        if (url.includes("/api/v2/channels/"))
          return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
        if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
        throw new Error(`unexpected url ${url}`);
      });
      const watcher = new KickWatcher({
        fetcher: { fetchJson: fetchJson as never },
        createWebSocket: () => socket,
        now: () => 1_000,
      });
      await watcher.start(kickChannel, {});
      socket.emit("open");
      const expected = label === "short" ? 30 : 120;
      expect(
        watcher.drainEvents().map((event) => event.message),
        label,
      ).toContain(
        `Kick tabless farming active for creator — sending watch events every ${expected} s`,
      );
      await watcher.stop();
    }
  });

  it("opens no socket for a connect that stop() overtook, and lets a tick wait for one in progress", async () => {
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    const sockets: FakeSocket[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) {
        await tokenGate;
        return { data: { token: "tok" } } as unknown;
      }
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      now: () => 1_000,
    });

    const starting = watcher.start(kickChannel, {});
    const ticking = watcher.tick({});
    await vi.waitFor(() =>
      expect(fetchJson.mock.calls.some(([url]) => String(url).includes("/viewer/v1/token"))).toBe(
        true,
      ),
    );
    await watcher.stop();
    releaseToken();
    await starting;
    await ticking;
    expect(sockets).toHaveLength(0);
    expect(
      fetchJson.mock.calls.filter(([url]) => String(url).includes("/viewer/v1/token")),
    ).toHaveLength(1);
  });

  it("connects with the candidate's ids when the channel info read fails", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) throw new Error("HTTP 503");
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => 1_000,
    });

    await watcher.start({ ...kickChannel, channelId: "123", broadcastId: "456" }, {});
    socket.emit("open");
    expect(
      (
        socket.parsed().find((message) => message.type === "user_event")?.data as {
          message?: unknown;
        }
      )?.message,
    ).toEqual({
      name: "tracking.user.watch.livestream",
      channel_id: 123,
      livestream_id: 456,
    });
    await watcher.stop();
  });

  it("does not record a watch event when the socket is not open", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => 1_000,
    });

    await watcher.start(kickChannel, {});
    socket.readyState = 3;
    socket.emit("open");

    const events = watcher.drainEvents();
    expect(events.some((event) => event.message.startsWith("Sent Kick watch event"))).toBe(false);
    expect(events.some((event) => event.message.includes("tabless farming active"))).toBe(false);
    expect(socket.parsed().some((message) => message.type === "user_event")).toBe(false);
    await watcher.stop();
  });

  it("reconnects from tick when the socket is closed without a close event", async () => {
    const sockets: FakeSocket[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => {
        const socket = new FakeSocket();
        // FakeSocket starts OPEN. A replacement socket has not opened yet.
        if (sockets.length > 0) socket.readyState = 0;
        sockets.push(socket);
        return socket;
      },
      now: () => 1_000,
    });

    await watcher.start(kickChannel, {});
    sockets[0]?.emit("open");
    watcher.drainEvents();
    sockets[0]!.readyState = 3;

    const result = await watcher.tick({});

    expect(result).toMatchObject({ ok: false, live: true, message: "Kick viewer connection idle" });
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.readyState).toBe(3);
    expect(
      watcher.drainEvents().some((event) => event.message.startsWith("Sent Kick watch event")),
    ).toBe(false);
    await watcher.stop();
  });

  it("writes a due watch event from tick while the socket stays open", async () => {
    let now = 1_000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start(kickChannel, {});
    socket.emit("open");
    now += 120_000;
    // Within the grace the timer owns the send.
    await watcher.tick({});
    expect(socket.parsed().filter((message) => message.type === "user_event")).toHaveLength(1);
    now += 6_000;

    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    expect(socket.parsed().filter((message) => message.type === "user_event")).toHaveLength(2);
    await watcher.stop();
  });

  it("sends one overdue handshake and ping from tick and does not repeat them a second later", async () => {
    let now = 1_000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start(kickChannel, {});
    socket.emit("open");
    const opened = socket.parsed().length;
    now += 126_000;

    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    const afterDueTick = socket.parsed();
    const sentByDueTick = afterDueTick.slice(opened);
    expect(sentByDueTick.filter((message) => message.type === "user_event")).toHaveLength(1);
    expect(sentByDueTick.filter((message) => message.type === "channel_handshake")).toHaveLength(1);
    expect(sentByDueTick.filter((message) => message.type === "ping")).toHaveLength(1);

    now += 1_000;
    await watcher.tick({});
    expect(socket.parsed()).toHaveLength(afterDueTick.length);
    await watcher.stop();
  });

  it("reports a hard websocket error once, then reconnects on the next tick", async () => {
    const sockets: FakeSocket[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      now: () => 1_000,
    });

    await watcher.start(kickChannel, {});
    sockets[0]?.emit("open");
    sockets[0]?.emit("error");

    await expect(watcher.tick({})).resolves.toMatchObject({
      ok: false,
      message: "Kick viewer WebSocket error",
    });
    expect(sockets).toHaveLength(1);

    await watcher.tick({});
    expect(sockets).toHaveLength(2);
    sockets[1]?.emit("open");
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    expect(sockets).toHaveLength(2);
    await watcher.stop();
  });

  // Consecutive failures are what moves a browser host to a tab.
  it("stays unhealthy on every tick while the viewer socket keeps erroring", async () => {
    const sockets: FakeSocket[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => {
        const socket = new FakeSocket();
        socket.readyState = 0;
        sockets.push(socket);
        return socket;
      },
      now: () => 1_000,
    });

    await watcher.start(kickChannel, {});
    let errored = 0;
    for (let check = 0; check < 60; check += 1) {
      for (; errored < sockets.length; errored += 1) {
        sockets[errored]!.readyState = 3;
        sockets[errored]!.emit("error");
      }
      await expect(watcher.tick({})).resolves.toMatchObject({ ok: false });
    }
    // One tick reports a failure, the next one retries.
    expect(sockets).toHaveLength(31);
    await watcher.stop();
  });

  it("recovers when a viewer token can be obtained again", async () => {
    let token: string | undefined;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: { id: 2, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
    });

    await watcher.start(kickChannel, {});
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: false });

    token = "tok";
    await watcher.tick({});
    socket.emit("open");
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    await watcher.stop();
  });

  it("surfaces a one-shot info line when tabless farming becomes active", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => 1000,
    });

    await watcher.start(kickChannel, {});
    watcher.drainEvents();
    socket.emit("open");

    // Exactly one info-level "farming active" line so launch-day verification is
    // legible without the verbose/debug filter.
    const active = watcher
      .drainEvents()
      .filter((entry) => entry.level === "info" && /farming active/i.test(entry.message));
    expect(active).toHaveLength(1);
    expect(watcher.drainEvents()).toEqual([]);
    await watcher.stop();
  });

  it("queues callback diagnostics for one causal drain", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 123, livestream: { id: 456, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => 1000,
    });

    await watcher.start(kickChannel, {});
    watcher.drainEvents();
    socket.emit("open");
    const callbackEvents = watcher.drainEvents();

    expect(callbackEvents.map((event) => event.message)).toEqual([
      "Kick tabless farming active for creator — sending watch events every 120 s",
      "Kick tabless viewer connected for creator",
    ]);
    expect(watcher.drainEvents()).toEqual([]);

    await watcher.stop();
  });

  it("caps pending diagnostics at 250 while preserving the newest causal order", () => {
    const diagnostics = new PendingWatcherDiagnostics();
    for (let index = 0; index < 260; index += 1) {
      diagnostics.push({
        category: "diagnostic",
        platform: "kick",
        level: "debug",
        message: `event-${index}`,
      });
    }

    const drained = diagnostics.drain();
    expect(drained).toHaveLength(250);
    expect(drained[0]?.message).toBe("event-10");
    expect(drained.at(-1)?.message).toBe("event-259");
    expect(diagnostics.drain()).toEqual([]);
  });

  it("does not strand an expected close diagnostic after intentional stop", async () => {
    const socket = new AsyncCloseSocket();
    const adapter = kickAdapter(
      {
        fetchJson: vi.fn(async (url: string) => {
          if (url.includes("/api/v2/channels/"))
            return { id: 123, livestream: { id: 456, is_live: true } } as never;
          if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as never;
          throw new Error(`unexpected url ${url}`);
        }),
      },
      () => socket,
    );
    const watcher = adapter.createTablessWatcher?.();

    await watcher?.start(kickChannel, {});
    watcher?.drainEvents();
    socket.emit("open");
    watcher?.drainEvents();
    await watcher?.stop();
    await Promise.resolve();

    expect(watcher?.drainEvents()).toEqual([]);
  });

  it("ignores stale callbacks from a replaced socket", async () => {
    const oldSocket = new FakeSocket();
    const replacementSocket = new FakeSocket();
    const sockets = [oldSocket, replacementSocket];
    const fetchJson = vi.fn(async (url: string) => {
      const username = decodeURIComponent(url.split("/").at(-1) ?? "");
      if (url.includes("/api/v2/channels/")) {
        return {
          id: username === "next" ? 2 : 1,
          livestream: { id: username === "next" ? 22 : 11, is_live: true },
        } as never;
      }
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as never;
      throw new Error(`unexpected url ${url}`);
    });
    const adapter = kickAdapter({ fetchJson }, () => sockets.shift()!);
    const watcher = adapter.createTablessWatcher?.();

    await watcher?.start(kickChannel, {});
    oldSocket.emit("open");
    watcher?.drainEvents();
    await watcher?.start({ ...kickChannel, username: "next", url: "https://kick.com/next" }, {});
    replacementSocket.emit("open");
    watcher?.drainEvents();

    oldSocket.emit("close");
    oldSocket.emit("open");
    oldSocket.emit("error");

    await expect(watcher?.tick({})).resolves.toMatchObject({ ok: true, live: true });
    expect(watcher?.drainEvents()).toEqual([]);
    await watcher?.stop();
  });

  it("reports unhealthy when the viewer token cannot be obtained", async () => {
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: { id: 2, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: {} } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => new FakeSocket(),
    });

    await watcher.start(kickChannel, {});
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: false });
    await watcher.stop();
  });

  it("logs a warning when the viewer WebSocket errors", async () => {
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: { id: 2, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
    });

    await watcher.start(kickChannel, {});
    socket.emit("open");
    socket.emit("error");

    expect(
      watcher
        .drainEvents()
        .some((entry) => entry.level === "warn" && /WebSocket error/.test(entry.message)),
    ).toBe(true);
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: false });
    await watcher.stop();
  });

  it("treats an offline channel as not earning without opening a socket", async () => {
    const createWebSocket = vi.fn(() => new FakeSocket());
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) return { id: 1, livestream: null } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket,
    });

    await watcher.start(kickChannel, {});
    expect(createWebSocket).not.toHaveBeenCalled();
    await expect(watcher.tick({})).resolves.toMatchObject({
      ok: false,
      live: false,
      streamEnded: true,
    });
    await watcher.stop();
  });

  it("reports unhealthy when a connected Kick stream goes offline", async () => {
    let now = 1000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) {
        return fetchJson.mock.calls.filter(([calledUrl]) =>
          String(calledUrl).includes("/api/v2/channels/"),
        ).length === 1
          ? ({ id: 1, livestream: { id: 2, is_live: true, categories: [{ id: 10 }] } } as unknown)
          : ({ id: 1, livestream: null } as unknown);
      }
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start({ ...kickChannel, categoryId: "10" }, {});
    socket.emit("open");
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });

    now += 61_000;
    await expect(watcher.tick({})).resolves.toMatchObject({
      ok: false,
      live: false,
      streamEnded: true,
    });
    await watcher.stop();
  });

  it("pauses tracking while offline and resumes on the same socket and broadcast", async () => {
    let live = true;
    const createWebSocket = vi.fn(() => socket);
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: live ? { id: 2, is_live: true } : null } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket,
    });

    const watchEvents = () =>
      socket.sent.filter((message) => message.includes("tracking.user.watch.livestream"));
    vi.useFakeTimers();
    try {
      await watcher.start({ ...kickChannel, channelId: "1", broadcastId: "2" }, {});
      socket.emit("open");
      expect(watchEvents()).toHaveLength(1);

      live = false;
      vi.advanceTimersByTime(61_000);
      await expect(watcher.tick({})).resolves.toMatchObject({ ok: false, live: false });
      vi.advanceTimersByTime(61_000);
      expect(watchEvents()).toHaveLength(1);

      live = true;
      await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
      expect(watchEvents()).toHaveLength(2);
      expect(createWebSocket).toHaveBeenCalledTimes(1);
    } finally {
      await watcher.stop();
      vi.useRealTimers();
    }
  });

  it("does not reconnect with the candidate's ids after it saw the stream offline", async () => {
    let now = 1_000;
    let channelInfo: () => unknown = () => ({ id: 1, livestream: { id: 2, is_live: true } });
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) return channelInfo();
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket,
      now: () => now,
    });

    await watcher.start({ ...kickChannel, channelId: "1", broadcastId: "2" }, {});
    socket.emit("open");
    channelInfo = () => ({ id: 1, livestream: null });
    now += 61_000;
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: false, live: false });

    channelInfo = () => {
      throw new Error("HTTP 503");
    };
    socket.readyState = 3;
    socket.emit("error");
    await watcher.tick({});
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: false, live: false });
    expect(createWebSocket).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("reconnects with the newest broadcast it saw when the channel info read fails", async () => {
    let now = 1_000;
    let channelInfo: () => unknown = () => ({ id: 1, livestream: { id: 2, is_live: true } });
    const sockets: FakeSocket[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) return channelInfo();
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      now: () => now,
    });

    await watcher.start({ ...kickChannel, channelId: "1", broadcastId: "2" }, {});
    sockets[0]!.emit("open");
    channelInfo = () => ({ id: 1, livestream: { id: 3, is_live: true } });
    now += 61_000;
    await watcher.tick({});

    channelInfo = () => {
      throw new Error("HTTP 503");
    };
    sockets[0]!.readyState = 3;
    sockets[0]!.emit("error");
    await watcher.tick({});
    await watcher.tick({});
    sockets[1]!.emit("open");
    const watchEvent = sockets[1]!.parsed().find((message) => message.type === "user_event");
    expect(watchEvent).toMatchObject({ data: { message: { livestream_id: 3 } } });
    await watcher.stop();
  });

  it("drops a channel read that finishes after stop", async () => {
    let now = 1_000;
    let finishRead: ((value: unknown) => void) | undefined;
    let channelInfo: () => unknown = () => ({ id: 1, livestream: { id: 2, is_live: true } });
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) return channelInfo();
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });
    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start(kickChannel, {});
    socket.emit("open");
    channelInfo = () =>
      new Promise((resolve) => {
        finishRead = resolve;
      });
    now += 61_000;
    const tick = watcher.tick({});
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    await watcher.stop();
    finishRead?.({ id: 1, livestream: { id: 2, is_live: true } });
    await expect(tick).resolves.toMatchObject({ ok: false, live: false });
  });

  it("stays healthy when Kick's channel info reports a different category", async () => {
    let now = 1000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: { id: 2, is_live: true, categories: [{ id: 15 }] } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start({ ...kickChannel, categoryId: "8" }, {});
    socket.emit("open");

    for (let minute = 0; minute < 10; minute += 1) {
      now += 61_000;
      await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });
    }
    await watcher.stop();
  });

  it("reads Kick channel info past the browser HTTP cache", async () => {
    let now = 1000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("/api/v2/channels/"))
        return { id: 1, livestream: { id: 2, is_live: true } } as unknown;
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start({ ...kickChannel, channelId: "1", broadcastId: "2" }, {});
    socket.emit("open");
    now += 61_000;
    await watcher.tick({});

    const infoReads = fetchJson.mock.calls.filter(([url]) => url.includes("/api/v2/channels/"));
    expect(infoReads.length).toBeGreaterThanOrEqual(2);
    for (const [, init] of infoReads) expect(init).toMatchObject({ cache: "no-store" });
    await watcher.stop();
  });

  it("refreshes the Kick livestream id while connected", async () => {
    let now = 1000;
    const socket = new FakeSocket();
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes("/api/v2/channels/")) {
        return fetchJson.mock.calls.filter(([calledUrl]) =>
          String(calledUrl).includes("/api/v2/channels/"),
        ).length === 1
          ? ({ id: 1, livestream: { id: 2, is_live: true, categories: [{ id: 10 }] } } as unknown)
          : ({ id: 1, livestream: { id: 3, is_live: true, categories: [{ id: 10 }] } } as unknown);
      }
      if (url.includes("/viewer/v1/token")) return { data: { token: "tok" } } as unknown;
      throw new Error(`unexpected url ${url}`);
    });

    const watcher = new KickWatcher({
      fetcher: { fetchJson: fetchJson as never },
      createWebSocket: () => socket,
      now: () => now,
    });

    await watcher.start({ ...kickChannel, categoryId: "10" }, {});
    socket.emit("open");

    now += 61_000;
    await expect(watcher.tick({})).resolves.toMatchObject({ ok: true, live: true });

    const watchEvents = socket.parsed().filter((message) => message.type === "user_event");
    expect(watchEvents).toHaveLength(2);
    expect((watchEvents[1].data as { message?: Record<string, unknown> }).message).toMatchObject({
      livestream_id: 3,
    });
    await watcher.stop();
  });
});

describe("adapter-created twitch watcher diagnostics", () => {
  it("builds a reporter-neutral GQL transport from fetcher and identity values", async () => {
    const events: DiagnosticEvent[] = [];
    let calls = 0;
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      expect(new Headers(init?.headers).get("client-id")).toBe("neutral-client");
      if (calls === 1) return { errors: [{ message: "service unavailable" }] };
      return { data: { user: { id: "channel-id" } } };
    });
    const transport = createTwitchGqlTransport(
      { fetchJson: fetchJson as never },
      { clientId: "neutral-client", userAgent: "neutral-agent", compatibility: TWITCH_COMPAT },
    );

    await transport(
      "StreamInfo",
      "hash",
      { channel: "creator" },
      "query StreamInfo { user { id } }",
      "omit",
      (event) => {
        if (event.category === "diagnostic") events.push(event);
      },
    );

    expect(events).toEqual([
      expect.objectContaining({
        message: "GQL StreamInfo returned a transient error; retrying once",
      }),
    ]);
  });

  it("routes a later transient GQL retry through the watcher queue", async () => {
    const creationEvents: DiagnosticEvent[] = [];
    let streamCalls = 0;
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      const operationName = JSON.parse(String(init?.body)).operationName;
      if (operationName === "StreamInfo") {
        streamCalls += 1;
        if (streamCalls === 1) return { errors: [{ message: "service unavailable" }] };
        return {
          data: {
            user: {
              id: "channel-id",
              stream: { id: "broadcast-id", game: { id: "game", name: "Game" } },
            },
          },
        };
      }
      if (operationName === "SendEvents") return { data: { sendSpadeEvents: { statusCode: 204 } } };
      throw new Error(`unexpected operation ${operationName}`);
    });
    // GQL-v1 heartbeat: it sends minute-watched via the SendEvents GQL mutation
    // mocked below, unlike the recommended Spade profile (a separate page-fetch
    // transport this fixture does not wire up).
    const adapter = twitchAdapter(
      { fetchJson: fetchJson as never },
      undefined,
      { compatibility: { ...TWITCH_COMPAT, heartbeat: "twitch-heartbeat-gql-v1" } },
      (event) => creationEvents.push(event as DiagnosticEvent),
    );
    const watcher = adapter.createTablessWatcher?.();

    await watcher?.start(
      { platform: "twitch", username: "creator", url: "https://www.twitch.tv/creator" },
      { userId: "viewer-id" },
    );
    await watcher?.tick({ userId: "viewer-id" });

    expect(watcher?.drainEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "GQL StreamInfo returned a transient error; retrying once",
        }),
      ]),
    );
    expect(
      creationEvents.filter((event) =>
        event.message.includes("GQL StreamInfo returned a transient error"),
      ),
    ).toEqual([]);
  });

  // The watcher resolves its own viewer id when discovery did not supply one.
  // That CurrentUser read is authenticated, so an integrity rejection must be
  // recoverable — while the anonymous StreamInfo and the heartbeat telemetry
  // around it stay out of integrity recovery entirely.
  it("recovers its authenticated CurrentUser fallback from an integrity rejection", async () => {
    let currentUserCalls = 0;
    let sendEventsCalls = 0;
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      const operationName = JSON.parse(String(init?.body)).operationName;
      if (operationName === "StreamInfo") {
        return {
          data: {
            user: {
              id: "channel-id",
              stream: { id: "broadcast-id", game: { id: "game", name: "Game" } },
            },
          },
        };
      }
      if (operationName === "CurrentUser") {
        currentUserCalls += 1;
        if (currentUserCalls === 1) return { error: "failed integrity check" };
        return { data: { currentUser: { id: "viewer-id" } } };
      }
      if (operationName === "SendEvents") {
        sendEventsCalls += 1;
        return { data: { sendSpadeEvents: { statusCode: 204 } } };
      }
      throw new Error(`unexpected operation ${operationName}`);
    });
    const ensureIntegrity = vi.fn(
      async (request?: { forceRefresh?: boolean }) => request?.forceRefresh === true,
    );
    // GQL-v1 heartbeat: it sends minute-watched via the SendEvents GQL mutation
    // mocked below, unlike the recommended Spade profile (a separate page-fetch
    // transport this fixture does not wire up).
    const adapter = twitchAdapter({ fetchJson: fetchJson as never }, ensureIntegrity, {
      compatibility: { ...TWITCH_COMPAT, heartbeat: "twitch-heartbeat-gql-v1" },
    });
    const watcher = adapter.createTablessWatcher?.();

    // No userId in the context, so the watcher must resolve it itself.
    await watcher?.start(
      { platform: "twitch", username: "creator", url: "https://www.twitch.tv/creator" },
      {},
    );
    const result = await watcher?.tick({});

    expect(result).toMatchObject({ ok: true });
    expect(currentUserCalls).toBe(2);
    expect(ensureIntegrity).toHaveBeenCalledOnce();
    expect(ensureIntegrity).toHaveBeenCalledWith(
      expect.objectContaining({
        forceRefresh: true,
        reason: "rejection_recovery",
      }),
    );
    // The heartbeat itself is never replayed by integrity recovery.
    expect(sendEventsCalls).toBe(1);
  });

  it("recovers the HLS playback token from one integrity rejection", async () => {
    let tokenCalls = 0;
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      const operationName = JSON.parse(String(init?.body)).operationName;
      if (operationName === "StreamInfo") {
        return {
          data: {
            user: {
              id: "channel-id",
              stream: { id: "broadcast-id", game: { id: "game", name: "Game" } },
            },
          },
        };
      }
      if (operationName === "PlaybackAccessToken") {
        tokenCalls += 1;
        if (tokenCalls === 1) return { error: "failed integrity check" };
        return {
          data: { streamPlaybackAccessToken: { value: "token-value", signature: "token-sig" } },
        };
      }
      throw new Error(`unexpected operation ${operationName}`);
    });
    const ensureIntegrity = vi.fn(
      async (request?: { forceRefresh?: boolean }) => request?.forceRefresh === true,
    );
    const exchange = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "GET" && url.includes("/api/channel/hls/")) {
        return {
          status: 200,
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://video-weaver.fra05.hls.ttvnw.net/v1/playlist.m3u8\n",
          url,
        };
      }
      if (init.method === "GET") {
        return {
          status: 200,
          body: "#EXTM3U\n#EXTINF:2.0,\nhttps://video-edge.fra05.hls.ttvnw.net/v1/seg-1.ts\n",
          url,
        };
      }
      return { status: 200, body: "", url };
    });
    const adapter = twitchAdapter({ fetchJson: fetchJson as never }, ensureIntegrity, {
      compatibility: TWITCH_COMPAT,
      heartbeatExchange: exchange,
      heartbeatFetchText: async () => '{"spade_url":"https://spade.twitch.tv/track"}',
      heartbeatPost: async () => ({ status: 204 }),
    });
    const watcher = adapter.createTablessWatcher?.();

    await watcher?.start(
      { platform: "twitch", username: "creator", url: "https://www.twitch.tv/creator" },
      { userId: "viewer-id" },
    );
    const result = await watcher?.tick({ userId: "viewer-id" });

    expect(result).toMatchObject({ ok: true, live: true });
    expect(tokenCalls).toBe(2);
    expect(ensureIntegrity).toHaveBeenCalledOnce();
    expect(exchange).toHaveBeenCalled();
    await watcher?.stop();
  });
});

describe("pending watcher diagnostics", () => {
  it("stamps each event when it is pushed, not when it is drained", async () => {
    const { PendingWatcherDiagnostics } = await import("@lurkloot/core/tablessWatch");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-09T12:00:00.000Z"));
      const pending = new PendingWatcherDiagnostics();
      pending.push({ category: "diagnostic", level: "debug", message: "first" });
      vi.setSystemTime(new Date("2026-10-09T12:00:10.000Z"));
      pending.push({ category: "diagnostic", level: "debug", message: "second" });
      vi.setSystemTime(new Date("2026-10-09T12:00:30.000Z"));
      expect(pending.drain().map((event) => (event as { emittedAt?: string }).emittedAt)).toEqual([
        "2026-10-09T12:00:00.000Z",
        "2026-10-09T12:00:10.000Z",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
