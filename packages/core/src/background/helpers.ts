import { campaignRewardData } from "../core/rewardClaims";
import { type CampaignGame, favouriteCategoryIndex } from "@lurkloot/shared/categories";
import {
  PLATFORMS,
  type DropCampaign,
  type DropReward,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type WatchReasonCode,
  type WatchSession,
} from "@lurkloot/shared/models";
import type {
  ActivityEvent,
  EngineEvent,
  EventEmitter,
  FarmingStopReason,
} from "@lurkloot/shared/events";
import type { SettingsEffects } from "./stateTransaction";
import type { TickDiagnosticContext, TickTrigger } from "./types";

// The platform's id of the account signed in. Only a healthy sign-in names it,
// and what is read for an account is worth nothing without knowing whose it is.
export function signedInAccount(state: SchedulerState, platform: Platform): string | undefined {
  const health = state.authHealth[platform];
  return health.status === "healthy" ? health.accountId : undefined;
}

// Whether a stamp is missing, in the future (the clock moved back) or this old.
export function olderThan(stamp: string | undefined, ms: number, now: number): boolean {
  const at = Date.parse(stamp ?? "");
  return !Number.isFinite(at) || at > now || now - at >= ms;
}

export function correlateTickDiagnostics(
  events: readonly EngineEvent[],
  tickContext: TickDiagnosticContext,
): EngineEvent[] {
  return events.map((event) =>
    event.category === "diagnostic" ? { ...event, ...tickContext } : event,
  );
}

// The tick a settings commit asks for. A change that only reorders what is
// farmed, or leaves campaigns out of it, re-selects from the discovery already
// held; anything else rediscovers.
export function settingsTickTrigger(effects: SettingsEffects): TickTrigger {
  const values = Object.values(effects);
  return values.length > 0 && values.every((effect) => effect === "selection")
    ? "ranking_changed"
    : "settings_saved";
}

const FARMING_STOP_REASON_CODES: Record<FarmingStopReason, true> = {
  automation_disabled: true,
  platform_disabled: true,
  authentication_unhealthy: true,
  platform_backoff: true,
  platform_error: true,
  campaign_ineligible: true,
  channel_excluded: true,
  channel_offline: true,
  channel_mismatch: true,
  watch_unhealthy: true,
  no_progress: true,
  higher_priority_reward: true,
  higher_priority_watchlist: true,
  watch_requirement_completed: true,
  runtime_restart: true,
  target_changed: true,
  manual_watch: true,
  manual_tab_close: true,
  scheduled_pause: true,
  critical_failure: true,
  permission_missing: true,
};

export function emitHostCallbackError(
  emit: EventEmitter,
  platform: Platform,
  error: unknown,
  fallbackMessage: string,
): void {
  emit({
    category: "diagnostic",
    platform,
    level: "warn",
    message: error instanceof Error ? error.message : fallbackMessage,
  });
}

export function farmingLifecycleEvents(
  previous: SchedulerState,
  next: SchedulerState,
): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const platform of PLATFORMS) {
    const before = farmingTarget(previous, platform);
    const after = farmingTarget(next, platform);
    const sameTarget = Boolean(
      before
        && after
        && before.campaign.id === after.campaign.id
        && before.reward.id === after.reward.id,
    );
    if (sameTarget) continue;

    if (before) {
      const updatedReward = next.campaigns[platform]
        .find((campaign) => campaign.id === before.campaign.id)
        ?.rewards.find((reward) => reward.id === before.reward.id);
      const reason =
        updatedReward?.status === "claimed" || updatedReward?.status === "claimable"
          ? "watch_requirement_completed"
          : farmingStopReason(next.sessions[platform]);
      events.push({
        category: "activity",
        platform,
        level: next.sessions[platform].status === "error" ? "error" : "info",
        code: "farming_stopped",
        data: { ...campaignRewardData(before.campaign, before.reward), reason },
      });
    }
    if (after) {
      events.push({
        category: "activity",
        platform,
        level: "info",
        code: "farming_started",
        data: {
          ...campaignRewardData(after.campaign, after.reward),
          ...(after.session.channel
            ? { channel: after.session.channel.displayName ?? after.session.channel.username }
            : {}),
        },
      });
    } else if (!before) {
      const session = next.sessions[platform];
      const prior = previous.sessions[platform];
      const changed = session.status !== prior.status || session.message !== prior.message;
      const actionable = session.status === "error" || session.reasonCode === "manual_watch";
      if (changed && actionable) {
        const reason = farmingStopReason(session);
        events.push({
          category: "activity",
          platform,
          level: session.status === "error" ? "error" : "warn",
          code: "interruption",
          data: { reason, ...(session.message ? { detail: session.message } : {}) },
        });
      }
    }
  }
  return events;
}

function farmingTarget(
  state: SchedulerState,
  platform: Platform,
):
  | {
      session: WatchSession;
      campaign: DropCampaign;
      reward: DropReward;
    }
  | undefined {
  const session = state.sessions[platform];
  if (session.status !== "watching" || !session.campaignId || !session.rewardId) return undefined;
  const campaign = state.campaigns[platform].find(
    (candidate) => candidate.id === session.campaignId,
  );
  const reward = campaign?.rewards.find((candidate) => candidate.id === session.rewardId);
  return campaign && reward ? { session, campaign, reward } : undefined;
}

function farmingStopReason(session: WatchSession): FarmingStopReason {
  const code = session.reasonCode;
  return code && isFarmingStopReason(code)
    ? code
    : session.status === "error"
      ? "platform_error"
      : "target_changed";
}

function isFarmingStopReason(code: WatchReasonCode): code is FarmingStopReason {
  return Object.prototype.hasOwnProperty.call(FARMING_STOP_REASON_CODES, code);
}

// Whether the user wants an alert about a reward of this game: the one check for
// every alert notifyRewardEarned controls. `game` is undefined for a reward that
// belongs to no game, which is never a favourite.
export function wantsRewardAlert(
  settings: EngineSettings,
  platform: Platform,
  game: CampaignGame | undefined,
): boolean {
  if (!settings.notifyRewardEarned) return false;
  if (!settings.notifyRewardEarnedFavouritesOnly) return true;
  return game !== undefined && favouriteCategoryIndex(game, settings.platform[platform]) !== -1;
}

export function platformLabel(platform: Platform): string {
  return platform === "twitch" ? "Twitch" : "Kick";
}

// The platform's Watchlist as lowercase logins, each once and in its order.
export function watchlistLogins(settings: EngineSettings, platform: Platform): string[] {
  return [
    ...new Set(
      settings.platform[platform].watchlistChannels
        .map((username) => username.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}
