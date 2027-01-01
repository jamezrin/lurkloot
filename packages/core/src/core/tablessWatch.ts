import type { ChannelCandidate, Platform } from "@lurkloot/shared/models";
import type { DiagnosticEvent, EventEmitter } from "@lurkloot/shared/events";

// Persistent sockets/timers can produce diagnostics between controller
// operations. Keep a small bounded FIFO so those events are reported by the
// next operation without retaining an old operation's collector indefinitely.
export const MAX_PENDING_WATCHER_DIAGNOSTICS = 250;

export class PendingWatcherDiagnostics {
  private readonly events: DiagnosticEvent[] = [];
  readonly emit: EventEmitter = (event) => {
    if (event.category === "diagnostic") this.push(event);
  };

  // Stamped now, not when drained: polls between controller operations (the
  // HLS timer) would otherwise all carry the time of the next drain.
  push(event: DiagnosticEvent & { emittedAt?: string }): void {
    if (this.events.length >= MAX_PENDING_WATCHER_DIAGNOSTICS) this.events.shift();
    this.events.push({
      ...event,
      emittedAt: event.emittedAt ?? new Date().toISOString(),
    } as DiagnosticEvent);
  }

  drain(): DiagnosticEvent[] {
    return this.events.splice(0);
  }
}

// Result of one watch-heartbeat cycle. `ok` is whether the watch signal was
// accepted (drop progress should advance); `live: false` tells the scheduler the
// channel went offline so it can re-evaluate; `message` is surfaced to the log.
// `streamEnded` asks for that check now, once per watch, instead of at the next
// poll. A watcher sets it when its platform has nothing else that reports the
// end of a stream.
export interface HeartbeatResult {
  ok: boolean;
  live?: boolean;
  streamEnded?: boolean;
  message?: string;
}

// Auth/identity the watcher needs that the adapter cannot infer on its own. The
// Twitch minute-watched event must carry the viewer's own user id.
export interface WatchContext {
  userId?: string;
}

// A per-platform driver that earns drop progress for the currently-selected
// channel without a video tab. Twitch's HLS watcher requests new media-segment
// headers about every 10 seconds and keeps the Spade beacon as auxiliary
// telemetry; older Twitch strategies still send one watch event per tick. Kick
// keeps a viewer WebSocket. Its tick writes one overdue handshake or ping and
// a watch event when one is due, reports healthy only when that watch write
// landed on an open socket, and reconnects when the socket is down. A hard
// socket error is reported by one tick and retried by the next, so the CLI can
// recover. A browser host falls back to a tab once the unhealthy ticks reach its
// configured limit, which can be the first one.
export interface TablessWatchController {
  readonly platform: Platform;
  // URL of the channel currently being watched, if any. Used to detect when the
  // scheduler has switched targets so the watcher can restart.
  readonly channelUrl: string | undefined;
  // Begin (or switch to) watching the channel. Idempotent for the same channel.
  start(channel: ChannelCandidate, context: WatchContext): Promise<void>;
  // Run one heartbeat cycle and report health.
  tick(context: WatchContext): Promise<HeartbeatResult>;
  // One watch poll that does not commit minute health. The watch alarm calls
  // this when it wakes before the heartbeat is due, so a suspended runtime
  // still requests new segments. It reuses what the last heartbeat (or
  // `prime`) resolved and does no channel lookup of its own. Watchers with
  // nothing to do between health commits omit it; while a published watcher has
  // it, the watch job runs every 30 seconds instead of every minute.
  sustain?(): Promise<void>;
  // One watch poll for a watch that just started, whose first heartbeat is a
  // minute away. The coordinator asks for it once, after it published a new
  // context, and does not wait for it. It commits no health and credits no
  // channel points, and a poll that fails leaves the watcher as `start` did, so
  // the first heartbeat finds nothing of it. A heartbeat, a switch and a stop
  // supersede it. Only watchers with `sustain` have it: Kick's `start` already
  // connects, and a strategy that sends one event per minute has nothing to
  // send before the first minute has passed.
  prime?(): Promise<void>;
  // Transfer diagnostics emitted by persistent callbacks/timers since the last
  // controller operation. Draining is destructive and preserves causal order.
  drainEvents(): DiagnosticEvent[];
  // Stop watching and release any persistent connection.
  stop(): Promise<void>;
}
