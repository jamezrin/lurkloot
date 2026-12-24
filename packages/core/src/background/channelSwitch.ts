import type { ChannelSwitchResult, CoreRuntimeMessage } from "@lurkloot/shared/messages";
import type { EngineSettings, Platform, WatchSession } from "@lurkloot/shared/models";
import { hasRoomForExtraTick } from "../core/criticalHealth";
import { lateBound } from "./context";
import type { ControllerCalls } from "./types";

// A tick can lose its commit to another writer, which asks for one more tick.
const MAX_TICKS = 3;

// How long "no other channel" is repeated without another search. Every press
// would otherwise look up all the channels again.
const NOTHING_FOUND_MS = 10_000;

// The drop and channel a press is about, and the id that marks it.
type SwitchRequest = NonNullable<WatchSession["channelSwitch"]>;

interface Press {
  from: string;
  result: Promise<ChannelSwitchResult>;
  // The request it put on the session, unless it was refused.
  asked?: SwitchRequest;
  // Set once it found nothing: how long that answer stands for the same drop.
  until?: number;
}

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
): Pick<ControllerCalls<S>, "switchChannel" | "runningSwitchId"> {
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
  // this client or another, gets the answer of the one that is running, or that
  // has just found nothing.
  const presses: Partial<Record<Platform, Press>> = {};
  // The request the press that is running put on the session. In memory only, so
  // one found in storage after a restart is nobody's.
  const requests: Partial<Record<Platform, SwitchRequest>> = {};

  async function switchChannel({
    platform,
    channel,
  }: Extract<CoreRuntimeMessage, { type: "switchChannel" }>): Promise<ChannelSwitchResult> {
    const from = typeof channel === "string" ? channel.trim().toLowerCase() : "";
    if (!from) return { outcome: "not_watching" };
    for (;;) {
      const current = presses[platform];
      if (!current) break;
      if (current.until === undefined) {
        if (current.from === from) return current.result;
        await current.result.catch(() => undefined);
        continue;
      }
      if (current.from !== from || Date.now() >= current.until) break;
      // The answer was for one drop, and another may be watched by now.
      const session = (await readState()).sessions[platform];
      if (presses[platform] !== current) continue;
      if (current.asked && watchesStill(session, current.asked)) return current.result;
      break;
    }
    const press: Press = {
      from,
      result: run(platform, from, (request) => {
        press.asked = request;
      }).then(
        (result) => {
          if (result.outcome === "no_other_channel") press.until = Date.now() + NOTHING_FOUND_MS;
          else delete presses[platform];
          return result;
        },
        (error) => {
          delete presses[platform];
          throw error;
        },
      ),
    };
    presses[platform] = press;
    return press.result;
  }

  async function run(
    platform: Platform,
    from: string,
    onAsked: (request: SwitchRequest) => void,
  ): Promise<ChannelSwitchResult> {
    const id = crypto.randomUUID();
    const refused = await request(platform, id, from);
    if (refused) return refused;
    const asked = requests[platform]!;
    onAsked(asked);
    try {
      for (let ticks = 0; ticks < MAX_TICKS; ticks += 1) {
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
        const session = (await readState()).sessions[platform];
        // Without a finished search nobody knows whether there is another, nor
        // while a channel that may be one could not be checked.
        const attempt = discoverySnapshot(platform).lastAttempt;
        const searched = attempt?.complete === true;
        const answered = session.channelSwitch?.id !== id;
        if (settled?.status === "rejected" || !searched) return outcome(session, asked, false);
        if (answered) return outcome(session, asked, !attempt.metrics?.uncheckedAlternatives);
      }
      return outcome((await readState()).sessions[platform], asked, false);
    } finally {
      delete requests[platform];
      await withdraw(platform, id);
    }
  }

  // Puts the request on the session, or says why there is nothing to ask.
  async function request(
    platform: Platform,
    id: string,
    from: string,
  ): Promise<ChannelSwitchResult | undefined> {
    let refused: ChannelSwitchResult | undefined;
    const [settings] = await readSettingsAndState();
    await withStateLock(async () => {
      await commitState([platform], undefined, (state) => {
        refused = undefined;
        const session = state.sessions[platform];
        if (!settings.platform[platform].enabled || !watchesDrop(session)) {
          refused = { outcome: "not_watching" };
        } else if (session.channel.username.toLowerCase() !== from) {
          // Another client, or a tick, moved it since the user looked.
          refused = { outcome: "switched", channel: channelName(session.channel) };
        } else if (
          settings.criticalFailurePromptEnabled
          && !hasRoomForExtraTick(state, platform, Date.now())
        ) {
          // With the prompt off nothing acts on the detector, or releases it.
          refused = { outcome: "limited" };
        } else {
          // Before the commit, so no tick meets a request it takes for nobody's.
          const { campaignId, rewardId } = session;
          const channelSwitch = { id, from, campaignId, rewardId };
          requests[platform] = channelSwitch;
          return {
            ...state,
            sessions: { ...state.sessions, [platform]: { ...session, channelSwitch } },
          };
        }
        return undefined;
      });
    }, [platform]);
    if (!refused) diagnosticEvent("info", `The user asked to leave channel ${from}`, platform);
    return refused;
  }

  // A tick that answers removes the request. One that did not run, or could not
  // look, leaves it.
  async function withdraw(platform: Platform, id: string): Promise<void> {
    await withStateLock(async () => {
      await commitState([platform], undefined, (state) => {
        const { channelSwitch, ...session } = state.sessions[platform];
        if (channelSwitch?.id !== id) return undefined;
        return { ...state, sessions: { ...state.sessions, [platform]: session } };
      });
    }, [platform]);
  }

  return { switchChannel, runningSwitchId: (platform) => requests[platform]?.id };
}

type DropSession = WatchSession & {
  channel: NonNullable<WatchSession["channel"]>;
  campaignId: string;
  rewardId: string;
};

function watchesDrop(session: WatchSession): session is DropSession {
  return (
    session.status === "watching"
    && session.channel !== undefined
    && session.campaignId !== undefined
    && session.rewardId !== undefined
    && !session.supplementalWatch
  );
}

function watchesSameDrop(session: WatchSession, asked: SwitchRequest): session is DropSession {
  return (
    watchesDrop(session)
    && session.campaignId === asked.campaignId
    && session.rewardId === asked.rewardId
  );
}

function watchesStill(session: WatchSession, asked: SwitchRequest): boolean {
  return watchesSameDrop(session, asked) && session.channel.username.toLowerCase() === asked.from;
}

function channelName(channel: DropSession["channel"]): string {
  return channel.displayName ?? channel.username;
}

// `searchedAll`: a search made for the request has looked at every channel.
function outcome(
  session: WatchSession,
  asked: SwitchRequest,
  searchedAll: boolean,
): ChannelSwitchResult {
  if (session.status === "error") return { outcome: "failed" };
  if (!watchesSameDrop(session, asked)) return { outcome: "not_watching" };
  if (session.channel.username.toLowerCase() !== asked.from)
    return { outcome: "switched", channel: channelName(session.channel) };
  return { outcome: searchedAll ? "no_other_channel" : "failed" };
}
