import type { FarmingSessionSummary } from "./farmingSessions";
import type { ActivityHistoryRecord, EventCategory } from "./events";
import type {
  CategorySelection,
  EngineSettings,
  ExtensionSettings,
  Platform,
  PlaybackTelemetry,
  SchedulerState,
  TwitchExtensionProviderId,
} from "./models";
import type { NotificationChannelId, StoredNotificationSecrets } from "./notificationChannels";
import type { SettingsPatch } from "./settings";
import type { AccountOwnSettings } from "./settingScopes";

export type CoreRuntimeMessage =
  | { type: "getSnapshot" }
  | { type: "getPlaybackControl"; platform: Platform }
  | { type: "setPlatformEnabled"; platform: Platform; enabled: boolean }
  | { type: "setAutomation"; platform: Platform; enabled: boolean }
  | {
      type: "saveSettings";
      settingsPatch: SettingsPatch;
      tickAfterSave?: boolean;
      tickAfterSavePlatforms?: Platform[];
      // Whose account the patch's per-account keys outside `platform` are for.
      // Only a host with settings per account reads it, and it never reaches serve.
      accountPlatform?: Platform;
    }
  // One channel added to or removed from an Watchlist, applied to the
  // stored list at save time. A surface that sent its copy of the whole list
  // would undo any change made elsewhere since it last read it.
  | { type: "updateIdleWatchlist"; platform: Platform; channel: string; action: "add" | "remove" }
  | { type: "claimReward"; platform: Platform; campaignId: string; rewardId: string }
  // Deletes finished or expired campaigns from the stored campaigns for good (#1238).
  | {
      type: "removeCompletedCampaigns";
      platform: Platform;
      campaignIds: string[];
      // The account each campaign belonged to as the popup listed it
      // (completedCampaignOwner). A campaign whose owner has changed since is
      // left alone. Without it, each is removed for its current owner.
      owners?: Record<string, string>;
    }
  // Equips one lane of a reward campaign's track (#904), as Twitch's own picker does.
  | {
      type: "selectRewardLane";
      platform: Platform;
      campaignId: string;
      track: string;
      lane: string;
    }
  // Moves the drop being watched to another channel that counts for it (#1456).
  // `channel` is the login the user saw when they asked: if the watch has left
  // it meanwhile, nothing more is done. Answers ChannelSwitchResult.
  | { type: "switchChannel"; platform: Platform; channel: string }
  // Asks the platform for one reward's code (#1454). Answers RewardCodeReveal, the
  // only thing that ever carries a code, and nothing keeps it. `accountId` is the
  // account of the list the user was shown (RewardCodeList), here and below: the
  // account can change before the next snapshot, and a request for another one is
  // refused.
  | {
      type: "revealRewardCode";
      platform: Platform;
      accountId: string;
      campaignId: string;
      rewardId: string;
    }
  // The user's word that a reward's code is redeemed, or that it is not after all.
  | {
      type: "markRewardCodeRedeemed";
      platform: Platform;
      accountId: string;
      campaignId: string;
      rewardId: string;
      redeemed: boolean;
    }
  | { type: "searchCategories"; platform: Platform; query: string }
  | { type: "tickNow" }
  | { type: "resumeAfterManualClose"; platform: Platform }
  // Handled by the engine controller, not the extension shell: dismissing resets
  // the detector, closes the managed-tab breaker and lets farming resume.
  | { type: "dismissCriticalFailure"; platform: Platform }
  // Sends a test message through a notification channel's saved setup (#1214).
  // It names the channel and carries nothing else: the engine only ever sends
  // to what is in settings, so this message cannot be used to send a request
  // anywhere else. Answers NotificationTestResult.
  | { type: "testNotificationChannel"; channel: NotificationChannelId }
  | {
      type: "playbackTelemetry";
      platform: Platform;
      telemetry: Omit<PlaybackTelemetry, "platform" | "checkedAt">;
    };

export type RuntimeMessage =
  | CoreRuntimeMessage
  | { type: "setTwitchExtensionEnabled"; provider: TwitchExtensionProviderId; enabled: boolean }
  | ({ type: "getActivity" } & ActivityQuery)
  | { type: "getActivitySessions"; platform: Platform }
  | { type: "exportDiagnostics"; platform: Platform }
  // With a platform, only the history of that one's account. The extension keeps
  // one history for both, and never names one.
  | { type: "clearActivity"; platform?: Platform }
  | { type: "resetExtension" }
  | { type: "exportCliCredentials" }
  // Answers with the asking tab's own id, which a content script cannot read
  // for itself. The in-page panel compares it against
  // SchedulerState.managedWatchTabs to stay out of the extension's own farming
  // tabs. Deliberately a plain id rather than an "am I managed?" predicate: the
  // id is stable, so the caller can re-evaluate from persisted scheduler state
  // as it changes, instead of racing the background's tab registration.
  | { type: "getTabId" };

// Credential blob the popup exports for the headless CLI's `auth import`. It
// carries the live Twitch/Kick session credentials and Twitch's Kasada cookie
// only on an explicit, confirm-gated request.
export interface CliCredentialBlob {
  version: number;
  credentials: {
    twitch?: { authToken?: string; deviceId?: string; kasadaSessionCookie?: string };
    kick?: { sessionToken?: string };
  };
}

// Which account each platform's data in a snapshot is of. A key says only
// whether two snapshots show the same account. None is there for a platform
// whose data is of no account.
export type AccountKeys = Partial<Record<Platform, string>>;

// Parametrized over the host's settings type so the generic background
// controller can return its own `S`. Defaults to ExtensionSettings, the only
// host that consumes a snapshot (the popup), so existing usages are unchanged.
export interface RuntimeSnapshot<S extends EngineSettings = ExtensionSettings> {
  settings: S;
  state: SchedulerState;
  // Each account's own values, where accounts have their own. The extension
  // leaves it out.
  accountSettings?: Record<Platform, AccountOwnSettings>;
  // There only beside `accountSettings`.
  accountKeys?: AccountKeys;
  // Set by a host that keeps notification secrets to itself (the CLI's control
  // plane, #1349): `settings` has every secret field at its default, and this
  // names the ones that hold a value. A save that leaves a field out keeps it.
  storedNotificationSecrets?: StoredNotificationSecrets;
}

export type NotificationTestFailure =
  // Nothing is saved for the channel, the channel is unknown, or this host
  // cannot send to it.
  | "not_configured"
  // The saved setup does not parse.
  | "invalid_config"
  // The service says the setup no longer works, such as a deleted webhook.
  | "unauthorized"
  | "rate_limited"
  // The service refused the message.
  | "rejected"
  // The service is down.
  | "unavailable"
  | "network"
  | "timeout";

// What about a channel's setup the user should check, when the service's answer
// says it (#1450): the credentials or what they allow, where the message goes
// (the chat, the topic or the address), or an address that redirects, which is
// never followed.
export type NotificationSetupProblem = "access" | "destination" | "redirect";

// The reply to `testNotificationChannel`.
export type NotificationTestResult =
  | { ok: true }
  | {
      ok: false;
      reason: NotificationTestFailure;
      problem?: NotificationSetupProblem;
      status?: number;
      retryAfterSeconds?: number;
    };

// The reply to `selectRewardLane` (#904): whether the platform took the lane.
// It answers as soon as the platform does; the refresh that shows the campaign
// with that lane runs after it, so the popup shows the pick until then.
export interface RewardLaneSelection {
  selected: boolean;
}

// The reply to `switchChannel` (#1456), given once the tick that looked for
// another channel has finished.
export type ChannelSwitchResult =
  // The drop is on this channel now.
  | { outcome: "switched"; channel: string }
  // The search finished, and no other channel can be watched for it now.
  | { outcome: "no_other_channel" }
  // Nobody knows whether there is another channel: the search did not finish, or
  // could not check a channel that may be one.
  | { outcome: "failed" }
  // Several tabs were opened in the last minutes, so another tick could look like
  // a tab that keeps reopening. Nothing was looked for.
  | { outcome: "limited" }
  // No drop is being watched, or the one the user asked about ended or gave way
  // to another meanwhile.
  | { outcome: "not_watching" };

// The reply to `revealRewardCode` (#1454). It holds a bearer value: show it, and
// never store, log or report it.
export type RewardCodeReveal = { ok: true; code: string } | { ok: false };

export interface CategorySearchResult {
  categories: CategorySelection[];
}

export interface PlaybackControl {
  managed: boolean;
  keepVideosUnmuted: boolean;
  // Lurkloot opened this tab itself to farm in it, from the moment it exists:
  // before a session is committed for it, unlike `managed`, and never for a tab
  // of the user's that farming only borrowed.
  ownTab: boolean;
  // Lurkloot itself has this tab in front right now (playback priming, an ad),
  // so a visible page does not mean the user is looking at it.
  broughtToFront: boolean;
}

export interface ActivityQuery {
  platform?: Platform;
  category: EventCategory;
  query?: string;
  cursor?: string;
  limit?: number;
  // The most records to read for this answer, matching or not, so that a long
  // history can be asked for in parts. A host with a short history may
  // ignore it and answer with the whole page.
  scanLimit?: number;
}

// A platform's farming sessions within the activity retention, newest first.
export interface ActivitySessionsPage {
  sessions: FarmingSessionSummary[];
}

export interface ActivityPage {
  events: ActivityHistoryRecord[];
  nextCursor?: string;
  // The answer ended at `scanLimit`. `nextCursor` is the last record read, and
  // the rest of the page may be below it.
  partial?: true;
}

export interface DiagnosticsExport {
  events: ActivityHistoryRecord[];
}
