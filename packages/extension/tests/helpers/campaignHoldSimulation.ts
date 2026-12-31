import { vi } from "vitest";
import type { ActivityEvent, EngineEvent } from "@lurkloot/shared/events";
import type {
  ChannelCandidate,
  DropCampaign,
  DropReward,
  ExtensionSettings,
  Platform,
  SchedulerState,
  WatchSession,
} from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { runSchedulerTick, type SchedulerMockAdapter } from "./schedulerTick";

// Hours of scheduler ticks, one a minute, against a simulated platform that
// credits only some channels (#1448). Needs fake timers.

export const MINUTE = 60_000;
export const HOUR = 60;

export const channelUrl = (platform: Platform, username: string) =>
  platform === "twitch" ? `https://www.twitch.tv/${username}` : `https://kick.com/${username}`;

// A campaign as the platform holds it: what the account has watched of it, and
// which of its channels are live and pay.
export interface SimCampaign {
  id: string;
  channels: string[];
  // The channels a watched minute is credited on. None by default.
  pays?: readonly string[];
  watched?: number;
  required?: number;
  // The reading the platform reports, when it is not `watched`.
  reported?: (watched: number, minute: number) => number;
  // Whether the adapter could not read the progress.
  unread?: (minute: number) => boolean;
  // When it can be farmed at all, in minutes from the start.
  from?: number;
  patch?: Partial<DropCampaign>;
  reward?: Partial<DropReward>;
  // All of its rewards, when it has more than the one.
  rewards?: (watched: number, minute: number) => DropReward[];
}

export interface SimOptions {
  platform?: Platform;
  settings?: Record<string, unknown>;
  tabless?: boolean;
  minutes: number;
  // Runs before each tick and may change the world or the state.
  before?: (context: {
    minute: number;
    state: SchedulerState;
    campaigns: Map<string, SimCampaign>;
  }) => SchedulerState | void;
  // Settings that change over the run.
  settingsAt?: (minute: number, settings: ExtensionSettings) => ExtensionSettings;
  offline?: (login: string, minute: number) => boolean;
  healthy?: (minute: number) => boolean;
  failing?: (minute: number) => boolean;
  // Minutes in which the platform credits nobody.
  outage?: (minute: number) => boolean;
  // Reads the campaigns instead of the simulated platform.
  refresh?: (session: WatchSession | undefined, minute: number) => Promise<DropCampaign[]>;
  claimReward?: (reward: DropReward, campaign: DropCampaign) => boolean;
}

export interface SimResult {
  state: SchedulerState;
  events: ActivityEvent[];
  // Minutes spent on each channel, and the campaign watched each minute.
  channels: Record<string, number>;
  timeline: Array<string | undefined>;
  tabOpens: number;
}

export async function simulate(sim: SimCampaign[], options: SimOptions): Promise<SimResult> {
  const platform = options.platform ?? "twitch";
  const campaigns = new Map(sim.map((entry) => [entry.id, { ...entry }]));
  let minute = 0;
  let openTab: number | undefined;
  let tabOpens = 0;

  const read = (entry: SimCampaign): DropCampaign => {
    const watched = entry.watched ?? 0;
    const required = entry.required ?? 10_000;
    const reported = Math.min(entry.reported?.(watched, minute) ?? watched, required);
    return {
      id: entry.id,
      platform,
      name: `Campaign ${entry.id}`,
      status: "active",
      // In list order, so the first campaign ranks first.
      endsAt: new Date(
        Date.UTC(2027, 5, 1 + [...campaigns.keys()].indexOf(entry.id)),
      ).toISOString(),
      categoryId: `category-${entry.id}`,
      gameName: `Game ${entry.id}`,
      rewards: [
        {
          id: `reward-${entry.id}`,
          name: `Reward ${entry.id}`,
          requiredMinutes: required,
          watchedMinutes: reported,
          status: reported >= required ? "claimed" : reported > 0 ? "in_progress" : "locked",
          ...entry.reward,
        },
      ],
      ...(entry.rewards ? { rewards: entry.rewards(watched, minute) } : {}),
      ...(entry.unread?.(minute) ? { progressUnread: true as const } : {}),
      ...entry.patch,
    };
  };
  const adapter = (): SchedulerMockAdapter => ({
    platform,
    ...(options.tabless ? { supportsTabless: true } : {}),
    checkAuthHealth: vi.fn(async () => ({ status: "healthy" as const })),
    refreshCampaigns: vi.fn(async (session?: WatchSession) => {
      if (options.failing?.(minute)) throw new Error("The platform is down");
      if (options.refresh) return options.refresh(session, minute);
      return [...campaigns.values()].filter((entry) => (entry.from ?? 0) <= minute).map(read);
    }),
    listCandidateChannels: vi.fn(async (campaign: DropCampaign) =>
      (campaigns.get(campaign.id)?.channels ?? []).map(
        (username, index): ChannelCandidate => ({
          platform,
          username,
          url: channelUrl(platform, username),
          live: true,
          viewerCount: 1_000 - index,
        }),
      ),
    ),
    checkChannel: vi.fn(async (candidate) => ({
      live: !options.offline?.(candidate.username, minute),
      categoryMatches: true,
      candidate,
    })),
    claimReward: vi.fn(async (reward, campaign) => options.claimReward?.(reward, campaign) ?? true),
    prepareWatchTab: vi.fn(async (_channel, session) => {
      const reused = openTab !== undefined && session?.tabId === openTab;
      if (!reused) {
        tabOpens += 1;
        openTab = 100 + tabOpens;
      }
      return { tabId: openTab!, managedByExtension: true };
    }),
    stopWatchTab: vi.fn(async () => {
      openTab = undefined;
    }),
  });
  const other: Platform = platform === "twitch" ? "kick" : "twitch";
  const idle = { ...adapter(), platform: other };
  const adapters = { [platform]: adapter(), [other]: idle } as Record<
    Platform,
    SchedulerMockAdapter
  >;
  const baseSettings = mergeSettings({
    tablessMode: options.tabless ?? false,
    ...options.settings,
    platform: {
      [platform]: {
        enabled: true,
        ...(options.settings?.platform as Record<string, object> | undefined)?.[platform],
      },
      [other]: { enabled: false },
    },
  } as never) as ExtensionSettings;

  let state = {
    authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
    sessions: {
      twitch: { platform: "twitch", status: "idle", offlineChecks: 0 },
      kick: { platform: "kick", status: "idle", offlineChecks: 0 },
    },
    campaigns: { twitch: [], kick: [] },
  } as SchedulerState;
  const events: ActivityEvent[] = [];
  const channels: Record<string, number> = {};
  const timeline: Array<string | undefined> = [];

  for (; minute < options.minutes; minute += 1) {
    const watching = state.sessions[platform];
    const healthy = options.healthy?.(minute) ?? true;
    if (watching.status === "watching") {
      const checkedAt = new Date().toISOString();
      state = {
        ...state,
        sessions: {
          ...state.sessions,
          [platform]: {
            ...watching,
            ...(watching.watchMode === "tabless"
              ? { lastHeartbeatAt: checkedAt, lastHeartbeatOk: healthy }
              : {
                  playback: {
                    platform,
                    checkedAt,
                    videoCount: 1,
                    mutedVideoCount: 1,
                    unmutedVideoCount: 0,
                    playingVideoCount: healthy ? 1 : 0,
                    blockedPlaybackCount: 0,
                    documentHidden: true,
                  },
                }),
          },
        },
      };
    }
    state = options.before?.({ minute, state, campaigns }) ?? state;
    const settings = options.settingsAt?.(minute, baseSettings) ?? baseSettings;
    const result = await runSchedulerTick(state, settings, adapters, { platforms: [platform] });
    state = result.state;
    events.push(
      ...result.events.filter(
        (event: EngineEvent): event is ActivityEvent => event.category === "activity",
      ),
    );
    const session = state.sessions[platform];
    const login = session.status === "watching" ? session.channel?.username : undefined;
    channels[login ?? session.status] = (channels[login ?? session.status] ?? 0) + 1;
    timeline.push(session.status === "watching" ? session.campaignId : undefined);
    const watched = session.campaignId ? campaigns.get(session.campaignId) : undefined;
    if (watched && login && watched.pays?.includes(login) && !options.outage?.(minute))
      watched.watched = (watched.watched ?? 0) + 1;
    vi.advanceTimersByTime(MINUTE);
  }
  return { state, events, channels, timeline, tabOpens };
}

export const setAsideEvents = (result: SimResult) =>
  result.events.flatMap((event) => (event.code === "campaign_set_aside" ? [event] : []));
export const minutesOn = (result: SimResult, campaignId: string) =>
  result.timeline.filter((id) => id === campaignId).length;
export const holdOf = (result: SimResult, campaignId: string, platform: Platform = "twitch") =>
  result.state.campaignHolds?.[platform]?.find((hold) => hold.campaignId === campaignId);
// The run as "campaign:minutes" stretches.
export const stretches = (result: SimResult) => {
  const out: Array<[string, number]> = [];
  for (const id of result.timeline) {
    const last = out.at(-1);
    if (last && last[0] === (id ?? "-")) last[1] += 1;
    else out.push([id ?? "-", 1]);
  }
  return out.map(([id, minutes]) => `${id}:${minutes}`);
};

export const good: SimCampaign = { id: "good", channels: ["goodchan"], pays: ["goodchan"] };
export const dead = (count = 1, id = "dead"): SimCampaign => ({
  id,
  channels: Array.from({ length: count }, (_, index) => `${id}${index}`),
});
