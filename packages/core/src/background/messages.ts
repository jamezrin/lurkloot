import type {
  CategorySearchResult,
  ChannelSwitchResult,
  CoreRuntimeMessage,
  NotificationTestResult,
  PlaybackControl,
  RewardCodeReveal,
  RewardLaneSelection,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import type { EngineSettings } from "@lurkloot/shared/models";
import { lateBound } from "./context";
import type { ControllerCalls } from "./types";

type MessageSender = { tab?: { id?: number; url?: string } };
type MessageResult<S extends EngineSettings> =
  | RuntimeSnapshot<S>
  | PlaybackControl
  | CategorySearchResult
  | RewardCodeReveal
  | RewardLaneSelection
  | ChannelSwitchResult
  | NotificationTestResult
  | void;
type MessageRoutes<S extends EngineSettings> = {
  [Type in CoreRuntimeMessage["type"]]: (
    message: Extract<CoreRuntimeMessage, { type: Type }>,
    sender?: MessageSender,
  ) => Promise<MessageResult<S>>;
};

// Runtime messages (#591). Each is handled by the module that owns what it
// changes; this only routes, one entry per message type.
export function createMessageHandler<S extends EngineSettings>(
  calls: Pick<
    ControllerCalls<S>,
    | "claimRewardNow"
    | "dismissCriticalFailure"
    | "getPlaybackControl"
    | "recordPlaybackTelemetry"
    | "markRewardCodeRedeemed"
    | "removeCompletedCampaigns"
    | "resumeFarmingAfterManualClose"
    | "revealRewardCode"
    | "saveSettingsFromMessage"
    | "searchCategories"
    | "selectRewardLane"
    | "testNotificationChannel"
    | "setPlatformEnabled"
    | "snapshot"
    | "switchChannel"
    | "tickInBackground"
    | "tickNow"
    | "updateIdleWatchlist"
  >,
): Pick<ControllerCalls<S>, "handleMessage"> {
  const {
    claimRewardNow,
    dismissCriticalFailure,
    getPlaybackControl,
    recordPlaybackTelemetry,
    markRewardCodeRedeemed,
    removeCompletedCampaigns,
    resumeFarmingAfterManualClose,
    revealRewardCode,
    saveSettingsFromMessage,
    searchCategories,
    selectRewardLane,
    testNotificationChannel,
    setPlatformEnabled,
    snapshot,
    switchChannel,
    tickInBackground,
    tickNow,
    updateIdleWatchlist,
  } = lateBound(calls);

  const routes: MessageRoutes<S> = {
    getSnapshot: () => snapshot(),
    // Manual watch: the content scripts' playback reports and control queries.
    getPlaybackControl: (message, sender) => getPlaybackControl(message, sender?.tab?.id),
    playbackTelemetry: async (message, sender) => {
      await recordPlaybackTelemetry(message, sender?.tab?.id, sender?.tab?.url);
    },
    resumeAfterManualClose: (message) => resumeFarmingAfterManualClose(message.platform),
    dismissCriticalFailure: (message) => dismissCriticalFailure(message.platform),
    // Settings transitions.
    setPlatformEnabled: (message) => setPlatformEnabled(message),
    setAutomation: (message) => setPlatformEnabled(message),
    saveSettings: (message) => saveSettingsFromMessage(message),
    updateIdleWatchlist: (message) => updateIdleWatchlist(message),
    // Claims, discovery and the tick coordinator.
    claimReward: (message) => claimRewardNow(message),
    removeCompletedCampaigns: (message) => removeCompletedCampaigns(message),
    searchCategories: (message) => searchCategories(message),
    // Answers once the platform has, so the popup is not held for a refresh
    // (#904). The refresh starts only after the lane changed, so it reads the
    // platform's new answer; it forces this platform's re-selection, as a
    // manual refresh does, and leaves the other platform alone. A failed pick
    // refreshes too: the campaign may no longer be what the popup shows.
    selectRewardLane: async (message) => {
      const selected = await selectRewardLane(message);
      tickInBackground([message.platform], "manual_tick");
      return { selected };
    },
    switchChannel: (message) => switchChannel(message),
    tickNow: () => tickNow(),
    // Reward codes (rewardCodes.ts).
    revealRewardCode: (message) => revealRewardCode(message),
    markRewardCodeRedeemed: (message) => markRewardCodeRedeemed(message),
    // Notifications (notifications.ts).
    testNotificationChannel: (message) => testNotificationChannel(message.channel),
  };

  async function handleMessage(
    message: CoreRuntimeMessage,
    sender?: MessageSender,
  ): Promise<MessageResult<S>> {
    // A type this build does not know (an older or newer caller) gets nothing.
    const route = routes[message.type] as MessageRoutes<S>[CoreRuntimeMessage["type"]] | undefined;
    return route?.(message as never, sender);
  }

  return {
    handleMessage,
  };
}
