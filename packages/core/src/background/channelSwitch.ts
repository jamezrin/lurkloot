import type { ChannelSwitchResult, CoreRuntimeMessage } from "@lurkloot/shared/messages";
import type { EngineSettings, Platform, WatchSession } from "@lurkloot/shared/models";
import { channelSwitchLimited } from "../core/noProgressHold";
import { lateBound } from "./context";
import type { ControllerCalls } from "./types";

// A tick can lose its commit to another writer, which asks for one more tick.
const MAX_TICKS = 3;

// Moving a drop to another channel at the user's request (#1456). The request
// is a mark on the watch session, and the platform's own tick answers it
// (answerChannelSwitch in scheduler.ts), so a switch goes through the same
// discovery, selection, tab and heartbeat path as every other move, and the
// current watch runs on until another channel is chosen.
export function createChannelSwitch<S extends EngineSettings>(
  calls: Pick<
    ControllerCalls<S>,
    | "commitState"
    | "completeTickAndHandOff"
    | "diagnosticEvent"
    | "discoverySnapshot"
    | "readSettingsAndState"
    | "readState"
    | "requestTickBatch"
    | "trackBackgroundWork"
    | "withStateLock"
  >,
): Pick<ControllerCalls<S>, "switchChannel"> {
  const {
    commitState,
    completeTickAndHandOff,
    diagnosticEvent,
    discoverySnapshot,
    readSettingsAndState,
    readState,
    requestTickBatch,
    trackBackgroundWork,
    withStateLock,
  } = lateBound(calls);

  // One switch per platform at a time. A second press for the same channel, from
  // this client or another, gets the answer of the one that is running.
  const running: Partial<Record<Platform, { from: string; result: Promise<ChannelSwitchResult> }>> =
    {};

  async function switchChannel({
    platform,
    channel,
  }: Extract<CoreRuntimeMessage, { type: "switchChannel" }>): Promise<ChannelSwitchResult> {
    const from = typeof channel === "string" ? channel.trim().toLowerCase() : "";
    if (!from) return { outcome: "not_watching" };
    for (;;) {
      const current = running[platform];
      if (!current) break;
      if (current.from === from) return current.result;
      await current.result.catch(() => undefined);
    }
    const result = run(platform, from).finally(() => {
      delete running[platform];
    });
    running[platform] = { from, result };
    return result;
  }

  async function run(platform: Platform, from: string): Promise<ChannelSwitchResult> {
    const refused = await request(platform, from);
    if (refused) return refused;
    try {
      let answered = false;
      for (let ticks = 0; ticks < MAX_TICKS && !answered; ticks += 1) {
        // The first tick looks for channels again: discovery stops at the first
        // live one, so what it holds has no other. A later one is there only
        // because another writer won the commit, and re-selects from that.
        const batch = requestTickBatch(
          [platform],
          ticks === 0 ? "channel_switch" : "tick_superseded",
        );
        // Rewards the tick claims are followed up as after any tick, without
        // keeping the user waiting for it.
        trackBackgroundWork(completeTickAndHandOff(batch).catch(() => undefined));
        const [settled] = await batch.settled;
        if (settled?.status === "rejected") break;
        answered = (await readState()).sessions[platform].channelSwitch?.from !== from;
        if (discoverySnapshot(platform).lastAttempt?.complete !== true) break;
      }
      return outcome((await readState()).sessions[platform], from);
    } finally {
      await withdraw(platform, from);
    }
  }

  // Puts the request on the session, or says why there is nothing to ask.
  async function request(
    platform: Platform,
    from: string,
  ): Promise<ChannelSwitchResult | undefined> {
    let refused: ChannelSwitchResult | undefined;
    const [settings] = await readSettingsAndState();
    await withStateLock(async () => {
      await commitState([platform], undefined, (state) => {
        const session = state.sessions[platform];
        if (!settings.platform[platform].enabled || !watchesDrop(session)) {
          refused = { outcome: "not_watching" };
        } else if (session.channel.username.toLowerCase() !== from) {
          // Another client, or a tick, moved it since the user looked.
          refused = { outcome: "switched", channel: channelName(session.channel) };
        } else if (channelSwitchLimited(session.noProgressChannels, session, Date.now())) {
          refused = { outcome: "limited" };
        } else {
          return {
            ...state,
            sessions: { ...state.sessions, [platform]: { ...session, channelSwitch: { from } } },
          };
        }
        return undefined;
      });
    }, [platform]);
    if (!refused) {
      diagnosticEvent("info", `The user asked to leave channel ${from}`, platform);
    }
    return refused;
  }

  // A tick that answers removes the request. One that did not run, or could not
  // look, leaves it, and it must not move the watch some time later.
  async function withdraw(platform: Platform, from: string): Promise<void> {
    await withStateLock(async () => {
      await commitState([platform], undefined, (state) => {
        const session = state.sessions[platform];
        if (session.channelSwitch?.from !== from) return undefined;
        const { channelSwitch: _withdrawn, ...rest } = session;
        return { ...state, sessions: { ...state.sessions, [platform]: rest } };
      });
    }, [platform]);
  }

  return { switchChannel };
}

type DropSession = WatchSession & { channel: NonNullable<WatchSession["channel"]> };

function watchesDrop(session: WatchSession): session is DropSession {
  return (
    session.status === "watching"
    && session.channel !== undefined
    && session.campaignId !== undefined
    && session.rewardId !== undefined
    && !session.supplementalWatch
  );
}

function channelName(channel: DropSession["channel"]): string {
  return channel.displayName ?? channel.username;
}

function outcome(session: WatchSession, from: string): ChannelSwitchResult {
  if (session.status === "error" || session.channelSwitch?.from === from)
    return { outcome: "failed" };
  if (!watchesDrop(session)) return { outcome: "not_watching" };
  return session.channel.username.toLowerCase() === from
    ? { outcome: "no_other_channel" }
    : { outcome: "switched", channel: channelName(session.channel) };
}
