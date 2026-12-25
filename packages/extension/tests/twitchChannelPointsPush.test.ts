import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPointsPushController } from "@lurkloot/core/channelPointsPush";
import { TwitchChannelPointsPushController } from "@lurkloot/core/twitch/channelPointsPush";
import type { WebSocketLike, WebSocketMessageEventLike } from "@lurkloot/core/webSocket";
import { TwitchDiscoveryState } from "@lurkloot/core/twitch";
import { twitchAdapter } from "./helpers/adapters";

const liveControllers: ChannelPointsPushController[] = [];

afterEach(async () => {
  await Promise.all(liveControllers.splice(0).map((controller) => controller.stop()));
});

function createPushController(
  deps: ConstructorParameters<typeof TwitchChannelPointsPushController>[0],
): TwitchChannelPointsPushController {
  const controller = new TwitchChannelPointsPushController(deps);
  liveControllers.push(controller);
  return controller;
}

class FakeSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  private readonly listeners: Record<string, Array<(event: WebSocketMessageEventLike) => void>> =
    {};

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: WebSocketMessageEventLike) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }

  emit(type: "open" | "close" | "error", event: WebSocketMessageEventLike = {}): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  message(value: unknown): void {
    for (const listener of this.listeners.message ?? []) {
      listener({ data: typeof value === "string" ? value : JSON.stringify(value) });
    }
  }
}

interface ScheduledReconnect {
  callback: () => void;
  delayMs: number;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
}

const reconnectScheduler = () => {
  const scheduled: ScheduledReconnect[] = [];
  const scheduleReconnect = (
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> => {
    const timer = { id: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
    scheduled.push({ callback, delayMs, timer, cancelled: false });
    return timer;
  };
  const cancelReconnect = (timer: ReturnType<typeof setTimeout>): void => {
    const entry = scheduled.find((candidate) => candidate.timer === timer);
    if (entry) entry.cancelled = true;
  };
  return { scheduled, scheduleReconnect, cancelReconnect };
};

interface ScheduledKeepAlive {
  callback: () => void;
  delayMs: number;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
}

const keepAliveScheduler = () => {
  const scheduled: ScheduledKeepAlive[] = [];
  const scheduleKeepAlive = (
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> => {
    const timer = { id: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
    scheduled.push({ callback, delayMs, timer, cancelled: false });
    return timer;
  };
  const cancelKeepAlive = (timer: ReturnType<typeof setTimeout>): void => {
    const entry = scheduled.find((candidate) => candidate.timer === timer);
    if (entry) entry.cancelled = true;
  };
  return { scheduled, scheduleKeepAlive, cancelKeepAlive };
};

const WELCOME = {
  type: "welcome",
  welcome: { keepaliveSec: 15, sessionId: "session" },
  id: "welcome-1",
  timestamp: "2026-09-11T16:09:08.000Z",
};

const parsedSent = (socket: FakeSocket): Array<Record<string, unknown>> =>
  socket.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);

const currentSubscriptionId = (socket: FakeSocket): string => {
  const subscribe = parsedSent(socket).find((frame) => frame.type === "subscribe");
  const body = subscribe?.subscribe;
  if (
    !body
    || typeof body !== "object"
    || Array.isArray(body)
    || typeof (body as { id?: unknown }).id !== "string"
  ) {
    throw new Error("missing community-points subscription id");
  }
  return (body as { id: string }).id;
};

const completeHandshake = (socket: FakeSocket): void => {
  socket.message(WELCOME);
  const authenticate = JSON.parse(socket.sent[0]!);
  socket.message({
    type: "authenticateResponse",
    authenticateResponse: { result: "ok" },
    parentId: authenticate.id,
    id: "auth-ok",
    timestamp: "2026-09-11T16:09:08.100Z",
  });
  const subscribe = JSON.parse(socket.sent[1]!);
  socket.message({
    type: "subscribeResponse",
    subscribeResponse: { subscription: { id: subscribe.subscribe.id }, result: "ok" },
    parentId: subscribe.id,
    id: "sub-ok",
    timestamp: "2026-09-11T16:09:08.200Z",
  });
};

const handshake = async (
  socket: FakeSocket,
  controller: TwitchChannelPointsPushController,
  onClaim: (notice: { claimId: string; channelId: string }) => void,
): Promise<void> => {
  await controller.start(onClaim);
  completeHandshake(socket);
};

const afterReconnect = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const pubsubNotification = (subscriptionId: string, inner: unknown) => ({
  type: "notification",
  notification: {
    subscription: { id: subscriptionId },
    type: "pubsub",
    pubsub: typeof inner === "string" ? inner : JSON.stringify(inner),
  },
});

describe("Twitch channel-points push", () => {
  it("authenticates then subscribes to the user community-points topic", async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const controller = createPushController({
      createWebSocket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
    });
    await controller.start(() => undefined);

    expect(createWebSocket).toHaveBeenCalledOnce();
    expect(createWebSocket).toHaveBeenCalledWith(
      "wss://hermes.twitch.tv/v1?clientId=kimne78kx3ncx6brgo4mv6wki5h1ko",
    );
    expect(socket.sent).toEqual([]);
    socket.message(WELCOME);

    const authenticate = JSON.parse(socket.sent[0]!);
    expect(authenticate).toMatchObject({
      type: "authenticate",
      authenticate: { token: "auth-token-value" },
    });
    expect(controller.claimsSubscribed).toBe(false);

    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: authenticate.id,
      id: "auth-ok",
      timestamp: "2026-09-11T16:09:08.100Z",
    });

    const subscribe = JSON.parse(socket.sent[1]!);
    expect(subscribe).toMatchObject({
      type: "subscribe",
      subscribe: {
        type: "pubsub",
        pubsub: { topic: "community-points-user-v1.78020132" },
      },
    });
    expect(controller.claimsSubscribed).toBe(false);

    socket.message({
      type: "subscribeResponse",
      subscribeResponse: { subscription: { id: subscribe.subscribe.id }, result: "ok" },
      parentId: subscribe.id,
      id: "sub-ok",
      timestamp: "2026-09-11T16:09:08.200Z",
    });
    expect(controller.claimsSubscribed).toBe(true);
    expect(JSON.stringify(controller.drainEvents())).not.toContain("auth-token-value");
  });

  it("logs debug and schedules reconnect when the auth token is empty", async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket,
      getAuthToken: async () => undefined,
      resolveUserId: async () => "78020132",
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await controller.start(() => undefined);

    expect(createWebSocket).not.toHaveBeenCalled();
    expect(reconnect.scheduled).toHaveLength(1);
    expect(controller.claimsSubscribed).toBe(false);
    const events = controller.drainEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        level: "debug",
      }),
    );
    expect(JSON.stringify(events)).not.toMatch(/OAuth /);
  });

  it("logs debug and schedules reconnect when the user id is empty after authenticate ok", async () => {
    const socket = new FakeSocket();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => undefined,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await controller.start(() => undefined);
    socket.message(WELCOME);

    const authenticate = JSON.parse(socket.sent[0]!);
    expect(authenticate).toMatchObject({
      type: "authenticate",
      authenticate: { token: "auth-token-value" },
    });
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: authenticate.id,
      id: "auth-ok",
      timestamp: "2026-09-11T16:09:08.100Z",
    });

    expect(parsedSent(socket).some((frame) => frame.type === "subscribe")).toBe(false);
    expect(controller.claimsSubscribed).toBe(false);
    expect(reconnect.scheduled).toHaveLength(1);
    const events = controller.drainEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        level: "debug",
      }),
    );
    expect(JSON.stringify(events)).not.toContain("auth-token-value");
  });

  it("warns and reconnects when getAuthToken rejects, then connects after recovery", async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const reconnect = reconnectScheduler();
    const getAuthToken = vi
      .fn()
      .mockRejectedValueOnce(new Error("cookie store failed"))
      .mockResolvedValue("auth-token-value");
    const controller = createPushController({
      createWebSocket,
      getAuthToken,
      resolveUserId: async () => "78020132",
      scheduleReconnect: reconnect.scheduleReconnect,
    });

    await controller.start(() => undefined);

    expect(createWebSocket).not.toHaveBeenCalled();
    expect(reconnect.scheduled).toHaveLength(1);
    expect(controller.claimsSubscribed).toBe(false);
    const events = controller.drainEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        level: "warn",
        message: expect.stringMatching(/auth token/i),
      }),
    );
    expect(JSON.stringify(events)).not.toContain("auth-token-value");

    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    expect(createWebSocket).toHaveBeenCalledOnce();

    await controller.start(() => undefined);
    expect(createWebSocket).toHaveBeenCalledOnce();
  });

  it("warns and reconnects when resolveUserId rejects, then connects after recovery", async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const reconnect = reconnectScheduler();
    const resolveUserId = vi
      .fn()
      .mockRejectedValueOnce(new Error("CurrentUser failed"))
      .mockResolvedValue("78020132");
    const controller = createPushController({
      createWebSocket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId,
      scheduleReconnect: reconnect.scheduleReconnect,
    });

    await controller.start(() => undefined);

    expect(createWebSocket).not.toHaveBeenCalled();
    expect(reconnect.scheduled).toHaveLength(1);
    expect(controller.claimsSubscribed).toBe(false);
    const events = controller.drainEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        level: "warn",
        message: expect.stringMatching(/user id/i),
      }),
    );
    expect(JSON.stringify(events)).not.toContain("auth-token-value");

    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    expect(createWebSocket).toHaveBeenCalledOnce();

    await controller.start(() => undefined);
    expect(createWebSocket).toHaveBeenCalledOnce();
  });

  it("notifies only for claim-available on the community-points subscription", async () => {
    const socket = new FakeSocket();
    const onClaim = vi.fn();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await handshake(socket, controller, onClaim);

    socket.message({
      type: "notification",
      notification: {
        subscription: { id: currentSubscriptionId(socket) },
        type: "pubsub",
        pubsub: JSON.stringify({
          type: "points-earned",
          data: { channel_id: "119415848" },
        }),
      },
    });
    socket.message({
      type: "notification",
      notification: {
        subscription: { id: currentSubscriptionId(socket) },
        type: "pubsub",
        pubsub: JSON.stringify({
          type: "claim-available",
          data: {
            claim: {
              id: "fd29a0b3-f804-4f58-905d-b33f235951c8",
              channel_id: "119415848",
            },
          },
        }),
      },
    });
    expect(onClaim).toHaveBeenCalledOnce();
    expect(onClaim).toHaveBeenCalledWith({
      claimId: "fd29a0b3-f804-4f58-905d-b33f235951c8",
      channelId: "119415848",
    });
  });

  it("logs what a points event was, so a watch's earnings show in diagnostics", async () => {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await handshake(socket, controller, vi.fn());
    const subscriptionId = currentSubscriptionId(socket);

    socket.message(
      pubsubNotification(subscriptionId, {
        type: "points-earned",
        data: {
          channel_id: "119415848",
          point_gain: { reason_code: "WATCH", total_points: 10 },
          balance: { balance: 4200 },
        },
      }),
    );
    socket.message(pubsubNotification(subscriptionId, { type: "claim-claimed", data: {} }));
    socket.message(pubsubNotification(subscriptionId, { type: "<script>", data: {} }));

    const logged = JSON.stringify(controller.drainEvents());
    expect(logged).toContain(
      "Ignored Twitch channel-points push notification (points-earned: WATCH +10 on channel 119415848)",
    );
    expect(logged).toContain("Ignored Twitch channel-points push notification (claim-claimed)");
    expect(logged).not.toContain("4200");
    expect(logged).not.toContain("<script>");
  });

  it("ignores malformed, incomplete, claimed, and foreign notifications", async () => {
    const socket = new FakeSocket();
    const onClaim = vi.fn();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await handshake(socket, controller, onClaim);
    const subscriptionId = currentSubscriptionId(socket);

    socket.message(pubsubNotification(subscriptionId, "{not json"));
    socket.message(
      pubsubNotification(subscriptionId, {
        type: "claim-available",
        data: { claim: { channel_id: "119415848" } },
      }),
    );
    socket.message(
      pubsubNotification(subscriptionId, {
        type: "claim-available",
        data: { claim: { id: "fd29a0b3-f804-4f58-905d-b33f235951c8" } },
      }),
    );
    socket.message(
      pubsubNotification(subscriptionId, {
        type: "claim-claimed",
        data: {
          claim: {
            id: "fd29a0b3-f804-4f58-905d-b33f235951c8",
            channel_id: "119415848",
          },
        },
      }),
    );
    socket.message(
      pubsubNotification("other-subscription", {
        type: "claim-available",
        data: {
          claim: {
            id: "fd29a0b3-f804-4f58-905d-b33f235951c8",
            channel_id: "119415848",
          },
        },
      }),
    );

    expect(onClaim).not.toHaveBeenCalled();
  });

  it("warns when the claim callback throws and never includes the token", async () => {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
    });
    await handshake(socket, controller, () => {
      throw new Error("claim callback failed");
    });
    socket.message(
      pubsubNotification(currentSubscriptionId(socket), {
        type: "claim-available",
        data: {
          claim: {
            id: "fd29a0b3-f804-4f58-905d-b33f235951c8",
            channel_id: "119415848",
          },
        },
      }),
    );

    const events = controller.drainEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "diagnostic",
        platform: "twitch",
        level: "warn",
        message: expect.stringMatching(/claim callback failed/i),
      }),
    );
    expect(JSON.stringify(events)).not.toContain("auth-token-value");
  });
});

describe("keepalive, reconnect, and stop", () => {
  it("closes and reconnects when the socket never welcomes", async () => {
    const socket = new FakeSocket();
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await controller.start(() => undefined);

    expect(keepAlive.scheduled).toHaveLength(1);
    expect(keepAlive.scheduled[0]?.delayMs).toBe(2 * 15 * 1000);

    keepAlive.scheduled[0]!.callback();
    expect(socket.closed).toBe(true);
    expect(controller.claimsSubscribed).toBe(false);
    expect(reconnect.scheduled).toHaveLength(1);
    expect(reconnect.scheduled[0]?.delayMs).toBe(1000);
  });

  it("resets silence timeout on keepalive and reconnects after silence", async () => {
    const firstSocket = new FakeSocket();
    const secondSocket = new FakeSocket();
    const sockets = [firstSocket, secondSocket];
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => sockets.shift()!,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await handshake(firstSocket, controller, () => undefined);

    expect(keepAlive.scheduled[0]?.cancelled).toBe(true);
    expect(keepAlive.scheduled[1]?.delayMs).toBe(2 * 15 * 1000);
    expect(
      parsedSent(firstSocket).some((frame) => frame.type === "ping" || frame.type === "pong"),
    ).toBe(false);

    firstSocket.message({ type: "keepalive", id: "ka-1", timestamp: "2026-09-11T16:09:18.000Z" });
    expect(keepAlive.scheduled[1]?.cancelled).toBe(true);
    expect(keepAlive.scheduled[2]?.delayMs).toBe(30_000);
    expect(
      parsedSent(firstSocket).some((frame) => frame.type === "ping" || frame.type === "pong"),
    ).toBe(false);

    keepAlive.scheduled[2]!.callback();
    expect(firstSocket.closed).toBe(true);
    expect(controller.claimsSubscribed).toBe(false);
    expect(reconnect.scheduled).toHaveLength(1);
    expect(reconnect.scheduled[0]?.delayMs).toBe(1000);

    firstSocket.emit("close");
    expect(reconnect.scheduled).toHaveLength(1);

    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    completeHandshake(secondSocket);
    expect(controller.claimsSubscribed).toBe(true);
    expect(sockets).toEqual([]);
  });

  it("resolves the user id again across a silence-timeout reconnect", async () => {
    const firstSocket = new FakeSocket();
    const secondSocket = new FakeSocket();
    const sockets = [firstSocket, secondSocket];
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const userIds = ["78020132", "99031425"];
    const resolveUserId = vi.fn(async () => userIds.shift());
    const controller = createPushController({
      createWebSocket: () => sockets.shift()!,
      getAuthToken: async () => "token",
      resolveUserId,
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await handshake(firstSocket, controller, () => undefined);
    expect(resolveUserId).toHaveBeenCalledOnce();

    keepAlive.scheduled.at(-1)!.callback();
    expect(firstSocket.closed).toBe(true);
    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    completeHandshake(secondSocket);

    expect(controller.claimsSubscribed).toBe(true);
    expect(resolveUserId).toHaveBeenCalledTimes(2);
    expect(parsedSent(secondSocket)).toContainEqual(
      expect.objectContaining({
        type: "subscribe",
        subscribe: expect.objectContaining({
          pubsub: { topic: "community-points-user-v1.99031425" },
        }),
      }),
    );
  });

  it("stop closes the socket, cancels timers, and does not reconnect", async () => {
    const firstSocket = new FakeSocket();
    const secondSocket = new FakeSocket();
    const sockets = [firstSocket, secondSocket];
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const createWebSocket = vi.fn(() => sockets.shift()!);
    const controller = createPushController({
      createWebSocket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
      cancelReconnect: reconnect.cancelReconnect,
    });
    await handshake(firstSocket, controller, () => undefined);

    await controller.stop();
    expect(firstSocket.closed).toBe(true);
    expect(controller.claimsSubscribed).toBe(false);
    expect(keepAlive.scheduled[1]?.cancelled).toBe(true);
    expect(reconnect.scheduled).toHaveLength(0);

    keepAlive.scheduled[1]!.callback();
    firstSocket.emit("close");
    expect(reconnect.scheduled).toHaveLength(0);
    expect(createWebSocket).toHaveBeenCalledOnce();

    await controller.start(() => undefined);
    expect(createWebSocket).toHaveBeenCalledTimes(2);
    expect(sockets).toEqual([]);
  });

  it("start while already running does not open a second socket but replaces onClaimAvailable", async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const firstClaim = vi.fn();
    const nextClaim = vi.fn();
    const keepAlive = keepAliveScheduler();
    const controller = createPushController({
      createWebSocket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
    });
    await handshake(socket, controller, firstClaim);
    await controller.start(nextClaim);

    expect(createWebSocket).toHaveBeenCalledOnce();
    socket.message(
      pubsubNotification(currentSubscriptionId(socket), {
        type: "claim-available",
        data: {
          claim: {
            id: "fd29a0b3-f804-4f58-905d-b33f235951c8",
            channel_id: "119415848",
          },
        },
      }),
    );
    expect(firstClaim).not.toHaveBeenCalled();
    expect(nextClaim).toHaveBeenCalledOnce();
    expect(nextClaim).toHaveBeenCalledWith({
      claimId: "fd29a0b3-f804-4f58-905d-b33f235951c8",
      channelId: "119415848",
    });
  });

  it("reconnects with exponential backoff after unexpected close", async () => {
    const firstSocket = new FakeSocket();
    const secondSocket = new FakeSocket();
    const thirdSocket = new FakeSocket();
    const sockets = [firstSocket, secondSocket, thirdSocket];
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    let now = 0;
    const controller = createPushController({
      createWebSocket: () => sockets.shift()!,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
      now: () => now,
    });
    await handshake(firstSocket, controller, () => undefined);
    expect(controller.claimsSubscribed).toBe(true);

    firstSocket.emit("close");
    expect(controller.claimsSubscribed).toBe(false);
    expect(reconnect.scheduled[0]?.delayMs).toBe(1000);

    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    secondSocket.emit("close");
    expect(reconnect.scheduled[1]?.delayMs).toBe(2000);

    reconnect.scheduled[1]!.callback();
    await afterReconnect();
    completeHandshake(thirdSocket);
    expect(controller.claimsSubscribed).toBe(true);

    now += 60_000;
    thirdSocket.emit("close");
    expect(controller.claimsSubscribed).toBe(false);
    expect(reconnect.scheduled[2]?.delayMs).toBe(1000);
    expect(sockets).toEqual([]);
  });

  it("closes and reconnects when authenticateResponse is not ok", async () => {
    const socket = new FakeSocket();
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await controller.start(() => undefined);
    socket.message(WELCOME);
    const authenticate = JSON.parse(socket.sent[0]!);
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "unauthenticated" },
      parentId: authenticate.id,
      id: "auth-fail",
      timestamp: "2026-09-11T16:09:08.100Z",
    });

    expect(parsedSent(socket).some((frame) => frame.type === "subscribe")).toBe(false);
    expect(controller.claimsSubscribed).toBe(false);
    expect(socket.closed).toBe(true);
    expect(reconnect.scheduled).toHaveLength(1);
    expect(reconnect.scheduled[0]?.delayMs).toBe(1000);
    expect(JSON.stringify(controller.drainEvents())).not.toContain("auth-token-value");
  });

  it.each([
    { name: "rejected", response: { result: "unauthorized" } },
    { name: "malformed", response: undefined },
  ])("closes and reconnects when subscribeResponse is $name", async ({ response }) => {
    const socket = new FakeSocket();
    const keepAlive = keepAliveScheduler();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
      scheduleReconnect: reconnect.scheduleReconnect,
    });
    await controller.start(() => undefined);
    socket.message(WELCOME);
    const authenticate = JSON.parse(socket.sent[0]!);
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: authenticate.id,
    });
    const subscribe = JSON.parse(socket.sent[1]!);
    socket.message({
      type: "subscribeResponse",
      subscribeResponse: response,
      parentId: subscribe.id,
    });

    expect(controller.claimsSubscribed).toBe(false);
    expect(socket.closed).toBe(true);
    expect(reconnect.scheduled).toHaveLength(1);
    expect(reconnect.scheduled[0]?.delayMs).toBe(1000);
    expect(JSON.stringify(controller.drainEvents())).not.toContain("auth-token-value");
  });
});

// A confirmed subscription alone must not reset the backoff: a connection that
// Hermes confirms and then drops would reconnect every second or two all day.
describe("Twitch push reconnect pace", () => {
  const HOUR_MS = 60 * 60_000;
  const HOSTS = [
    { host: "extension", extendedReconnectBackoff: false },
    { host: "CLI", extendedReconnectBackoff: true },
  ];

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  // Every socket is confirmed at once and dropped after `holdMs()`, or refused
  // while that is undefined.
  function hermes(holdMs: () => number | undefined, extendedReconnectBackoff = false) {
    const sockets: Array<{ socket: FakeSocket; openedAt: number; droppedAt?: number }> = [];
    const resolveUserId = vi.fn(async () => "78020132");
    const controller = createPushController({
      createWebSocket: () => {
        const socket = new FakeSocket();
        const entry: (typeof sockets)[number] = { socket, openedAt: Date.now() };
        sockets.push(entry);
        const drop = () => {
          if (socket.closed) return;
          socket.closed = true;
          entry.droppedAt = Date.now();
          socket.emit("close");
        };
        const hold = holdMs();
        queueMicrotask(() => {
          if (hold === undefined) return drop();
          socket.message(WELCOME);
          const [authenticate] = parsedSent(socket);
          socket.message({
            type: "authenticateResponse",
            authenticateResponse: { result: "ok" },
            parentId: authenticate!.id,
          });
          for (const frame of parsedSent(socket).slice(1)) {
            socket.message({
              type: "subscribeResponse",
              subscribeResponse: {
                subscription: { id: (frame.subscribe as { id: string }).id },
                result: "ok",
              },
              parentId: frame.id,
            });
          }
          for (let at = 10_000; at < Math.min(hold, 2 * HOUR_MS); at += 10_000)
            setTimeout(() => !socket.closed && socket.message({ type: "keepalive" }), at);
          setTimeout(drop, hold);
        });
        return socket;
      },
      getAuthToken: async () => "token",
      resolveUserId,
      extendedReconnectBackoff,
    });
    return { sockets, controller, resolveUserId };
  }

  it.each(HOSTS.flatMap((host) => [500, 5_000].map((holdMs) => ({ ...host, holdMs }))))(
    "opens at most two sockets a minute for hours of drops after $holdMs ms ($host)",
    async ({ holdMs, extendedReconnectBackoff }) => {
      const { sockets, controller, resolveUserId } = hermes(() => holdMs, extendedReconnectBackoff);
      await controller.start(() => undefined);
      await vi.advanceTimersByTimeAsync(6 * HOUR_MS);

      // Every 30 s, plus the first few quick retries.
      expect(sockets.length).toBeLessThanOrEqual(6 * 120 + 5);
      expect(sockets.length).toBeGreaterThan(6 * 110);
      expect(resolveUserId).toHaveBeenCalledTimes(sockets.length);
      // It delivers while it is up, so it is never written off as unavailable.
      expect(controller.pointsAvailable).toBe(true);
    },
  );

  it.each(HOSTS.flatMap((host) => [45_000, 90_000].map((holdMs) => ({ ...host, holdMs }))))(
    "is back a second after each drop when connections hold for $holdMs ms ($host)",
    async ({ holdMs, extendedReconnectBackoff }) => {
      const { sockets, controller } = hermes(() => holdMs, extendedReconnectBackoff);
      await controller.start(() => undefined);
      await vi.advanceTimersByTimeAsync(3 * HOUR_MS);

      expect(sockets.length).toBeGreaterThanOrEqual(Math.floor((3 * HOUR_MS) / (holdMs + 1_000)));
      for (const [index, { openedAt }] of sockets.entries())
        if (index > 0) expect(openedAt - sockets[index - 1]!.droppedAt!).toBe(1_000);
      expect(controller.pointsAvailable).toBe(true);
    },
  );

  it.each(HOSTS)(
    "follows every topic again a second after a drop that ends a stable hour ($host)",
    async ({ extendedReconnectBackoff }) => {
      const holds = [500, 500, 500, 500, 500, HOUR_MS, 2 * HOUR_MS];
      const { sockets, controller } = hermes(() => holds.shift(), extendedReconnectBackoff);
      await controller.start({
        onClaimAvailable: () => undefined,
        playback: { channelId: "123", onNotice: () => undefined },
        raid: { channelId: "123", onNotice: () => undefined },
      });
      await vi.advanceTimersByTimeAsync(HOUR_MS + 5 * 60_000);

      expect(sockets).toHaveLength(7);
      expect(sockets[6]!.openedAt - sockets[5]!.droppedAt!).toBe(1_000);
      expect(controller.claimsSubscribed).toBe(true);
      const followed = parsedSent(sockets[6]!.socket)
        .filter((frame) => frame.type === "subscribe")
        .map((frame) => (frame.subscribe as { pubsub: { topic: string } }).pubsub.topic);
      expect(followed).toEqual([
        "community-points-user-v1.78020132",
        "video-playback-by-id.123",
        "raid.123",
      ]);
    },
  );

  it("still suspends push in the CLI after three refusals in a row that follow drops", async () => {
    let hold: number | undefined = 500;
    const { sockets, controller } = hermes(() => hold, true);
    await controller.start(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(controller.pointsAvailable).toBe(true);

    hold = undefined;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(controller.pointsAvailable).toBe(false);
    const refused = sockets.length;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sockets).toHaveLength(refused);

    hold = 2 * HOUR_MS;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(controller.pointsAvailable).toBe(true);
    expect(controller.claimsSubscribed).toBe(true);
  });

  it("does not count the end of a confirmed connection towards the CLI's three refusals", async () => {
    const holds = [HOUR_MS];
    const { sockets, controller } = hermes(() => holds.shift(), true);
    await controller.start(() => undefined);
    // Refused 1 and 3 s after the drop.
    await vi.advanceTimersByTimeAsync(HOUR_MS + 5_000);
    expect(sockets).toHaveLength(3);
    expect(controller.pointsAvailable).toBe(true);

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(sockets).toHaveLength(4);
    expect(controller.pointsAvailable).toBe(false);
  });

  it("does not wait longer when the clock is set back during a connection", async () => {
    const { sockets, controller } = hermes(() => 45_000);
    await controller.start(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - HOUR_MS);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
  });

  it("leaves no timer behind when stopped, and starts the next account afresh", async () => {
    const socket = new FakeSocket();
    const sockets = [socket];
    const controller = createPushController({
      createWebSocket: () => sockets.shift() ?? new FakeSocket(),
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await handshake(socket, controller, () => undefined);
    await controller.stop();
    expect(vi.getTimerCount()).toBe(0);

    for (let drop = 0; drop < 5; drop += 1) {
      const next = new FakeSocket();
      sockets.push(next);
      if (drop === 0) await controller.start(() => undefined);
      else await vi.advanceTimersByTimeAsync(30_000);
      completeHandshake(next);
      next.emit("close");
    }
    expect(vi.getTimerCount()).toBe(1);
    await controller.stop();
    expect(vi.getTimerCount()).toBe(0);

    const fresh = new FakeSocket();
    const afterDrop = new FakeSocket();
    sockets.push(fresh, afterDrop);
    await handshake(fresh, controller, () => undefined);
    fresh.emit("close");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toEqual([]);
    await controller.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// #759: the same connection follows the watched channel's playback topic.
describe("Twitch playback push", () => {
  type SubscribeFrame = {
    id: string;
    subscribe: { id: string; pubsub?: { topic: string }; extension?: { topic: string } };
  };
  const subscribes = (socket: FakeSocket) =>
    parsedSent(socket).filter((frame) => frame.type === "subscribe") as SubscribeFrame[];
  const topicOf = (frame: SubscribeFrame) =>
    frame.subscribe.pubsub?.topic ?? frame.subscribe.extension?.topic;
  const topics = (socket: FakeSocket) => subscribes(socket).map(topicOf);
  const confirm = (socket: FakeSocket, topic: string, result: unknown = "ok") => {
    const frame = subscribes(socket)
      .filter((candidate) => topicOf(candidate) === topic)
      .at(-1)!;
    socket.message({
      type: "subscribeResponse",
      subscribeResponse: { subscription: { id: frame.subscribe.id }, result },
      parentId: frame.id,
    });
    return frame.subscribe.id;
  };
  async function connected(owners: Parameters<TwitchChannelPointsPushController["start"]>[0]) {
    const socket = new FakeSocket();
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
      scheduleReconnect: reconnect.scheduleReconnect,
      cancelReconnect: reconnect.cancelReconnect,
      scheduleKeepAlive: keepAliveScheduler().scheduleKeepAlive,
    });
    await controller.start(owners);
    socket.message(WELCOME);
    const authenticate = JSON.parse(socket.sent[0]!);
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: authenticate.id,
    });
    return { socket, controller, reconnect };
  }

  it("subscribes the watched channel's playback topic alongside the claims topic", async () => {
    const { socket, controller } = await connected({
      onClaimAvailable: () => undefined,
      playback: { channelId: "123", onNotice: () => undefined },
    });
    expect(topics(socket)).toEqual([
      "community-points-user-v1.78020132",
      "video-playback-by-id.123",
    ]);
    confirm(socket, "community-points-user-v1.78020132");
    expect(controller.claimsSubscribed).toBe(true);
  });

  it("follows playback alone without the claims topic", async () => {
    const { socket, controller } = await connected({
      playback: { channelId: "123", onNotice: () => undefined },
    });
    expect(topics(socket)).toEqual(["video-playback-by-id.123"]);
    confirm(socket, "video-playback-by-id.123");
    expect(controller.claimsSubscribed).toBe(false);
  });

  it("reports stream-up and stream-down for the watched channel and drops the rest", async () => {
    const onNotice = vi.fn();
    const { socket, controller } = await connected({ playback: { channelId: "123", onNotice } });
    const id = confirm(socket, "video-playback-by-id.123");
    socket.message(pubsubNotification(id, { type: "viewcount", server_time: 1, viewers: 10 }));
    socket.message(pubsubNotification(id, { type: "commercial", server_time: 1, length: 30 }));
    socket.message(pubsubNotification(id, "{not json"));
    socket.message(pubsubNotification(id, { type: "stream-down", server_time: 2 }));
    socket.message(pubsubNotification(id, { type: "stream-up", server_time: 3, play_delay: 0 }));
    expect(onNotice.mock.calls).toEqual([
      [{ type: "stream-down", channelId: "123" }],
      [{ type: "stream-up", channelId: "123" }],
    ]);
    // Viewer counts arrive every few seconds; they leave no diagnostic.
    expect(
      controller
        .drainEvents()
        .filter((event) => "message" in event && /Ignored/.test(String(event.message))),
    ).toEqual([]);
  });

  it("switches channels by subscribing the new topic before leaving the old one", async () => {
    const onNotice = vi.fn();
    const { socket, controller } = await connected({ playback: { channelId: "123", onNotice } });
    const old = confirm(socket, "video-playback-by-id.123");
    await controller.start({ playback: { channelId: "456", onNotice } });
    const sent = parsedSent(socket).slice(-2);
    expect(sent.map((frame) => frame.type)).toEqual(["subscribe", "unsubscribe"]);
    expect(sent[1]).toMatchObject({ unsubscribe: { id: old } });
    const next = confirm(socket, "video-playback-by-id.456");
    socket.message(pubsubNotification(old, { type: "stream-down" }));
    socket.message(pubsubNotification(next, { type: "stream-down" }));
    expect(onNotice.mock.calls).toEqual([[{ type: "stream-down", channelId: "456" }]]);
  });

  it("leaves the playback topic when the watch ends, keeping the claims topic", async () => {
    const onClaimAvailable = vi.fn();
    const { socket, controller } = await connected({
      onClaimAvailable,
      playback: { channelId: "123", onNotice: () => undefined },
    });
    confirm(socket, "community-points-user-v1.78020132");
    const playback = confirm(socket, "video-playback-by-id.123");
    await controller.start({ onClaimAvailable });
    expect(parsedSent(socket).at(-1)).toMatchObject({
      type: "unsubscribe",
      unsubscribe: { id: playback },
    });
    expect(controller.claimsSubscribed).toBe(true);
    expect(socket.closed).toBe(false);
  });

  it("keeps the connection when Hermes refuses the playback topic, and does not retry it", async () => {
    const { socket, controller, reconnect } = await connected({
      onClaimAvailable: () => undefined,
      playback: { channelId: "123", onNotice: () => undefined },
    });
    confirm(socket, "community-points-user-v1.78020132");
    confirm(socket, "video-playback-by-id.123", "error");
    expect(socket.closed).toBe(false);
    expect(reconnect.scheduled).toHaveLength(0);
    expect(controller.claimsSubscribed).toBe(true);
    await controller.start({
      onClaimAvailable: () => undefined,
      playback: { channelId: "123", onNotice: () => undefined },
    });
    expect(topics(socket).filter((topic) => topic === "video-playback-by-id.123")).toHaveLength(1);
  });

  const NOPIXEL_TOPIC = "channel-ext-v1.123-nstuq90nghenyqwqme61jgvmtp253a-broadcast";
  const broadcastOwner = (onEvent: (event: string) => void, channelId = "123") => ({
    channelId,
    extensionId: "nstuq90nghenyqwqme61jgvmtp253a",
    token: "extension-jwt",
    onEvent,
  });

  it("follows an extension's broadcast topic and passes on only event names", async () => {
    const onEvent = vi.fn();
    const { socket, controller } = await connected({
      onClaimAvailable: () => undefined,
      playback: { channelId: "123", onNotice: () => undefined },
      extensionBroadcast: broadcastOwner(onEvent),
    });
    expect(topics(socket)).toEqual([
      "community-points-user-v1.78020132",
      "video-playback-by-id.123",
      NOPIXEL_TOPIC,
    ]);
    // Hermes takes an extension topic only as an `extension` subscription with the extension's JWT.
    const frame = parsedSent(socket).find(
      (sent) => (sent.subscribe as { type?: string } | undefined)?.type === "extension",
    ) as { id: string; subscribe: { id: string; extension: { topic: string; token: string } } };
    expect(frame.subscribe.extension).toEqual({ topic: NOPIXEL_TOPIC, token: "extension-jwt" });
    socket.message({
      type: "subscribeResponse",
      subscribeResponse: { subscription: { id: frame.subscribe.id }, result: "ok" },
      parentId: frame.id,
    });
    const id = frame.subscribe.id;
    // Twitch wraps extension messages in a content list; the overlay sends {event, payload}.
    socket.message(
      pubsubNotification(id, {
        content: [
          JSON.stringify({ event: "cards.giveaway.started", payload: { secret: "payload-value" } }),
        ],
        content_type: "application/json",
      }),
    );
    socket.message(
      pubsubNotification(id, { event: "cards.giveaway.ended", payload: { winners: ["1"] } }),
    );
    socket.message(
      pubsubNotification(id, { content: ["not json", JSON.stringify({ event: "Bad Event!" })] }),
    );
    socket.message(pubsubNotification(id, "{not json"));
    expect(onEvent.mock.calls).toEqual([["cards.giveaway.started"], ["cards.giveaway.ended"]]);
    const messages = controller
      .drainEvents()
      .map((event) => String("message" in event ? event.message : ""));
    expect(
      messages.filter(
        (message) => message === "Ignored an unrecognised Twitch Extension broadcast message",
      ),
    ).toHaveLength(2);
    expect(JSON.stringify(messages)).not.toContain("payload-value");
  });

  it("keeps the connection when Hermes refuses an extension broadcast topic, and does not retry it", async () => {
    const { socket, controller, reconnect } = await connected({
      onClaimAvailable: () => undefined,
      extensionBroadcast: broadcastOwner(() => undefined),
    });
    confirm(socket, "community-points-user-v1.78020132");
    confirm(socket, NOPIXEL_TOPIC, "error");
    expect(socket.closed).toBe(false);
    expect(reconnect.scheduled).toHaveLength(0);
    expect(controller.claimsSubscribed).toBe(true);
    await controller.start({
      onClaimAvailable: () => undefined,
      extensionBroadcast: broadcastOwner(() => undefined),
    });
    expect(topics(socket).filter((topic) => topic === NOPIXEL_TOPIC)).toHaveLength(1);
    // A different channel is a different topic, so it is tried.
    await controller.start({
      onClaimAvailable: () => undefined,
      extensionBroadcast: broadcastOwner(() => undefined, "456"),
    });
    expect(topics(socket)).toContain("channel-ext-v1.456-nstuq90nghenyqwqme61jgvmtp253a-broadcast");
  });

  it("does not follow the broadcast topic without an extension JWT, and retries a refused one with a renewed JWT", async () => {
    const { socket, controller } = await connected({
      onClaimAvailable: () => undefined,
      extensionBroadcast: { ...broadcastOwner(() => undefined), token: "" },
    });
    expect(topics(socket)).not.toContain(NOPIXEL_TOPIC);
    await controller.start({
      onClaimAvailable: () => undefined,
      extensionBroadcast: broadcastOwner(() => undefined),
    });
    confirm(socket, NOPIXEL_TOPIC, "error");
    await controller.start({
      onClaimAvailable: () => undefined,
      extensionBroadcast: { ...broadcastOwner(() => undefined), token: "renewed-jwt" },
    });
    expect(topics(socket).filter((topic) => topic === NOPIXEL_TOPIC)).toHaveLength(2);
  });

  it("subscribes a revoked broadcast topic again with the current JWT", async () => {
    const { socket, controller } = await connected({
      playback: { channelId: "123", onNotice: () => undefined },
      extensionBroadcast: broadcastOwner(() => undefined),
    });
    const id = confirm(socket, NOPIXEL_TOPIC);
    await controller.start({
      playback: { channelId: "123", onNotice: () => undefined },
      extensionBroadcast: { ...broadcastOwner(() => undefined), token: "renewed-jwt" },
    });
    socket.message({
      type: "subscriptionRevocation",
      subscriptionRevocation: { subscription: { id }, reason: "token expired" },
    });
    const again = subscribes(socket).filter((frame) => topicOf(frame) === NOPIXEL_TOPIC);
    expect(again).toHaveLength(2);
    expect(again[1]!.subscribe).toMatchObject({
      type: "extension",
      extension: { token: "renewed-jwt" },
    });
    expect(socket.closed).toBe(false);
  });

  it("leaves the broadcast topic when the owner goes, and ignores its late messages", async () => {
    const onEvent = vi.fn();
    const { socket, controller } = await connected({
      playback: { channelId: "123", onNotice: () => undefined },
      extensionBroadcast: broadcastOwner(onEvent),
    });
    const id = confirm(socket, NOPIXEL_TOPIC);
    await controller.start({ playback: { channelId: "123", onNotice: () => undefined } });
    expect(parsedSent(socket).at(-1)).toMatchObject({ type: "unsubscribe", unsubscribe: { id } });
    socket.message(pubsubNotification(id, { event: "cards.giveaway.started" }));
    expect(onEvent).not.toHaveBeenCalled();
  });

  // #1457: the watched channel's raids.
  describe("raid topic", () => {
    const raidMessage = (type: string, raid: unknown) => ({ type, raid });
    const raid = { id: "raid-1", source_id: "123", target_id: "456", target_login: "other" };

    it("subscribes no raid topic without a raid owner", async () => {
      const { socket } = await connected({
        onClaimAvailable: () => undefined,
        playback: { channelId: "123", onNotice: () => undefined },
      });
      expect(topics(socket).filter((topic) => topic?.startsWith("raid."))).toEqual([]);
    });

    it("follows the topic on a running connection and leaves it again", async () => {
      const playback = { channelId: "123", onNotice: () => undefined };
      const { socket, controller } = await connected({ playback });
      await controller.start({ playback, raid: { channelId: "123", onNotice: () => undefined } });
      expect(topics(socket)).toEqual(["video-playback-by-id.123", "raid.123"]);
      const id = confirm(socket, "raid.123");
      await controller.start({ playback });
      expect(parsedSent(socket).at(-1)).toMatchObject({ type: "unsubscribe", unsubscribe: { id } });
      expect(socket.closed).toBe(false);
    });

    it("reports every update and the end of a raid", async () => {
      const onNotice = vi.fn();
      const { socket } = await connected({ raid: { channelId: "123", onNotice } });
      const id = confirm(socket, "raid.123");
      socket.message(pubsubNotification(id, raidMessage("raid_update_v2", raid)));
      socket.message(pubsubNotification(id, raidMessage("raid_update_v2", raid)));
      socket.message(pubsubNotification(id, raidMessage("raid_cancel_v2", raid)));
      socket.message(pubsubNotification(id, raidMessage("raid_go_v2", raid)));
      expect(onNotice.mock.calls).toEqual([
        [{ type: "raid-update", raidId: "raid-1", channelId: "123" }],
        [{ type: "raid-update", raidId: "raid-1", channelId: "123" }],
        [{ type: "raid-over", raidId: "raid-1", channelId: "123" }],
        [{ type: "raid-over", raidId: "raid-1", channelId: "123" }],
      ]);
    });

    it.each([
      ["another source channel", raidMessage("raid_update_v2", { ...raid, source_id: "999" })],
      [
        "a source that cannot become text",
        raidMessage("raid_update_v2", { ...raid, source_id: { toString: null } }),
      ],
      ["a list as its source", raidMessage("raid_update_v2", { ...raid, source_id: ["123"] })],
      ["no raid", { type: "raid_update_v2" }],
      ["no id", raidMessage("raid_update_v2", { source_id: "123" })],
      ["an empty id", raidMessage("raid_update_v2", { ...raid, id: "" })],
      ["an id that is not an id", raidMessage("raid_update_v2", { ...raid, id: "a b\n" })],
      ["a numeric id", raidMessage("raid_update_v2", { ...raid, id: 12 })],
      ["an unknown type", raidMessage("raid_other", raid)],
      ["no JSON", "{not json"],
    ])("ignores a message with %s", async (_name, message) => {
      const onNotice = vi.fn();
      const { socket } = await connected({ raid: { channelId: "123", onNotice } });
      const id = confirm(socket, "raid.123");
      socket.message(pubsubNotification(id, message));
      expect(onNotice).not.toHaveBeenCalled();
      expect(socket.closed).toBe(false);
    });

    it.each([
      ["a number", 123],
      ["left out", undefined],
    ])("accepts a source that is %s", async (_name, source_id) => {
      const onNotice = vi.fn();
      const { socket } = await connected({ raid: { channelId: "123", onNotice } });
      const id = confirm(socket, "raid.123");
      socket.message(pubsubNotification(id, raidMessage("raid_update_v2", { ...raid, source_id })));
      expect(onNotice).toHaveBeenCalledOnce();
    });

    it("drops a message for a channel it has left", async () => {
      const onNotice = vi.fn();
      const { socket, controller } = await connected({ raid: { channelId: "123", onNotice } });
      const old = confirm(socket, "raid.123");
      await controller.start({ raid: { channelId: "456", onNotice } });
      socket.message(pubsubNotification(old, raidMessage("raid_update_v2", raid)));
      expect(onNotice).not.toHaveBeenCalled();
    });

    it("keeps the connection when Hermes refuses the topic, and does not retry it", async () => {
      const owners = {
        onClaimAvailable: () => undefined,
        raid: { channelId: "123", onNotice: () => undefined },
      };
      const { socket, controller, reconnect } = await connected(owners);
      confirm(socket, "community-points-user-v1.78020132");
      confirm(socket, "raid.123", "error");
      await controller.start(owners);
      expect(topics(socket).filter((topic) => topic === "raid.123")).toHaveLength(1);
      // Told once, however many channels are refused.
      await controller.start({ ...owners, raid: { ...owners.raid, channelId: "456" } });
      confirm(socket, "raid.456", "error");
      expect(controller.drainEvents().filter(({ level }) => level === "warn")).toEqual([
        expect.objectContaining({
          message: "Twitch refused its raid events, so raids are not joined",
        }),
      ]);
      expect(controller.claimsSubscribed).toBe(true);
      expect(socket.closed).toBe(false);
      expect(reconnect.scheduled).toEqual([]);
    });
  });

  it("follows playback when the viewer id lookup fails", async () => {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => {
        throw new Error("lookup failed");
      },
      scheduleKeepAlive: keepAliveScheduler().scheduleKeepAlive,
    });
    await controller.start({ playback: { channelId: "123", onNotice: () => undefined } });
    socket.message(WELCOME);
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: JSON.parse(socket.sent[0]!).id,
    });
    expect(topics(socket)).toEqual(["video-playback-by-id.123"]);
  });

  it("subscribes the playback topic again after a reconnect", async () => {
    const sockets = [new FakeSocket(), new FakeSocket()];
    const reconnect = reconnectScheduler();
    const controller = createPushController({
      createWebSocket: () => sockets.shift()!,
      getAuthToken: async () => "auth-token-value",
      resolveUserId: async () => "78020132",
      scheduleReconnect: reconnect.scheduleReconnect,
      scheduleKeepAlive: keepAliveScheduler().scheduleKeepAlive,
    });
    const [first, second] = sockets;
    await controller.start({ playback: { channelId: "123", onNotice: () => undefined } });
    first!.message(WELCOME);
    first!.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: JSON.parse(first!.sent[0]!).id,
    });
    confirm(first!, "video-playback-by-id.123");
    first!.emit("close");
    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    second!.message(WELCOME);
    second!.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: JSON.parse(second!.sent[0]!).id,
    });
    expect(topics(second!)).toEqual(["video-playback-by-id.123"]);
  });
});

describe("Twitch channel-points push adapter factory", () => {
  it("exposes a Hermes observer only when websocket and auth token deps exist", () => {
    const fetcher = { fetchJson: async <T>(): Promise<T> => ({}) as T };
    expect(twitchAdapter(fetcher).createChannelPointsPushController).toBeUndefined();

    const observer = twitchAdapter(fetcher, undefined, {
      webSocketFactory: () => new FakeSocket(),
      getAuthToken: async () => "token",
    }).createChannelPointsPushController?.();

    expect(observer).toBeInstanceOf(TwitchChannelPointsPushController);
  });

  it("records playback notices in the discovery state the next adapter reads", async () => {
    const fetcher = {
      fetchJson: async <T>(): Promise<T> => ({ data: { currentUser: { id: "78020132" } } }) as T,
    };
    const discoveryState = new TwitchDiscoveryState();
    const socket = new FakeSocket();
    const observer = twitchAdapter(fetcher, undefined, {
      webSocketFactory: () => socket,
      getAuthToken: async () => "token",
      discoveryState,
    }).createChannelPointsPushController!();
    liveControllers.push(observer);
    await observer.start({ playback: { channelId: "123", onNotice: () => undefined } });
    socket.message(WELCOME);
    socket.message({
      type: "authenticateResponse",
      authenticateResponse: { result: "ok" },
      parentId: JSON.parse(socket.sent[0]!).id,
    });
    const subscribe = JSON.parse(socket.sent[1]!);
    socket.message({
      type: "subscribeResponse",
      subscribeResponse: { subscription: { id: subscribe.subscribe.id }, result: "ok" },
      parentId: subscribe.id,
    });
    socket.message(pubsubNotification(subscribe.subscribe.id, { type: "stream-down" }));
    expect(discoveryState.streamDownReported("123")).toBe(true);
  });
});

describe("Twitch watch-streak payouts (#897)", () => {
  const streakEvent = (
    overrides: Record<string, unknown> = {},
    gain: Record<string, unknown> = {},
  ) => ({
    type: "points-earned",
    data: {
      timestamp: "2026-10-24T12:05:00.000Z",
      channel_id: "119415848",
      point_gain: {
        user_id: "78020132",
        channel_id: "119415848",
        reason_code: "WATCH_STREAK",
        total_points: 450,
        ...gain,
      },
      ...overrides,
    },
  });

  async function observing(owners: Parameters<TwitchChannelPointsPushController["start"]>[0]) {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await controller.start(owners);
    completeHandshake(socket);
    return { socket, controller, subscriptionId: currentSubscriptionId(socket) };
  }

  it("subscribes the points topic for streaks alone, without claiming", async () => {
    const onStreak = vi.fn();
    const { socket, controller, subscriptionId } = await observing({
      onWatchStreakEarned: onStreak,
    });
    expect(parsedSent(socket).find((frame) => frame.type === "subscribe")).toMatchObject({
      subscribe: { pubsub: { topic: "community-points-user-v1.78020132" } },
    });
    // Followed for streaks only: claim delivery is not on, so polling must stay.
    expect(controller.claimsSubscribed).toBe(false);
    socket.message(pubsubNotification(subscriptionId, streakEvent()));
    expect(onStreak).toHaveBeenCalledWith({
      userId: "78020132",
      channelId: "119415848",
      at: Date.parse("2026-10-24T12:05:00.000Z"),
    });
    socket.message(
      pubsubNotification(subscriptionId, {
        type: "claim-available",
        data: { claim: { id: "claim", channel_id: "119415848" } },
      }),
    );
    expect(onStreak).toHaveBeenCalledOnce();
  });

  it("delivers claims and streaks side by side", async () => {
    const onStreak = vi.fn();
    const onClaim = vi.fn();
    const { socket, controller, subscriptionId } = await observing({
      onClaimAvailable: onClaim,
      onWatchStreakEarned: onStreak,
    });
    expect(controller.claimsSubscribed).toBe(true);
    socket.message(pubsubNotification(subscriptionId, streakEvent()));
    socket.message(
      pubsubNotification(subscriptionId, {
        type: "claim-available",
        data: { claim: { id: "claim", channel_id: "119415848" } },
      }),
    );
    expect(onStreak).toHaveBeenCalledOnce();
    expect(onClaim).toHaveBeenCalledOnce();
  });

  it("ignores other reasons and payloads it cannot attribute", async () => {
    const onStreak = vi.fn();
    const { socket, subscriptionId } = await observing({ onWatchStreakEarned: onStreak });
    const send = (event: unknown) => socket.message(pubsubNotification(subscriptionId, event));
    send(streakEvent({}, { reason_code: "WATCH" }));
    send(streakEvent({}, { user_id: "1" }));
    send(streakEvent({ channel_id: "222" }));
    send(streakEvent({ channel_id: "not-an-id" }, { channel_id: "not-an-id" }));
    send(streakEvent({ channel_id: undefined }, { channel_id: undefined }));
    send({ type: "points-earned", data: "nope" });
    expect(onStreak).not.toHaveBeenCalled();
  });

  it("re-subscribes for streaks after a reconnect, still without claiming", async () => {
    const first = new FakeSocket();
    const second = new FakeSocket();
    const sockets = [first, second];
    const reconnect = reconnectScheduler();
    const keepAlive = keepAliveScheduler();
    const onStreak = vi.fn();
    const controller = createPushController({
      createWebSocket: () => sockets.shift()!,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
      scheduleReconnect: reconnect.scheduleReconnect,
      scheduleKeepAlive: keepAlive.scheduleKeepAlive,
      cancelKeepAlive: keepAlive.cancelKeepAlive,
    });
    await controller.start({ onWatchStreakEarned: onStreak });
    completeHandshake(first);
    first.emit("close");
    reconnect.scheduled[0]!.callback();
    await afterReconnect();
    completeHandshake(second);

    expect(parsedSent(second).find((frame) => frame.type === "subscribe")).toMatchObject({
      subscribe: { pubsub: { topic: "community-points-user-v1.78020132" } },
    });
    expect(controller.claimsSubscribed).toBe(false);
    second.message(pubsubNotification(currentSubscriptionId(second), streakEvent()));
    expect(onStreak).toHaveBeenCalledOnce();
  });

  it("stamps a payout without a timestamp when it arrives", async () => {
    const onStreak = vi.fn();
    const { socket, subscriptionId } = await observing({ onWatchStreakEarned: onStreak });
    const before = Date.now();
    socket.message(pubsubNotification(subscriptionId, streakEvent({ timestamp: undefined })));
    expect(onStreak.mock.calls[0]![0].at).toBeGreaterThanOrEqual(before);
  });
});

describe("Twitch points earned", () => {
  const pointsEvent = (reason: string, points: number) => ({
    type: "points-earned",
    data: {
      timestamp: "2026-10-30T12:05:00.000Z",
      channel_id: "77",
      point_gain: {
        user_id: "78020132",
        channel_id: "77",
        reason_code: reason,
        total_points: points,
      },
    },
  });

  async function observing(owners: Parameters<TwitchChannelPointsPushController["start"]>[0]) {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => "78020132",
    });
    await controller.start(owners);
    completeHandshake(socket);
    return { socket, controller, subscriptionId: currentSubscriptionId(socket) };
  }

  it("subscribes the points topic for points alone and reports each gain", async () => {
    const onPoints = vi.fn();
    const { socket, subscriptionId } = await observing({ onPointsEarned: onPoints });
    expect(parsedSent(socket).find((frame) => frame.type === "subscribe")).toMatchObject({
      subscribe: { pubsub: { topic: "community-points-user-v1.78020132" } },
    });

    socket.message(pubsubNotification(subscriptionId, pointsEvent("WATCH", 50)));

    expect(onPoints).toHaveBeenCalledWith({
      userId: "78020132",
      channelId: "77",
      reason: "WATCH",
      amount: 50,
      at: Date.parse("2026-10-30T12:05:00.000Z"),
    });
  });

  it("reports a streak payout as points and still as a streak", async () => {
    const onPoints = vi.fn();
    const onStreak = vi.fn();
    const { socket, subscriptionId } = await observing({
      onPointsEarned: onPoints,
      onWatchStreakEarned: onStreak,
    });

    socket.message(pubsubNotification(subscriptionId, pointsEvent("WATCH_STREAK", 450)));

    expect(onPoints).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "WATCH_STREAK", amount: 450, channelId: "77" }),
    );
    expect(onStreak).toHaveBeenCalledOnce();
  });

  it("ignores a gain without a positive point count", async () => {
    const onPoints = vi.fn();
    const { socket, subscriptionId } = await observing({ onPointsEarned: onPoints });

    socket.message(pubsubNotification(subscriptionId, pointsEvent("WATCH", 0)));
    socket.message(pubsubNotification(subscriptionId, pointsEvent("WATCH", Number.NaN)));

    expect(onPoints).not.toHaveBeenCalled();
  });
});

describe("Twitch balances in points events", () => {
  const VIEWER = "78020132";
  const balanceEvent = (type: string, balance: unknown, extra: Record<string, unknown> = {}) => ({
    type,
    data: { timestamp: "2026-10-30T12:05:00.000Z", balance, ...extra },
  });

  async function observing(owners: Parameters<TwitchChannelPointsPushController["start"]>[0]) {
    const socket = new FakeSocket();
    const controller = createPushController({
      createWebSocket: () => socket,
      getAuthToken: async () => "token",
      resolveUserId: async () => VIEWER,
    });
    await controller.start(owners);
    completeHandshake(socket);
    return { socket, controller };
  }

  it("reports the balance of any points event, a streak payout and a spend included", async () => {
    const onBalance = vi.fn();
    const onStreak = vi.fn();
    const { socket } = await observing({ onWatchStreakEarned: onStreak, onBalance });
    const id = currentSubscriptionId(socket);

    socket.message(
      pubsubNotification(
        id,
        balanceEvent(
          "points-earned",
          { user_id: VIEWER, channel_id: "77", balance: 12_450 },
          {
            channel_id: "77",
            point_gain: {
              user_id: VIEWER,
              channel_id: "77",
              reason_code: "WATCH_STREAK",
              total_points: 450,
            },
          },
        ),
      ),
    );
    socket.message(
      pubsubNotification(
        id,
        balanceEvent("points-spent", { user_id: VIEWER, channel_id: "77", balance: 0 }),
      ),
    );

    expect(onStreak).toHaveBeenCalledOnce();
    expect(onBalance.mock.calls).toEqual([
      [{ userId: VIEWER, channelId: "77", balance: 12_450 }],
      [{ userId: VIEWER, channelId: "77", balance: 0 }],
    ]);
  });

  it("reports nothing for another viewer's or an unreadable balance", async () => {
    const onBalance = vi.fn();
    const { socket } = await observing({ onPointsEarned: vi.fn(), onBalance });
    const id = currentSubscriptionId(socket);

    for (const balance of [
      undefined,
      null,
      900,
      { user_id: "1", channel_id: "77", balance: 5 },
      { user_id: VIEWER, channel_id: "nope", balance: 5 },
      { user_id: VIEWER, channel_id: "77", balance: "5" },
      { user_id: VIEWER, channel_id: "77", balance: -5 },
    ])
      socket.message(pubsubNotification(id, balanceEvent("points-earned", balance)));

    expect(onBalance).not.toHaveBeenCalled();
  });

  it("does not follow the points topic for balances alone", async () => {
    const { socket } = await observing({
      onBalance: vi.fn(),
      playback: { channelId: "77", onNotice: vi.fn() },
    });
    expect(parsedSent(socket).filter((frame) => frame.type === "subscribe")).toEqual([
      expect.objectContaining({
        subscribe: expect.objectContaining({ pubsub: { topic: "video-playback-by-id.77" } }),
      }),
    ]);
  });
});
