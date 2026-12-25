import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import {
  adapterFromDiscoverySnapshot,
  collectDiscoverySnapshot,
} from "@lurkloot/core/discoverySnapshot";
import { ManagedPageContextBlockedError, SafeFetchError } from "@lurkloot/core/fetchError";
import { createKickFetcher, type KickAdapter, KickDiscoveryState } from "@lurkloot/core/kick";
import { languagesForReward } from "@lurkloot/core/noProgressHold";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import { type TwitchAdapter, TwitchDiscoveryState } from "@lurkloot/core/twitch";
import type { EventEmitter } from "@lurkloot/shared/events";
import type {
  ChannelCandidate,
  DropCampaign,
  ExtensionSettings,
  Platform,
  SchedulerState,
  WatchSession,
} from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import {
  normalizePreferredStreamLanguages,
  STREAM_LANGUAGES,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import { kickStreamLanguage } from "../../core/src/platforms/kick/streamLanguages";
import { twitchStreamLanguage } from "../../core/src/platforms/twitch/streamLanguages";
import { DEFAULT_STATE } from "../src/core/storage";
import { jsonFetcher, kickAdapter, twitchAdapter, twitchUsersAnswer } from "./helpers/adapters";
import { fakeTablessWatcher } from "./helpers/backgroundController";
import { runSchedulerTick, type SchedulerTestAdapter } from "./helpers/schedulerTick";

const MINUTE = 60_000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-01T12:00:00.000Z");
});
afterEach(() => vi.useRealTimers());
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);

interface Stream {
  login: string;
  // Lowercase code as Kick writes it; the fake Twitch uppercases it.
  language: string;
  viewers: number;
  category?: string;
}

// The English channels that fill a whole directory page.
const busy: Stream[] = Array.from({ length: 25 }, (_, index) => ({
  login: `busy${index}`,
  language: "en",
  viewers: 10_000 - index,
}));

function campaign(platform: Platform, overrides: Partial<DropCampaign> = {}): DropCampaign {
  return {
    id: "campaign",
    platform,
    name: "Campaign",
    status: "active",
    categoryId: "13",
    slug: "game",
    gameName: "Game",
    rewards: [
      {
        id: "reward",
        name: "Reward",
        requiredMinutes: 600,
        watchedMinutes: 0,
        status: "locked",
        requirement: "watch",
        isWatchBased: true,
      },
    ],
    ...overrides,
  };
}

function settingsFor(
  platform: Platform,
  languages: StreamLanguage[],
  overrides: Partial<ExtensionSettings> = {},
): ExtensionSettings {
  const settings = mergeSettings({
    preferredStreamLanguages: languages,
    preferKnownChannels: false,
    ...overrides,
  });
  settings.platform[platform].enabled = true;
  return settings;
}

const byViewers = (left: Stream, right: Stream) => right.viewers - left.viewers;

// A platform with these streams live, whose requests are recorded by kind.
function platformWith(
  platform: Platform,
  live: () => Stream[],
  { failLanguages = false, status = 500, page = {} as Record<string, string> } = {},
) {
  const requests: string[] = [];
  const events: string[] = [];
  const emit: EventEmitter = (event) => {
    if (event.category === "diagnostic" && event.level === "warn") events.push(event.message);
  };
  // Hosts rebuild the adapter every tick and keep these.
  const kickState = new KickDiscoveryState();
  const twitchState = new TwitchDiscoveryState();
  const kick = () =>
    kickAdapter(
      jsonFetcher((raw) => {
        const url = new URL(raw);
        if (url.pathname === "/api/v1/livestreams") {
          const language = url.searchParams.get("language");
          requests.push(language ? `language:${language}` : "directory");
          if (language && failLanguages) throw new SafeFetchError({ kind: "http_error", status });
          return {
            data: {
              livestreams: live()
                .filter(
                  (stream) => (stream.category ?? "13") === url.searchParams.get("category_id"),
                )
                .filter((stream) => !language || stream.language === language)
                .sort(byViewers)
                .slice(0, 25)
                .map((stream) => ({
                  channel: { slug: stream.login },
                  category: { id: Number(stream.category ?? "13") },
                  viewer_count: stream.viewers,
                  language: stream.language,
                })),
            },
          };
        }
        const login = url.pathname.split("/").at(-2)!;
        requests.push(`check:${login}`);
        const stream = live().find((entry) => entry.login === login);
        return {
          id: 1,
          livestream: stream
            ? {
                id: 2,
                is_live: true,
                categories: [{ id: Number(stream.category ?? "13") }],
                viewer_count: stream.viewers,
                language:
                  page[login]
                  ?? new Intl.DisplayNames(["en"], { type: "language" }).of(stream.language),
              }
            : null,
        };
      }),
      undefined,
      emit,
      { discoveryState: kickState },
    );
  const node = (stream: Stream, withLanguage: boolean) => ({
    node: {
      id: `stream-${stream.login}`,
      viewersCount: stream.viewers,
      broadcaster: {
        id: `id-${stream.login}`,
        login: stream.login,
        ...(withLanguage ? { broadcastSettings: { language: stream.language.toUpperCase() } } : {}),
      },
    },
  });
  const twitch = () =>
    twitchAdapter(
      jsonFetcher((_url, init) => {
        const body = JSON.parse(String(init?.body));
        const answer = (request: { operationName: string; variables: any }) => {
          requests.push(request.operationName);
          const { variables } = request;
          const inGame = (id: string) =>
            live()
              .filter((stream) => (stream.category ?? "13") === id)
              .sort(byViewers);
          if (request.operationName === "DirectoryPage_Game")
            return {
              data: {
                game: {
                  streams: {
                    edges: inGame("13")
                      .slice(0, 25)
                      .map((stream) => node(stream, false)),
                  },
                },
              },
            };
          if (request.operationName === "StreamLanguages") {
            if (failLanguages) return { errors: [{ message: "Cannot query field" }] };
            const languages = Object.keys(variables).filter((key) => /^o\d/.test(key));
            return {
              data: {
                users: variables.logins.map((login: string) => {
                  const stream = live().find((entry) => entry.login === login);
                  return stream
                    ? { login, broadcastSettings: { language: stream.language.toUpperCase() } }
                    : null;
                }),
                g0: Object.fromEntries(
                  languages.map((key, index) => [
                    `l${index}`,
                    {
                      edges: inGame(variables.g0)
                        .filter(
                          (stream) =>
                            stream.language.toUpperCase()
                            === variables[key].broadcasterLanguages[0],
                        )
                        .slice(0, 8)
                        .map((stream) => node(stream, true)),
                    },
                  ]),
                ),
              },
            };
          }
          if (request.operationName === "StreamInfo") {
            const stream = live().find((entry) => entry.login === variables.channel);
            return {
              data: {
                user: {
                  id: `id-${variables.channel}`,
                  broadcastSettings: { language: stream?.language.toUpperCase() ?? null },
                  stream: stream
                    ? {
                        id: `stream-${stream.login}`,
                        viewersCount: stream.viewers,
                        game: { id: stream.category ?? "13" },
                      }
                    : null,
                },
              },
            };
          }
          throw new Error(`Unexpected ${request.operationName}`);
        };
        return Array.isArray(body) ? body.map(answer) : answer(body);
      }),
      undefined,
      {
        strictCampaignAvailability: false,
        readStreamLanguages: true,
        discoveryState: twitchState,
      },
      emit,
    );
  const adapter = (): KickAdapter | TwitchAdapter => (platform === "kick" ? kick() : twitch());
  return { requests, events, adapter, twitchState };
}

async function refresh(
  platform: Platform,
  fake: ReturnType<typeof platformWith>,
  settings: ExtensionSettings,
  {
    session,
    campaigns = [campaign(platform)],
  }: {
    session?: WatchSession;
    campaigns?: DropCampaign[];
  } = {},
) {
  fake.requests.length = 0;
  const adapter = fake.adapter();
  vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
  const result = await collectDiscoverySnapshot(
    adapter,
    session,
    new AbortController().signal,
    Date.now,
    settings.preferKnownChannels,
    [],
    undefined,
    settings,
  );
  const { decision } = await selectWatchTargetFromSnapshot({
    snapshot: { ...result, platform, revision: 1, observedAt: Date.now() },
    previous: session ?? { platform, status: "idle", offlineChecks: 0 },
    previousCampaigns: [],
    settings,
  });
  return decision;
}

const watching = (
  platform: Platform,
  channel: ChannelCandidate,
  overrides: Partial<WatchSession> = {},
): WatchSession => ({
  platform,
  status: "watching",
  watchMode: "tabless",
  channel,
  campaignId: "campaign",
  rewardId: "reward",
  offlineChecks: 0,
  lastHeartbeatOk: true,
  lastHeartbeatAt: new Date().toISOString(),
  ...overrides,
});

const LANGUAGE_REQUEST = /^(language:|StreamLanguages)/;
const languageRequests = (requests: string[]) =>
  requests.filter((request) => LANGUAGE_REQUEST.test(request));

describe("the stream language list", () => {
  it("keeps up to three known languages in the user's order", () => {
    expect(normalizePreferredStreamLanguages(["fr", "xx", "fr", "es", 3, "de", "en"])).toEqual([
      "fr",
      "es",
      "de",
    ]);
    expect(normalizePreferredStreamLanguages("fr")).toEqual([]);
  });

  it("reads every language back from the names Kick gives it", () => {
    // The table is fixed, for runtimes without language names of their own.
    const names = new Intl.DisplayNames(["en"], { type: "language" });
    for (const language of STREAM_LANGUAGES) {
      if (language === "ase" || language === "zh-HK") continue;
      expect(kickStreamLanguage(names.of(language))).toBe(language);
    }
    expect(kickStreamLanguage("Norwegian Bokmål")).toBe("no");
    expect(kickStreamLanguage("nb")).toBe("no");
    expect(kickStreamLanguage("Somali")).toBe("other");
    expect(kickStreamLanguage(null)).toBe("other");
    expect(kickStreamLanguage(undefined)).toBeUndefined();
  });

  it("maps Twitch's own codes", () => {
    expect(twitchStreamLanguage("TL")).toBe("fil");
    expect(twitchStreamLanguage("ASL")).toBe("ase");
    expect(twitchStreamLanguage("ZH_HK")).toBe("zh-HK");
    expect(twitchStreamLanguage("OTHER")).toBe("other");
    expect(twitchStreamLanguage(undefined)).toBeUndefined();
  });
});

describe.each(["twitch", "kick"] as const)("preferred stream languages on %s", (platform) => {
  const french: Stream = { login: "french", language: "fr", viewers: 30 };
  const spanish: Stream = { login: "spanish", language: "es", viewers: 900 };

  it("finds a preferred language below the busiest channels", async () => {
    const fake = platformWith(platform, () => [...busy, spanish, french]);
    const decision = await refresh(platform, fake, settingsFor(platform, ["fr", "es"]));
    expect(decision.channel?.username).toBe("french");
    expect(languageRequests(fake.requests)).toHaveLength(1);
  });

  it("goes on to the next language when the first has no live channel", async () => {
    const fake = platformWith(platform, () => [...busy, spanish]);
    const decision = await refresh(platform, fake, settingsFor(platform, ["fr", "es"]));
    expect(decision.channel?.username).toBe("spanish");
    expect(languageRequests(fake.requests)).toHaveLength(platform === "twitch" ? 1 : 2);
  });

  it("picks by viewers when no channel streams in the languages", async () => {
    const fake = platformWith(platform, () => busy);
    const decision = await refresh(platform, fake, settingsFor(platform, ["fr", "es", "de"]));
    expect(decision.channel?.username).toBe("busy0");
  });

  it("asks nothing extra with no language set", async () => {
    const fake = platformWith(platform, () => [...busy, french]);
    const decision = await refresh(platform, fake, settingsFor(platform, []));
    expect(decision.channel?.username).toBe("busy0");
    expect(fake.requests).toEqual(
      platform === "twitch" ? ["DirectoryPage_Game"] : ["directory", "check:busy0"],
    );
  });

  it("never watches a blocked channel for its language", async () => {
    const settings = settingsFor(platform, ["fr"]);
    settings.platform[platform].excludedChannels = ["french"];
    const other = { login: "other-french", language: "fr", viewers: 5 };
    const fake = platformWith(platform, () => [...busy, french, other]);
    expect((await refresh(platform, fake, settings)).channel?.username).toBe("other-french");
  });

  it("only reorders the channels of an allow list", async () => {
    const fake = platformWith(platform, () => [...busy, french, spanish]);
    const allowed = campaign(platform, { allowedChannels: ["busy0", "busy1", "spanish"] });
    const decision = await refresh(platform, fake, settingsFor(platform, ["fr", "es"]), {
      campaigns: [allowed],
    });
    expect(decision.channel?.username).toBe("spanish");
    // Twitch's channel checks tell the language already.
    expect(languageRequests(fake.requests)).toEqual(
      platform === "twitch" ? [] : ["language:fr", "language:es"],
    );
  });

  it("goes on without the languages when the lookup fails", async () => {
    const fake = platformWith(platform, () => [...busy, french], { failLanguages: true });
    const settings = settingsFor(platform, ["fr", "es", "de"]);
    const asked: number[] = [];
    for (let tick = 0; tick < 180; tick += 1) {
      const decision = await refresh(platform, fake, settings);
      expect(decision.channel?.username).toBe("busy0");
      if (languageRequests(fake.requests).length > 0) asked.push(tick);
      expect(languageRequests(fake.requests).length).toBeLessThanOrEqual(1);
      advance(1);
    }
    expect(asked).toEqual([0, 10, 30, 70, 130]);
    // One warning for the streak, not one per refresh.
    expect(fake.events).toEqual([expect.stringContaining("stream-language lookup failed")]);
  });

  it("looks up three categories at most, the farmed campaign's first", async () => {
    const fake = platformWith(platform, () =>
      ["13", "14", "15", "16", "17"].flatMap((category) =>
        busy.map((stream) => ({ ...stream, login: `${stream.login}-${category}`, category })),
      ),
    );
    const campaigns = ["13", "14", "15", "16", "17"].flatMap((categoryId) =>
      ["a", "b"].map((name) => campaign(platform, { id: `${categoryId}-${name}`, categoryId })),
    );
    await refresh(platform, fake, settingsFor(platform, ["fr", "es", "de"]), { campaigns });
    expect(languageRequests(fake.requests)).toHaveLength(platform === "twitch" ? 3 : 9);
  });

  it("looks up a campaign that credited nothing after the others", async () => {
    const categories = ["13", "14", "15", "16"];
    const fake = platformWith(platform, () =>
      categories.flatMap((category) =>
        [...busy, french].map((stream) => ({
          ...stream,
          login: `${stream.login}-${category}`,
          category,
        })),
      ),
    );
    const campaigns = categories.map((id) => campaign(platform, { id, categoryId: id }));
    const adapter = fake.adapter();
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(campaigns);
    const settings = settingsFor(platform, ["fr"]);
    settings.platform[platform].campaignPins = categories;
    const found = async (tried: ReadonlyMap<string, readonly string[]>) => {
      const result = await collectDiscoverySnapshot(
        adapter,
        undefined,
        new AbortController().signal,
        Date.now,
        false,
        [],
        undefined,
        settings,
        undefined,
        undefined,
        () => tried,
      );
      return result.campaigns
        .filter(({ candidates }) =>
          candidates.some(({ candidate }) => candidate.username.startsWith("french")),
        )
        .map((entry) => entry.campaign.id);
    };
    expect(await found(new Map([["13", ["busy0-13"]]]))).toEqual(["14", "15", "16"]);
  });

  it("moves to the next channel in the language when the user asks to leave one", async () => {
    const other = { login: "french-2", language: "fr", viewers: 5 };
    const fake = platformWith(platform, () => [...busy, french, other]);
    const settings = settingsFor(platform, ["fr"]);
    const { channel } = await refresh(platform, fake, settings);
    expect(channel?.username).toBe("french");
    advance(11);
    const channelSwitch = {
      id: "press",
      from: "french",
      campaignId: "campaign",
      rewardId: "reward",
    };
    const decision = await refresh(platform, fake, settings, {
      session: watching(platform, channel!, { channelSwitch }),
    });
    expect(decision.channel?.username).toBe("french-2");
    expect(decision.reasonCode).toBe("channel_switched");
  });

  it("does not go back to a language that earned nothing when the user asks to leave", async () => {
    const third = { login: "french-3", language: "fr", viewers: 9_997.5 };
    const fake = platformWith(platform, () => [...busy, third]);
    const settings = settingsFor(platform, ["fr"]);
    const current = { platform, username: "busy0", url: "", language: "en" } as ChannelCandidate;
    const decision = await refresh(platform, fake, settings, {
      session: watching(platform, current, {
        channelSwitch: {
          id: "press",
          from: "busy0",
          campaignId: "campaign",
          rewardId: "reward",
        },
        noProgressChannels: {
          campaignId: "campaign",
          rewardId: "reward",
          channels: ["french", "french-2"].map((login) => ({
            login,
            until: new Date(Date.now() - MINUTE).toISOString(),
            stalls: 1,
            language: "fr" as const,
          })),
        },
      }),
    });
    expect(decision.channel?.username).toBe("busy1");
    expect(decision.reasonCode).toBe("channel_switched");
  });

  it("moves a running drop to a better language once, and never back and forth", async () => {
    const live = new Map([...busy, spanish].map((stream) => [stream.login, stream]));
    const fake = platformWith(platform, () => [...live.values()]);
    const settings = settingsFor(platform, ["fr", "es"]);
    let session: WatchSession | undefined;
    const watched: string[] = [];
    // Six hours of one-minute refreshes, with viewer counts that keep changing.
    for (let tick = 0; tick < 360; tick += 1) {
      if (tick === 60) live.set("french", french);
      if (tick === 120) live.set("french-2", { login: "french-2", language: "fr", viewers: 9_000 });
      if (tick === 240) live.delete("french");
      if (live.has("french")) live.set("french", { ...french, viewers: 10 + ((tick * 7) % 50) });
      const campaigns = [campaign(platform)];
      campaigns[0]!.rewards[0]!.watchedMinutes = tick;
      const decision = await refresh(platform, fake, settings, {
        ...(session ? { session } : {}),
        campaigns,
      });
      const channel = decision.channel!;
      if (channel.username !== watched.at(-1)) watched.push(channel.username);
      session = watching(platform, channel, {
        lastWatchedMinutes: tick,
        offlineChecks:
          session && channel.username === session.channel?.username && !live.has(channel.username)
            ? session.offlineChecks + 1
            : 0,
      });
      expect(languageRequests(fake.requests).length).toBeLessThanOrEqual(2);
      advance(1);
    }
    // While "french" was fine nobody asked who else streams in French, so the
    // watch bridges one minute on the busiest channel when it ends.
    expect(watched).toEqual(["spanish", "french", "busy0", "french-2"]);
  });

  it("notices when a channel only the lookup found goes offline", async () => {
    let live = [...busy, french];
    const fake = platformWith(platform, () => live);
    const settings = settingsFor(platform, ["fr"]);
    const { channel } = await refresh(platform, fake, settings);
    expect(channel?.username).toBe("french");
    live = busy;
    advance(1);
    const session = watching(platform, channel!, {
      offlineChecks: settings.offlineRetryLimit - 1,
    });
    const decision = await refresh(platform, fake, settings, { session });
    expect(decision.channel?.username).toBe("busy0");
    expect(decision.reasonCode).toBe("channel_offline");
  });

  it("does not leave a channel whose language is still unread", async () => {
    const unread = { platform, username: "busy3", url: "https://example.com/busy3" };
    const fake = platformWith(platform, () => [...busy, french]);
    const settings = settingsFor(platform, ["fr"]);
    const session = watching(platform, unread);
    const kept = await refresh(platform, fake, settings, { session });
    expect(kept.channel).toMatchObject({ username: "busy3", language: "en" });
    const moved = await refresh(platform, fake, settings, {
      session: watching(platform, kept.channel!),
    });
    expect(moved.channel?.username).toBe("french");
    expect(moved.reasonCode).toBe("target_changed");
  });

  it("keeps a sudden failure in one category from reaching the others", async () => {
    const fake = platformWith(
      platform,
      () =>
        ["13", "14", "15"].flatMap((category) =>
          busy.map((stream) => ({ ...stream, login: `${stream.login}-${category}`, category })),
        ),
      { failLanguages: true, status: 429 },
    );
    const campaigns = ["13", "14", "15"].map((id) => campaign(platform, { id, categoryId: id }));
    await refresh(platform, fake, settingsFor(platform, ["fr", "es", "de"]), { campaigns });
    // The first failure ends the lookups, also those read side by side.
    expect(languageRequests(fake.requests)).toHaveLength(1);
  });

  it("ranks a followed channel above a preferred language", async () => {
    const settings = settingsFor(platform, ["fr"], { preferKnownChannels: true });
    const fake = platformWith(platform, () => [...busy, french]);
    const adapter = fake.adapter;
    fake.adapter = () => {
      const next = adapter();
      vi.spyOn(next, "listFollowedChannels").mockResolvedValue(["busy7"]);
      return next;
    };
    expect((await refresh(platform, fake, settings)).channel?.username).toBe("busy7");
    const session = watching(platform, {
      platform,
      username: "busy7",
      url: `https://example.com/busy7`,
      language: "en",
    });
    expect((await refresh(platform, fake, settings, { session })).channel?.username).toBe("busy7");
  });
});

describe("Kick's two views of a stream's language", () => {
  it("does not trade channels when the channel page disagrees with the list", async () => {
    const streams = [
      ...busy,
      { login: "one", language: "fr", viewers: 30 },
      { login: "two", language: "fr", viewers: 20 },
    ];
    const fake = platformWith("kick", () => streams, {
      page: { one: "English", two: "English" },
    });
    const settings = settingsFor("kick", ["fr"]);
    let session: WatchSession | undefined;
    for (let tick = 0; tick < 10; tick += 1) {
      const decision = await refresh("kick", fake, settings, session ? { session } : {});
      expect(decision.channel?.username).toBe("one");
      session = watching("kick", decision.channel!);
    }
  });
});

// Drives discovery and the real scheduler tick, a minute apart. Only channels
// `earns` accepts credit the minute they were watched for.
async function farm(
  platform: Platform,
  fake: ReturnType<typeof platformWith>,
  settings: ExtensionSettings,
  minutes: number,
  {
    earns = () => true,
    campaigns = [campaign(platform)],
    onMinute,
    reported = (minutes) => minutes,
  }: {
    earns?: (login: string) => boolean;
    campaigns?: DropCampaign[];
    onMinute?: (minute: number) => void;
    // The minutes the platform shows for the ones earned.
    reported?: (earned: number, minute: number) => number;
  } = {},
) {
  const watched: Array<string | undefined> = [];
  const requests: string[] = [];
  const earned = new Map<string, number>();
  let state: SchedulerState = structuredClone(DEFAULT_STATE);
  state.authHealth[platform] = { status: "healthy" };
  for (let minute = 0; minute < minutes; minute += 1) {
    onMinute?.(minute);
    fake.requests.length = 0;
    const session = state.sessions[platform];
    const inventory = campaigns.map((entry) => ({
      ...entry,
      rewards: entry.rewards.map((reward) => ({
        ...reward,
        watchedMinutes: reported(earned.get(entry.id) ?? 0, minute),
      })),
    }));
    const adapter = fake.adapter() as PlatformAdapter;
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue(inventory);
    adapter.createTablessWatcher = () => fakeTablessWatcher(async () => ({ ok: true }), platform);
    adapter.claimChannelPoints = undefined;
    adapter.claimChallenges = undefined;
    const result = await collectDiscoverySnapshot(
      adapter,
      session,
      new AbortController().signal,
      Date.now,
      settings.preferKnownChannels,
      [],
      undefined,
      settings,
    );
    const view = adapterFromDiscoverySnapshot(
      adapter,
      { ...result, platform, revision: minute + 1, observedAt: Date.now() },
      session,
    ) as SchedulerTestAdapter;
    const tick = await runSchedulerTick(
      state,
      settings,
      { [platform]: view } as Record<Platform, SchedulerTestAdapter>,
      { platforms: [platform], browserTabs: false },
    );
    // Only what is stored survives a restart of the worker.
    state = JSON.parse(JSON.stringify(tick.state));
    const next = state.sessions[platform];
    const login = next.channel?.username;
    watched.push(login);
    if (login && next.campaignId && earns(login))
      earned.set(next.campaignId, (earned.get(next.campaignId) ?? 0) + 1);
    requests.push(...languageRequests(fake.requests));
    advance(1);
  }
  const total = [...earned.values()].reduce((sum, value) => sum + value, 0);
  return { watched, requests, earned: total, session: state.sessions[platform] };
}

describe.each(["twitch", "kick"] as const)("hours of farming by language on %s", (platform) => {
  const frenchStreams = Array.from({ length: 25 }, (_, index) => ({
    login: `french${index}`,
    language: "fr",
    viewers: 100 - index,
  }));

  it("stops preferring a language whose channels earn nothing", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const { watched, earned, session } = await farm(
      platform,
      fake,
      settingsFor(platform, ["fr", "es"]),
      5 * 60,
      { earns: (login) => !login.startsWith("french") },
    );
    // Two channels get their three flat readings each, and that is all.
    expect(new Set(watched.filter((login) => login?.startsWith("french"))).size).toBe(2);
    expect(earned).toBeGreaterThanOrEqual(290);
    expect(watched.at(-1)).toBe("busy0");
    expect(session.noProgressChannels?.channels).toHaveLength(2);
  });

  it("counts a channel once, however often it stalls", async () => {
    const [stalls, earns, later] = frenchStreams as [Stream, Stream, Stream];
    let live = [...busy, stalls, earns];
    const fake = platformWith(platform, () => live);
    const { watched } = await farm(platform, fake, settingsFor(platform, ["fr"]), 100, {
      earns: (login) => login !== stalls.login,
      onMinute: (minute) => {
        if (minute === 60) live = [...busy, stalls];
        if (minute === 70) live = [...busy, stalls, later];
      },
    });
    expect(watched[59]).toBe(earns.login);
    expect(watched.slice(60)).toContain(stalls.login);
    expect(watched.at(-1)).toBe(later.login);
  });

  it("loses little to a single channel that never earns", async () => {
    const fake = platformWith(platform, () => [...busy, frenchStreams[0]!]);
    const { earned } = await farm(platform, fake, settingsFor(platform, ["fr"]), 5 * 60, {
      earns: (login) => !login.startsWith("french"),
    });
    expect(earned).toBeGreaterThanOrEqual(280);
  });

  it("does not carry a finished reward's stalls into the next one", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const farmed = campaign(platform);
    const reward = farmed.rewards[0]!;
    farmed.rewards = [
      { ...reward, status: "claimed" },
      { ...reward, id: "reward-2" },
    ];
    const until = new Date(Date.now() + 30 * MINUTE).toISOString();
    const session = watching(
      platform,
      { platform, username: "busy0", url: "https://example.com/busy0", language: "en" },
      {
        noProgressChannels: {
          campaignId: "campaign",
          rewardId: "reward",
          channels: ["french0", "french1"].map((login) => ({
            login,
            until,
            stalls: 1,
            language: "fr" as const,
          })),
        },
      },
    );
    await refresh(platform, fake, settingsFor(platform, ["fr"]), { session, campaigns: [farmed] });
    expect(languageRequests(fake.requests)).toHaveLength(1);
  });

  it("keeps the preference when one channel stalls and the next earns", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const { watched, earned } = await farm(platform, fake, settingsFor(platform, ["fr"]), 180, {
      earns: (login) => login !== "french0",
    });
    expect(new Set(watched)).toEqual(new Set(["french0", "french1"]));
    expect(earned).toBeGreaterThanOrEqual(170);
  });

  it("still knows that the channel earned after a lower reading", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    // Twenty minutes are earned, then the reading drops and stays there.
    const { session } = await farm(platform, fake, settingsFor(platform, ["fr"]), 24, {
      reported: (earned, minute) => (minute < 20 ? 10 + earned : 5),
    });
    const entries = session.noProgressChannels?.channels ?? [];
    expect(entries.map(({ login }) => login)).toEqual(["french0"]);
    expect(entries[0]!.language).toBeUndefined();
  });

  // Twitch lists no languages, and none are asked for once two channels stalled,
  // so there the third channel's is unknown.
  it.runIf(platform === "kick")(
    "counts minutes that show up as the last channel goes away",
    async () => {
      let live: Stream[] = [...busy, ...frenchStreams.slice(0, 2)];
      const fake = platformWith(platform, () => live);
      const settings = settingsFor(platform, ["fr"]);
      const { watched, session } = await farm(platform, fake, settings, 25, {
        earns: (login) => login === "french2",
        onMinute: (minute) => {
          // Two stalls, then a third French channel is all there is to watch.
          if (minute === 20) live = [frenchStreams[2]!];
          if (minute === 23) settings.platform[platform].excludedChannels = ["french2"];
        },
        // Its minutes show only once it has gone.
        reported: (earned, minute) => (minute < 23 ? 0 : earned),
      });
      expect(watched.slice(20)).toEqual(["french2", "french2", "french2", undefined, undefined]);
      const entries = session.noProgressChannels?.channels ?? [];
      expect(entries.map(({ login }) => login)).toEqual(
        expect.arrayContaining(["french0", "french1"]),
      );
      expect(languagesForReward(["fr"], entries)).toEqual(["fr"]);
    },
  );

  const froze = (minute: number, ...freezes: Array<[from: number, length: number]>) =>
    freezes.some(([from, length]) => minute >= from && minute < from + length);
  it.each([
    { late: "in jumps of 4", reported: (earned: number) => earned - (earned % 4) },
    { late: "in jumps of 5", reported: (earned: number) => earned - (earned % 5) },
    {
      late: "after one freeze of 8 minutes",
      reported: (earned: number, minute: number) => (froze(minute, [60, 8]) ? 60 : earned),
    },
    {
      late: "after two freezes",
      reported: (earned: number, minute: number) =>
        froze(minute, [60, 4]) ? 60 : froze(minute, [160, 4]) ? 160 : earned,
    },
  ])("keeps the preference when progress is reported late, $late", async ({ reported }) => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const { watched, session } = await farm(platform, fake, settingsFor(platform, ["fr"]), 240, {
      reported,
    });
    // Later on, all eight channels a Twitch lookup knows can be on hold, and
    // the busiest one bridges until a hold ends.
    expect(watched.slice(0, 35).filter((login) => !login?.startsWith("french"))).toEqual([]);
    const entries = session.noProgressChannels?.channels ?? [];
    expect(languagesForReward(["fr"], entries)).toEqual(["fr"]);
  });

  it("keeps the channel when the drop moves to another campaign of the game", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const campaigns = ["first", "second"].map((id) => campaign(platform, { id }));
    const { watched, session } = await farm(platform, fake, settingsFor(platform, ["fr"]), 60, {
      campaigns,
      onMinute: (minute) => {
        if (minute === 35) campaigns.splice(0, 1);
      },
    });
    expect(session.campaignId).toBe("second");
    expect(new Set(watched)).toEqual(new Set(["french0"]));
  });

  it("asks at once for another list after failures", async () => {
    const fake = platformWith(platform, () => busy, { failLanguages: true });
    await refresh(platform, fake, settingsFor(platform, ["fr"]));
    advance(1);
    await refresh(platform, fake, settingsFor(platform, ["fr"]));
    expect(languageRequests(fake.requests)).toHaveLength(0);
    await refresh(platform, fake, settingsFor(platform, ["es"]));
    expect(languageRequests(fake.requests)).toHaveLength(1);
  });

  it("prefers the language again for the next reward", async () => {
    const fake = platformWith(platform, () => [...busy, ...frenchStreams]);
    const farmed = campaign(platform);
    const { watched } = await farm(platform, fake, settingsFor(platform, ["fr"]), 120, {
      earns: (login) => !login.startsWith("french"),
      campaigns: [farmed],
      onMinute: (minute) => {
        if (minute === 60) farmed.rewards = [{ ...farmed.rewards[0]!, id: "reward-2" }];
      },
    });
    expect(watched[59]).toBe("busy0");
    expect(watched.slice(60, 70).some((login) => login?.startsWith("french"))).toBe(true);
    expect(watched.at(-1)).toBe("busy0");
  });

  it.each([
    { categories: ["13"], twitch: 6, kick: 18 },
    { categories: ["13", "14", "15"], twitch: 18, kick: 54 },
  ])("asks seldom while nobody streams in the languages ($categories)", async (budget) => {
    const fake = platformWith(platform, () =>
      budget.categories.flatMap((category) =>
        busy.map((stream) => ({ ...stream, login: `${stream.login}-${category}`, category })),
      ),
    );
    const { requests, earned } = await farm(
      platform,
      fake,
      settingsFor(platform, ["fr", "es", "de"]),
      4 * 60,
      { campaigns: budget.categories.map((id) => campaign(platform, { id, categoryId: id })) },
    );
    expect(requests).toHaveLength(4 * budget[platform]);
    expect(earned).toBe(240);
  });

  it("follows a channel that changes its language", async () => {
    let live = [...busy, { login: "switcher", language: "fr", viewers: 90 }];
    const fake = platformWith(platform, () => live);
    const { watched, requests } = await farm(platform, fake, settingsFor(platform, ["fr"]), 180, {
      onMinute: (minute) => {
        if (minute !== 30) return;
        live = [
          ...busy,
          { login: "switcher", language: "en", viewers: 90 },
          { login: "french", language: "fr", viewers: 20 },
        ];
      },
    });
    expect(watched[29]).toBe("switcher");
    expect(watched[41]).toBe("french");
    expect(watched.at(-1)).toBe("french");
    // Kick asks nothing while it watches a channel in the best language.
    expect(requests.length).toBeLessThanOrEqual(platform === "kick" ? 3 : 18);
  });

  it("leaves a found channel that goes offline", async () => {
    let live = [...busy, { login: "french", language: "fr", viewers: 90 }];
    const fake = platformWith(platform, () => live);
    const { watched } = await farm(platform, fake, settingsFor(platform, ["fr"]), 60, {
      earns: (login) => live.some((stream) => stream.login === login),
      onMinute: (minute) => {
        if (minute === 32) live = busy;
      },
    });
    expect(watched[31]).toBe("french");
    expect(watched.slice(42)).toEqual(Array(18).fill("busy0"));
  });
});

describe("Kick lookups for an allow list", () => {
  it("hold their answers too", async () => {
    const fake = platformWith("kick", () => busy);
    const { requests } = await farm("kick", fake, settingsFor("kick", ["fr", "es", "de"]), 60, {
      campaigns: [campaign("kick", { allowedChannels: ["busy0", "busy1"] })],
    });
    expect(requests).toHaveLength(18);
  });
});

describe("Kick lookups and page-context tabs", () => {
  const livestreams = {
    data: busy.map((stream) => ({
      channel: { slug: stream.login },
      category: { id: 13 },
      language: "en",
    })),
  };
  // The worker reads what `blocked` lets it; a page tab reads everything.
  async function lookup(blocked: (url: string) => boolean, open: boolean) {
    const discoveryState = new KickDiscoveryState();
    const background = vi.fn(async (url: string) => {
      if (blocked(url)) throw new SafeFetchError({ kind: "network_error" });
      return livestreams;
    });
    const pageFetch = vi.fn(async (_url: string) => livestreams);
    const openPageFetch = vi.fn(async (_url: string) => {
      if (!open) throw new ManagedPageContextBlockedError();
      return livestreams;
    });
    const adapter = kickAdapter(
      createKickFetcher({ background, pageFetch, routeState: discoveryState.routeDiagnostics }),
      undefined,
      undefined,
      {
        discoveryState,
        balanceFetcher: createKickFetcher({ background, pageFetch: openPageFetch }),
      },
    );
    vi.spyOn(adapter, "refreshCampaigns").mockResolvedValue([campaign("kick")]);
    vi.spyOn(adapter, "checkChannels").mockImplementation(async (requests) => ({
      checks: requests.map(({ channel }) => ({
        live: true,
        categoryMatches: true,
        candidate: channel,
      })),
      uniqueChannelChecks: 0,
    }));
    await collectDiscoverySnapshot(
      adapter,
      undefined,
      new AbortController().signal,
      Date.now,
      false,
      [],
      undefined,
      settingsFor("kick", ["fr"]),
    );
    const asked = (page: typeof pageFetch) =>
      page.mock.calls.map(([url]) => new URL(url).searchParams.get("language"));
    return { mayOpen: asked(pageFetch), open: asked(openPageFetch) };
  }

  it("never open a tab of their own", async () => {
    const { mayOpen } = await lookup(() => true, false);
    expect(mayOpen).toEqual([null]);
  });

  it("use a page that is already open", async () => {
    expect(await lookup(() => true, true)).toEqual({ mayOpen: [null], open: ["fr"] });
  });
});

describe("Twitch stream-down pushes", () => {
  it("move the watch straight to the next channel in the language", async () => {
    let live = [
      ...busy,
      { login: "french", language: "fr", viewers: 90 },
      { login: "french-2", language: "fr", viewers: 80 },
    ];
    const fake = platformWith("twitch", () => live);
    const { watched } = await farm("twitch", fake, settingsFor("twitch", ["fr"]), 40, {
      onMinute: (minute) => {
        if (minute !== 25) return;
        live = live.filter(({ login }) => login !== "french");
        fake.twitchState.recordPlaybackNotice({ type: "stream-down", channelId: "id-french" });
      },
    });
    expect(watched.slice(24)).toEqual(["french", ...Array(15).fill("french-2")]);
  });
});

describe("Twitch stream checks", () => {
  const channels = ["a", "b"].map((username) => ({
    platform: "twitch" as const,
    username,
    url: `https://www.twitch.tv/${username}`,
  }));
  // A Twitch that refuses the language field, and how it was asked.
  function refusing(readStreamLanguages: boolean) {
    const asked: string[] = [];
    const user = { id: "1", stream: { id: "2", game: { id: "13" } } };
    const answer = ({ query, variables }: { query: string; variables: object }) => {
      const language = query.includes("broadcastSettings");
      asked.push(language ? "language" : "plain");
      if (language) return { errors: [{ message: "Cannot query field" }] };
      return "logins" in variables ? twitchUsersAnswer(variables, () => user) : { data: { user } };
    };
    const adapter = twitchAdapter(
      jsonFetcher((_url, init) => {
        const body = JSON.parse(String(init?.body));
        return Array.isArray(body) ? body.map(answer) : answer(body);
      }),
      undefined,
      { readStreamLanguages, strictCampaignAvailability: false },
    );
    return { adapter, asked };
  }

  it("ask for the language only when one is preferred", async () => {
    const { adapter, asked } = refusing(false);
    await adapter.selectCandidateChannel(channels, campaign("twitch"));
    // One operation asks about both.
    expect(asked).toEqual(["plain"]);
  });

  it("still find a channel when the language field fails", async () => {
    const { adapter, asked } = refusing(true);
    const { channel } = await adapter.selectCandidateChannel(channels, campaign("twitch"));
    expect(channel?.username).toBe("a");
    expect(asked).toEqual(["language", "language", "language", "plain", "plain"]);
  });

  it("do not ask for it where it is not used", async () => {
    const { adapter, asked } = refusing(true);
    expect(Object.keys(await adapter.fetchWatchlistStatus(["a", "b"]))).toEqual(["a", "b"]);
    await adapter.selectCandidateChannel(channels);
    expect(new Set(asked)).toEqual(new Set(["plain"]));
  });
});

describe("Kick allow lists with known channels", () => {
  const streams = [...busy, { login: "french", language: "fr", viewers: 90 }];
  const campaigns = [campaign("kick", { allowedChannels: ["busy0", "french", "busy5", "busy6"] })];
  const check = (
    fake: ReturnType<typeof platformWith>,
    languages: StreamLanguage[],
    session?: WatchSession,
  ) => {
    const adapter = fake.adapter;
    fake.adapter = () => {
      const next = adapter();
      vi.spyOn(next, "listFollowedChannels").mockResolvedValue(["busy5"]);
      return next;
    };
    return refresh("kick", fake, settingsFor("kick", languages, { preferKnownChannels: true }), {
      campaigns,
      ...(session ? { session } : {}),
    });
  };

  it("take a followed channel before one in a preferred language", async () => {
    const fake = platformWith("kick", () => streams);
    expect((await check(fake, ["fr"])).channel?.username).toBe("busy5");
  });

  it("stay on it without checking the others", async () => {
    const fake = platformWith("kick", () => streams);
    const followed = {
      platform: "kick" as const,
      username: "busy5",
      url: "https://kick.com/busy5",
      language: "en" as const,
    };
    const decision = await check(fake, ["fr"], watching("kick", followed));
    expect(decision.channel?.username).toBe("busy5");
    expect(fake.requests.filter((request) => request.startsWith("check:"))).toEqual([
      "check:busy5",
    ]);
  });

  it("keep their own order while no language is set", async () => {
    const fake = platformWith("kick", () => streams);
    await check(fake, []);
    expect(fake.requests).toEqual(["check:busy0"]);
  });
});
