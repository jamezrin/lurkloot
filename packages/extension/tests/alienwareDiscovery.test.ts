import { describe, expect, it, vi } from "vitest";
import {
  discoverTwitchExtensionChannels,
  twitchLoginsInText,
} from "@lurkloot/core/extensions/discovery";
import { TwitchExtensionClientRefusal } from "@lurkloot/core/extensions/host/session";
import { twitchExtensionProvider } from "@lurkloot/core/extensions/registry";

const provider = twitchExtensionProvider("alienware")!;
const PAGE = provider.discoveryDirectoryUrl!;

// The shape of Arena's /twitch/live as served on 2026-12-08: the site's own
// nav link to its channel, then one block per live streamer. Only the links
// matter; the markup around them is free to change.
const LIVE_PAGE = `
<nav><a href="http://www.twitch.tv/alienware">Twitch</a></nav>
<div class="row"><a href="https://www.twitch.tv/pirategray"><img src="https://static-cdn.jtvnw.net/previews-ttv/live_user_pirategray-100x100.jpg"></a>
<a href="https://www.twitch.tv/pirategray">Watch now</a></div>
<div class="row"><a href="https://www.twitch.tv/NinjaPullsGaming">Watch now</a></div>
<div class="row"><a href="https://www.twitch.tv/loltyler1">Watch now</a></div>
<footer><a href="http://www.twitch.tv/alienware">Twitch</a></footer>`;

function installed(active = true) {
  return {
    selfInstalledExtensions: [
      {
        installation: {
          extension: { id: `${provider.extensionId}:1.0.3` },
          activationConfig: { state: active ? "ACTIVE" : "INACTIVE" },
        },
      },
    ],
  };
}

const USERS: Record<string, unknown> = {
  lovinurstyle: { id: "1", login: "lovinurstyle", stream: { id: "11" }, channel: installed() },
  pirategray: { id: "2", login: "pirategray", stream: { id: "22" }, channel: installed() },
  ninjapullsgaming: {
    id: "3",
    login: "ninjapullsgaming",
    stream: { id: "33" },
    channel: installed(),
  },
  // Listed by Arena, but the tracker is not installed on the channel.
  loltyler1: {
    id: "4",
    login: "loltyler1",
    stream: { id: "44" },
    channel: { selfInstalledExtensions: [] },
  },
  // Arena's own channel, linked from its nav: not live.
  alienware: { id: "5", login: "alienware", stream: null, channel: installed() },
  // Installed but switched off.
  offline_install: {
    id: "6",
    login: "offline_install",
    stream: { id: "66" },
    channel: installed(false),
  },
};

function teams(members: Record<string, string[] | null>) {
  return (variables: Record<string, unknown>) => {
    const names = members[variables.name as string];
    if (names === undefined) throw new Error("team failed");
    return {
      data: {
        team:
          names === null
            ? null
            : { liveMembers: { edges: names.map((login) => ({ node: { login } })) } },
      },
    };
  };
}

function twitch(teamAnswer: ReturnType<typeof teams>) {
  return vi.fn(async (query: string, variables: Record<string, unknown>) => {
    if (query.includes("ExtensionTeamLiveMembers")) return teamAnswer(variables);
    if (query.includes("ExtensionLoginCandidates"))
      return {
        data: {
          users: (variables.logins as string[]).flatMap((login) => USERS[login] ?? []),
        },
      };
    throw new Error(`unexpected query ${query}`);
  });
}

function page(body: string, init: { status?: number; url?: string } = {}) {
  return vi.fn(async (_url: string, _init?: RequestInit) => {
    const response = new Response(body, { status: init.status ?? 200 });
    Object.defineProperty(response, "url", {
      value: init.url ?? "https://eu.alienwarearena.com/twitch/live",
    });
    return response;
  });
}

describe("Alienware Arena channel discovery", () => {
  it("is registered with Twitch teams and Arena's own live page, not categories", () => {
    expect(provider.discoveryCategoryIds).toEqual([]);
    expect(provider.discoveryTeams).toEqual(["alienwarehive", "alienwarenexus"]);
    expect(PAGE).toBe("https://www.alienwarearena.com/twitch/live");
    expect(provider.backendOrigin).toBe("https://*.alienwarearena.com/*");
  });

  it("reads twitch.tv logins wherever the text has them, in order and once each", () => {
    expect(twitchLoginsInText(LIVE_PAGE)).toEqual([
      "alienware",
      "pirategray",
      "ninjapullsgaming",
      "loltyler1",
    ]);
    // Escaped JSON and protocol-relative links work just the same.
    expect(
      twitchLoginsInText(
        '{"url":"https:\\/\\/www.twitch.tv\\/jwsto"} <a href="//twitch.tv/Liz_XP/videos">',
      ),
    ).toEqual(["jwsto", "liz_xp"]);
    // A login is at most 25 characters; a longer run is not one.
    expect(twitchLoginsInText(`twitch.tv/${"a".repeat(26)}`)).toEqual([]);
    expect(twitchLoginsInText("no links here")).toEqual([]);
  });

  it("keeps only live channels running the tracker, team members first", async () => {
    const query = twitch(
      teams({ alienwarehive: ["lovinurstyle", "pirategray"], alienwarenexus: [] }),
    );
    const fetch = page(LIVE_PAGE);
    const channels = await discoverTwitchExtensionChannels({
      provider,
      query,
      fetch,
      excludedChannels: [],
    });
    expect(channels.map((channel) => channel.username)).toEqual([
      "lovinurstyle",
      "pirategray",
      "ninjapullsgaming",
    ]);
    expect(channels[0]).toEqual({
      platform: "twitch",
      username: "lovinurstyle",
      channelId: "1",
      broadcastId: "11",
      url: "https://www.twitch.tv/lovinurstyle",
      live: true,
    });
    // One check for every login, after the sources; no extension token asked for.
    const checks = query.mock.calls.filter(([text]) => text.includes("ExtensionLoginCandidates"));
    expect(checks).toHaveLength(1);
    expect(checks[0][1]).toEqual({
      logins: ["lovinurstyle", "pirategray", "alienware", "ninjapullsgaming", "loltyler1"],
    });
    expect(query.mock.calls.map(([text]) => text).join(" ")).not.toMatch(/token|jwt/i);
    // Arena's page is read without cookies.
    expect(fetch).toHaveBeenCalledWith(PAGE, expect.objectContaining({ credentials: "omit" }));
  });

  it("leaves out excluded channels", async () => {
    const channels = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarehive: ["lovinurstyle"], alienwarenexus: [] })),
      fetch: page(LIVE_PAGE),
      excludedChannels: ["LovinUrStyle", "pirategray"],
    });
    expect(channels.map((channel) => channel.username)).toEqual(["ninjapullsgaming"]);
  });

  it("still finds channels when one source fails", async () => {
    // The page is down: the teams still answer.
    const fromTeams = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarehive: ["pirategray"], alienwarenexus: [] })),
      fetch: page("down", { status: 503 }),
      excludedChannels: [],
    });
    expect(fromTeams.map((channel) => channel.username)).toEqual(["pirategray"]);
    // Both teams fail or are gone: the page still answers.
    const fromPage = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarenexus: null })),
      fetch: page(LIVE_PAGE),
      excludedChannels: [],
    });
    expect(fromPage.map((channel) => channel.username)).toEqual(["pirategray", "ninjapullsgaming"]);
  });

  it("finds nothing, rather than anything wrong, from a page that changed", async () => {
    const channels = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarehive: [], alienwarenexus: [] })),
      fetch: page("<html><body>We moved the streamer list.</body></html>"),
      excludedChannels: [],
    });
    expect(channels).toEqual([]);
  });

  it("fails only when every source failed", async () => {
    await expect(
      discoverTwitchExtensionChannels({
        provider,
        query: twitch(teams({})),
        fetch: page("down", { status: 500 }),
        excludedChannels: [],
      }),
    ).rejects.toThrow("Twitch Extension channel sources unavailable.");
  });

  it("does not trust a page that redirected off Arena's site", async () => {
    await expect(
      discoverTwitchExtensionChannels({
        provider,
        query: twitch(teams({})),
        fetch: page(LIVE_PAGE, { url: "https://alienwarearena.com.example/twitch/live" }),
        excludedChannels: [],
      }),
    ).rejects.toThrow();
  });

  it("follows the redirect to a regional host", async () => {
    const channels = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarehive: [], alienwarenexus: [] })),
      fetch: page(LIVE_PAGE, { url: "https://na.alienwarearena.com/twitch/live" }),
      excludedChannels: [],
    });
    expect(channels.map((channel) => channel.username)).toEqual(["pirategray", "ninjapullsgaming"]);
  });

  it("uses only Twitch sources when the host gives it no fetch", async () => {
    const channels = await discoverTwitchExtensionChannels({
      provider,
      query: twitch(teams({ alienwarehive: ["lovinurstyle"], alienwarenexus: [] })),
      excludedChannels: [],
    });
    expect(channels.map((channel) => channel.username)).toEqual(["lovinurstyle"]);
  });

  it("lets Twitch refusing the sign-in reach the host", async () => {
    const query = vi.fn(async () => {
      throw new TwitchExtensionClientRefusal();
    });
    await expect(
      discoverTwitchExtensionChannels({
        provider,
        query,
        fetch: page(LIVE_PAGE),
        excludedChannels: [],
      }),
    ).rejects.toBeInstanceOf(TwitchExtensionClientRefusal);
  });

  it("checks at most fifty logins", async () => {
    const many = Array.from({ length: 80 }, (_, index) => `https://www.twitch.tv/s${index}`).join(
      " ",
    );
    const query = twitch(teams({ alienwarehive: [], alienwarenexus: [] }));
    await discoverTwitchExtensionChannels({
      provider,
      query,
      fetch: page(many),
      excludedChannels: [],
    });
    const check = query.mock.calls.find(([text]) => text.includes("ExtensionLoginCandidates"));
    expect((check?.[1].logins as string[]).length).toBe(50);
  });
});
