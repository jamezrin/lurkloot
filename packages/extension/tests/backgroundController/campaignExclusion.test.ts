import { afterEach, describe, expect, it, vi } from "vitest";
import { toggleExclusionPatch, togglePickPatch } from "@lurkloot/shared/campaignPicks";
import {
  PLATFORMS,
  type DropCampaign,
  type Platform,
  type PlatformSettings,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS, type SettingsPatch } from "@lurkloot/shared/settings";
import { campaign, channel, deferred, farming, harness } from "../helpers/backgroundController";

// Leaving a campaign out (excluding it, or taking a pick back) changes only what
// is farmed from the campaigns already looked up. So it chooses again from the
// discovery held, without one request, and the campaign is left at once.

const COUNT = 30;
const MINUTE = 60_000;
const ACCOUNT = { status: "healthy" as const, accountId: "account-1" };
const idOf = (platform: Platform, index: number) => `${platform}-${String(index).padStart(2, "0")}`;
const campaignsOf = (platform: Platform): DropCampaign[] =>
  Array.from({ length: COUNT }, (_, index) => ({
    ...campaign(platform),
    id: idOf(platform, index),
    name: `Campaign ${String(index).padStart(2, "0")}`,
  }));

function environment(
  platform: Platform,
  patch: Partial<PlatformSettings> = {},
  overrides?: Parameters<typeof harness>[1],
) {
  const settings = farming(DEFAULT_SETTINGS);
  const env = harness(
    {
      ...settings,
      platform: { ...settings.platform, [platform]: { ...settings.platform[platform], ...patch } },
    },
    overrides,
  );
  const adapter = env[platform];
  vi.mocked(adapter.checkAuthHealth).mockResolvedValue(ACCOUNT);
  vi.mocked(adapter.refreshCampaigns).mockImplementation(async () => campaignsOf(platform));
  // One channel of its own for each campaign.
  vi.mocked(adapter.listCandidateChannels).mockImplementation(async ({ id }) => [
    channel(platform, {
      username: `of-${id}`,
      url: `https://${platform === "twitch" ? "www.twitch.tv" : "kick.com"}/of-${id}`,
    }),
  ]);
  // Checked together, so every campaign's channels are looked up in any case.
  adapter.checkChannels = async (checks) => ({
    checks: await Promise.all(
      checks.map(({ channel: to, campaign: of }) => adapter.checkChannel(to, { campaign: of })),
    ),
    uniqueChannelChecks: checks.length,
  });
  const requests = () =>
    vi.mocked(adapter.refreshCampaigns).mock.calls.length
    + vi.mocked(adapter.listCandidateChannels).mock.calls.length
    + vi.mocked(adapter.checkChannel).mock.calls.length;
  const save = (
    platformPatch: NonNullable<SettingsPatch["platform"]>[Platform],
    everything: SettingsPatch = {},
  ) =>
    env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: { ...everything, platform: { [platform]: platformPatch } },
      tickAfterSave: true,
      tickAfterSavePlatforms: [platform],
    });
  const settled = () => env.rawController.settleBackgroundWork();
  return {
    env,
    adapter,
    requests,
    save,
    settled,
    // The Exclude button: what the popup sends for it.
    exclude: async (...ids: string[]) => {
      for (const id of ids) await save(toggleExclusionPatch(env.settings.platform[platform], id));
      await settled();
    },
    refreshes: () => vi.mocked(adapter.refreshCampaigns).mock.calls.length,
    // The host is asked for the tab on every tick. Only another channel moves it.
    opens: () => {
      const asked = env.deps.openWatchTab.mock.calls
        .map(([to]) => to)
        .filter((to) => to.platform === platform);
      return asked.filter((to, index) => to.username !== asked[index - 1]?.username).length;
    },
    session: () => env.state.sessions[platform],
  };
}

// Only the clock the code reads moves: nothing here waits.
const setClock = (at: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
};

describe.each(PLATFORMS)("leaving a campaign out (%s)", (platform) => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves the farmed campaign at once, without one request", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const farmed = at.session().campaignId!;
    const [requests, opens] = [at.requests(), at.opens()];
    expect(requests).toBeGreaterThan(COUNT);

    await at.exclude(farmed);

    // The guard: a rediscovery costs a request or more for each campaign.
    expect(at.requests() - requests).toBe(0);
    expect(at.opens() - opens).toBeLessThanOrEqual(1);
    expect(at.session()).toMatchObject({ status: "watching" });
    expect(at.session().campaignId).not.toBe(farmed);
    expect(at.session().channel?.username).toBe(`of-${at.session().campaignId}`);
  });

  // A refresh may leave out campaigns it did not need. The next one is then read
  // in the same tick, not at the next poll.
  it("farms the next campaign at once where channels are looked up one by one", async () => {
    const at = environment(platform);
    delete at.adapter.checkChannels;
    await at.env.rawController.tick([platform]);
    expect(at.session().campaignId).toBe(idOf(platform, 0));
    const opens = at.opens();

    await at.exclude(idOf(platform, 0));

    expect(at.session()).toMatchObject({ status: "watching", campaignId: idOf(platform, 1) });
    expect(at.refreshes()).toBeLessThanOrEqual(2);
    expect(at.opens() - opens).toBe(1);
  });

  it("keeps the watch when another campaign is excluded", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const { campaignId, channel: watched } = at.session();
    const other = campaignsOf(platform).find(({ id }) => id !== campaignId)!.id;
    const [requests, opens] = [at.requests(), at.opens()];

    await at.exclude(other);

    expect(at.requests()).toBe(requests);
    expect(at.opens()).toBe(opens);
    expect(at.session()).toMatchObject({ status: "watching", campaignId, channel: watched });
  });

  it("follows a row of exclusions down to the last campaign, and then stops", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const requests = at.requests();
    const all = campaignsOf(platform).map(({ id }) => id);

    await at.exclude(...all.slice(0, -1));
    expect(at.session()).toMatchObject({ status: "watching", campaignId: all.at(-1) });

    await at.exclude(all.at(-1)!);
    expect(at.session().status).toBe("idle");
    expect(at.session().campaignId).toBeUndefined();
    expect(at.requests()).toBe(requests);
  });

  it("falls back to the Watchlist when the last campaign is excluded", async () => {
    const at = environment(platform, { watchlistChannels: ["friend"] });
    await at.env.rawController.tick([platform]);
    const requests = at.requests();
    await at.save({ excludedCampaignIds: campaignsOf(platform).map(({ id }) => id) });
    await at.settled();
    expect(at.session()).toMatchObject({
      status: "watching",
      channel: expect.objectContaining({ username: "friend" }),
    });
    expect(at.requests()).toBe(requests);
  });

  it("rediscovers when an exclusion is taken back", async () => {
    const at = environment(platform, { excludedCampaignIds: [idOf(platform, 0)] });
    await at.env.rawController.tick([platform]);
    expect(at.session().campaignId).not.toBe(idOf(platform, 0));
    const refreshes = at.refreshes();

    await at.exclude(idOf(platform, 0));

    expect(at.env.settings.platform[platform].excludedCampaignIds).toEqual([]);
    expect(at.refreshes()).toBe(refreshes + 1);
    expect(vi.mocked(at.adapter.listCandidateChannels).mock.calls.at(-COUNT)![0].id).toBe(
      idOf(platform, 0),
    );
  });

  it("rediscovers when the same save changes what is looked up", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const farmed = at.session().campaignId!;
    const refreshes = at.refreshes();

    await at.save({ excludedCampaignIds: [farmed], campaignPins: [idOf(platform, 9)] });
    await at.settled();
    expect(at.refreshes()).toBe(refreshes);
    expect(at.session().campaignId).toBe(idOf(platform, 9));

    await at.save({
      excludedCampaignIds: [farmed, idOf(platform, 9)],
      excludedChannels: [`of-${idOf(platform, 1)}`],
    });
    await at.settled();
    expect(at.refreshes()).toBe(refreshes + 1);
    expect([farmed, idOf(platform, 9), idOf(platform, 1)]).not.toContain(at.session().campaignId);
  });

  it("lets a refresh under way finish, and does not farm the excluded campaign after it", async () => {
    const at = environment(platform);
    const gate = deferred<void>();
    vi.mocked(at.adapter.refreshCampaigns).mockImplementationOnce(async () => {
      await gate.promise;
      return campaignsOf(platform);
    });
    const tick = at.env.rawController.tick([platform]);
    await vi.waitFor(() => expect(at.refreshes()).toBe(1));
    await at.save({ excludedCampaignIds: [idOf(platform, 0)] });
    gate.resolve();
    await tick;
    await at.settled();

    expect(at.refreshes()).toBe(1);
    expect(at.session()).toMatchObject({ status: "watching", campaignId: idOf(platform, 1) });
    const opened = at.env.deps.openWatchTab.mock.calls.map(([to]) => to.username);
    expect(opened).not.toContain(`of-${idOf(platform, 0)}`);
  });

  // The tick chose the campaign from the settings before the save. Without its
  // own check it would record that choice after them, until the next tick.
  it.each([
    { when: "after the scan", starting: false },
    { when: "during the first scan", starting: true },
  ])(
    "never records the campaign when it is excluded while its tab opens, $when",
    async ({ starting }) => {
      const at = environment(
        platform,
        { watchSourcePriority: ["drops", "watchlist"] },
        { startingAccount: () => starting },
      );
      const [first, second] = [idOf(platform, 0), idOf(platform, 1)];
      if (starting) {
        // The early start needs channels looked up one by one.
        delete at.adapter.checkChannels;
      }
      const [opening, scanning] = [deferred<void>(), deferred<void>()];
      const open = at.env.deps.openWatchTab.getMockImplementation()!;
      at.env.deps.openWatchTab.mockImplementationOnce(async (...asked) => {
        await opening.promise;
        return open(...asked);
      });
      const list = vi.mocked(at.adapter.listCandidateChannels).getMockImplementation()!;
      vi.mocked(at.adapter.listCandidateChannels).mockImplementation(async (of) => {
        if (starting && of.id === second) await scanning.promise;
        return list(of);
      });

      const tick = at.env.rawController.tick([platform], "alarm");
      await vi.waitFor(() => expect(at.env.deps.openWatchTab).toHaveBeenCalledTimes(1));
      expect(at.env.deps.openWatchTab.mock.calls[0]![0].username).toBe(`of-${first}`);
      await at.save({ excludedCampaignIds: [first] });
      opening.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      scanning.resolve();
      await tick;
      await at.settled();

      const recorded = at.env.deps.saveState.mock.calls.map(
        ([state]) => state.sessions[platform].campaignId,
      );
      expect(recorded).not.toContain(first);
      expect(at.session()).toMatchObject({ status: "watching", campaignId: second });
      // Looked up one by one, the next campaign may need a refresh of its own.
      expect(at.refreshes()).toBeLessThanOrEqual(starting ? 2 : 1);
      expect(at.opens()).toBe(2);
    },
  );

  it("discovers first when it holds nothing, as after the browser stopped the worker", async () => {
    const before = environment(platform);
    await before.env.rawController.tick([platform]);
    const farmed = before.session().campaignId!;
    const at = environment(platform, {}, { initialState: before.env.state });

    await at.exclude(farmed);

    expect(at.refreshes()).toBe(1);
    expect(at.session().status).toBe("watching");
    expect(at.session().campaignId).not.toBe(farmed);
  });

  it("refreshes a discovery that missed its refresh, and leaves the campaign even if that fails", async () => {
    const start = Date.now();
    setClock(start);
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const overdue = at.env.settings.pollIntervalMinutes * MINUTE + 5 * MINUTE;

    setClock(start + overdue);
    const first = at.session().campaignId!;
    await at.exclude(first);
    expect(at.refreshes()).toBe(1);
    const second = at.session().campaignId!;
    expect(second).not.toBe(first);

    setClock(start + overdue + 1);
    vi.mocked(at.adapter.refreshCampaigns).mockRejectedValueOnce(new Error("refresh lost"));
    await at.exclude(second);
    expect(at.refreshes()).toBe(2);
    expect([first, second]).not.toContain(at.session().campaignId);

    await at.exclude(idOf(platform, 20));
    expect(at.refreshes()).toBe(3);
    expect(at.session().status).toBe("watching");
  });

  it("passes over a campaign on hold", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    expect(at.session().campaignId).toBe(idOf(platform, 0));
    await at.env.deps.saveState({
      ...at.env.state,
      campaignHolds: {
        ...at.env.state.campaignHolds,
        [platform]: [
          {
            campaignId: idOf(platform, 1),
            rewardId: "reward",
            accountId: ACCOUNT.accountId,
            watched: { reward: 10 },
            uncreditedMs: 30 * MINUTE,
            channels: [`of-${idOf(platform, 1)}`],
            holds: 1,
            until: new Date(Date.now() + 30 * MINUTE).toISOString(),
          },
        ],
      },
    });

    await at.exclude(idOf(platform, 0));
    expect(at.session().status).toBe("watching");
    expect([idOf(platform, 0), idOf(platform, 1)]).not.toContain(at.session().campaignId);
  });

  it("stays paused while the user watches a stream themselves", async () => {
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const farmed = at.session().campaignId!;
    await at.env.deps.saveState({
      ...at.env.state,
      manualWatch: {
        ...at.env.state.manualWatch,
        [platform]: {
          platform,
          tabId: 99,
          checkedAt: new Date().toISOString(),
          active: true,
          channel: channel(platform, { username: "someone" }),
        },
      },
    });
    await at.env.rawController.tick([platform]);
    const opens = at.opens();
    expect(at.session()).toMatchObject({ status: "paused", reasonCode: "manual_watch" });

    await at.exclude(farmed);
    expect(at.session()).toMatchObject({ status: "paused", reasonCode: "manual_watch" });
    expect(at.opens()).toBe(opens);
  });

  it("farms only what is picked, and nothing once the last pick is taken back", async () => {
    const [one, two] = [idOf(platform, 3), idOf(platform, 7)];
    const at = environment(platform, { campaignMode: "picked", pickedCampaignIds: [one, two] });
    await at.env.rawController.tick([platform]);
    expect(at.session().campaignId).toBe(one);
    const requests = at.requests();
    const toggle = async (id: string) => {
      await at.save(togglePickPatch(at.env.settings.platform[platform], id));
      await at.settled();
    };

    await toggle(one);
    expect(at.session()).toMatchObject({ status: "watching", campaignId: two });
    await toggle(two);
    expect(at.env.settings.platform[platform].pickedCampaignIds).toEqual([]);
    expect(at.session().status).toBe("idle");
    expect(at.requests()).toBe(requests);

    // Picking needs the channels discovery skipped.
    await toggle(one);
    expect(at.requests()).toBeGreaterThan(requests);
    expect(at.session()).toMatchObject({ status: "watching", campaignId: one });
  });

  // What the held discovery found live may have ended since. Each minute's tick
  // finds that out as before: the exclusion adds one open and no more.
  it("opens one tab for the exclusion, however long every channel is offline after it", async () => {
    const start = Date.now();
    setClock(start);
    const at = environment(platform);
    await at.env.rawController.tick([platform]);
    const opens = at.opens();
    vi.mocked(at.adapter.checkChannel).mockImplementation(async (candidate) => ({
      live: false,
      categoryMatches: true,
      candidate,
    }));
    await at.exclude(at.session().campaignId!);
    const after = at.opens();
    expect(after - opens).toBeLessThanOrEqual(1);

    for (let minute = 1; minute <= 180; minute += 1) {
      setClock(start + minute * MINUTE);
      await at.env.rawController.tick([platform]);
    }
    expect(at.opens()).toBe(after);
    expect(at.session().status).not.toBe("watching");
  });
});
