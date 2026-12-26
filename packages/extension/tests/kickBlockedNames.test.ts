import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { channelCandidateForLogin } from "@lurkloot/core/adapter";
import { collectDiscoverySnapshot, DiscoverySnapshotLane } from "@lurkloot/core/discoverySnapshot";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { selectWatchTargetFromSnapshot } from "@lurkloot/core/scheduler";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { jsonFetcher, kickAdapter } from "./helpers/adapters";

// Kick shows an account as better_voice and has its channel at
// kick.com/better-voice (#1509), so the user can block it under either name
// while Lurkloot knows it by the other (#1527).

const API = "https://kick.com/api/v2/channels/";
const DIRECTORY = "https://web.kick.com/api/v1/livestreams";
const FOLLOWED = "https://kick.com/api/v1/user/livestreams";
const NAMES = ["better_voice", "better-voice"];

interface Channel {
  slug: string;
  account: string;
  language?: string;
  viewers?: number;
}

const voice: Channel = { slug: "better-voice", account: "Better_Voice", viewers: 900 };
const other: Channel = { slug: "other", account: "Other", viewers: 5 };

// Kick with these channels live, busiest first in its directory.
function kick(channels: Channel[], followed: Channel[] = []) {
  const checked: string[] = [];
  const site = { apiDown: false };
  const stream = ({ slug, account, language, viewers = 1 }: Channel) => ({
    channel: { slug, username: account },
    category: { id: 13, name: "Rust" },
    viewer_count: viewers,
    language: language ?? "en",
  });
  const fetcher = jsonFetcher((url) => {
    if (url === FOLLOWED) return { data: followed.map(stream) };
    if (url.startsWith(DIRECTORY)) {
      const language = new URL(url).searchParams.get("language");
      const listed = language
        ? channels.filter((channel) => channel.language === language)
        : channels.slice(0, 100);
      return { data: { livestreams: listed.map(stream) } };
    }
    const slug = url.startsWith(API)
      ? url.slice(API.length).split("/")[0]
      : url.slice("https://kick.com/".length);
    const channel = channels.find((entry) => entry.slug === slug);
    if (channel && !url.startsWith(API)) return { html: '{"is_live":true,"category_id":13}' };
    if (site.apiDown) throw new SafeFetchError({ kind: "http_error", status: 503 });
    if (!channel) throw new SafeFetchError({ kind: "http_error", status: 404 });
    checked.push(channel.slug);
    return {
      id: channel.slug,
      user: { username: channel.account },
      livestream: {
        id: `live-${channel.slug}`,
        is_live: true,
        viewer_count: channel.viewers,
        categories: [{ id: 13, name: "Rust" }],
      },
    };
  });
  return Object.assign(site, { checked, fetcher });
}

const rust = (allowedChannels?: string[]): DropCampaign => ({
  id: "rust",
  platform: "kick",
  name: "Rust",
  status: "active",
  eligibility: "eligible",
  categoryId: "13",
  allowedChannels,
  rewards: [
    {
      id: "crate",
      name: "Crate",
      requiredMinutes: 60,
      watchedMinutes: 0,
      status: "locked",
      requirement: "watch",
      isWatchBased: true,
    },
  ],
});

const IDLE: WatchSession = { platform: "kick", status: "idle", offlineChecks: 0 };

function farming(
  { fetcher }: ReturnType<typeof kick>,
  {
    campaigns = [],
    watchlist = [],
    known = false,
    languages = [],
    batched = true,
  }: {
    campaigns?: DropCampaign[];
    watchlist?: string[];
    known?: boolean;
    languages?: string[];
    batched?: boolean;
  },
) {
  const adapter = kickAdapter(fetcher);
  vi.spyOn(adapter, "refreshCampaigns").mockImplementation(async () => structuredClone(campaigns));
  if (!batched) Object.assign(adapter, { checkChannels: undefined });
  const settings = mergeSettings({
    preferKnownChannels: known,
    preferredStreamLanguages: languages,
    platform: { kick: { watchlistChannels: watchlist } },
  } as Parameters<typeof mergeSettings>[0]);
  // One discovery refresh and the choice it leads to.
  return async (blocked: string[], previous: WatchSession = IDLE) => {
    settings.platform.kick.excludedChannels = blocked;
    const lane = new DiscoverySnapshotLane("kick", ({ signal }) =>
      collectDiscoverySnapshot(
        adapter,
        previous,
        signal,
        Date.now,
        known,
        watchlist.map((login) => channelCandidateForLogin("kick", login)),
        undefined,
        settings,
      ),
    );
    await lane.requestAndWait();
    expect(lane.current().lastAttempt?.complete).toBe(true);
    return selectWatchTargetFromSnapshot({
      snapshot: lane.current().snapshot!,
      previous,
      previousCampaigns: [],
      settings,
    });
  };
}

describe.each(NAMES)("a Kick channel blocked as %s", (blocked) => {
  it("is not watched for a drop from the game's directory, nor asked about", async () => {
    const site = kick([voice, other]);
    const refresh = farming(site, { campaigns: [rust()] });
    expect((await refresh([])).decision.channel?.username).toBe("better-voice");

    site.checked.length = 0;
    expect((await refresh([blocked])).decision.channel?.username).toBe("other");
    expect(site.checked).toEqual(["other"]);
  });

  // The campaign lists addresses only, so just the check says the account name.
  it.each([
    ["in a batch", true],
    ["one by one", false],
  ])(
    "does not keep the rest of an allow list, checked %s, from being tried",
    async (_how, batched) => {
      const refresh = farming(kick([voice, other]), {
        campaigns: [rust(["better-voice", "other"])],
        batched,
      });
      expect((await refresh([])).decision.channel?.username).toBe("better-voice");
      expect((await refresh([blocked])).decision.channel?.username).toBe("other");
    },
  );

  it("is not watched as a followed channel", async () => {
    const refresh = farming(kick([other, voice], [voice]), { campaigns: [rust()], known: true });
    expect((await refresh([])).decision.channel?.username).toBe("better-voice");
    expect((await refresh([blocked])).decision.channel?.username).toBe("other");
  });

  it.each([
    ["the same", "fr"],
    ["the next", "es"],
  ])("is not watched for its language, but one in %s language is", async (_which, language) => {
    const busy = Array.from({ length: 100 }, (_, index): Channel => {
      const name = `busy${index}`;
      return { slug: name, account: name, viewers: 1000 - index };
    });
    const site = kick([...busy, { ...voice, language: "fr" }, { ...other, language }]);
    const refresh = farming(site, { campaigns: [rust()], languages: ["fr", "es"] });
    expect((await refresh([])).decision.channel?.username).toBe("better-voice");
    expect((await refresh([blocked])).decision.channel?.username).toBe("other");
  });

  it.each(NAMES)("is not watched from a Watchlist that has it as %s", async (listed) => {
    const refresh = farming(kick([voice, other]), { watchlist: [listed, "other"] });
    expect((await refresh([])).decision.channel?.username).toBe(listed);
    expect((await refresh([blocked])).decision.channel?.username).toBe("other");
  });

  // The page says no names, but the address of the entry is known by then.
  it("is not watched from the Watchlist while only Kick's pages answer", async () => {
    const site = kick([voice]);
    const refresh = farming(site, { watchlist: ["better_voice"] });
    expect((await refresh([])).decision.channel?.username).toBe("better_voice");
    site.apiDown = true;
    expect((await refresh([])).decision.channel?.username).toBe("better_voice");
    expect((await refresh([blocked])).decision.action).toBe("idle");
  });

  it.each(NAMES)("is left while it is watched as %s", async (listed) => {
    const refresh = farming(kick([voice]), { watchlist: [listed] });
    const { decision } = await refresh([]);
    const watching: WatchSession = { ...IDLE, status: "watching", channel: decision.channel };
    expect((await refresh([], watching)).retention.keep).toBe(true);

    const next = await refresh([blocked], watching);
    expect(next.retention.keep).toBe(false);
    expect(next.decision.action).toBe("idle");
  });

  it("is left while a drop is farmed on it", async () => {
    const refresh = farming(kick([voice, other]), { campaigns: [rust()] });
    const { decision } = await refresh([]);
    const watching: WatchSession = {
      ...IDLE,
      status: "watching",
      channel: decision.channel,
      campaignId: "rust",
      rewardId: "crate",
      watchMode: "tabless",
    };
    expect((await refresh([], watching)).retention.keep).toBe(true);

    expect((await refresh([blocked], watching)).decision.channel?.username).toBe("other");

    // A watch from before Lurkloot kept the other names learns them at one check
    // and ends at the next.
    const { aliases: _aliases, ...channel } = decision.channel!;
    const { retention } = await refresh([blocked], { ...watching, channel });
    const next = await refresh([blocked], {
      ...watching,
      channel: retention.channel ?? channel,
    });
    expect(next.retention.keep).toBe(false);
    expect(next.decision.channel?.username).toBe("other");
  });
});

describe("Kick names that only look alike", () => {
  it("still watches another account that has the hyphenated name as its own", async () => {
    const namesake: Channel = { slug: "better-voice", account: "better-voice" };
    const refresh = farming(kick([namesake]), { campaigns: [rust()], watchlist: ["better-voice"] });
    expect((await refresh(["better_voice"])).decision.channel?.username).toBe("better-voice");
  });
});

describe("the names a Kick check answers with", () => {
  it.each([
    ["better_voice", ["better-voice"]],
    ["better-voice", ["better_voice"]],
    ["other", undefined],
  ])("has the other names of %s for the Watchlist", async (login, aliases) => {
    const status = await kickAdapter(kick([voice, other]).fetcher).fetchWatchlistStatus([login]);
    expect(status[login]?.live).toBe(true);
    expect(status[login]?.aliases).toEqual(aliases);
  });
});

describe("isChannelBlocked", () => {
  it.each<[Parameters<typeof isChannelBlocked>[1], boolean]>([
    ["Better_Voice", true],
    [" @better_voice", true],
    ["better-voice", false],
    ["", false],
    [{ username: "better_voice" }, true],
    [{ username: "better-voice" }, false],
    [{ username: "better-voice", aliases: ["better_voice"] }, true],
    [{ username: "other", aliases: ["another"] }, false],
  ])("answers for %j", (channel, expected) => {
    expect(isChannelBlocked(["better_voice"], channel)).toBe(expected);
    expect(isChannelBlocked([], channel)).toBe(false);
    expect(isChannelBlocked(undefined, channel)).toBe(false);
  });

  // The username alone misses a channel blocked by its other name.
  it("gets the whole channel from every caller in core that has one", () => {
    const core = resolve(dirname(fileURLToPath(import.meta.url)), "../../core/src");
    const files = readdirSync(core, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => join(core, file));
    const byUsername = /isChannelBlocked\([^;{]*?\.username\b/;
    expect("isChannelBlocked(\n  list,\n  channel.username,\n)").toMatch(byUsername);
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => byUsername.test(readFileSync(file, "utf8")))).toEqual([]);
  });
});
