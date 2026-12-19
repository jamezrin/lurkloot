import type { EngineEvent } from "@lurkloot/shared/events";
import {
  type Platform,
  PLATFORMS,
  type SchedulerState,
  type WatchReasonCode,
} from "@lurkloot/shared/models";

// Core tells "this platform is off" (platform_disabled) from "all of farming is
// off" (automation_disabled) by the settings, and the settings of an engine
// with one platform show the other one off. So core always takes that engine's
// platform being off for the second, which the engine cannot know. These turn
// the reason into the first wherever it leaves the controller, and back in the
// state the controller loads, so it does not see a new reason on every tick.
export interface DisabledReason {
  outgoing(state: SchedulerState): SchedulerState;
  incoming(state: SchedulerState): SchedulerState;
  event(event: EngineEvent): EngineEvent;
}

export function createDisabledReason(farmed: readonly Platform[]): DisabledReason {
  if (PLATFORMS.every((platform) => farmed.includes(platform)))
    return { outgoing: (state) => state, incoming: (state) => state, event: (event) => event };

  const replace =
    (from: WatchReasonCode, to: WatchReasonCode) =>
    (state: SchedulerState): SchedulerState => {
      const affected = farmed.filter((platform) => state.sessions[platform].reasonCode === from);
      if (affected.length === 0) return state;
      const sessions = { ...state.sessions };
      for (const platform of affected)
        sessions[platform] = { ...sessions[platform], reasonCode: to };
      return { ...state, sessions };
    };

  return {
    outgoing: replace("automation_disabled", "platform_disabled"),
    incoming: replace("platform_disabled", "automation_disabled"),
    event: (event) => {
      // Core's line for a platform that was turned off carries no reason code.
      if (event.category === "diagnostic" && event.message === "Automation disabled")
        return { ...event, message: "Platform disabled" };
      const { data } = event;
      if (!data || !("reason" in data) || data.reason !== "automation_disabled") return event;
      return {
        ...event,
        // A diagnostic that restates an activity event also has it in its text.
        ...(event.category === "diagnostic"
          ? {
              message: event.message.replace(
                "reason=automation_disabled",
                "reason=platform_disabled",
              ),
            }
          : {}),
        data: { ...data, reason: "platform_disabled" },
      } as EngineEvent;
    },
  };
}
