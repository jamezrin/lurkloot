import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type PlatformProblemAlerts,
  type SchedulerState,
} from "@lurkloot/shared/models";
import type {
  EngineNotification,
  NotificationRelevance,
  NotificationStillWanted,
} from "../notifications/types";
import {
  isNewRefusal,
  observeProblems,
  problemRelevance,
  type ProblemAlert,
  type ProblemContext,
} from "../core/problemAlerts";
import { type ControllerSlices, lateBound } from "./context";
import { platformLabel } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import { jsonEquivalent } from "./platformState";
import type { StateTransaction } from "./stateTransaction";
import type { ControllerCalls } from "./types";

const PROBLEM_ALERTS: readonly ProblemAlert[] = ["sign_in_needed", "farming_stopped"];

// Names one problem, so an alert about it is not mistaken for the next one's.
function keyOf(
  alert: ProblemAlert,
  platform: Platform,
  { signInToldAt, toldFailure }: PlatformProblemAlerts,
): string | undefined {
  const problem = alert === "sign_in_needed" ? signInToldAt : toldFailure;
  return problem && `${alert}:${platform}:${problem}`;
}

function isOn(settings: EngineSettings, alert: ProblemAlert): boolean {
  return (
    settings.notifyProblems
    && (alert !== "farming_stopped" || settings.criticalFailurePromptEnabled)
  );
}

// Alerts about a problem the user has to act on (#1449): a sign-in the platform
// no longer accepts, and a platform the critical failure detector flagged.
// core/problemAlerts.ts decides from each accepted commit, so every writer of
// auth health and of the flag is covered, and rolled-back work is not. This
// module is the only writer of state.problemAlerts. It saves the record before
// it sends, so a restart in between loses an alert rather than repeating it.
//
// An alert is raised once, so one that a notification channel could not deliver
// is sent to that channel again while its problem stands. The delivery owner
// (notifications.ts) remembers who still owes it and when it may be tried; the
// record mirrors that, written only when it changes, so a restart during an
// outage does not lose the alert. Before every request the owner asks here
// whether the alert is still wanted, and stillWanted answers from the current
// state and settings.
export function bindProblemAlerts<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  transaction: Pick<StateTransaction<S>, "onCommit">,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "commitState"
    | "flushNotifications"
    | "forgetUndelivered"
    | "notify"
    | "resendNotification"
    | "restoreUndelivered"
    | "tr"
    | "undeliveredNotification"
  >,
): void {
  const {
    commitState,
    flushNotifications,
    forgetUndelivered,
    notify,
    resendNotification,
    restoreUndelivered,
    tr,
    undeliveredNotification,
  } = lateBound(calls);
  const missingMeansSignedOut = ports.credentials?.platformRemovesCredentials === true;

  // The platforms whose undelivered alerts an earlier run left were taken over.
  const restored = new Set<Platform>();
  // The record as this module last left it. A commit's own copy can be older:
  // its hook runs after the hooks of the commits before it.
  const lastRecords = new Map<Platform, PlatformProblemAlerts | undefined>();
  // Bumped when the user switches an alert off. One raised before that is not
  // sent any more, also when it is switched on again.
  const optOuts: Record<ProblemAlert, number> = { sign_in_needed: 0, farming_stopped: 0 };

  function contextOf(settings: EngineSettings, platform: Platform): ProblemContext {
    return {
      missingMeansSignedOut,
      enabled: settings.platform[platform].enabled,
      criticalFailurePromptEnabled: settings.criticalFailurePromptEnabled,
    };
  }

  async function observe(
    platform: Platform,
    previous: SchedulerState,
    state: SchedulerState,
    settings: EngineSettings,
    switchedOnAt?: string,
  ): Promise<void> {
    let alert: ProblemAlert | undefined;
    // Global state, committed under no platform (see farmingSessions.ts).
    const committed = await commitState([], undefined, (latest) => {
      const stored = latest.problemAlerts?.[platform];
      const observed = observeProblems(stored, previous, state, platform, {
        ...contextOf(settings, platform),
        ...(switchedOnAt ? { switchedOnAt } : {}),
      });
      alert = observed.alert;
      lastRecords.set(platform, observed.record);
      if (jsonEquivalent(stored, observed.record)) return undefined;
      const problemAlerts = { ...latest.problemAlerts };
      if (observed.record) problemAlerts[platform] = observed.record;
      else delete problemAlerts[platform];
      return { ...latest, problemAlerts };
    });
    // With the switch off the problem is still marked as told, so switching it
    // on does not alert about something the user has already lived with.
    if (committed.status !== "accepted" || !alert || !settings.notifyProblems) return;
    await send(settings, platform, alert, committed.state);
    flushNotifications();
  }

  async function send(
    settings: EngineSettings,
    platform: Platform,
    alert: ProblemAlert,
    state: SchedulerState,
  ): Promise<void> {
    const record = state.problemAlerts?.[platform];
    const key = record && keyOf(alert, platform, record);
    if (!key) return;
    const stillWanted = stillWantedOf(platform, alert, key);
    await notify(settings, await notificationOf(platform, alert, key, record), stillWanted);
  }

  function stillWantedOf(
    platform: Platform,
    alert: ProblemAlert,
    key: string,
  ): NotificationStillWanted {
    const optOut = optOuts[alert];
    return async (): Promise<NotificationRelevance> => {
      const settings = await ports.storage.loadSettings();
      if (optOut !== optOuts[alert] || !isOn(settings, alert)) return "obsolete";
      const state = await ports.storage.loadState();
      const record = state.problemAlerts?.[platform];
      // The record now names another problem, or none.
      if (!record || keyOf(alert, platform, record) !== key) return "obsolete";
      return problemRelevance(alert, record, state, platform, contextOf(settings, platform));
    };
  }

  async function notificationOf(
    platform: Platform,
    alert: ProblemAlert,
    key: string,
    record: PlatformProblemAlerts,
  ): Promise<EngineNotification> {
    const signIn = alert === "sign_in_needed";
    const accountName = record.account?.login;
    return {
      type: alert,
      key,
      title: await tr(signIn ? "notificationSignInNeeded" : "notificationFarmingStopped"),
      message: await tr(
        signIn ? "notificationSignInNeededMessage" : "notificationFarmingStoppedMessage",
        platformLabel(platform),
      ),
      platform,
      ...(accountName ? { accountName } : {}),
    };
  }

  // Sends what a channel still owes, and mirrors what is owed into the record.
  //
  // An alert must not go out about a problem that is over. A sign-in is judged
  // only by a commit that brings a new refusal: any other one (a restart, the
  // platform switched on, a check that starts) still carries the old answer.
  async function followDeliveries(
    platform: Platform,
    previous: SchedulerState,
    state: SchedulerState,
  ): Promise<void> {
    const record = state.problemAlerts?.[platform];
    takeOver(platform, record);
    if (!record) return;
    for (const alert of PROBLEM_ALERTS) {
      const key = keyOf(alert, platform, record);
      if (!key) continue;
      const { channels, due } = undeliveredNotification(key);
      if (channels.length === 0) continue;
      const context = { missingMeansSignedOut };
      if (alert === "sign_in_needed" && !isNewRefusal(previous, state, platform, context)) continue;
      const stillWanted = stillWantedOf(platform, alert, key);
      const relevance = await stillWanted();
      // Also when it is not due: a problem another alert covers stays covered.
      if (relevance === "obsolete") forgetUndelivered(key);
      if (relevance !== "wanted" || !due) continue;
      const settings = await ports.storage.loadSettings();
      const notification = await notificationOf(platform, alert, key, record);
      resendNotification(settings, notification, stillWanted);
    }
    flushNotifications();
    if (jsonEquivalent(record.undelivered, undeliveredOf(platform, record))) return;
    await mirrorUndelivered(platform);
  }

  async function mirrorUndelivered(platform: Platform): Promise<void> {
    await commitState([], undefined, (latest) => {
      const stored = latest.problemAlerts?.[platform];
      if (!stored) return undefined;
      const { undelivered: _undelivered, ...rest } = stored;
      const undelivered = undeliveredOf(platform, stored);
      if (jsonEquivalent(stored.undelivered, undelivered)) return undefined;
      const record = undelivered ? { ...rest, undelivered } : rest;
      lastRecords.set(platform, record);
      return { ...latest, problemAlerts: { ...latest.problemAlerts, [platform]: record } };
    });
  }

  function undeliveredOf(
    platform: Platform,
    record: PlatformProblemAlerts,
  ): PlatformProblemAlerts["undelivered"] {
    const owed = PROBLEM_ALERTS.flatMap((alert) => {
      const key = keyOf(alert, platform, record);
      const channels = key ? undeliveredNotification(key).channels : [];
      return key && channels.length > 0 ? [[key, channels] as const] : [];
    });
    return owed.length > 0 ? Object.fromEntries(owed) : undefined;
  }

  // Hands the owner what an earlier run left undelivered, once.
  function takeOver(platform: Platform, record: PlatformProblemAlerts | undefined): void {
    if (restored.has(platform)) return;
    restored.add(platform);
    for (const [key, channels] of Object.entries(record?.undelivered ?? {}))
      restoreUndelivered(key, channels);
  }

  // The user switched `alert` off: nothing raised before that goes out any more.
  async function withdraw(alert: ProblemAlert): Promise<void> {
    optOuts[alert] += 1;
    const state = await ports.storage.loadState();
    for (const platform of PLATFORMS) {
      const record = state.problemAlerts?.[platform];
      takeOver(platform, record);
      const key = record && keyOf(alert, platform, record);
      if (!key) continue;
      forgetUndelivered(key);
      await mirrorUndelivered(platform);
    }
  }

  transaction.onCommit(async (change) => {
    if (lifecycleSlice.controllerShutdown) return;
    if (change.kind === "settings") {
      for (const alert of PROBLEM_ALERTS)
        if (isOn(change.previous, alert) && !isOn(change.settings, alert)) await withdraw(alert);
      for (const platform of PLATFORMS) {
        const { enabled } = change.settings.platform[platform];
        if (change.previous.platform[platform].enabled === enabled) continue;
        const switchedOnAt = enabled ? new Date().toISOString() : undefined;
        const state = await ports.storage.loadState();
        await observe(platform, state, state, change.settings, switchedOnAt);
      }
      return;
    }
    for (const platform of change.platforms) {
      const { previous, state } = change;
      const context = { missingMeansSignedOut, enabled: true, criticalFailurePromptEnabled: true };
      const changes = (stored: PlatformProblemAlerts | undefined) =>
        !jsonEquivalent(stored, observeProblems(stored, previous, state, platform, context).record);
      // Most commits change nothing here. Settings are read only when one may.
      if (
        changes(state.problemAlerts?.[platform])
        || (lastRecords.has(platform) && changes(lastRecords.get(platform)))
      )
        await observe(platform, previous, state, await ports.storage.loadSettings());
      await followDeliveries(platform, previous, state);
    }
  });
}
