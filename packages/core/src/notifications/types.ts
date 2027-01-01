import type { NotificationSetupProblem } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import type {
  NotificationChannelId,
  NotificationSettings,
} from "@lurkloot/shared/notificationChannels";

// The notification channel seam (#1214). The engine raises an alert once, as an
// EngineNotification; the host's OS notification shows it, and the delivery
// owner (background/notifications.ts) hands it to every channel adapter whose
// setup is valid. An adapter knows one service: it checks its own settings and
// turns an alert into requests. The owner decides when to send and bounds what
// a failing channel can cost, the same way for every adapter.
//
// Named EngineNotification rather than Notification: core compiles with the
// DOM library, where a missed import would silently resolve to the DOM global.

// These names are public: the JSON webhook sends them, and people's automations
// match on them. Add to them, and to the guide's list; never rename one.
export type NotificationType =
  | "reward_earned"
  | "reward_claimed"
  | "code_expiring"
  | "challenge_reward"
  | "channel_point_goal_reached"
  | "no_drops_left"
  // The platform no longer accepts the sign-in.
  | "sign_in_needed"
  // The critical failure detector flagged the platform.
  | "farming_stopped"
  | "test";

export interface NotificationBase<T extends NotificationType = NotificationType> {
  type: T;
  // The already-localized OS notification copy.
  title: string;
  message: string;
  // Identifies the event across ticks, for deduplication.
  key?: string;
  // The delivery owner replaces it with the host's own name for the account, if
  // the host has one. Never part of the deduplication key.
  accountName?: string;
  platform?: Platform;
}

// What a reward alert can show beside its text.
export interface RewardNotificationDetails {
  gameName?: string;
  // The drop the alert is about.
  rewardName?: string;
  imageUrl?: string;
  // When the campaign ends, and the localized label to show it with: "$1" in
  // `label` stands for the time, which each channel renders its own way.
  ends?: { at: string; label: string };
}

interface NotificationPayloads {
  reward_earned: RewardNotificationDetails;
  reward_claimed: RewardNotificationDetails;
  // A code about to expire (#1454): `ends` is when. Never carries the code.
  code_expiring: RewardNotificationDetails;
  challenge_reward: { imageUrl?: string };
  channel_point_goal_reached: Record<never, never>;
  no_drops_left: Record<never, never>;
  sign_in_needed: Record<never, never>;
  farming_stopped: Record<never, never>;
  test: Record<never, never>;
}

// One alert, discriminated on `type`.
export type EngineNotification<T extends NotificationType = NotificationType> =
  T extends NotificationType ? NotificationBase<T> & NotificationPayloads[T] : never;

// Whether an alert should still go out: now, not now but maybe later, or never
// again. Whoever raises an alert about something that can end passes a function
// that answers this from the current state; the delivery owner asks it before
// every request and knows nothing else about the reason.
export type NotificationRelevance = "wanted" | "later" | "obsolete";
export type NotificationStillWanted = () => Promise<NotificationRelevance>;

// What one request to a channel came to. Never carries a URL, a token or an
// error's message. The kind decides what the owner does next. `problem` is only
// for the user: what about the setup to check, when the answer says it.
export type NotificationDeliveryOutcome =
  | { kind: "delivered"; status?: number }
  // The service says the setup no longer works (a deleted webhook, a revoked
  // token): the owner stops using it until it changes or a test succeeds.
  | { kind: "unauthorized"; status?: number; problem?: NotificationSetupProblem }
  | { kind: "rate_limited"; retryAfterMs: number; status?: number }
  // The service refused this message.
  | { kind: "rejected"; status?: number; problem?: NotificationSetupProblem }
  // The service is down, or answers in a way that may change by itself.
  | { kind: "unavailable"; status?: number; problem?: NotificationSetupProblem }
  | { kind: "network" }
  | { kind: "timeout" }
  // The owner's signal aborted: shutdown or reset, nothing to report.
  | { kind: "aborted" };

// The host's fetch, as the notifications port passes it. The adapter builds
// the URL and every request option; the host only performs the request.
export type NotificationFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface NotificationSendContext {
  fetch: NotificationFetch;
  signal: AbortSignal;
}

// A channel whose setup is valid, ready to send.
export interface ConfiguredChannel {
  // What the unauthorized latch compares: a setup the service rejected is not
  // used again until this changes. In memory only, never reported.
  identity: string;
  // One attempt; never throws.
  notify(
    notification: EngineNotification,
    context: NotificationSendContext,
  ): Promise<NotificationDeliveryOutcome>;
}

export type NotificationConfigureResult =
  | { ok: true; channel: ConfiguredChannel }
  | { ok: false; reason: "not_configured" | "invalid_config" };

export interface NotificationAdapter<Id extends NotificationChannelId = NotificationChannelId> {
  id: Id;
  // Names the channel in English diagnostics.
  label: string;
  // Validates its own setup. Synchronous and pure: the owner calls it when it
  // queues, under the state lock.
  configure(settings: NotificationSettings): NotificationConfigureResult;
}
