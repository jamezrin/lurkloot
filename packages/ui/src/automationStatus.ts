import type {
  ManualWatchState,
  Platform,
  PlatformAuthHealth,
  WatchSession,
} from "@lurkloot/shared/models";

type AutomationPresentationState =
  | "starting"
  | "stopping"
  | "paused"
  | "paused_tab_closed"
  | "paused_scheduled"
  | "running"
  | "checking"
  | "needs_sign_in"
  | "blocked"
  | "unavailable";

type AutomationTone = "muted" | "accent" | "warning" | "danger";

export interface AutomationPresentation {
  state: AutomationPresentationState;
  badgeKey: string;
  detailKey?: string;
  // Substitutions for detailKey's placeholders.
  detailArgs?: string[];
  tone: AutomationTone;
  operational: boolean;
  action?: AutomationAction;
  // The stream the user is watching themselves, when that is what paused
  // farming. Absent whenever the pause has another cause, so the status line
  // can never name a channel that is not the reason (#562).
  manualWatchChannel?: { name: string; url?: string };
}

type AutomationAction =
  | { kind: "link"; labelKey: "signInToTwitch" | "signInToKick"; url: string }
  // Undoes a pause the user caused by closing the managed watch tab.
  | { kind: "resume"; labelKey: "resumeFarming" };

const AUTH_SIGN_IN_URLS: Record<Platform, string> = {
  twitch: "https://www.twitch.tv/login",
  kick: "https://kick.com/login",
};

export function automationPresentation({
  platform,
  enabled,
  pending,
  authHealth,
  session,
  manualClosePaused = false,
  manualWatch,
  scheduledResume,
}: {
  platform: Platform;
  enabled: boolean;
  pending: boolean;
  authHealth: PlatformAuthHealth;
  session?: Pick<WatchSession, "status"> & Partial<WatchSession>;
  manualClosePaused?: boolean;
  // The platform's selected manual-watch record. Read only in the manual-watch
  // state: the record can outlive the pause it explained, and the session's own
  // reason code is the thing that says farming is paused for this reason.
  manualWatch?: ManualWatchState;
  // When the daily watch pause ends, formatted for display. Read only while
  // the session says the schedule paused it.
  scheduledResume?: string;
}): AutomationPresentation {
  if (pending) {
    return enabled
      ? presentation("starting", "automationStarting", "startingAutomation")
      : presentation("stopping", "automationStopping", "pausingAutomation");
  }
  if (!enabled) return presentation("paused", "pausedStatus", "watchingPausedHint");
  // Ranked above auth health: the user caused this stop, so telling them why
  // and how to undo it matters more than any background probe result.
  if (manualClosePaused || session?.reasonCode === "manual_tab_close") {
    return {
      ...presentation(
        "paused_tab_closed",
        "automationPausedTabClosed",
        "watchTabClosedPauseDetail",
        "warning",
      ),
      action: { kind: "resume", labelKey: "resumeFarming" },
    };
  }

  switch (authHealth.status) {
    case "healthy": {
      if (session?.status === "starting") {
        return presentation("starting", "automationStarting", "startingAutomation");
      }
      // The daily watch pause (#1162). The session's reason code is what says
      // the engine paused for it; the resume time comes from the settings.
      if (session?.status === "paused" && session?.reasonCode === "scheduled_pause") {
        return scheduledResume
          ? {
              ...presentation(
                "paused_scheduled",
                "automationPausedSchedule",
                "scheduledPauseResumeDetail",
              ),
              detailArgs: [scheduledResume],
            }
          : presentation("paused_scheduled", "automationPausedSchedule", "scheduledPauseDetail");
      }
      if (session?.status === "paused" && session?.reasonCode === "manual_watch") {
        const channel = manualWatch?.channel;
        const named = channel
          ? {
              name: channel.displayName ?? channel.username,
              ...(channel.url ? { url: channel.url } : {}),
            }
          : undefined;
        return {
          ...presentation(
            "paused",
            "automationPausedManualWatch",
            named ? "manualWatchPauseDetailNamed" : "manualWatchPauseDetail",
            "warning",
          ),
          ...(named ? { manualWatchChannel: named } : {}),
        };
      }
      if (
        session?.status === "paused"
        || session?.reasonCode === "automation_disabled"
        || session?.reasonCode === "platform_disabled"
      ) {
        return presentation("paused", "pausedStatus", "watchingPausedHint");
      }
      return {
        state: "running",
        badgeKey: "automationRunning",
        detailKey: undefined,
        tone: "accent",
        operational: true,
      };
    }
    case "checking":
      return presentation("checking", "automationChecking", "authCheckingDetail");
    case "missing_credentials":
      return signInPresentation(platform, "authSignInMissing");
    case "invalid_credentials":
      return signInPresentation(platform, "authSignInRejected");
    case "blocked":
      return presentation("blocked", "automationBlocked", "authBrowserProfileBlocked", "danger");
    case "unavailable": {
      const detailKey =
        authHealth.reasonCode === "credential_lookup_failed"
          ? "authCredentialCheckUnavailable"
          : authHealth.reasonCode === "network_unavailable"
            ? "authNetworkTemporarilyUnavailable"
            : "authPlatformTemporarilyUnavailable";
      return presentation("unavailable", "automationUnavailable", detailKey, "warning");
    }
  }
}

function presentation(
  state: AutomationPresentationState,
  badgeKey: string,
  detailKey: string,
  tone: AutomationTone = "muted",
): AutomationPresentation {
  return { state, badgeKey, detailKey, tone, operational: false };
}

function signInPresentation(platform: Platform, detailKey: string): AutomationPresentation {
  return {
    ...presentation("needs_sign_in", "automationNeedsSignIn", detailKey, "warning"),
    action: {
      kind: "link",
      labelKey: platform === "twitch" ? "signInToTwitch" : "signInToKick",
      url: AUTH_SIGN_IN_URLS[platform],
    },
  };
}
