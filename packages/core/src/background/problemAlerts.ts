import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { observeProblems, type ProblemAlert, type ProblemContext } from "../core/problemAlerts";
import { type ControllerSlices, lateBound } from "./context";
import { platformLabel } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import { jsonEquivalent } from "./platformState";
import type { StateTransaction } from "./stateTransaction";
import type { ControllerCalls } from "./types";

// Alerts about a problem the user has to act on (#1449): a sign-in the platform
// no longer accepts, and a platform the critical failure detector flagged.
// core/problemAlerts.ts decides from each accepted commit, so every writer of
// auth health and of the flag is covered, and rolled-back work is not. This
// module is the only writer of state.problemAlerts. It saves the record before
// it sends, so a restart in between loses an alert rather than repeating it.
export function bindProblemAlerts<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  transaction: Pick<StateTransaction<S>, "onCommit">,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<ControllerCalls<S>, "commitState" | "flushNotifications" | "notify" | "tr">,
): void {
  const { commitState, flushNotifications, notify, tr } = lateBound(calls);
  const missingMeansSignedOut = ports.credentials?.platformRemovesCredentials === true;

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
  ): Promise<void> {
    let alert: ProblemAlert | undefined;
    // Global state, committed under no platform (see farmingSessions.ts).
    const committed = await commitState([], undefined, (latest) => {
      const stored = latest.problemAlerts?.[platform];
      const observed = observeProblems(
        stored,
        previous,
        state,
        platform,
        contextOf(settings, platform),
      );
      alert = observed.alert;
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
    const signIn = alert === "sign_in_needed";
    const record = state.problemAlerts?.[platform];
    const accountName = record?.account?.login;
    await notify(settings, {
      type: alert,
      key: `${alert}:${platform}:${signIn ? record?.signInToldAt : record?.toldFailure}`,
      title: await tr(signIn ? "notificationSignInNeeded" : "notificationFarmingStopped"),
      message: await tr(
        signIn ? "notificationSignInNeededMessage" : "notificationFarmingStoppedMessage",
        platformLabel(platform),
      ),
      platform,
      ...(accountName ? { accountName } : {}),
    });
  }

  transaction.onCommit(async (change) => {
    if (lifecycleSlice.controllerShutdown) return;
    if (change.kind === "settings") {
      for (const platform of PLATFORMS) {
        if (!change.previous.platform[platform].enabled) continue;
        if (change.settings.platform[platform].enabled) continue;
        const state = await ports.storage.loadState();
        await observe(platform, state, state, change.settings);
      }
      return;
    }
    for (const platform of change.platforms) {
      const { previous, state } = change;
      const stored = state.problemAlerts?.[platform];
      // Most commits change nothing here. Settings are read only when one may.
      const { record } = observeProblems(stored, previous, state, platform, {
        missingMeansSignedOut,
        enabled: true,
        criticalFailurePromptEnabled: true,
      });
      if (jsonEquivalent(stored, record)) continue;
      await observe(platform, previous, state, await ports.storage.loadSettings());
    }
  });
}
