import type { DiscordWebhookTestResult } from "@lurkloot/shared/messages";
import type { EngineSettings } from "@lurkloot/shared/models";
import { abortableDelay } from "../core/abort";
import {
  buildDiscordWebhookMessage,
  type DiscordDeliveryOutcome,
  type EngineNotification,
  postDiscordWebhook,
} from "../core/discordWebhook";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundHostPorts, TestingPorts } from "./hostPorts";
import type { ControllerCalls } from "./types";

// Discord webhook delivery (#1214), on hosts that declare the discordWebhook
// capability and pass the webhook port. This module owns everything it keeps
// (the queue, the deduplication keys, the rejected-webhook latch, the pause and
// the request window), all in memory: a restart starts clean.
//
// Locks: an alert is queued synchronously, so emitNotifications can queue
// under the tick's state lock like any other publication. Requests start only
// from flushDiscordNotifications, which callers run with no lock held.
//
// Bounds, so a failure that persists stops costing requests:
// - a webhook Discord rejects as gone (401, 403, 404) is not used again until
//   the URL changes or a test message succeeds;
// - a rate limit or an outage pauses delivery, and alerts that arrive while it
//   is paused are dropped, not queued. An outage's pause doubles with each one
//   in a row, up to an hour, and a delivered message resets it;
// - at most QUEUE_LIMIT alerts wait, and at most REQUEST_LIMIT requests go out
//   in any REQUEST_WINDOW_MS;
// - an alert with a key is sent once per DEDUPE_TTL_MS, because a tick that is
//   rolled back after it emitted its notifications emits them again next tick.

export const DISCORD_QUEUE_LIMIT = 10;
export const DISCORD_REQUEST_LIMIT = 30;
export const DISCORD_REQUEST_WINDOW_MS = 10 * 60_000;
export const DISCORD_DEDUPE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 2_000;
// A rate limit that asks for longer than this is a pause, not a retry.
const SHORT_RETRY_AFTER_MS = 5_000;
const MIN_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
const OUTAGE_PAUSE_MS = 60_000;

export function discordOutagePauseMs(outagesInARow: number): number {
  return Math.min(OUTAGE_PAUSE_MS * 2 ** Math.max(outagesInARow - 1, 0), MAX_PAUSE_MS);
}

type DropReason = "queue full" | "paused" | "request limit";

interface QueuedNotification {
  url: string;
  notification: EngineNotification;
}

function failureLabel(outcome: DiscordDeliveryOutcome): string {
  switch (outcome.kind) {
    case "timeout":
      return "timed out";
    case "network":
      return "network error";
    case "unavailable":
      return `status=${outcome.status}`;
    default:
      return outcome.kind;
  }
}

export function createDiscordWebhook<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<ControllerCalls<S>, "diagnosticEvent" | "trackBackgroundWork" | "tr">,
): Pick<
  ControllerCalls<S>,
  | "queueDiscordNotification"
  | "flushDiscordNotifications"
  | "sendDiscordWebhookTest"
  | "abortDiscordDeliveries"
> {
  const { diagnosticEvent, trackBackgroundWork, tr } = lateBound(calls);
  const webhook = ports.capabilities.discordWebhook ? ports.webhook : undefined;
  const wait: NonNullable<TestingPorts["wait"]> = ports.testing?.wait ?? abortableDelay;

  const queue: QueuedNotification[] = [];
  const sentKeys = new Map<string, number>();
  const requestTimes: number[] = [];
  const dropped = new Map<DropReason, number>();
  // The webhook URL Discord said is gone.
  let rejectedUrl: string | undefined;
  let pausedUntil = 0;
  let outagesInARow = 0;
  let draining: Promise<void> | undefined;
  let abort = new AbortController();

  function drop(reason: DropReason): void {
    dropped.set(reason, (dropped.get(reason) ?? 0) + 1);
  }

  function reportDropped(): void {
    if (dropped.size === 0) return;
    const total = [...dropped.values()].reduce((sum, count) => sum + count, 0);
    const reasons = [...dropped.keys()].join(", ");
    dropped.clear();
    diagnosticEvent(
      "warn",
      `Discord webhook dropped ${total} notification${total === 1 ? "" : "s"} (${reasons})`,
    );
  }

  function underRequestLimit(now: number): boolean {
    while (requestTimes.length > 0 && requestTimes[0]! <= now - DISCORD_REQUEST_WINDOW_MS)
      requestTimes.shift();
    return requestTimes.length < DISCORD_REQUEST_LIMIT;
  }

  // Seen within the TTL: a repeat is dropped and keeps the key alive, so an
  // alert re-emitted every tick is never sent twice in a row.
  function isDuplicate(key: string, now: number): boolean {
    for (const [seen, expiresAt] of sentKeys) if (expiresAt <= now) sentKeys.delete(seen);
    const duplicate = sentKeys.has(key);
    sentKeys.set(key, now + DISCORD_DEDUPE_TTL_MS);
    return duplicate;
  }

  function queueDiscordNotification(settings: EngineSettings, notification: EngineNotification) {
    const url = settings.notifications.discord.webhookUrl;
    if (!webhook || !url || lifecycleSlice.controllerShutdown || url === rejectedUrl) return;
    const now = Date.now();
    if (notification.key && isDuplicate(notification.key, now)) return;
    if (now < pausedUntil) drop("paused");
    else if (queue.length >= DISCORD_QUEUE_LIMIT) drop("queue full");
    else queue.push({ url, notification });
  }

  // Sends `notification` with up to MAX_ATTEMPTS requests, and applies what
  // Discord answered to the latch and the pause.
  async function deliver(item: QueuedNotification, signal: AbortSignal): Promise<void> {
    const message = buildDiscordWebhookMessage(item.notification);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (!underRequestLimit(Date.now())) {
        drop("request limit");
        return;
      }
      requestTimes.push(Date.now());
      const outcome = await postDiscordWebhook(webhook!.fetch, item.url, message, signal);
      const last = attempt === MAX_ATTEMPTS;
      switch (outcome.kind) {
        case "aborted":
        case "invalid_webhook":
          return;
        case "delivered":
          outagesInARow = 0;
          diagnosticEvent(
            "debug",
            `Discord webhook delivered a notification (status=${outcome.status}, attempt=${attempt})`,
          );
          return;
        case "forbidden":
          rejectedUrl = item.url;
          diagnosticEvent(
            "warn",
            `Discord webhook rejected the notification and will not be used until its URL changes or a test message succeeds (status=${outcome.status})`,
          );
          return;
        case "rejected":
          diagnosticEvent(
            "warn",
            `Discord webhook rejected the notification (status=${outcome.status})`,
          );
          return;
        case "rate_limited":
          if (!last && outcome.retryAfterMs <= SHORT_RETRY_AFTER_MS) {
            await wait(outcome.retryAfterMs, signal);
            continue;
          }
          pause(Math.min(Math.max(outcome.retryAfterMs, MIN_PAUSE_MS), MAX_PAUSE_MS));
          diagnosticEvent(
            "warn",
            `Discord webhook is rate limited; notifications are paused for ${Math.round(
              (pausedUntil - Date.now()) / 1000,
            )}s`,
          );
          return;
        case "unavailable":
        case "network":
        case "timeout":
          if (!last) {
            await wait(RETRY_DELAY_MS, signal);
            continue;
          }
          outagesInARow += 1;
          pause(discordOutagePauseMs(outagesInARow));
          diagnosticEvent(
            "warn",
            `Discord webhook delivery failed after ${attempt} attempts (${failureLabel(
              outcome,
            )}); notifications are paused for ${discordOutagePauseMs(outagesInARow) / 1000}s`,
          );
          return;
      }
    }
  }

  function pause(ms: number): void {
    pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  }

  async function drain(signal: AbortSignal): Promise<void> {
    while (queue.length > 0 && !signal.aborted) {
      const item = queue.shift()!;
      if (item.url === rejectedUrl) continue;
      if (Date.now() < pausedUntil) {
        drop("paused");
        continue;
      }
      await deliver(item, signal);
    }
  }

  // Starts sending what is queued, unless a drain is already running; that one
  // takes the new alerts too. Call it with no lock held. It does not wait.
  function flushDiscordNotifications(): void {
    reportDropped();
    if (!webhook || draining || queue.length === 0 || lifecycleSlice.controllerShutdown) return;
    const signal = abort.signal;
    const run = drain(signal).finally(() => {
      draining = undefined;
      reportDropped();
      // Alerts queued after the loop checked last.
      if (queue.length > 0 && !signal.aborted) flushDiscordNotifications();
    });
    draining = run;
    trackBackgroundWork(run);
  }

  // The settings view's Send test. One request, no retry, past the latch and
  // the pause but not the request limit. A success clears the latch.
  async function sendDiscordWebhookTest(): Promise<DiscordWebhookTestResult> {
    if (!webhook || lifecycleSlice.controllerShutdown)
      return { ok: false, reason: "not_configured" };
    const settings = await ports.storage.loadSettings();
    const url = settings.notifications.discord.webhookUrl;
    if (!url) return { ok: false, reason: "not_configured" };
    const now = Date.now();
    if (!underRequestLimit(now)) {
      return {
        ok: false,
        reason: "rate_limited",
        retryAfterSeconds: Math.ceil((requestTimes[0]! + DISCORD_REQUEST_WINDOW_MS - now) / 1000),
      };
    }
    requestTimes.push(now);
    const outcome = await postDiscordWebhook(
      webhook.fetch,
      url,
      buildDiscordWebhookMessage({
        kind: "test",
        title: await tr("notificationDiscordTestTitle"),
        message: await tr("notificationDiscordTestMessage"),
      }),
      abort.signal,
    );
    switch (outcome.kind) {
      case "delivered":
        if (rejectedUrl === url) rejectedUrl = undefined;
        pausedUntil = 0;
        outagesInARow = 0;
        diagnosticEvent(
          "info",
          `Discord webhook test message delivered (status=${outcome.status})`,
        );
        return { ok: true };
      case "forbidden":
        rejectedUrl = url;
        diagnosticEvent(
          "warn",
          `Discord webhook test message was rejected; the webhook will not be used until its URL changes or a test message succeeds (status=${outcome.status})`,
        );
        return { ok: false, reason: "forbidden", status: outcome.status };
      case "rate_limited": {
        const retryAfterSeconds = Math.ceil(outcome.retryAfterMs / 1000);
        diagnosticEvent(
          "warn",
          `Discord webhook test message was rate limited (retry after ${retryAfterSeconds}s)`,
        );
        return { ok: false, reason: "rate_limited", status: 429, retryAfterSeconds };
      }
      case "rejected":
      case "unavailable":
        diagnosticEvent("warn", `Discord webhook test message failed (status=${outcome.status})`);
        return { ok: false, reason: outcome.kind, status: outcome.status };
      case "network":
      case "timeout":
        diagnosticEvent("warn", `Discord webhook test message failed (${failureLabel(outcome)})`);
        return { ok: false, reason: outcome.kind };
      case "invalid_webhook":
        return { ok: false, reason: "invalid_webhook" };
      case "aborted":
        return { ok: false, reason: "network" };
    }
  }

  // Shutdown and host reset: what is queued is dropped and a request in flight
  // is aborted. Delivery can start again afterwards (a reset keeps running).
  function abortDiscordDeliveries(reason: string): void {
    queue.length = 0;
    dropped.clear();
    abort.abort(new Error(reason));
    abort = new AbortController();
  }

  return {
    queueDiscordNotification,
    flushDiscordNotifications,
    sendDiscordWebhookTest,
    abortDiscordDeliveries,
  };
}
