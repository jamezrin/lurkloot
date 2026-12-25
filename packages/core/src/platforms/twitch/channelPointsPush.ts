import type { DiagnosticEvent } from "@lurkloot/shared/events";
import type {
  ChannelPointsClaimNotice,
  ChannelPointsPushController,
  ChannelPointsPushOwners,
  PlaybackNotice,
  PointsBalanceNotice,
  PointsEarnedNotice,
  RaidNotice,
  WatchStreakNotice,
} from "../../core/channelPointsPush";
import { PendingDiscoverySignalDiagnostics } from "../../core/discoverySignals";
import {
  STABLE_CONNECTION_MS,
  type WebSocketFactory,
  type WebSocketLike,
} from "../../core/webSocket";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import { twitchPointsBalance } from "./channelPointsBalance";

export const TWITCH_HERMES_KEEPALIVE_DEFAULT_SEC = 15;
export const TWITCH_CHANNEL_POINTS_TOPIC_PREFIX = "community-points-user-v1.";
// The playback topic Twitch's web client follows for the channel it plays.
// Anonymous; it carries stream-up, stream-down, viewcount and commercial (#759).
export const TWITCH_PLAYBACK_TOPIC_PREFIX = "video-playback-by-id.";
// The raids a channel starts (#1457).
const TWITCH_RAID_TOPIC_PREFIX = "raid.";
// An installed Twitch Extension's broadcast topic, which Twitch's web client
// follows for each extension on the channel it plays (#757). Named
// `channel-ext-v1.<channelId>-<extensionId>-broadcast`.
export const TWITCH_EXTENSION_BROADCAST_TOPIC_PREFIX = "channel-ext-v1.";
const EXTENSION_BROADCAST_EVENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const DEFAULT_TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const PUSH_FAILURE_THRESHOLD = 3;
const PUSH_REPROBE_BASE_MS = 5 * 60_000;
const PUSH_REPROBE_MAX_MS = 30 * 60_000;
const WEBSOCKET_OPEN = 1;

export interface TwitchChannelPointsPushDeps {
  createWebSocket: WebSocketFactory;
  getAuthToken: () => Promise<string | undefined>;
  resolveUserId: () => Promise<string | undefined>;
  clientId?: string;
  // Headless hosts can report it and slow retries if push stays down.
  extendedReconnectBackoff?: boolean;
  scheduleReconnect?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelReconnect?: (timer: ReturnType<typeof setTimeout>) => void;
  scheduleKeepAlive?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelKeepAlive?: (timer: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
  // Sees every playback notice first, so its record outlives the owner.
  observePlayback?: (notice: PlaybackNotice) => void;
}

interface TopicSubscription {
  readonly topic: string;
  readonly id: string;
  readonly frameId: string;
  confirmed: boolean;
}

// The viewer's one authenticated Hermes connection, as Twitch's web client
// keeps one. It carries the channel-points topic and the watched channel's
// playback, raid and extension topics, each while its owner wants it.
export class TwitchChannelPointsPushController implements ChannelPointsPushController {
  private ws?: WebSocketLike;
  private closing?: Promise<void>;
  private owners: ChannelPointsPushOwners = {};
  private authToken?: string;
  private userId?: string;
  private pendingAuthId?: string;
  private authenticated = false;
  // This socket's subscriptions, by topic.
  private readonly subscriptions = new Map<string, TopicSubscription>();
  // The watched channel's topics Hermes refused on this socket; not retried until the
  // watched channel changes or the socket reconnects.
  private readonly refusedTopics = new Set<string>();
  private raidRefusalReported = false;
  private reconnectAttempt = 0;
  // Connections in a row that ended without a confirmed subscription. Only
  // these suspend push; a connection that keeps dropping still delivers.
  private failedAttempts = 0;
  // When this socket's subscription was confirmed.
  private confirmedAt?: number;
  private pointsSuspended = false;
  private readonly extendedReconnectBackoff: boolean;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private keepAliveTimer?: ReturnType<typeof setTimeout>;
  private keepaliveSec = TWITCH_HERMES_KEEPALIVE_DEFAULT_SEC;
  private stopped = true;
  private readonly clientId: string;
  private readonly createWebSocket: WebSocketFactory;
  private readonly getAuthToken: TwitchChannelPointsPushDeps["getAuthToken"];
  private readonly observePlayback?: TwitchChannelPointsPushDeps["observePlayback"];
  private readonly resolveUserId: TwitchChannelPointsPushDeps["resolveUserId"];
  private readonly scheduleReconnect: NonNullable<TwitchChannelPointsPushDeps["scheduleReconnect"]>;
  private readonly cancelReconnect: NonNullable<TwitchChannelPointsPushDeps["cancelReconnect"]>;
  private readonly scheduleKeepAlive: NonNullable<TwitchChannelPointsPushDeps["scheduleKeepAlive"]>;
  private readonly cancelKeepAlive: NonNullable<TwitchChannelPointsPushDeps["cancelKeepAlive"]>;
  private readonly now: () => number;
  private readonly diagnostics = new PendingDiscoverySignalDiagnostics();

  constructor(deps: TwitchChannelPointsPushDeps) {
    this.createWebSocket = deps.createWebSocket;
    this.getAuthToken = deps.getAuthToken;
    this.observePlayback = deps.observePlayback;
    this.resolveUserId = deps.resolveUserId;
    this.extendedReconnectBackoff = deps.extendedReconnectBackoff ?? false;
    this.clientId = deps.clientId ?? DEFAULT_TWITCH_CLIENT_ID;
    this.scheduleReconnect =
      deps.scheduleReconnect ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancelReconnect = deps.cancelReconnect ?? ((timer) => clearTimeout(timer));
    this.scheduleKeepAlive =
      deps.scheduleKeepAlive ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancelKeepAlive = deps.cancelKeepAlive ?? ((timer) => clearTimeout(timer));
    this.now = deps.now ?? (() => Date.now());
  }

  // Whether claim notices are being delivered: the channel-points topic is
  // subscribed for a claim owner. A topic followed only for watch streaks
  // delivers no claims, so it must not stand in for claim polling.
  get claimsSubscribed(): boolean {
    const topic = this.pointsTopic();
    return (
      this.owners.onClaimAvailable !== undefined
      && topic !== undefined
      && this.subscriptions.get(topic)?.confirmed === true
    );
  }

  get pointsAvailable(): boolean {
    return !this.pointsSuspended;
  }

  // Starts the connection, or updates what a running one follows. A callback
  // alone follows only the channel-points topic.
  async start(
    owners: ChannelPointsPushOwners | ((notice: ChannelPointsClaimNotice) => void),
  ): Promise<void> {
    const next = typeof owners === "function" ? { onClaimAvailable: owners } : owners;
    if (
      next.playback?.channelId !== this.owners.playback?.channelId
      || next.raid?.channelId !== this.owners.raid?.channelId
      || extensionBroadcastTopic(next) !== extensionBroadcastTopic(this.owners)
      // A renewed extension JWT may be accepted where an expired one was not.
      || next.extensionBroadcast?.token !== this.owners.extensionBroadcast?.token
    )
      this.refusedTopics.clear();
    this.owners = next;
    if (!this.stopped) {
      if (this.ws && this.authenticated) this.syncTopics(this.ws);
      return;
    }
    this.stopped = false;
    await this.connect();
  }

  drainEvents(): DiagnosticEvent[] {
    return this.diagnostics.drain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearReconnect();
    this.closeCurrentSocket();
    this.reconnectAttempt = 0;
    this.failedAttempts = 0;
    this.confirmedAt = undefined;
    this.authToken = undefined;
    this.userId = undefined;
    this.owners = {};
    this.refusedTopics.clear();
    this.pointsSuspended = false;
    await this.closing;
  }

  private async connect(): Promise<void> {
    if (this.closing) await this.closing;
    if (this.stopped) return;

    let token: string | undefined;
    try {
      token = await this.getAuthToken();
    } catch (error) {
      this.log(
        "warn",
        `Failed to read the Twitch channel-points auth token: ${errorMessage(error)}`,
      );
      this.scheduleNextReconnect();
      return;
    }
    if (this.stopped) return;
    if (typeof token !== "string" || token === "") {
      this.log("debug", "Twitch channel-points push is missing an auth token");
      this.scheduleNextReconnect();
      return;
    }
    this.authToken = token;

    try {
      const userId = (await this.resolveUserId())?.trim();
      if (this.stopped) return;
      this.userId = userId || undefined;
    } catch (error) {
      this.log(
        "warn",
        `Failed to resolve the Twitch channel-points user id: ${errorMessage(error)}`,
      );
      // Only the channel-points topic needs the id; the channel topics go on without it.
      if (
        this.wantsPointsTopic()
        || (!this.owners.playback && !this.owners.raid && !this.owners.extensionBroadcast)
      ) {
        this.scheduleNextReconnect();
        return;
      }
      if (this.stopped) return;
      this.userId = undefined;
    }

    const url = `wss://hermes.twitch.tv/v1?clientId=${this.clientId}`;
    let ws: WebSocketLike;
    try {
      ws = this.createWebSocket(url);
    } catch (error) {
      this.log("warn", `Failed to open Twitch channel-points WebSocket: ${errorMessage(error)}`);
      this.scheduleNextReconnect();
      return;
    }
    this.ws = ws;
    this.keepaliveSec = TWITCH_HERMES_KEEPALIVE_DEFAULT_SEC;
    this.resetSilenceTimeout();
    this.log("debug", "Opening Twitch channel-points push connection");

    ws.addEventListener("message", (event) => {
      if (!this.isCurrent(ws)) return;
      this.handleMessage(ws, event);
    });
    ws.addEventListener("close", () => {
      if (!this.isCurrent(ws)) return;
      this.ws = undefined;
      this.clearKeepAlive();
      this.clearHandshakeState();
      this.log("debug", "Twitch channel-points push connection closed");
      this.scheduleNextReconnect();
    });
  }

  private isCurrent(ws: WebSocketLike): boolean {
    return !this.stopped && ws === this.ws;
  }

  private handleMessage(ws: WebSocketLike, event: { data?: unknown }): void {
    const frame = parseFrame(event.data);
    if (!frame) {
      this.log("debug", "Ignored malformed Twitch channel-points push frame");
      return;
    }

    switch (frame.type) {
      case "welcome":
        this.handleWelcome(ws, frame);
        return;
      case "keepalive":
        this.resetSilenceTimeout();
        return;
      case "authenticateResponse":
        this.handleAuthenticateResponse(ws, frame);
        return;
      case "subscribeResponse":
        this.handleSubscribeResponse(frame);
        return;
      case "unsubscribeResponse":
        return;
      case "notification":
        this.handleNotification(frame);
        return;
      case "subscriptionRevocation":
        this.handleRevocation(ws, frame);
        return;
      default:
        this.log("debug", "Ignored Twitch channel-points push frame");
        return;
    }
  }

  private handleWelcome(ws: WebSocketLike, frame: HermesFrame): void {
    this.keepaliveSec = readKeepaliveSec(frame.welcome);
    this.resetSilenceTimeout();
    const token = this.authToken;
    if (typeof token !== "string" || token === "") {
      this.log("debug", "Twitch channel-points push is missing an auth token");
      this.closeCurrentSocket();
      this.scheduleNextReconnect();
      return;
    }
    const id = crypto.randomUUID();
    this.pendingAuthId = id;
    this.safeSend(ws, {
      type: "authenticate",
      id,
      authenticate: { token },
      timestamp: new Date().toISOString(),
    });
  }

  private handleAuthenticateResponse(ws: WebSocketLike, frame: HermesFrame): void {
    const response = frame.authenticateResponse;
    if (!isRecord(response)) {
      this.log("debug", "Ignored malformed Twitch channel-points push frame");
      return;
    }
    if (frame.parentId !== this.pendingAuthId) return;
    if (response.result !== "ok") {
      this.log("debug", "Twitch channel-points push authenticate was not ok");
      this.closeCurrentSocket();
      this.scheduleNextReconnect();
      return;
    }

    if (this.wantsPointsTopic() && !this.userId) {
      this.log("debug", "Twitch channel-points push is missing a user id");
      this.closeCurrentSocket();
      this.scheduleNextReconnect();
      return;
    }
    this.authenticated = true;
    this.syncTopics(ws);
  }

  private wantsPointsTopic(): boolean {
    return Boolean(
      this.owners.onClaimAvailable || this.owners.onWatchStreakEarned || this.owners.onPointsEarned,
    );
  }

  private pointsTopic(): string | undefined {
    return this.wantsPointsTopic() && this.userId
      ? `${TWITCH_CHANNEL_POINTS_TOPIC_PREFIX}${this.userId}`
      : undefined;
  }

  private wantedTopics(): string[] {
    const topics: string[] = [];
    const points = this.pointsTopic();
    if (points) topics.push(points);
    const playback = this.owners.playback;
    if (playback && /^\d{1,20}$/.test(playback.channelId)) {
      const topic = `${TWITCH_PLAYBACK_TOPIC_PREFIX}${playback.channelId}`;
      if (!this.refusedTopics.has(topic)) topics.push(topic);
    }
    const raid = this.owners.raid;
    if (raid && TWITCH_ID.test(raid.channelId)) {
      const topic = `${TWITCH_RAID_TOPIC_PREFIX}${raid.channelId}`;
      if (!this.refusedTopics.has(topic)) topics.push(topic);
    }
    const broadcast = extensionBroadcastTopic(this.owners);
    if (broadcast && !this.refusedTopics.has(broadcast)) topics.push(broadcast);
    return topics;
  }

  // Subscribes what the owners want before leaving what they no longer do, so
  // switching the watched channel never leaves a gap.
  private syncTopics(ws: WebSocketLike): void {
    const wanted = this.wantedTopics();
    for (const topic of wanted) {
      if (this.subscriptions.has(topic)) continue;
      const subscription: TopicSubscription = {
        topic,
        id: crypto.randomUUID(),
        frameId: crypto.randomUUID(),
        confirmed: false,
      };
      this.subscriptions.set(topic, subscription);
      this.safeSend(ws, {
        type: "subscribe",
        id: subscription.frameId,
        subscribe:
          topic.startsWith(TWITCH_EXTENSION_BROADCAST_TOPIC_PREFIX)
          && this.owners.extensionBroadcast
            ? {
                id: subscription.id,
                type: "extension",
                extension: { topic, token: this.owners.extensionBroadcast.token },
              }
            : { id: subscription.id, type: "pubsub", pubsub: { topic } },
        timestamp: new Date().toISOString(),
      });
    }
    for (const [topic, subscription] of this.subscriptions) {
      if (wanted.includes(topic)) continue;
      this.subscriptions.delete(topic);
      this.safeSend(ws, {
        type: "unsubscribe",
        id: crypto.randomUUID(),
        unsubscribe: { id: subscription.id },
        timestamp: new Date().toISOString(),
      });
    }
  }

  private handleSubscribeResponse(frame: HermesFrame): void {
    const subscription = [...this.subscriptions.values()].find(
      (candidate) => candidate.frameId === frame.parentId,
    );
    if (!subscription) return;
    const response = frame.subscribeResponse;
    const confirmed = isRecord(response) ? response.subscription : undefined;
    if (
      !isRecord(response)
      || response.result !== "ok"
      || !isRecord(confirmed)
      || confirmed.id !== subscription.id
    ) {
      const label = watchedChannelTopicLabel(subscription.topic);
      if (label) {
        // The watched channel's topics are a bonus: a refusal leaves their
        // work to the periodic checks and keeps the claims topic up.
        this.subscriptions.delete(subscription.topic);
        this.refusedTopics.add(subscription.topic);
        const code =
          isRecord(response)
          && typeof response.errorCode === "string"
          && /^[A-Z0-9_]{1,16}$/.test(response.errorCode)
            ? ` (${response.errorCode})`
            : "";
        // Joining raids is opt-in and has no other source, so it is told once.
        if (subscription.topic.startsWith(TWITCH_RAID_TOPIC_PREFIX) && !this.raidRefusalReported) {
          this.raidRefusalReported = true;
          this.log("warn", `Twitch refused its raid events${code}, so raids are not joined`);
          return;
        }
        this.log("debug", `${label} subscribe was not ok${code}`);
        return;
      }
      this.log("debug", "Twitch channel-points push subscribe was not ok");
      this.closeCurrentSocket();
      this.scheduleNextReconnect();
      return;
    }
    subscription.confirmed = true;
    const pointsConfirmed = subscription.topic === this.pointsTopic();
    if (pointsConfirmed) this.pointsSuspended = false;
    if (pointsConfirmed || !this.extendedReconnectBackoff || !this.wantsPointsTopic()) {
      this.failedAttempts = 0;
      this.confirmedAt ??= this.now();
    }
    const label = watchedChannelTopicLabel(subscription.topic) ?? "Twitch channel-points push";
    this.log("debug", `${label} subscribed to ${subscription.topic}`);
  }

  // Hermes revokes a subscription it no longer honours, such as an extension
  // topic whose JWT expired. Subscribe it again with the owners' current state.
  private handleRevocation(ws: WebSocketLike, frame: HermesFrame): void {
    const revocation = frame.subscriptionRevocation;
    const id =
      isRecord(revocation) && isRecord(revocation.subscription)
        ? revocation.subscription.id
        : undefined;
    const subscription = [...this.subscriptions.values()].find((candidate) => candidate.id === id);
    if (!subscription) return;
    this.subscriptions.delete(subscription.topic);
    this.log("debug", `Hermes revoked the subscription to ${subscription.topic}`);
    if (this.authenticated) this.syncTopics(ws);
  }

  private handleNotification(frame: HermesFrame): void {
    const notification = frame.notification;
    if (!isRecord(notification)) {
      this.log("debug", "Ignored malformed Twitch channel-points push frame");
      return;
    }
    const subscriptionId = isRecord(notification.subscription)
      ? notification.subscription.id
      : undefined;
    const subscription = [...this.subscriptions.values()].find(
      (candidate) => candidate.confirmed && candidate.id === subscriptionId,
    );
    if (!subscription) {
      this.log("debug", "Ignored Twitch channel-points push notification");
      return;
    }
    if (subscription.topic.startsWith(TWITCH_PLAYBACK_TOPIC_PREFIX)) {
      this.handlePlaybackNotification(
        subscription.topic.slice(TWITCH_PLAYBACK_TOPIC_PREFIX.length),
        notification.pubsub,
      );
      return;
    }
    if (subscription.topic.startsWith(TWITCH_RAID_TOPIC_PREFIX)) {
      this.handleRaidNotification(
        subscription.topic.slice(TWITCH_RAID_TOPIC_PREFIX.length),
        notification.pubsub,
      );
      return;
    }
    if (subscription.topic.startsWith(TWITCH_EXTENSION_BROADCAST_TOPIC_PREFIX)) {
      this.handleExtensionBroadcast(subscription.topic, notification.pubsub);
      return;
    }
    const inner = parsePubsub(notification.pubsub);
    if (!inner) {
      this.log("debug", "Ignored malformed Twitch channel-points push frame");
      return;
    }
    const data = inner.data;
    const userId = subscription.topic.slice(TWITCH_CHANNEL_POINTS_TOPIC_PREFIX.length);
    // First, as every points event may carry one, whatever else it says.
    const balance = pointsBalanceNotice(data, userId);
    if (balance) {
      try {
        this.owners.onBalance?.(balance);
      } catch (error) {
        this.log("warn", `Twitch points balance callback failed: ${errorMessage(error)}`);
      }
    }
    // Before the streak branch, which returns: a streak payout is a gain too.
    const points = pointsEarnedNotice(inner.type, data, userId);
    if (points) {
      try {
        this.owners.onPointsEarned?.(points);
      } catch (error) {
        this.log("warn", `Twitch points callback failed: ${errorMessage(error)}`);
      }
    }
    const streak = watchStreakNotice(inner.type, data, userId);
    if (streak) {
      this.log("debug", `Twitch reported a watch-streak payout on channel ${streak.channelId}`);
      try {
        this.owners.onWatchStreakEarned?.(streak);
      } catch (error) {
        this.log("warn", `Twitch watch-streak callback failed: ${errorMessage(error)}`);
      }
      return;
    }
    const claim = isRecord(data) ? data.claim : undefined;
    if (
      !this.owners.onClaimAvailable
      || inner.type !== "claim-available"
      || !isRecord(claim)
      || typeof claim.id !== "string"
      || claim.id.length === 0
      || typeof claim.channel_id !== "string"
      || claim.channel_id.length === 0
    ) {
      this.log(
        "debug",
        `Ignored Twitch channel-points push notification${describePointsEvent(inner.type, data)}`,
      );
      return;
    }
    try {
      this.owners.onClaimAvailable?.({ claimId: claim.id, channelId: claim.channel_id });
    } catch (error) {
      this.log("warn", `Twitch channel-points push claim callback failed: ${errorMessage(error)}`);
    }
  }

  // Only the message type is read. Viewer counts and commercials arrive every
  // few seconds and are dropped without a diagnostic.
  private handlePlaybackNotification(channelId: string, pubsub: unknown): void {
    const playback = this.owners.playback;
    if (!playback || playback.channelId !== channelId) return;
    const type = parsePubsub(pubsub)?.type;
    if (type !== "stream-up" && type !== "stream-down") return;
    try {
      this.observePlayback?.({ type, channelId });
      playback.onNotice({ type, channelId });
    } catch (error) {
      this.log("warn", `Twitch playback push callback failed: ${errorMessage(error)}`);
    }
  }

  // An update repeats about once a second through the countdown, so it leaves no
  // diagnostic. A message that is malformed, or names another channel, is dropped.
  private handleRaidNotification(channelId: string, pubsub: unknown): void {
    const owner = this.owners.raid;
    if (!owner || owner.channelId !== channelId) return;
    const notice = raidNotice(parsePubsub(pubsub), channelId);
    if (!notice) return;
    try {
      owner.onNotice(notice);
    } catch (error) {
      this.log("warn", `Twitch raid push callback failed: ${errorMessage(error)}`);
    }
  }

  // Reads only event names, from either `{event, payload}` or Twitch's
  // `{content: ["<message>", ...]}` wrapper around it. Payloads are never read
  // or logged.
  private handleExtensionBroadcast(topic: string, pubsub: unknown): void {
    const owner = this.owners.extensionBroadcast;
    if (!owner || extensionBroadcastTopic(this.owners) !== topic) return;
    const events = extensionBroadcastEvents(pubsub);
    if (events.length === 0) {
      this.log("debug", "Ignored an unrecognised Twitch Extension broadcast message");
      return;
    }
    for (const event of events) {
      try {
        owner.onEvent(event);
      } catch (error) {
        this.log("warn", `Twitch Extension broadcast callback failed: ${errorMessage(error)}`);
      }
    }
  }

  private safeSend(ws: WebSocketLike, frame: Record<string, unknown>): void {
    if (!this.isCurrent(ws) || ws.readyState !== WEBSOCKET_OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch (error) {
      this.log("warn", `Failed to send Twitch channel-points push frame: ${errorMessage(error)}`);
    }
  }

  private resetSilenceTimeout(): void {
    this.clearKeepAlive();
    const delayMs = 2 * this.keepaliveSec * 1000;
    let timer: ReturnType<typeof setTimeout>;
    timer = this.scheduleKeepAlive(() => {
      if (this.keepAliveTimer !== timer) return;
      this.keepAliveTimer = undefined;
      if (this.stopped || !this.ws) return;
      this.log("debug", "Twitch channel-points push keepalive timed out");
      this.closeCurrentSocket();
      this.scheduleNextReconnect();
    }, delayMs);
    this.keepAliveTimer = timer;
  }

  private scheduleNextReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    if (this.confirmedAt === undefined) this.failedAttempts += 1;
    // Never negative: a clock set back must not lengthen the wait.
    const heldMs = this.confirmedAt === undefined ? 0 : Math.max(0, this.now() - this.confirmedAt);
    this.confirmedAt = undefined;
    if (heldMs >= STABLE_CONNECTION_MS) this.reconnectAttempt = 0;
    this.reconnectAttempt += 1;
    const prolongedFailure =
      this.extendedReconnectBackoff && this.failedAttempts >= PUSH_FAILURE_THRESHOLD;
    if (prolongedFailure) this.pointsSuspended = true;
    const delayMs = prolongedFailure
      ? Math.min(
          PUSH_REPROBE_BASE_MS * 2 ** (this.failedAttempts - PUSH_FAILURE_THRESHOLD),
          PUSH_REPROBE_MAX_MS,
        )
      : // The time the connection held counts towards the wait, so one that
        // keeps dropping after 45 s is not kept down for another 30.
        Math.max(
          RECONNECT_BASE_MS,
          Math.min(RECONNECT_BASE_MS * 2 ** (this.reconnectAttempt - 1), RECONNECT_MAX_MS) - heldMs,
        );
    let timer: ReturnType<typeof setTimeout>;
    timer = this.scheduleReconnect(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = undefined;
      void this.connect();
    }, delayMs);
    this.reconnectTimer = timer;
  }

  private clearReconnect(): void {
    if (this.reconnectTimer === undefined) return;
    this.cancelReconnect(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer === undefined) return;
    this.cancelKeepAlive(this.keepAliveTimer);
    this.keepAliveTimer = undefined;
  }

  private clearHandshakeState(): void {
    this.pendingAuthId = undefined;
    this.authenticated = false;
    this.subscriptions.clear();
    this.refusedTopics.clear();
  }

  private closeCurrentSocket(): void {
    this.clearKeepAlive();
    this.clearHandshakeState();
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    try {
      const closed = ws.close();
      if (closed) {
        this.closing = closed
          .catch(() => undefined)
          .finally(() => {
            this.closing = undefined;
          });
      }
    } catch {
      // Closing is best-effort; stale callbacks are inert once ws is cleared.
    }
  }

  private log(level: "debug" | "warn", message: string): void {
    this.diagnostics.push({ category: "diagnostic", platform: "twitch", level, message });
  }
}

interface HermesFrame {
  type: string;
  parentId?: unknown;
  welcome?: unknown;
  authenticateResponse?: unknown;
  subscribeResponse?: unknown;
  notification?: unknown;
  subscriptionRevocation?: unknown;
}

function parseFrame(value: unknown): HermesFrame | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed) || typeof parsed.type !== "string") return undefined;
    return {
      type: parsed.type,
      parentId: parsed.parentId,
      welcome: parsed.welcome,
      authenticateResponse: parsed.authenticateResponse,
      subscribeResponse: parsed.subscribeResponse,
      notification: parsed.notification,
      subscriptionRevocation: parsed.subscriptionRevocation,
    };
  } catch {
    return undefined;
  }
}

function readKeepaliveSec(welcome: unknown): number {
  if (!isRecord(welcome)) return TWITCH_HERMES_KEEPALIVE_DEFAULT_SEC;
  const value = welcome.keepaliveSec;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : TWITCH_HERMES_KEEPALIVE_DEFAULT_SEC;
}

// The name a watched channel's topic has in the log, undefined for the viewer's
// channel-points topic.
function watchedChannelTopicLabel(topic: string): string | undefined {
  if (topic.startsWith(TWITCH_PLAYBACK_TOPIC_PREFIX)) return "Twitch playback push";
  if (topic.startsWith(TWITCH_RAID_TOPIC_PREFIX)) return "Twitch raid push";
  if (topic.startsWith(TWITCH_EXTENSION_BROADCAST_TOPIC_PREFIX))
    return "Twitch Extension broadcast";
  return undefined;
}

function extensionBroadcastTopic(owners: ChannelPointsPushOwners): string | undefined {
  const broadcast = owners.extensionBroadcast;
  if (
    !broadcast?.token
    || !/^\d{1,20}$/.test(broadcast.channelId)
    || !/^[a-z0-9]{1,64}$/.test(broadcast.extensionId)
  )
    return undefined;
  return `${TWITCH_EXTENSION_BROADCAST_TOPIC_PREFIX}${broadcast.channelId}-${broadcast.extensionId}-broadcast`;
}

function extensionBroadcastEvents(pubsub: unknown): string[] {
  const outer = parsePubsub(pubsub);
  if (!outer) return [];
  const messages = Array.isArray(outer.content)
    ? outer.content
        .slice(0, 10)
        .map((item) =>
          typeof item === "string" ? parsePubsub(item) : isRecord(item) ? item : undefined,
        )
    : [outer];
  return messages.flatMap((message) =>
    typeof message?.event === "string" && EXTENSION_BROADCAST_EVENT.test(message.event)
      ? [message.event]
      : [],
  );
}

const TWITCH_ID = /^\d{1,20}$/;
const RAID_ID = /^[A-Za-z0-9_-]{1,64}$/;
const RAID_NOTICES: Readonly<Record<string, RaidNotice["type"]>> = {
  raid_update_v2: "raid-update",
  raid_go_v2: "raid-over",
  raid_cancel_v2: "raid-over",
};

// The topic already names the channel that raids, so a payload that names one
// too has to agree with it.
function raidNotice(
  message: Record<string, unknown> | undefined,
  channelId: string,
): RaidNotice | undefined {
  const type =
    typeof message?.type === "string" && Object.hasOwn(RAID_NOTICES, message.type)
      ? RAID_NOTICES[message.type]
      : undefined;
  const raid = message?.raid;
  if (!type || !isRecord(raid)) return undefined;
  if (typeof raid.id !== "string" || !RAID_ID.test(raid.id)) return undefined;
  const source = raid.source_id;
  if (source !== undefined && source !== channelId) {
    // Compared as text only when it is a number: an object can throw here.
    if (typeof source !== "number" || String(source) !== channelId) return undefined;
  }
  return { type, raidId: raid.id, channelId };
}

// A points-earned event for WATCH_STREAK on `userId`'s topic. The channel must
// be a Twitch id, named consistently where the payload names it twice, and a
// user id in the payload must be the topic's own; anything else is not a
// payout this viewer can be credited with.
const POINTS_REASON = /^[A-Z0-9_]{1,64}$/;

function pointsEarnedNotice(
  type: unknown,
  data: unknown,
  userId: string,
): PointsEarnedNotice | undefined {
  if (type !== "points-earned" || !isRecord(data) || !TWITCH_ID.test(userId)) return undefined;
  const gain = isRecord(data.point_gain) ? data.point_gain : undefined;
  if (!gain || (gain.user_id !== undefined && gain.user_id !== userId)) return undefined;
  const channelId = gain.channel_id ?? data.channel_id;
  const amount = gain.total_points;
  const reason = typeof gain.reason_code === "string" ? gain.reason_code : "";
  if (
    typeof channelId !== "string"
    || !TWITCH_ID.test(channelId)
    || typeof amount !== "number"
    || !Number.isFinite(amount)
    || amount <= 0
  )
    return undefined;
  const stamped = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : Number.NaN;
  return {
    userId,
    channelId,
    reason: POINTS_REASON.test(reason) ? reason : "UNKNOWN",
    amount,
    at: Number.isFinite(stamped) ? stamped : Date.now(),
  };
}

function pointsBalanceNotice(data: unknown, userId: string): PointsBalanceNotice | undefined {
  const carried = isRecord(data) && isRecord(data.balance) ? data.balance : undefined;
  if (!carried || carried.user_id !== userId) return undefined;
  const channelId = carried.channel_id;
  const balance = twitchPointsBalance(carried.balance);
  if (typeof channelId !== "string" || !TWITCH_ID.test(channelId) || balance === undefined)
    return undefined;
  return { userId, channelId, balance };
}

function watchStreakNotice(
  type: unknown,
  data: unknown,
  userId: string,
): WatchStreakNotice | undefined {
  if (type !== "points-earned" || !isRecord(data) || !TWITCH_ID.test(userId)) return undefined;
  const gain = isRecord(data.point_gain) ? data.point_gain : undefined;
  if (gain?.reason_code !== "WATCH_STREAK") return undefined;
  const channels = [data.channel_id, gain.channel_id].filter((value) => value !== undefined);
  const channelId = channels[0];
  if (
    typeof channelId !== "string"
    || !TWITCH_ID.test(channelId)
    || channels.some((value) => value !== channelId)
  )
    return undefined;
  if (gain.user_id !== undefined && gain.user_id !== userId) return undefined;
  const stamped = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : Number.NaN;
  return { userId, channelId, at: Number.isFinite(stamped) ? stamped : Date.now() };
}

// What a points event was, for the diagnostic log: points-earned names the
// channel and why (WATCH, CLAIM, WATCH_STREAK, ...), which shows whether a
// watch is earning. Only the type, reason, channel id and point count.
function describePointsEvent(type: unknown, data: unknown): string {
  const safe = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
  const kind = safe(type);
  if (!kind) return "";
  if (kind !== "points-earned" || !isRecord(data)) return ` (${kind})`;
  const gain = isRecord(data.point_gain) ? data.point_gain : undefined;
  const reason = safe(gain?.reason_code) ?? "unknown reason";
  const channel = safe(data.channel_id) ?? safe(gain?.channel_id);
  const points = typeof gain?.total_points === "number" ? ` +${gain.total_points}` : "";
  return ` (points-earned: ${reason}${points}${channel ? ` on channel ${channel}` : ""})`;
}

function parsePubsub(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
