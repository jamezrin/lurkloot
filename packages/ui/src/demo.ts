import type {
  ActivityPage,
  ActivitySessionsPage,
  CategorySearchResult,
  ChannelSwitchResult,
  DiagnosticsExport,
  PlaybackControl,
  RewardCodeReveal,
  RewardLaneSelection,
  RuntimeMessage,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import type { ActivityEvent, StoredEngineEvent } from "@lurkloot/shared/events";
import type {
  ChannelPointsBalanceEntry,
  DropCampaign,
  Platform,
  SupportedLocale,
  TwitchExtensionSummary,
} from "@lurkloot/shared/models";
import { applySettingsPatch, DEFAULT_SETTINGS, mergeSettings } from "@lurkloot/shared/settings";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import {
  localDayKey,
  shiftDayKey,
  WATCH_STREAK_HISTORY_DAYS,
  type WatchStreakHistory,
} from "@lurkloot/shared/watchStreakHistory";
import type { PopupAdapter } from "./types";
import { openHttpsLink } from "./links";

export type DemoScenario = "default" | "tour";

const DEMO_REWARD_CODE = "SAMPLE-NOT-A-REAL-CODE";

function withDemoRedeemedCode(
  snapshot: RuntimeSnapshot,
  message: Extract<RuntimeMessage, { type: "markRewardCodeRedeemed" }>,
): RuntimeSnapshot {
  const { platform, accountId, campaignId, rewardId, redeemed } = message;
  const list = snapshot.state.rewardCodes?.[platform];
  if (list?.accountId !== accountId) return snapshot;
  const records = list.records.map((record) => {
    if (record.campaignId !== campaignId || record.rewardId !== rewardId) return record;
    const { redeemedAt: _mark, ...rest } = record;
    return redeemed ? { ...rest, redeemedAt: new Date().toISOString() } : rest;
  });
  return {
    ...snapshot,
    state: {
      ...snapshot.state,
      rewardCodes: { ...snapshot.state.rewardCodes, [platform]: { ...list, records } },
    },
  };
}

function handleDemoMessage(
  message: RuntimeMessage,
  scenario: DemoScenario,
):
  | RuntimeSnapshot
  | PlaybackControl
  | CategorySearchResult
  | ActivityPage
  | ActivitySessionsPage
  | DiagnosticsExport
  | RewardCodeReveal
  | RewardLaneSelection
  | ChannelSwitchResult
  | undefined {
  switch (message.type) {
    case "getSnapshot":
    case "tickNow":
      return demoSnapshot(scenario);
    case "searchCategories":
      return {
        categories: [
          { id: "marathon legends", name: "Marathon Legends" },
          { id: "starfall arena", name: "Starfall Arena" },
          { id: "spellforge", name: "Spellforge" },
        ].filter((category) => category.name.toLowerCase().includes(message.query.toLowerCase())),
      };
    case "saveSettings":
      return {
        ...demoSnapshot(scenario),
        settings: applySettingsPatch(demoSnapshot(scenario).settings, message.settingsPatch),
      };
    case "setAutomation":
      return {
        ...demoSnapshot(scenario),
        settings: mergeSettings({
          ...demoSnapshot(scenario).settings,
          platform: {
            ...demoSnapshot(scenario).settings.platform,
            [message.platform]: {
              ...demoSnapshot(scenario).settings.platform[message.platform],
              enabled: message.enabled,
            },
          },
        }),
      };
    case "setPlatformEnabled":
      return {
        ...demoSnapshot(scenario),
        settings: mergeSettings({
          ...demoSnapshot(scenario).settings,
          platform: {
            ...demoSnapshot(scenario).settings.platform,
            [message.platform]: {
              ...demoSnapshot(scenario).settings.platform[message.platform],
              enabled: message.enabled,
            },
          },
        }),
      };
    case "selectRewardLane":
      return { selected: true };
    // The demo's channels never change.
    case "switchChannel":
      return { outcome: "no_other_channel" };
    // Not a code of any platform or game, and it says so.
    case "revealRewardCode":
      return { ok: true, code: DEMO_REWARD_CODE };
    case "markRewardCodeRedeemed":
      return withDemoRedeemedCode(demoSnapshot(scenario), message);
    case "removeCompletedCampaigns": {
      const snapshot = demoSnapshot(scenario);
      const { platform, campaignIds } = message;
      return {
        ...snapshot,
        state: {
          ...snapshot.state,
          campaigns: {
            ...snapshot.state.campaigns,
            [platform]: snapshot.state.campaigns[platform].filter(
              (campaign) => !campaignIds.includes(campaign.id),
            ),
          },
        },
      };
    }
    case "claimReward":
    case "playbackTelemetry":
    case "clearActivity":
    // The demo host never offers credential export (no exportCredentials hook),
    // so this is unreachable — return a snapshot to keep the switch exhaustive.
    case "exportCliCredentials":
      return demoSnapshot(scenario);
    case "getActivity":
      return {
        events: scenario === "tour" ? tourActivity(message.platform, message.category) : [],
        nextCursor: undefined,
      };
    case "getActivitySessions":
      return { sessions: scenario === "tour" ? tourSessions(message.platform) : [] };
    case "exportDiagnostics":
      return { events: [] };
    case "getPlaybackControl":
      return { managed: true, keepVideosUnmuted: true, ownTab: true, broughtToFront: false };
  }
}

export function createDemoPopupAdapter(options?: {
  locale?: SupportedLocale;
  version?: string;
  // "tour" layers the onboarding tour's data onto the default demo; omitting it
  // keeps the landing site, screenshots and promo artwork exactly as they were.
  scenario?: DemoScenario;
}): PopupAdapter {
  const scenario = options?.scenario ?? "default";
  const store: Record<string, unknown> = {};
  // The channels a viewer added. The popup keeps its own copy of the settings,
  // so this is all the demo has to remember of them.
  const added = new Set<string>();
  return {
    version: options?.version ?? "1.0.0",
    send: async <T>(message: RuntimeMessage) => {
      if (message.type === "saveSettings") {
        for (const { watchlistChannels = [] } of Object.values(
          message.settingsPatch.platform ?? {},
        ))
          for (const login of watchlistChannels) added.add(login);
      }
      const answer = handleDemoMessage(message, scenario);
      return (answer && "state" in answer ? withDemoWatchlistRead(answer, added) : answer) as T;
    },
    getStorage: async (keys?: string | string[]) => {
      if (typeof keys === "string") return { [keys]: store[keys] };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, store[key]]));
      return { ...store };
    },
    setStorage: async (values: Record<string, unknown>) => {
      Object.assign(store, values);
    },
    async patchStorage(key, fields) {
      store[key] = { ...(store[key] as object), ...fields };
    },
    getMessage: () => "",
    getUiLanguage: () => options?.locale ?? "en",
    openLink: (url) =>
      openHttpsLink(url, (safeUrl) => window.open(safeUrl, "_blank", "noopener,noreferrer")),
  };
}

// No engine reads the demo's Watchlist, so every channel in it counts as read and
// offline: otherwise its rows would say they are being checked for good.
function withDemoWatchlistRead(
  snapshot: RuntimeSnapshot,
  added: ReadonlySet<string>,
): RuntimeSnapshot {
  const checkedAt = new Date().toISOString();
  const poll = (platform: Platform) => ({
    lastCheckedAt: checkedAt,
    channels: Object.fromEntries(
      [...snapshot.settings.platform[platform].watchlistChannels, ...added].map((login) => [
        login.toLowerCase(),
        { checkedAt, status: { live: false }, fetchedAt: checkedAt },
      ]),
    ),
  });
  return {
    ...snapshot,
    state: {
      ...snapshot.state,
      watchlistStatus: { twitch: poll("twitch"), kick: poll("kick") },
    },
  };
}

function demoSnapshot(scenario: DemoScenario): RuntimeSnapshot {
  const snapshot = defaultDemoSnapshot();
  return scenario === "tour" ? tourSnapshot(snapshot) : snapshot;
}

function defaultDemoSnapshot(): RuntimeSnapshot {
  const now = Date.now();
  const inHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const settings = mergeSettings({
    ...DEFAULT_SETTINGS,
    platform: {
      twitch: {
        enabled: true,
        campaignPins: ["tw-marathon"],
        excludedCampaignIds: [],
        campaignMode: "all",
        pickedCampaignIds: [],
        watchSourcePriority: [...DEFAULT_SETTINGS.platform.twitch.watchSourcePriority],
        watchlistChannels: ["rivalspilot", "lootforge", "nightrunlive"],
        excludedChannels: ["spoilerboss"],
        strictCampaignAvailability: false,
        endingBeforeDailyRewards: false,
        channelPointsPushClaim: true,
        joinRaids: false,
        watchStreakDefault: "picked",
        watchStreakChannels: ["rivalspilot", "lootforge", "starboundkat"],
        watchStreakIgnoredChannels: [],
        watchlistSecondChannel: false,
        categoryMode: "include",
        rewardFilter: defaultRewardFilter("twitch"),
        unlinkedCampaigns: "include",
        categories: [
          { id: "marathon legends", name: "Marathon Legends" },
          { id: "starfall arena", name: "Starfall Arena" },
          { id: "spellforge", name: "Spellforge" },
          { id: "pixel parade", name: "Pixel Parade" },
        ],
        // Starfall Arena is a favourite: its campaigns rank above the strategy
        // without being pinned, which is what the demo is meant to show.
        favouriteCategories: [{ id: "starfall arena", name: "Starfall Arena" }],
        blockedCategories: [],
        autoClaimChannelPoints: true,
      },
      kick: {
        enabled: true,
        campaignPins: [],
        excludedCampaignIds: [],
        campaignMode: "all",
        pickedCampaignIds: [],
        watchSourcePriority: [...DEFAULT_SETTINGS.platform.kick.watchSourcePriority],
        watchlistChannels: ["greenroomgg", "pixelboost"],
        excludedChannels: [],
        categoryMode: "all",
        rewardFilter: defaultRewardFilter("kick"),
        unlinkedCampaigns: "include",
        categories: [{ id: "just chatting", name: "Just Chatting" }],
        favouriteCategories: [],
        // Exercises the denylist alongside Twitch's allowlist: Kick farms every
        // category except this one.
        blockedCategories: [{ id: "just chatting", name: "Just Chatting" }],
        autoClaimChallenges: true,
      },
    },
  });

  const twitchCampaigns: DropCampaign[] = [
    {
      id: "tw-marathon",
      platform: "twitch",
      name: "Marathon Legends Launch Drops",
      gameName: "Marathon Legends",
      slug: "marathon-legends",
      categoryId: "marathon legends",
      startsAt: inHours(-18),
      endsAt: inHours(31),
      status: "active",
      accountLinked: true,
      eligibility: "eligible",
      priority: 3,
      allowedChannels: ["RivalsPilot", "DropHunter", "LootForge", "NightRunLive", "ArenaDesk"],
      rewards: [
        {
          id: "tw-marathon-badge",
          name: "Founder Badge",
          benefits: [{ id: "tw-marathon-badge-benefit", name: "Founder Badge", type: "badge" }],
          requiredMinutes: 30,
          watchedMinutes: 30,
          status: "claimed",
        },
        {
          id: "tw-marathon-boost",
          name: "Signal Booster",
          requiredMinutes: 60,
          watchedMinutes: 44,
          status: "in_progress",
          isCurrentReward: true,
        },
        {
          id: "tw-marathon-skin",
          name: "Chrome Runner Skin",
          requiredMinutes: 120,
          watchedMinutes: 0,
          status: "locked",
        },
        {
          id: "tw-marathon-charm",
          name: "Orbit Charm",
          requiredMinutes: 180,
          watchedMinutes: 0,
          status: "locked",
        },
        {
          id: "tw-marathon-emote",
          name: "Runner Emote",
          benefits: [{ id: "tw-marathon-emote-benefit", name: "Runner Emote", type: "emote" }],
          requiredMinutes: 240,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    },
    {
      id: "tw-starfall",
      platform: "twitch",
      name: "Starfall Arena Weekend",
      gameName: "Starfall Arena",
      slug: "starfall-arena",
      categoryId: "starfall arena",
      startsAt: inHours(-6),
      endsAt: inHours(54),
      status: "active",
      accountLinked: true,
      eligibility: "eligible",
      priority: 2,
      isGeneralDrop: true,
      rewards: [
        {
          id: "tw-starfall-crate",
          name: "Meteor Crate",
          requiredMinutes: 45,
          watchedMinutes: 18,
          status: "in_progress",
        },
        {
          id: "tw-starfall-emote",
          name: "Victory Emote",
          requiredMinutes: 90,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    },
    {
      id: "tw-spellforge",
      platform: "twitch",
      name: "Spellforge Creator Drops",
      gameName: "Spellforge",
      slug: "spellforge",
      categoryId: "spellforge",
      startsAt: inHours(-3),
      endsAt: inHours(78),
      status: "active",
      accountLinked: false,
      eligibility: "account_not_linked",
      priority: 1,
      allowedChannels: ["ManaCraft", "ArcaneHQ"],
      rewards: [
        {
          id: "tw-spellforge-card",
          name: "Arcane Card Back",
          requiredMinutes: 60,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    },
    // Badges across requirements, so the Queue's "Has badge" tab has a campaign
    // to farm: a watch badge, an item, and a badge sharing a reward with one.
    {
      id: "tw-pixel-parade",
      platform: "twitch",
      name: "Pixel Parade Community Badges",
      gameName: "Pixel Parade",
      slug: "pixel-parade",
      categoryId: "pixel parade",
      startsAt: inHours(-30),
      endsAt: inHours(140),
      status: "active",
      accountLinked: true,
      eligibility: "eligible",
      priority: 1,
      isGeneralDrop: true,
      rewards: [
        {
          id: "tw-pixel-parade-watch-badge",
          name: "Parade Badge",
          benefits: [{ id: "tw-pixel-parade-badge", name: "Parade Badge", type: "badge" }],
          requiredMinutes: 120,
          watchedMinutes: 35,
          status: "in_progress",
        },
        {
          id: "tw-pixel-parade-spray",
          name: "Confetti Spray",
          benefits: [
            {
              id: "tw-pixel-parade-spray",
              name: "Confetti Spray",
              type: "item",
            },
          ],
          requiredMinutes: 60,
          watchedMinutes: 35,
          status: "in_progress",
        },
        {
          // One reward, two benefits: the badge is not the first of them.
          id: "tw-pixel-parade-supporter",
          name: "Float Skin",
          benefits: [
            {
              id: "tw-pixel-parade-float",
              name: "Float Skin",
              type: "item",
            },
            {
              id: "tw-pixel-parade-supporter-badge",
              name: "Supporter Badge",
              type: "badge",
            },
          ],
          requiredMinutes: 30,
          requiredSubs: 1,
          requirement: "subscription",
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    },
    // One of each ended state, so Completed is a populated view in the demo and
    // in the store screenshots rather than an empty shell.
    {
      id: "tw-marathon-season1",
      platform: "twitch",
      name: "Marathon Legends Season 1",
      gameName: "Marathon Legends",
      slug: "marathon-legends",
      categoryId: "marathon legends",
      startsAt: inHours(-320),
      endsAt: inHours(-96),
      status: "completed",
      accountLinked: true,
      rewards: [
        {
          id: "tw-marathon-season1-banner",
          name: "Season 1 Banner",
          requiredMinutes: 60,
          watchedMinutes: 60,
          status: "claimed",
        },
        {
          id: "tw-marathon-season1-charm",
          name: "Relay Charm",
          requiredMinutes: 120,
          watchedMinutes: 120,
          status: "claimed",
        },
      ],
    },
    {
      id: "tw-starfall-preseason",
      platform: "twitch",
      name: "Starfall Arena Preseason",
      gameName: "Starfall Arena",
      slug: "starfall-arena",
      categoryId: "starfall arena",
      startsAt: inHours(-260),
      endsAt: inHours(-48),
      status: "expired",
      accountLinked: true,
      rewards: [
        {
          id: "tw-starfall-preseason-skin",
          name: "Comet Skin",
          requiredMinutes: 180,
          watchedMinutes: 45,
          status: "locked",
        },
      ],
    },
  ];

  const kickCampaigns: DropCampaign[] = [
    {
      id: "kick-arena",
      platform: "kick",
      name: "Arena Clash Creator Rewards",
      gameName: "Arena Clash",
      categoryId: "arena clash",
      startsAt: inHours(-11),
      endsAt: inHours(39),
      status: "active",
      accountLinked: true,
      eligibility: "eligible",
      priority: 2,
      allowedChannels: ["GreenRoomGG", "PixelBoost", "ClutchDesk"],
      rewards: [
        {
          id: "kick-arena-spray",
          name: "Neon Spray",
          requiredMinutes: 30,
          watchedMinutes: 30,
          status: "claimed",
        },
        {
          id: "kick-arena-token",
          name: "Drop Token",
          requiredMinutes: 90,
          watchedMinutes: 22,
          status: "in_progress",
        },
      ],
    },
  ];

  return {
    settings,
    state: {
      authHealth: {
        twitch: { status: "healthy", checkedAt: new Date().toISOString(), accountId: "1" },
        kick: { status: "healthy", checkedAt: new Date().toISOString() },
      },
      sessions: {
        twitch: {
          platform: "twitch",
          tabId: 42,
          tabManagedByExtension: true,
          campaignId: "tw-marathon",
          rewardId: "tw-marathon-boost",
          startedAt: inHours(-1.4),
          lastCheckedAt: inHours(-0.05),
          offlineChecks: 0,
          playbackChecks: 8,
          errorChecks: 0,
          status: "watching",
          message: "Farming eligible Twitch drop",
          channel: {
            platform: "twitch",
            username: "rivalspilot",
            displayName: "RivalsPilot",
            url: "https://www.twitch.tv/rivalspilot",
            campaignId: "tw-marathon",
            categoryId: "marathon legends",
            categoryName: "Marathon Legends",
            isAclMatch: true,
            viewerCount: 18420,
            live: true,
          },
        },
        kick: {
          platform: "kick",
          tabId: 43,
          tabManagedByExtension: true,
          campaignId: "kick-arena",
          rewardId: "kick-arena-token",
          startedAt: inHours(-0.8),
          lastCheckedAt: inHours(-0.04),
          offlineChecks: 0,
          playbackChecks: 5,
          errorChecks: 0,
          status: "watching",
          message: "Farming eligible Kick drop",
          channel: {
            platform: "kick",
            username: "greenroomgg",
            displayName: "GreenRoomGG",
            url: "https://kick.com/greenroomgg",
            campaignId: "kick-arena",
            categoryId: "arena clash",
            categoryName: "Arena Clash",
            isAclMatch: true,
            viewerCount: 9340,
            live: true,
          },
        },
      },
      campaigns: {
        twitch: twitchCampaigns,
        kick: kickCampaigns,
      },
      accountProgress: {
        kick: {
          lastCheckedAt: new Date(now - 120_000).toISOString(),
          fetchedAt: new Date(now - 120_000).toISOString(),
          progress: {
            platform: "kick",
            level: 34,
            progressXp: 5120,
            xpToNextLevel: 3080,
            streak: {
              length: 12,
              days: [
                { number: 8, status: "claimed" },
                { number: 9, status: "claimed" },
                { number: 10, status: "recharged" },
                { number: 11, status: "claimed" },
                { number: 12, status: "claimed" },
                { number: 13, status: "pending" },
                { number: 14, status: "future" },
              ],
              recharges: 1,
              broken: false,
            },
            dailyReward: { progressMinutes: 41, thresholdMinutes: 60, claimed: false },
          },
        },
      },
      rewardCodes: {
        twitch: {
          accountId: "1",
          checkedAt: inHours(-1),
          records: [
            {
              campaignId: "tw-spellforge-codes",
              rewardId: "tw-spellforge-emberwing",
              rewardName: "Emberwing Mount",
              gameName: "Spellforge",
              redeemUrl: "https://example.com/redeem",
              foundAt: inHours(-30),
              expiresAt: inHours(52),
            },
          ],
        },
      },
      watchStreaks: {
        twitch: {
          attempts: [
            {
              accountId: "1",
              channelId: "1001",
              broadcastId: "9001",
              username: "rivalspilot",
              outcome: "pending",
              startCount: 74,
              sent: 2,
              lastSentAt: new Date(now).toISOString(),
              startedAt: new Date(now - 60_000).toISOString(),
              updatedAt: new Date(now).toISOString(),
            },
          ],
          history: demoWatchStreakHistory(now),
        },
      },
      watchStreakLists: {
        twitch: {
          accountId: "1",
          checkedAt: new Date(now - 90_000).toISOString(),
          fetchedAt: new Date(now - 90_000).toISOString(),
          followsCheckedAt: new Date(now - 90_000).toISOString(),
          entries: [
            {
              channelId: "1001",
              login: "rivalspilot",
              displayName: "RivalsPilot",
              count: 74,
              due: true,
              followed: true,
              stream: { broadcastId: "9001" },
            },
            {
              channelId: "1002",
              login: "lootforge",
              displayName: "LootForge",
              count: 9,
              due: false,
              followed: false,
            },
            {
              channelId: "1003",
              login: "starboundkat",
              displayName: "StarboundKat",
              count: 31,
              due: true,
              followed: true,
              stream: { broadcastId: "9003" },
            },
            {
              channelId: "1004",
              login: "pixelforgelive",
              displayName: "PixelForgeLive",
              count: 5,
              due: true,
              followed: true,
            },
          ],
        },
      },
      channelPointsBalances: {
        twitch: {
          accountId: "1",
          channels: {
            rivalspilot: demoBalance(48_250, now - 60_000),
            lootforge: demoBalance(7_310, now - 25 * 60_000),
            nightrunlive: demoBalance(920, now - 24 * 60_000),
          },
        },
        kick: {
          accountId: "2",
          channels: {
            greenroomgg: demoBalance(3_480, now - 12 * 60_000),
            pixelboost: {
              checkedAt: new Date(now - 11 * 60_000).toISOString(),
              fetchedAt: new Date(now - 11 * 60_000).toISOString(),
              noPoints: true,
            },
          },
        },
      },
      lastTickAt: new Date(now - 45_000).toISOString(),
    },
  };
}

function demoBalance(points: number, readAt: number): ChannelPointsBalanceEntry {
  const at = new Date(readAt).toISOString();
  return { checkedAt: at, fetchedAt: at, points };
}

// Twelve weeks of streak history for the demo's maintained channels, the same
// on every load: each streams most days, and one missed a day last week.
function demoWatchStreakHistory(now: number): WatchStreakHistory {
  const today = localDayKey(now);
  const history: WatchStreakHistory = {};
  const channels: Array<[string, number, number]> = [
    ["rivalspilot", 0.8, 7],
    ["lootforge", 0.65, 3],
    ["nightrunlive", 0.35, 11],
  ];
  for (const [channel, rate, seed] of channels) {
    const days: WatchStreakHistory[string] = {};
    let value = seed;
    for (let offset = 1; offset < WATCH_STREAK_HISTORY_DAYS; offset += 1) {
      value = (value * 9301 + 49297) % 233280;
      if (value / 233280 < rate) days[shiftDayKey(today, -offset)] = "credited";
    }
    history[channel] = days;
  }
  history.lootforge![shiftDayKey(today, -9)] = "missed";
  history.lootforge![today] = "credited";
  return history;
}

// The tour reads the same data as the default demo, plus what its steps point at:
// the Queue shows every tier (pin, favourite, then the unlinked campaign farmed
// last), the Extensions step shows the providers (a retired one is hidden), and Tips stay out of the way.
function tourSnapshot(base: RuntimeSnapshot): RuntimeSnapshot {
  const now = Date.now();
  const updatedAt = new Date(now - 30_000).toISOString();
  const twitchExtensions: Record<"nopixel" | "fortnite", TwitchExtensionSummary> = {
    nopixel: {
      status: "farming",
      reasonCode: "watchtime",
      progress: [{ key: "daily-pack", earned: 2, required: 3 }],
      pending: [{ key: "giveaway", state: "open" }],
      channel: { username: "rivalspilot", displayName: "RivalsPilot" },
      updatedAt,
    },
    fortnite: {
      status: "farming",
      reasonCode: "collecting",
      progress: [{ key: "rewards", earned: 1, required: 4 }],
      pending: [{ key: "takeover", state: "open" }],
      channel: { username: "lootforge", displayName: "LootForge" },
      updatedAt,
    },
  };
  return {
    ...base,
    settings: {
      ...base.settings,
      showTips: false,
      twitchExtensions: {
        nopixel: { ...base.settings.twitchExtensions.nopixel, enabled: true },
        fortnite: { ...base.settings.twitchExtensions.fortnite, enabled: true },
        alienware: base.settings.twitchExtensions.alienware,
      },
      platform: {
        ...base.settings.platform,
        twitch: { ...base.settings.platform.twitch, unlinkedCampaigns: "last" },
      },
    },
    state: { ...base.state, twitchExtensions },
  };
}

// The tour's farming sessions: an open one per platform, with points by
// channel on Twitch, and a finished Twitch session before it.
function tourSessions(platform: Platform): FarmingSessionSummary[] {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const sessions: FarmingSessionSummary[] = [
    {
      id: "tour-tw-open",
      platform: "twitch",
      startedAt: at(90),
      tallies: {
        "channel_points:tour-1": {
          kind: "channel_points",
          subject: { id: "tour-1", login: "rivalspilot", name: "RivalsPilot" },
          total: 1_420,
          breakdown: {
            WATCH: { count: 9, amount: 450 },
            CLAIM: { count: 14, amount: 700 },
            WATCH_STREAK: { count: 1, amount: 270 },
          },
        },
        "channel_points:tour-2": {
          kind: "channel_points",
          subject: { id: "tour-2", login: "nightowlplays", name: "NightOwlPlays" },
          total: 380,
          breakdown: { WATCH: { count: 4, amount: 200 }, CLAIM: { count: 4, amount: 180 } },
        },
      },
      rewardCounts: {},
    },
    {
      id: "tour-tw-past",
      platform: "twitch",
      startedAt: at(320),
      endedAt: at(180),
      tallies: {
        "channel_points:tour-1": {
          kind: "channel_points",
          subject: { id: "tour-1", login: "rivalspilot", name: "RivalsPilot" },
          total: 2_150,
          breakdown: { WATCH: { count: 20, amount: 1_000 }, CLAIM: { count: 23, amount: 1_150 } },
        },
      },
      rewardCounts: { drop: 1 },
    },
    {
      id: "tour-kick-open",
      platform: "kick",
      startedAt: at(160),
      tallies: {},
      rewardCounts: { drop: 1, challenge_card: 1 },
    },
  ];
  return sessions.filter((session) => session.platform === platform);
}

function tourActivity(platform: Platform | undefined, category: string): StoredEngineEvent[] {
  if (category !== "activity") return [];
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const event = (id: string, minutesAgo: number, body: ActivityEvent): StoredEngineEvent => ({
    ...body,
    id: `tour-${id}`,
    at: at(minutesAgo),
  });
  const twitchReward = {
    campaignId: "tw-marathon",
    campaignName: "Marathon Legends Launch Drops",
  };
  const kickReward = { campaignId: "kick-arena", campaignName: "Arena Clash Creator Rewards" };
  const events: StoredEngineEvent[] = [
    event("tw-started", 84, {
      sessionId: "tour-tw-open",
      category: "activity",
      code: "farming_started",
      level: "info",
      platform: "twitch",
      data: {
        ...twitchReward,
        rewardId: "tw-marathon-boost",
        rewardName: "Signal Booster",
        channel: "rivalspilot",
      },
    }),
    event("tw-claimed", 190, {
      sessionId: "tour-tw-past",
      category: "activity",
      code: "reward_claimed",
      level: "info",
      platform: "twitch",
      data: {
        ...twitchReward,
        rewardId: "tw-marathon-badge",
        rewardName: "Founder Badge",
        method: "automatic",
      },
    }),
    event("tw-stopped", 205, {
      sessionId: "tour-tw-past",
      category: "activity",
      code: "farming_stopped",
      level: "info",
      platform: "twitch",
      data: {
        ...twitchReward,
        rewardId: "tw-marathon-badge",
        rewardName: "Founder Badge",
        reason: "watch_requirement_completed",
      },
    }),
    event("kick-started", 48, {
      sessionId: "tour-kick-open",
      category: "activity",
      code: "farming_started",
      level: "info",
      platform: "kick",
      data: {
        ...kickReward,
        rewardId: "kick-arena-token",
        rewardName: "Drop Token",
        channel: "greenroomgg",
      },
    }),
    event("kick-claimed", 120, {
      sessionId: "tour-kick-open",
      category: "activity",
      code: "reward_claimed",
      level: "info",
      platform: "kick",
      data: {
        ...kickReward,
        rewardId: "kick-arena-spray",
        rewardName: "Neon Spray",
        method: "automatic",
      },
    }),
    event("kick-challenge", 150, {
      sessionId: "tour-kick-open",
      category: "activity",
      code: "reward_obtained",
      level: "info",
      platform: "kick",
      data: {
        kind: "challenge_card",
        source: { platform: "kick" },
        rarity: "rare",
        details: [{ key: "recurrence", value: "daily" }],
      },
    }),
  ];
  return events
    .filter((entry) => !platform || ("platform" in entry && entry.platform === platform))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
