import type { NotificationSetupProblem, NotificationTestResult } from "@lurkloot/shared/messages";
import type { EngineSettings } from "@lurkloot/shared/models";
import { abortableDelay } from "../core/abort";
import { NOTIFICATION_ADAPTERS } from "../notifications/registry";
import type {
  ConfiguredChannel,
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
  NotificationStillWanted,
} from "../notifications/types";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundHostPorts, TestingPorts } from "./hostPorts";
import type { ControllerCalls } from "./types";

// The one owner of alert delivery (#1214). Every alert the engine raises goes
// through notify(): the host's OS notification first, as a fixed step, then,
// on hosts that declare the notificationChannels capability and pass the
// notifications port, every channel adapter whose setup is valid
// (notifications/types.ts). This module owns everything it keeps (the queues,
// the deduplication keys, the unauthorized latches, the pauses and the request
// windows), per channel and in memory only: a restart starts clean.
//
// Locks: an alert is queued synchronously, so emitNotifications can queue
// under the tick's state lock like any other publication. Requests start only
// from flushNotifications, which callers run with no lock held. Each channel
// drains on its own, so a slow channel never holds up another.
//
// Bounds, per channel, so a failure that persists stops costing requests:
// - a setup the service rejects as unauthorized is not used again until it
//   changes (the channel's identity) or a test message succeeds;
// - a rate limit or an outage pauses delivery, and alerts that arrive while it
//   is paused are dropped, not queued. An outage's pause doubles with each one
//   in a row, up to an hour, and a delivered message resets it;
// - at most QUEUE_LIMIT alerts wait, and at most REQUEST_LIMIT requests go out
//   in any REQUEST_WINDOW_MS;
// - an alert with a key is sent once per DEDUPE_TTL_MS, because a tick that is
//   rolled back after it emitted its notifications emits them again next tick.
//   The key is held only for an alert that is queued or was requested: one
//   dropped before any request (a pause, a full queue, the request limit, a
//   reset) gives its key back, so the tick that emits it again can send it.
//
// A standing alert is about something that can end, so it comes with a function
// that says whether it is still wanted. That is asked before every request, so
// an alert that waited in the queue, behind a pause or between two attempts is
// not sent once it no longer applies. It is raised once, so a channel that failed to deliver it, or
// dropped it, owes it until it is delivered, the service refuses it for good,
// or its raiser (problemAlerts.ts) forgets it. The raiser resends it, to the
// channels that owe it only. Retries back off per alert like an outage does,
// from a minute to an hour, and wait for the channel's own pause.

export const NOTIFICATION_QUEUE_LIMIT = 10;
export const NOTIFICATION_REQUEST_LIMIT = 30;
export const NOTIFICATION_REQUEST_WINDOW_MS = 10 * 60_000;
export const NOTIFICATION_DEDUPE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 2_000;
// A rate limit that asks for longer than this is a pause, not a retry.
const SHORT_RETRY_AFTER_MS = 5_000;
const MIN_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
const OUTAGE_PAUSE_MS = 60_000;

export function notificationOutagePauseMs(outagesInARow: number): number {
  return Math.min(OUTAGE_PAUSE_MS * 2 ** Math.max(outagesInARow - 1, 0), MAX_PAUSE_MS);
}

type DropReason = "queue full" | "paused" | "request limit";

interface QueuedNotification {
  channel: ConfiguredChannel;
  notification: EngineNotification;
  stillWanted?: NotificationStillWanted;
  // The reset generation the alert was raised in.
  generation: number;
}

interface OwedNotification {
  failures: number;
  retryAt: number;
  // Queued or being sent, so not due.
  sending: boolean;
}

// What the owner keeps for one adapter.
interface ChannelState {
  adapter: NotificationAdapter;
  queue: QueuedNotification[];
  sentKeys: Map<string, number>;
  requestTimes: number[];
  // The standing alerts it still owes, by key.
  owed: Map<string, OwedNotification>;
  dropped: Map<DropReason, number>;
  // The identity the service said is unauthorized.
  rejectedIdentity: string | undefined;
  pausedUntil: number;
  outagesInARow: number;
  draining: Promise<void> | undefined;
  // Counts Send tests started, so only the latest one's answer is applied.
  testGeneration: number;
}

const PROBLEM_LABELS: Record<NotificationSetupProblem, string> = {
  access: "check its credentials",
  destination: "check its destination",
  redirect: "its address redirects",
};

// Why a message was not delivered, for a diagnostic: the status, and what to
// check where the answer said it.
function failureLabel(outcome: NotificationDeliveryOutcome): string {
  switch (outcome.kind) {
    case "timeout":
      return "timed out";
    case "network":
      return "network error";
    case "unauthorized":
    case "rejected":
    case "unavailable":
      return [
        ...(outcome.status === undefined ? [] : [`status=${outcome.status}`]),
        ...(outcome.problem ? [PROBLEM_LABELS[outcome.problem]] : []),
      ].join(", ");
    default:
      return outcome.kind;
  }
}

export function createNotifications<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<ControllerCalls<S>, "diagnosticEvent" | "trackBackgroundWork" | "tr">,
  adapters: readonly NotificationAdapter[] = NOTIFICATION_ADAPTERS,
): Pick<
  ControllerCalls<S>,
  | "notify"
  | "flushNotifications"
  | "undeliveredNotification"
  | "resendNotification"
  | "restoreUndelivered"
  | "forgetUndelivered"
  | "testNotificationChannel"
  | "abortNotificationDeliveries"
> {
  const { diagnosticEvent, trackBackgroundWork, tr } = lateBound(calls);
  const port = ports.capabilities.notificationChannels ? ports.notifications : undefined;
  const wait: NonNullable<TestingPorts["wait"]> = ports.testing?.wait ?? abortableDelay;
  const channels = new Map<string, ChannelState>(
    adapters.map((adapter) => [
      adapter.id,
      {
        adapter,
        queue: [],
        sentKeys: new Map(),
        requestTimes: [],
        owed: new Map(),
        dropped: new Map(),
        rejectedIdentity: undefined,
        pausedUntil: 0,
        outagesInARow: 0,
        draining: undefined,
        testGeneration: 0,
      },
    ]),
  );
  let abort = new AbortController();
  // Bumped by every reset, so an alert raised before one is never sent after.
  let resetGeneration = 0;

  function drop(state: ChannelState, reason: DropReason): void {
    state.dropped.set(reason, (state.dropped.get(reason) ?? 0) + 1);
  }

  function reportDropped(state: ChannelState): void {
    if (state.dropped.size === 0) return;
    const total = [...state.dropped.values()].reduce((sum, count) => sum + count, 0);
    const reasons = [...state.dropped.keys()].join(", ");
    state.dropped.clear();
    diagnosticEvent(
      "warn",
      `${state.adapter.label} dropped ${total} notification${total === 1 ? "" : "s"} (${reasons})`,
    );
  }

  function underRequestLimit(state: ChannelState, now: number): boolean {
    const { requestTimes } = state;
    while (requestTimes.length > 0 && requestTimes[0]! <= now - NOTIFICATION_REQUEST_WINDOW_MS)
      requestTimes.shift();
    return requestTimes.length < NOTIFICATION_REQUEST_LIMIT;
  }

  // Seen within the TTL: a repeat is dropped and keeps the key alive, so an
  // alert re-emitted every tick is never sent twice in a row.
  function isDuplicate(state: ChannelState, key: string, now: number): boolean {
    const { sentKeys } = state;
    for (const [seen, expiresAt] of sentKeys) if (expiresAt <= now) sentKeys.delete(seen);
    if (!sentKeys.has(key)) return false;
    sentKeys.set(key, now + NOTIFICATION_DEDUPE_TTL_MS);
    return true;
  }

  // Gives back the key of an alert that was dropped before any request went
  // out for it, so it is not a duplicate when the engine raises it again.
  function forgetKey(state: ChannelState, { notification }: QueuedNotification): void {
    if (notification.key) state.sentKeys.delete(notification.key);
  }

  // The channel did not deliver a standing alert, and may later.
  function owe(
    state: ChannelState,
    {
      notification: { key },
      stillWanted,
    }: Pick<QueuedNotification, "notification" | "stillWanted">,
  ): void {
    if (!key || !stillWanted) return;
    const failures = (state.owed.get(key)?.failures ?? 0) + 1;
    state.owed.delete(key);
    state.owed.set(key, {
      failures,
      retryAt: Date.now() + notificationOutagePauseMs(failures),
      sending: false,
    });
    // Oldest first: one whose problem ended is never asked about again.
    if (state.owed.size > NOTIFICATION_QUEUE_LIMIT) state.owed.delete([...state.owed.keys()][0]!);
  }

  // Every attempt failed. Asked once more: a channel owes nothing that was
  // withdrawn during its last request.
  async function failed(state: ChannelState, item: QueuedNotification): Promise<void> {
    if ((await item.stillWanted?.()) === "obsolete") settled(state, item.notification);
    else owe(state, item);
  }

  function settled(state: ChannelState, { key }: EngineNotification): void {
    if (key) state.owed.delete(key);
  }

  // The service answers again, so what is owed need not wait out its back-off.
  function recovered(state: ChannelState): void {
    state.outagesInARow = 0;
    for (const owed of state.owed.values()) owed.retryAt = 0;
  }

  function pause(state: ChannelState, ms: number): void {
    state.pausedUntil = Math.max(state.pausedUntil, Date.now() + ms);
  }

  // Queues `notification` for every channel whose setup is valid. Synchronous
  // and sends nothing.
  function queueNotification(
    settings: EngineSettings,
    notification: EngineNotification,
    generation: number,
    stillWanted?: NotificationStillWanted,
  ): void {
    if (!port || lifecycleSlice.controllerShutdown || generation !== resetGeneration) return;
    const now = Date.now();
    for (const state of channels.values()) {
      const configured = state.adapter.configure(settings.notifications);
      if (!configured.ok || configured.channel.identity === state.rejectedIdentity) continue;
      if (notification.key && isDuplicate(state, notification.key, now)) continue;
      if (now < state.pausedUntil) {
        drop(state, "paused");
        owe(state, { notification, stillWanted });
      } else if (state.queue.length >= NOTIFICATION_QUEUE_LIMIT) {
        drop(state, "queue full");
        owe(state, { notification, stillWanted });
      } else {
        state.queue.push({ channel: configured.channel, notification, generation, stillWanted });
        if (notification.key)
          state.sentKeys.set(notification.key, now + NOTIFICATION_DEDUPE_TTL_MS);
      }
    }
  }

  // The single entry point for an alert: the OS notification, unchanged and
  // best-effort, then the channels. The caller flushes once no lock is held.
  async function notify(
    settings: EngineSettings,
    notification: EngineNotification,
    stillWanted?: NotificationStillWanted,
  ): Promise<void> {
    // Captured before the OS notification is awaited: a reset meanwhile drops
    // this alert instead of queueing it into the new generation.
    const generation = resetGeneration;
    // A rename during an await or retry must not change who earned this reward.
    const accountName = accountNameOf(notification);
    const sender = accountName ? { accountName } : {};
    if (notification.type !== "test") {
      try {
        await ports.events.notify({
          title: notification.title,
          message: notification.message,
          ...sender,
        });
      } catch {
        // Notification delivery is best-effort and must not fail scheduler ticks.
      }
    }
    queueNotification(settings, { ...notification, accountName }, generation, stillWanted);
  }

  // A host that names its account knows best: it says nothing when the sign-in
  // may be somebody else's by now. Without one, the alert's own name counts.
  function accountNameOf(notification: EngineNotification): string | undefined {
    const name = port?.accountName ? port.accountName() : notification.accountName;
    return name?.trim() || undefined;
  }

  function isDue(state: ChannelState, key: string): boolean {
    const owed = state.owed.get(key);
    return (
      owed !== undefined
      && !owed.sending
      && Date.now() >= Math.max(owed.retryAt, state.pausedUntil)
      && state.queue.length < NOTIFICATION_QUEUE_LIMIT
    );
  }

  function undeliveredNotification(key: string): { channels: string[]; due: boolean } {
    const owing = [...channels.values()].filter((state) => state.owed.has(key));
    return {
      channels: owing.map(({ adapter }) => adapter.id),
      due: owing.some((state) => isDue(state, key)),
    };
  }

  function resendNotification(
    settings: EngineSettings,
    notification: EngineNotification,
    stillWanted: NotificationStillWanted,
  ): void {
    const { key } = notification;
    if (!port || !key || lifecycleSlice.controllerShutdown) return;
    for (const state of channels.values()) {
      if (!isDue(state, key)) continue;
      const configured = state.adapter.configure(settings.notifications);
      // The setup was removed, or the service refused it for good meanwhile.
      if (!configured.ok || configured.channel.identity === state.rejectedIdentity) {
        state.owed.delete(key);
        continue;
      }
      state.owed.get(key)!.sending = true;
      state.queue.push({
        channel: configured.channel,
        notification: { ...notification, accountName: accountNameOf(notification) },
        generation: resetGeneration,
        stillWanted,
      });
    }
  }

  function restoreUndelivered(key: string, ids: readonly string[]): void {
    if (!port) return;
    for (const id of ids) {
      const state = channels.get(id);
      if (state && !state.owed.has(key))
        state.owed.set(key, { failures: 0, retryAt: 0, sending: false });
    }
  }

  function forgetUndelivered(key: string): void {
    for (const state of channels.values()) state.owed.delete(key);
  }

  // Sends one queued alert with up to MAX_ATTEMPTS requests, and applies what
  // the service answered to the latch and the pause.
  async function deliver(
    state: ChannelState,
    item: QueuedNotification,
    signal: AbortSignal,
  ): Promise<void> {
    const { label } = state.adapter;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const relevance = item.stillWanted ? await item.stillWanted() : "wanted";
      if (relevance !== "wanted") {
        if (relevance === "obsolete") settled(state, item.notification);
        else owe(state, item);
        diagnosticEvent("debug", `${label} did not send a notification (${relevance})`);
        return;
      }
      if (!underRequestLimit(state, Date.now())) {
        drop(state, "request limit");
        if (attempt === 1) forgetKey(state, item);
        owe(state, item);
        return;
      }
      state.requestTimes.push(Date.now());
      const outcome = await item.channel.notify(item.notification, { fetch: port!.fetch, signal });
      const last = attempt === MAX_ATTEMPTS;
      switch (outcome.kind) {
        case "aborted":
          forgetKey(state, item);
          owe(state, item);
          return;
        case "delivered":
          settled(state, item.notification);
          recovered(state);
          diagnosticEvent(
            "debug",
            `${label} delivered a notification (status=${outcome.status}, attempt=${attempt})`,
          );
          return;
        case "unauthorized":
          settled(state, item.notification);
          state.rejectedIdentity = item.channel.identity;
          diagnosticEvent(
            "warn",
            `${label} rejected the notification and will not be used until its setup changes or a test message succeeds (${failureLabel(outcome)})`,
          );
          return;
        case "rejected":
          settled(state, item.notification);
          diagnosticEvent("warn", `${label} rejected the notification (${failureLabel(outcome)})`);
          return;
        case "rate_limited":
          if (!last && outcome.retryAfterMs <= SHORT_RETRY_AFTER_MS) {
            await wait(outcome.retryAfterMs, signal);
            continue;
          }
          pause(state, Math.min(Math.max(outcome.retryAfterMs, MIN_PAUSE_MS), MAX_PAUSE_MS));
          await failed(state, item);
          diagnosticEvent(
            "warn",
            `${label} is rate limited; notifications are paused for ${Math.round(
              (state.pausedUntil - Date.now()) / 1000,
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
          state.outagesInARow += 1;
          pause(state, notificationOutagePauseMs(state.outagesInARow));
          await failed(state, item);
          diagnosticEvent(
            "warn",
            `${label} delivery failed after ${attempt} attempts (${failureLabel(
              outcome,
            )}); notifications are paused for ${notificationOutagePauseMs(state.outagesInARow) / 1000}s`,
          );
          return;
      }
    }
  }

  async function drain(state: ChannelState, signal: AbortSignal): Promise<void> {
    while (state.queue.length > 0 && !signal.aborted) {
      const item = state.queue.shift()!;
      if (item.generation !== resetGeneration) {
        forgetKey(state, item);
        owe(state, item);
        continue;
      }
      if (item.channel.identity === state.rejectedIdentity) {
        forgetKey(state, item);
        settled(state, item.notification);
        continue;
      }
      if (Date.now() < state.pausedUntil) {
        drop(state, "paused");
        forgetKey(state, item);
        owe(state, item);
        continue;
      }
      try {
        await deliver(state, item, signal);
      } catch (error) {
        // The wait before a retry was aborted, or nobody could say whether the
        // alert is still wanted.
        owe(state, item);
        throw error;
      }
    }
  }

  // Starts sending what one channel has queued, unless its drain is already
  // running; that one takes the new alerts too.
  function flushChannel(state: ChannelState): void {
    reportDropped(state);
    if (!port || state.draining || state.queue.length === 0 || lifecycleSlice.controllerShutdown)
      return;
    const run = drain(state, abort.signal).finally(() => {
      state.draining = undefined;
      reportDropped(state);
      // Alerts queued after the loop checked last. After a reset aborted this
      // drain too: what is queued now came later, and its flush found this
      // drain still running.
      if (state.queue.length > 0) flushChannel(state);
    });
    state.draining = run;
    trackBackgroundWork(run);
  }

  // Starts every channel's drain. Call it with no lock held. It does not wait.
  function flushNotifications(): void {
    for (const state of channels.values()) flushChannel(state);
  }

  // The settings view's Send test, for one channel. One request, no retry,
  // past the latch and the pause but not the request limit. A success clears
  // the latch and the pause. An unknown channel answers not_configured: the
  // extension forwards messages without checking them.
  async function testNotificationChannel(channelId: unknown): Promise<NotificationTestResult> {
    const state = typeof channelId === "string" ? channels.get(channelId) : undefined;
    if (!port || !state || lifecycleSlice.controllerShutdown)
      return { ok: false, reason: "not_configured" };
    const { label } = state.adapter;
    // Captured before the first await: a reset while the settings or the copy
    // load aborts this test, and a test started after it uses the new signal.
    const { signal } = abort;
    state.testGeneration += 1;
    const testGeneration = state.testGeneration;
    // A test another one has started after since is superseded: its answer is
    // returned but not applied, so it cannot overwrite the newer setup's state.
    const current = () => state.testGeneration === testGeneration;
    const settings = await ports.storage.loadSettings();
    const configured = state.adapter.configure(settings.notifications);
    if (!configured.ok) return { ok: false, reason: configured.reason };
    const { channel } = configured;
    const title = await tr("notificationTestTitle");
    const message = await tr("notificationTestMessage");
    if (signal.aborted) return { ok: false, reason: "network" };
    // Checked with no await before the request is recorded, so a drain or
    // another test that took the last slot meanwhile is counted.
    const now = Date.now();
    if (!underRequestLimit(state, now)) {
      return {
        ok: false,
        reason: "rate_limited",
        retryAfterSeconds: Math.ceil(
          (state.requestTimes[0]! + NOTIFICATION_REQUEST_WINDOW_MS - now) / 1000,
        ),
      };
    }
    state.requestTimes.push(now);
    const outcome = await channel.notify(
      { type: "test", title, message },
      { fetch: port.fetch, signal },
    );
    switch (outcome.kind) {
      case "delivered":
        if (current()) {
          if (state.rejectedIdentity === channel.identity) state.rejectedIdentity = undefined;
          state.pausedUntil = 0;
          recovered(state);
        }
        diagnosticEvent("info", `${label} test message delivered (status=${outcome.status})`);
        return { ok: true };
      case "unauthorized":
        if (current()) state.rejectedIdentity = channel.identity;
        diagnosticEvent(
          "warn",
          `${label} test message was rejected; it will not be used until its setup changes or a test message succeeds (${failureLabel(outcome)})`,
        );
        return { ok: false, reason: "unauthorized", ...answerOf(outcome) };
      case "rate_limited": {
        const retryAfterSeconds = Math.ceil(outcome.retryAfterMs / 1000);
        diagnosticEvent(
          "warn",
          `${label} test message was rate limited (retry after ${retryAfterSeconds}s)`,
        );
        return { ok: false, reason: "rate_limited", ...answerOf(outcome), retryAfterSeconds };
      }
      case "rejected":
      case "unavailable":
        diagnosticEvent("warn", `${label} test message failed (${failureLabel(outcome)})`);
        return { ok: false, reason: outcome.kind, ...answerOf(outcome) };
      case "network":
      case "timeout":
        diagnosticEvent("warn", `${label} test message failed (${failureLabel(outcome)})`);
        return { ok: false, reason: outcome.kind };
      case "aborted":
        return { ok: false, reason: "network" };
    }
  }

  // Shutdown and host reset: what is queued is dropped, with its keys, and a
  // request in flight is aborted. Delivery can start again afterwards (a reset
  // keeps running), and the tick that raises a dropped alert again sends it.
  function abortNotificationDeliveries(reason: string): void {
    resetGeneration += 1;
    for (const state of channels.values()) {
      for (const item of state.queue) {
        forgetKey(state, item);
        owe(state, item);
      }
      state.queue.length = 0;
      state.dropped.clear();
    }
    abort.abort(new Error(reason));
    abort = new AbortController();
  }

  return {
    notify,
    flushNotifications,
    undeliveredNotification,
    resendNotification,
    restoreUndelivered,
    forgetUndelivered,
    testNotificationChannel,
    abortNotificationDeliveries,
  };
}

// What the service's answer adds to a failed test's result.
function answerOf(outcome: {
  status?: number;
  problem?: NotificationSetupProblem;
}): Pick<Extract<NotificationTestResult, { ok: false }>, "status" | "problem"> {
  return {
    ...(outcome.status === undefined ? {} : { status: outcome.status }),
    ...(outcome.problem ? { problem: outcome.problem } : {}),
  };
}
