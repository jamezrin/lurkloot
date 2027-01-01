import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CandidateChannelSelection, PlatformAdapter } from "@lurkloot/core/adapter";
import { collectDiscoverySnapshot, type DiscoverySnapshot } from "@lurkloot/core/discoverySnapshot";
import {
  campaignSearchFingerprint,
  selectWatchTargetFromSnapshot,
  watchlistBeforeDrops,
  type SnapshotSelectionInput,
  type SnapshotSelectionResult,
} from "@lurkloot/core/scheduler";
import type {
  CampaignHold,
  ChannelCandidate,
  ChannelCheck,
  DropCampaign,
  DropReward,
  EngineSettings,
  Platform,
  WatchSession,
} from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import type { StreamLanguage } from "@lurkloot/shared/streamLanguages";

// A refresh may leave campaigns out only where that cannot be told from the
// result. Random accounts are refreshed twice: once looking up every campaign, in
// the platform's order, and once ending at the choice. The same selection over
// both has to come to the same result, field by field, or say which campaign it
// is missing.

const WORLDS = 400;
const REFRESHES = 4;
const MINUTE = 60_000;
const LANGUAGES: StreamLanguage[] = ["en", "es", "de", "fr"];

function random(seed: number) {
  let state = seed + 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (share: number) => next() < share;
  const below = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(list: readonly T[]): T => list[below(list.length)];
  const some = <T>(list: readonly T[], share: number): T[] => list.filter(() => chance(share));
  return { chance, below, pick, some };
}

type Random = ReturnType<typeof random>;

interface Channel {
  live: boolean;
  game: string;
  viewers: number;
  language: StreamLanguage;
  broadcastUnknown: boolean;
  offlineConfirmed: boolean;
}

const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();

function createReward({ chance, below, pick }: Random, id: string, before?: string): DropReward {
  const requiredMinutes = pick([30, 60, 120, 600]);
  return {
    id,
    name: id,
    requiredMinutes,
    watchedMinutes: below(requiredMinutes),
    status: pick(["locked", "in_progress", "in_progress", "in_progress", "claimable", "claimed"]),
    benefits: [{ id, type: pick(["item", "badge", "emote", "unknown"]) }],
    ...(chance(0.15) ? { requiredSubs: 1, requirement: "subscription", requiredMinutes: 0 } : {}),
    ...(before && chance(0.5) ? { preconditionRewardIds: [before] } : {}),
    ...(chance(0.05) ? { availableFrom: at(below(20) - 10) } : {}),
    ...(chance(0.1) ? { availableUntil: at(below(600) - 10) } : {}),
    ...(chance(0.05) ? { repeat: { grantCount: below(3), times: 3 } } : {}),
  };
}

function createSettings(
  rng: Random,
  platform: Platform,
  campaigns: DropCampaign[],
  games: string[],
  logins: string[],
): EngineSettings {
  const { chance, pick, some } = rng;
  const ids = campaigns.map(({ id }) => id);
  const categories = (share: number) =>
    some(games, share).map((game) => ({ id: `id-${game}`, name: game }));
  const settings = mergeSettings({
    priorityMode: pick(["ending_soonest", "lowest_availability"]),
    preferKnownChannels: chance(0.5),
    preferredStreamLanguages: chance(0.3) ? some(LANGUAGES, 0.5) : [],
    skipUnfinishableRewards: chance(0.5),
    offlineRetryLimit: pick([1, 2, 3]),
  });
  Object.assign(settings.platform[platform], {
    watchSourcePriority: chance(0.1) ? ["watchlist", "drops"] : ["drops", "watchlist"],
    watchlistChannels: some(logins, 0.05),
    excludedChannels: some(logins, chance(0.3) ? 0.2 : 0),
    campaignPins: some(ids, chance(0.5) ? 0.15 : 0),
    excludedCampaignIds: some(ids, chance(0.5) ? 0.15 : 0),
    campaignMode: chance(0.1) ? "picked" : "all",
    pickedCampaignIds: some(ids, 0.5),
    unlinkedCampaigns: pick(["include", "skip", "last"]),
    categoryMode: chance(0.1) ? "include" : "all",
    categories: categories(0.5),
    favouriteCategories: categories(chance(0.5) ? 0.2 : 0),
    blockedCategories: categories(chance(0.3) ? 0.1 : 0),
    skippedRewards: some(campaigns, 0.05).map(({ id, rewards }) => ({
      campaignId: id,
      rewardId: rewards[0].id,
    })),
  });
  const { rewardFilter } = settings.platform[platform];
  rewardFilter.subscriptions = pick(["include", "include", "skip", "only"]);
  if (chance(0.2)) rewardFilter.kinds = some(rewardFilter.kinds, 0.6);
  if (chance(0.2)) rewardFilter.kindOrder = ["badge", "emote", "item"];
  return settings;
}

function createWorld(seed: number) {
  const rng = random(seed);
  const { chance, below, pick, some } = rng;
  const platform: Platform = chance(0.5) ? "twitch" : "kick";
  const games = Array.from({ length: 1 + below(8) }, (_, i) => `game-${i}`);
  const logins = Array.from({ length: 3 + below(40) }, (_, i) => `channel_${i}`);
  const liveShare = pick([0.05, 0.3, 0.7]);
  const createChannel = (): Channel => ({
    live: chance(liveShare),
    game: pick(games),
    viewers: below(5),
    language: pick(LANGUAGES),
    broadcastUnknown: chance(0.05),
    offlineConfirmed: chance(0.3),
  });
  const channels = new Map(logins.map((login) => [login, createChannel()]));
  let campaigns = Array.from({ length: 2 + below(14) }, (_, i): DropCampaign => {
    const game = pick(games);
    const first = createReward(rng, `reward-${i}-0`);
    const more = chance(0.4) ? [createReward(rng, `reward-${i}-1`, first.id)] : [];
    return {
      platform,
      id: `campaign-${i}`,
      name: `Campaign ${i}`,
      slug: game,
      gameName: game,
      categoryId: `id-${game}`,
      status: "active",
      endsAt: at(30 + below(60 * 24 * 10)),
      ...(chance(0.15) ? { accountLinked: false, eligibility: "account_not_linked" } : {}),
      ...(chance(0.3) ? { allowedChannels: some(logins, 0.2) } : {}),
      rewards: [first, ...more],
    };
  });
  let settings = createSettings(rng, platform, campaigns, games, logins);
  const followed = some(logins, 0.1);
  // The three ways an adapter checks channels: one call per campaign, channel by
  // channel, or all in one batch.
  const checking = pick(["campaign", "campaign", "channel", "batch"] as const);
  const concurrency = pick([undefined, 2, 3] as const);
  const verdict = (candidate: ChannelCandidate, campaign?: DropCampaign): ChannelCheck => {
    const channel = channels.get(candidate.username.toLowerCase());
    return {
      live: channel?.live ?? false,
      categoryMatches: !campaign || channel?.game === campaign.gameName,
      ...(campaign?.allowedChannels?.length
        ? { campaignMatches: campaign.allowedChannels.includes(candidate.username) }
        : {}),
      ...(channel?.live && channel.broadcastUnknown ? { broadcastUnknown: true as const } : {}),
      ...(channel && !channel.live && channel.offlineConfirmed
        ? { offlineConfirmed: true as const }
        : {}),
      candidate: { ...candidate, ...(channel ? { language: channel.language } : {}) },
    };
  };
  const candidate = (login: string): ChannelCandidate => ({
    platform,
    username: login,
    url: `https://example.com/${login}`,
    viewerCount: channels.get(login)?.viewers,
  });

  const engine = (stops: boolean) => {
    const looked: string[] = [];
    const adapter: Partial<PlatformAdapter> & Pick<PlatformAdapter, "platform"> = {
      platform,
      ...(concurrency ? { candidateLookupConcurrency: concurrency } : {}),
      refreshCampaigns: async () => structuredClone(campaigns),
      listFollowedChannels: async () => followed,
      listCandidateChannels: async (campaign) => {
        looked.push(campaign.id);
        if (campaign.allowedChannels?.length)
          return campaign.allowedChannels.map((login) => ({
            ...candidate(login),
            isAclMatch: true,
          }));
        return logins
          .filter((login) => channels.get(login)!.live)
          .filter((login) => channels.get(login)!.game === campaign.gameName)
          .map((login) => ({ ...candidate(login), live: true }));
      },
      checkChannel: async (channel, options) => verdict(channel, options?.campaign),
      ...(checking === "campaign"
        ? {
            selectCandidateChannel: async (
              list,
              campaign,
              options,
            ): Promise<CandidateChannelSelection> => {
              const observations: ChannelCheck[] = [];
              for (const channel of list) {
                const check = verdict(channel, campaign);
                observations.push(check);
                const login = channel.username.toLowerCase();
                const goesOn =
                  options?.setAside?.has(login)
                  || (options?.watched?.username === login && !options.watched.earning);
                if (
                  check.live
                  && check.categoryMatches
                  && check.campaignMatches !== false
                  && !check.broadcastUnknown
                  && !goesOn
                )
                  break;
              }
              return { checked: observations.length, observations };
            },
          }
        : {}),
      ...(checking === "batch"
        ? {
            checkChannels: async (requests) => ({
              checks: requests.map(({ channel, campaign }) => verdict(channel, campaign)),
              uniqueChannelChecks: requests.length,
            }),
          }
        : {}),
    };
    return {
      looked,
      refresh: async (input: Omit<SnapshotSelectionInput, "snapshot">) => {
        const result = await collectDiscoverySnapshot(
          adapter as PlatformAdapter,
          input.previous,
          new AbortController().signal,
          Date.now,
          settings.preferKnownChannels,
          settings.platform[platform].watchlistChannels.map(candidate),
          undefined,
          settings,
          undefined,
          stops && !watchlistBeforeDrops(platform, settings)
            ? (snapshot) =>
                selectWatchTargetFromSnapshot({
                  ...input,
                  snapshot: { ...snapshot, accountId: "account" },
                })
            : undefined,
          (list) =>
            new Map(
              (input.campaignHolds ?? [])
                .filter(({ campaignId }) => list.some(({ id }) => id === campaignId))
                .map((hold) => [hold.campaignId, hold.channels]),
            ),
        );
        const skipped = result.campaigns.some((campaign) => campaign.skipped);
        return {
          ...result,
          platform,
          revision: 1,
          observedAt: Date.now(),
          accountId: "account",
          complete: !skipped,
        } satisfies DiscoverySnapshot;
      },
    };
  };

  let previous: WatchSession = { platform, status: "idle", offlineChecks: 0 };
  let backoff: SnapshotSelectionInput["previousBackoff"];
  let holds: CampaignHold[] = [];

  return {
    checking,
    full: engine(false),
    stopped: engine(true),
    input: (): Omit<SnapshotSelectionInput, "snapshot"> => ({
      previous,
      previousCampaigns: [],
      settings,
      previousBackoff: backoff,
      campaignHolds: holds,
    }),
    // The user changes the ranking while a refresh is held.
    rerank() {
      settings = structuredClone(settings);
      const { platform: platforms } = settings;
      if (chance(0.5)) platforms[platform].campaignPins = [pick(campaigns).id];
      else if (chance(0.5)) platforms[platform].excludedCampaignIds = [pick(campaigns).id];
      else settings.priorityMode = pick(["ending_soonest", "lowest_availability"]);
    },
    // A few minutes later: what the selection chose is being watched, and
    // streams, progress and the scheduler's own records have moved on.
    later({ decision, backoff: nextBackoff }: SnapshotSelectionResult) {
      vi.setSystemTime(Date.now() + (1 + below(20)) * MINUTE);
      for (const login of logins) if (chance(0.15)) channels.set(login, createChannel());
      campaigns = campaigns.map((campaign) => ({
        ...campaign,
        rewards: campaign.rewards.map((reward) =>
          chance(0.05)
            ? { ...reward, status: pick(["in_progress", "claimable", "claimed"]) }
            : reward,
        ),
      }));
      const { campaign, reward, channel } = decision;
      const healthy = chance(0.8);
      const scope = { campaignId: campaign?.id ?? "none", rewardId: reward?.id ?? "none" };
      const login = channel?.username.toLowerCase();
      previous =
        channel && chance(0.95)
          ? {
              platform,
              status: "watching",
              channel,
              ...(campaign && reward ? scope : {}),
              startedAt: at(-30),
              lastCheckedAt: at(-10),
              offlineChecks: chance(0.2) ? 1 : 0,
              noProgressChecks: chance(0.4) ? 1 + below(4) : 0,
              lastWatchedMinutes: Math.max(0, (reward?.watchedMinutes ?? 0) - below(3)),
              startMinutes: 0,
              watchMode: "tabless",
              lastHeartbeatOk: healthy,
              lastHeartbeatAt: at(-1),
              heartbeatChecks: healthy ? 0 : 1 + below(3),
              ...(chance(0.3)
                ? {
                    noProgressChannels: {
                      ...scope,
                      channels: some(logins, 0.1).map((name) => ({
                        login: name,
                        until: at(below(60) - 20),
                        stalls: below(3),
                        language: channels.get(name)!.language,
                      })),
                    },
                  }
                : {}),
              ...(campaign && login && chance(0.1)
                ? { channelSwitch: { id: "press", from: login, ...scope } }
                : {}),
            }
          : { platform, status: "idle", offlineChecks: 0 };
      const searched = pick(campaigns);
      backoff =
        nextBackoff
        ?? (chance(0.2)
          ? {
              campaignId: searched.id,
              retryAt: at(5),
              fingerprint: campaignSearchFingerprint(searched, settings),
            }
          : undefined);
      const watched = campaigns.filter(({ id }) => id === campaign?.id && chance(0.5));
      holds = chance(0.5)
        ? [...new Set([...watched, ...some(campaigns, 0.2)])].map((held) => ({
            campaignId: held.id,
            rewardId: held.rewards[0].id,
            accountId: "account",
            endsAt: held.endsAt,
            watched: Object.fromEntries(held.rewards.map((r) => [r.id, r.watchedMinutes])),
            uncreditedMs: below(180) * MINUTE,
            channels: some(logins, 0.1),
            holds: 1,
            ...(chance(0.6) ? { until: at(below(120) - 10) } : {}),
          }))
        : [];
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

it("chooses the same after a refresh that ended at the choice as after a full one", async () => {
  const seen = { watches: 0, stopped: 0, kept: 0, setAside: 0, switched: 0, backoffs: 0 };
  const later = { same: 0, needs: 0 };
  const lookups = { full: 0, stopped: 0 };
  for (let seed = 0; seed < WORLDS; seed += 1) {
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    const world = createWorld(seed);
    for (let refresh = 0; refresh < REFRESHES; refresh += 1) {
      const context = `world ${seed}, refresh ${refresh}, checks by ${world.checking}`;
      const full = await world.full.refresh(world.input());
      const stopped = await world.stopped.refresh(world.input());
      const before = await selectWatchTargetFromSnapshot({ ...world.input(), snapshot: full });
      const after = await selectWatchTargetFromSnapshot({ ...world.input(), snapshot: stopped });
      expect(after, context).toEqual(before);
      // What was left out says so, and what was looked up reads the same.
      expect(full.complete, context).toBe(true);
      for (const [index, campaign] of stopped.campaigns.entries())
        if (campaign.skipped) expect(campaign.candidates, context).toEqual([]);
        else expect(campaign, context).toEqual(full.campaigns[index]);
      if (world.checking === "batch") expect(stopped.complete, context).toBe(true);

      seen.watches += Number(after.decision.action === "watch");
      seen.stopped += Number(!stopped.complete);
      seen.kept += Number(after.retention.keep);
      seen.setAside += Number(after.setAside !== undefined);
      seen.switched += Number(after.channelSwitch === "moved");
      seen.backoffs += Number(after.backoff !== undefined);

      // Something changes before the next refresh: a selection over the same
      // snapshots then agrees too, or asks for what was left out.
      world.rerank();
      const again = await selectWatchTargetFromSnapshot({ ...world.input(), snapshot: stopped });
      if (again.needs) {
        later.needs += 1;
        const missing = stopped.campaigns.find(({ campaign }) => campaign.id === again.needs);
        expect(missing?.skipped, context).toBe(true);
      } else {
        later.same += 1;
        expect(again, context).toEqual(
          await selectWatchTargetFromSnapshot({ ...world.input(), snapshot: full }),
        );
      }
      world.later(before);
    }
    lookups.full += world.full.looked.length;
    lookups.stopped += world.stopped.looked.length;
  }
  // The comparison is worth something only if there was something to compare.
  expect(seen.watches).toBeGreaterThan(600);
  expect(seen.kept).toBeGreaterThan(300);
  expect(seen.stopped).toBeGreaterThan(300);
  expect(seen.setAside).toBeGreaterThan(5);
  expect(seen.switched).toBeGreaterThan(10);
  expect(seen.backoffs).toBeGreaterThan(30);
  expect(later.same).toBeGreaterThan(1_000);
  expect(later.needs).toBeGreaterThan(50);
  expect(lookups.stopped).toBeLessThan(lookups.full * 0.75);
}, 30_000);
