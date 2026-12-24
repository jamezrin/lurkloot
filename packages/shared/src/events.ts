import type { CriticalFailureReason } from "./criticalHealth";
import type { LogLevel } from "./logging";
import type {
  Platform,
  PlatformAuthReasonCode,
  PlatformAuthStatus,
  TwitchExtensionProviderId,
} from "./models";
import type { PointsEarnedData, RewardObtainedData } from "./rewardEvents";

// Reason codes renamed with the Idle Watchlist (schema 10). Sessions and
// activity history stored by an older build may still carry them.
const LEGACY_REASON_CODES: Readonly<Record<string, string>> = {
  idle_watchlist_selected: "watchlist_selected",
  higher_priority_idle_watchlist: "higher_priority_watchlist",
  keeping_idle_watchlist: "keeping_watchlist",
};

export function currentReasonCode<T extends string>(code: T): T {
  return (LEGACY_REASON_CODES[code] as T | undefined) ?? code;
}

export type FarmingStopReason =
  | "automation_disabled"
  | "platform_disabled"
  | "authentication_unhealthy"
  | "platform_backoff"
  | "platform_error"
  | "campaign_ineligible"
  | "channel_excluded"
  | "channel_offline"
  | "channel_mismatch"
  | "watch_unhealthy"
  | "no_progress"
  | "higher_priority_reward"
  | "higher_priority_watchlist"
  | "watch_requirement_completed"
  | "runtime_restart"
  | "target_changed"
  | "manual_watch"
  | "manual_tab_close"
  // The daily watch pause window began (#1162).
  | "scheduled_pause"
  // A managed-tab reopen loop was detected; the platform is parked until the
  // breaker releases or the user dismisses the prompt.
  | "critical_failure"
  // Turned off because a browser permission its watching needs is missing,
  // e.g. after an update or a revoke. Turning the platform on asks again.
  | "permission_missing";

export type CampaignRewardData = {
  campaignId: string;
  campaignName: string;
  rewardId: string;
  rewardName: string;
  rewardImageUrl?: string;
  campaignUrl?: string;
  gameName?: string;
  gameImageUrl?: string;
};

export type PageContextOpenReason = "background_rejected" | "managed_context_unusable";

export type PageContextCloseReason =
  | "background_recovered"
  | "user_tab_available"
  | "platform_disabled"
  | "automation_disabled"
  | "manual_watch"
  | "manual_tab_close"
  | "authentication_unhealthy"
  | "runtime_restart"
  | "managed_context_unusable";

export type TwitchExtensionAction =
  | "pack_opened"
  | "giveaway_joined"
  | "sprite_captured"
  | "takeover_started";

export type ActivityEventBody =
  | {
      category: "activity";
      code: "twitch_extension_action";
      level: "info";
      platform: "twitch";
      message?: never;
      data: { provider: TwitchExtensionProviderId; action: TwitchExtensionAction; channel: string };
    }
  | {
      category: "activity";
      code: "farming_started";
      level: "info";
      platform: Platform;
      message?: never;
      data: CampaignRewardData & { channel?: string };
    }
  | {
      category: "activity";
      code: "farming_stopped";
      level: "info" | "warn" | "error";
      platform: Platform;
      message?: never;
      data: CampaignRewardData & { reason: FarmingStopReason };
    }
  | {
      category: "activity";
      // Watching the campaign credited nothing for long enough, so every other
      // campaign goes first until `until` (#1448). Sent once per hold.
      code: "campaign_set_aside";
      level: "warn";
      platform: Platform;
      message?: never;
      data: CampaignRewardData & { until: string; minutes: number };
    }
  | {
      category: "activity";
      code: "reward_claimed";
      level: "info";
      platform: Platform;
      message?: never;
      data: CampaignRewardData & { method: "automatic" | "manual"; channel?: string };
    }
  | {
      category: "activity";
      code: "interruption";
      level: "warn" | "error";
      platform?: Platform;
      message?: never;
      data: { reason: FarmingStopReason; detail?: string };
    }
  | {
      category: "activity";
      code: "challenge_claimed";
      level: "info";
      platform: Platform;
      message?: never;
      data: { challengeId: string; rarity: string; recurrence: string };
    }
  | {
      category: "activity";
      // A maintained Watchlist row's attempt for one broadcast ended
      // (#897): Twitch reported the payout, the watch budget ran out first, or
      // playback never worked in any round (#942).
      code: "watch_streak_ended";
      level: "info";
      platform: Platform;
      message?: never;
      data: { channel: string; outcome: "credited" | "not_confirmed" | "playback_failed" };
    }
  | {
      category: "activity";
      code: "page_context_opened";
      level: "info";
      platform: Platform;
      message?: never;
      data: { host: string; reason: PageContextOpenReason };
    }
  | {
      category: "activity";
      code: "page_context_closed";
      level: "info";
      platform: Platform;
      message?: never;
      data: { host: string; reason: PageContextCloseReason };
    }
  | {
      category: "activity";
      code: "auth_health_changed";
      level: "info" | "warn" | "error";
      platform: Platform;
      message?: never;
      data: { from: PlatformAuthStatus; to: PlatformAuthStatus; reason?: PlatformAuthReasonCode };
    }
  | {
      category: "activity";
      code: "critical_failure_detected";
      level: "error";
      platform: Platform;
      message?: never;
      data: { reason: CriticalFailureReason };
    }
  | {
      category: "activity";
      code: "critical_failure_cleared";
      level: "info";
      platform: Platform;
      message?: never;
      data: { reason: CriticalFailureReason };
    }
  | {
      category: "activity";
      // A listed reward that is not a drop: a Kick challenge card, a Twitch
      // Extension pack, capture or giveaway entry. New kinds extend
      // ListedRewardKind rather than adding a code.
      code: "reward_obtained";
      level: "info";
      platform: Platform;
      message?: never;
      data: RewardObtainedData;
    }
  | {
      category: "activity";
      // A tallied reward: summed per channel per farming session by the host,
      // never stored one row per gain, and not mirrored into diagnostics.
      code: "points_earned";
      level: "info";
      platform: Platform;
      message?: never;
      data: PointsEarnedData;
    }
  | {
      category: "activity";
      code: "session_started";
      level: "info";
      platform: Platform;
      message?: never;
      data: { sessionId: string; startedAt: string };
    }
  | {
      category: "activity";
      code: "session_ended";
      level: "info";
      platform: Platform;
      message?: never;
      data: { sessionId: string; startedAt: string; endedAt: string; reason: "disabled" };
    };

// The farming session an activity event belongs to, stamped where the engine
// reports events. A string is the session's id; null means the event's
// platform had no session open; absent means the event predates sessions or
// has no platform.
export type ActivitySessionStamp = { sessionId?: string | null };

export type ActivityEvent = ActivityEventBody & ActivitySessionStamp;

export type DiagnosticEvent = {
  category: "diagnostic";
  level: LogLevel;
  platform?: Platform;
  message: string;
  controllerRunId?: string;
  globalTickId?: number;
  platformTickId?: number;
  code?: string;
  // Set on the English restatement of an activity event. Hosts that already
  // render activity in English (the CLI) use it to avoid logging the same thing
  // twice; hosts that localize activity (the popup) keep it as the pasteable,
  // context-carrying version of the same entry.
  mirroredActivity?: true;
  data?: Record<string, string | number | boolean | undefined>;
  compatibilityProfile?: string;
  compatibilityCapability?: string;
  compatibilityCapabilities?: readonly string[];
  compatibilityVersion?: string;
};

export type EventCategory = EngineEvent["category"];
// emittedAt is stamped at the emit choke point (withActivityDiagnostics) because
// a host persists a tick's events in one batch long after some of them happened.
// Hosts that log immediately can ignore it; storage falls back to the write time.
export type EngineEvent = (ActivityEvent | DiagnosticEvent) & { emittedAt?: string };
export type EventEmitter = (event: EngineEvent) => void;
export type EventReporter = (events: readonly EngineEvent[]) => void | Promise<void>;
export type StoredEngineEvent = EngineEvent & { id: string; at: string };

export interface LegacyEventLogEntry {
  id: string;
  at: string;
  platform?: Platform;
  level: LogLevel;
  message: string;
  category?: "activity" | "diagnostic";
  code?: string;
  data?: Record<string, string | number | boolean | undefined>;
}

export type StoredLegacyEvent = LegacyEventLogEntry & { legacy: true };
export type ActivityHistoryRecord = StoredEngineEvent | StoredLegacyEvent;
