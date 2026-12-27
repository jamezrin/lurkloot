import type { RuntimeMessage } from "@lurkloot/shared/messages";

/** When the popup looks again after an action, in ms from its start. Most actions
 * have their result within three seconds, so the looks are closest together there.
 * After the last one the five-second poll is enough. */
export const QUICK_POLL_TIMES_MS = [300, 700, 1200, 1800, 2500, 3500, 5000, 7000] as const;

/** The looks that follow an action. Only one series runs: another action starts it
 * over, so many quick clicks cost no more looks at a time than one does. */
export interface QuickPolls {
  /** Returns what ends this series, and not one started since. */
  start(): () => void;
  stop(): void;
}

export function createQuickPolls(look: () => void): QuickPolls {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let series = 0;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const wait = (index: number) => {
    const at = QUICK_POLL_TIMES_MS[index];
    if (at === undefined) return;
    timer = setTimeout(
      () => {
        wait(index + 1);
        look();
      },
      at - (QUICK_POLL_TIMES_MS[index - 1] ?? 0),
    );
  };
  return {
    start() {
      stop();
      wait(0);
      const started = ++series;
      return () => {
        if (started === series) stop();
      };
    },
    stop,
  };
}

/** When the engine works on a message, as far as its sender can tell:
 * - "after": it answers once the change is saved, and what that changes in the
 *   farming comes from a check it runs afterwards.
 * - "until": it answers when the check has ended, for both platforms, though one
 *   may have its result long before the other.
 * - "never": the answer has all there is to see. */
type EngineWork = "after" | "until" | "never";

// Every message is listed, so that a new one has to say which it is.
const ENGINE_WORK: Record<Exclude<RuntimeMessage["type"], "saveSettings">, EngineWork> = {
  setAutomation: "after",
  setPlatformEnabled: "after",
  updateIdleWatchlist: "after",
  selectRewardLane: "after",
  resumeAfterManualClose: "after",
  tickNow: "until",
  dismissCriticalFailure: "until",
  // Answers after its check too, but for one platform, and the popup asks for a
  // snapshot then.
  switchChannel: "never",
  // The popup follows it with a `tickNow`.
  setTwitchExtensionEnabled: "never",
  claimReward: "never",
  removeCompletedCampaigns: "never",
  revealRewardCode: "never",
  markRewardCodeRedeemed: "never",
  testNotificationChannel: "never",
  searchCategories: "never",
  clearActivity: "never",
  resetExtension: "never",
  exportCliCredentials: "never",
  exportDiagnostics: "never",
  getSnapshot: "never",
  getActivity: "never",
  getActivitySessions: "never",
  getPlaybackControl: "never",
  playbackTelemetry: "never",
  getTabId: "never",
};

/** A save asks for a check itself when it can change what is farmed. One that does
 * not, such as of the theme, changes nothing else on screen. */
export function engineWorkOf(message: RuntimeMessage): EngineWork {
  if (message.type === "saveSettings") return message.tickAfterSave ? "after" : "never";
  return ENGINE_WORK[message.type];
}
