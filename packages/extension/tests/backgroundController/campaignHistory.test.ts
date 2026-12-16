import { describe, expect, it, vi } from "vitest";
import type { DropCampaign, DropReward, SchedulerState } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { campaignsWithHistory, completedCampaignOwner } from "@lurkloot/shared/campaignFilters";
import {
  MAX_CAMPAIGN_HISTORY,
  limitCampaignHistory,
  normalizeCampaignAccounts,
  normalizeCampaignHistory,
  recordCampaignHistory,
} from "@lurkloot/core/campaignHistory";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { DEFAULT_STATE } from "../../src/core/storage";
import { allDiagnostics, farming, harness } from "../helpers/backgroundController";

// Campaigns the platform stops reporting after the account earned from them
// stay in the campaign history, so Completed still lists them.

const drops = (
  id: string,
  status: DropReward["status"],
  overrides: Partial<DropCampaign> = {},
): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  status: "active",
  allowedChannels: ["channel_one", "channel_two"],
  rewards: [
    {
      id: `${id}-reward`,
      name: "Reward",
      requiredMinutes: 60,
      watchedMinutes: status === "claimed" ? 60 : 10,
      status,
      claimKey: `user#${id}`,
    },
  ],
  ...overrides,
});
const finished = (id: string) => drops(id, "claimed", { status: "completed" });

const stored = (campaigns: DropCampaign[], accountId = "account-1"): SchedulerState => ({
  ...DEFAULT_STATE,
  authHealth: { twitch: { status: "healthy", accountId }, kick: { status: "healthy" } },
  campaigns: { twitch: campaigns, kick: [] },
});

const twitchOnly = () => {
  const settings = farming(DEFAULT_SETTINGS);
  return {
    ...settings,
    platform: { ...settings.platform, kick: { ...settings.platform.kick, enabled: false } },
  };
};

function reporting(campaigns: DropCampaign[]) {
  const env = harness(twitchOnly(), { initialState: stored(campaigns) });
  vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue(campaigns);
  vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
    status: "healthy",
    accountId: "account-1",
  });
  return env;
}

const ids = (env: ReturnType<typeof harness>) => env.state.campaigns.twitch.map(({ id }) => id);
const historyIds = (state: SchedulerState) =>
  state.campaignHistory?.twitch?.map(({ campaign }) => campaign.id);

describe("campaign history", () => {
  it("keeps a finished campaign the platform stops reporting", async () => {
    const env = reporting([finished("done"), drops("open", "in_progress")]);
    await env.controller.tick(["twitch"]);
    const obtainedAt = env.state.campaigns.twitch[0]?.rewards[0]?.obtainedAt;
    expect(obtainedAt).toBeDefined();

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([drops("open", "in_progress")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual(["open"]);
    const [entry] = env.state.campaignHistory?.twitch ?? [];
    expect(entry).toMatchObject({
      accountId: "account-1",
      campaign: { id: "done", rewards: [{ status: "claimed", obtainedAt }] },
    });
    // The channel list is left out.
    expect(entry?.campaign.allowedChannels).toBeUndefined();
  });

  it.each(["tick", "manual watch"])(
    "isolates a login-only Kick refresh during %s",
    async (path) => {
      const alice = { ...finished("x"), platform: "kick" as const };
      const live = { ...finished("y"), platform: "kick" as const };
      const env = harness(farming(DEFAULT_SETTINGS), {
        initialState: {
          ...stored([]),
          campaigns: { twitch: [], kick: [live] },
          campaignAccounts: { kick: "1" },
          campaignHistory: { kick: [{ accountId: "1", campaign: alice }] },
        },
      });
      const health = { status: "healthy" as const, login: "BoB" };
      vi.mocked(env.kick.checkAuthHealth).mockResolvedValue(health);
      vi.mocked(env.kick.refreshCampaigns).mockResolvedValue([
        drops("x", "locked", { platform: "kick" }),
        drops("y", "locked", { platform: "kick" }),
      ]);
      if (path === "manual watch") {
        env.state.authHealth.kick = health;
        env.state.sessions = {
          ...env.state.sessions,
          kick: {
            platform: "kick",
            status: "paused",
            offlineChecks: 0,
            reasonCode: "manual_watch",
          },
        };
        env.state.manualWatch = {
          kick: { platform: "kick", tabId: 91, checkedAt: new Date().toISOString(), active: true },
        };
        await env.controller.runDropClaims("kick");
      } else {
        await env.controller.tick(["kick"]);
      }

      expect(env.kick.refreshCampaigns).toHaveBeenCalled();
      const saved = mergeSchedulerState(JSON.parse(JSON.stringify(env.state)));
      expect(saved.authHealth.kick.accountId).toBeUndefined();
      expect(saved.campaignAccounts?.kick).toBe("login:bob");
      expect(saved.campaigns.kick.map((c) => c.rewards[0]?.status)).toEqual(["locked", "locked"]);
      expect(saved.campaignHistory?.kick?.map((e) => [e.accountId, e.campaign.id])).toEqual([
        ["1", "x"],
        ["1", "y"],
      ]);
      expect(completedCampaignOwner(saved, "kick")).toBe("login:bob");
    },
  );

  it("uses the current login for an empty list and prefers a stable account ID when supplied", () => {
    const state = stored([], "1");
    state.campaignAccounts = { kick: "1" };
    state.authHealth.kick = { status: "healthy", login: "BoB" };
    expect(completedCampaignOwner(state, "kick")).toBe("login:bob");
    state.authHealth.kick.accountId = "2";
    expect(completedCampaignOwner(state, "kick")).toBe("2");
  });

  it("keeps an account's earned campaign while another account farms it", async () => {
    // Account 1 finishes X, which leaves the list as it signs out.
    const env = reporting([finished("x")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(env.state.campaignHistory?.twitch).toEqual([
      expect.objectContaining({ accountId: "account-1" }),
    ]);

    // Account 2 signs in and gets X, with nothing earned.
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "account-2",
    });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([drops("x", "locked")]);
    await env.controller.tick(["twitch"]);
    expect(env.state.authHealth.twitch.accountId).toBe("account-2");
    expect(ids(env)).toEqual(["x"]);
    // Account 1's claim is not account 2's.
    expect(env.state.campaigns.twitch[0]?.rewards[0]?.status).toBe("locked");
    expect(historyIds(env.state)).toEqual(["x"]);

    // Stored and loaded again; X has ended and account 1 signs back in.
    const reloaded = mergeSchedulerState(JSON.parse(JSON.stringify(env.state)));
    const back = harness(twitchOnly(), { initialState: reloaded });
    vi.mocked(back.twitch.refreshCampaigns).mockResolvedValue([]);
    vi.mocked(back.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "account-1",
    });
    await back.controller.tick(["twitch"]);

    const shown = campaignsWithHistory(
      back.state.campaigns.twitch,
      back.state.campaignHistory?.twitch,
      back.state.authHealth.twitch.accountId,
      DEFAULT_SETTINGS,
    );
    expect(shown).toEqual([
      expect.objectContaining({
        id: "x",
        rewards: [expect.objectContaining({ status: "claimed" })],
      }),
    ]);
  });

  it("keeps local removals under the stored owner until the new account refreshes", async () => {
    const initialState = {
      ...stored([finished("x"), finished("y")], "B"),
      campaignAccounts: { twitch: "A" },
    };
    const env = harness(twitchOnly(), { initialState });
    await env.controller.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["x"],
      owners: { x: "A" },
    });
    expect(ids(env)).toEqual(["y"]);
    expect.soft(env.state.campaignAccounts?.twitch).toBe("A");
    expect.soft(env.state.campaignHistory).toBeUndefined();

    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "B" });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(env.state.campaignAccounts?.twitch).toBe("B");
    expect(env.state.campaignHistory?.twitch).toEqual([
      { accountId: "A", campaign: expect.objectContaining({ id: "y" }) },
    ]);
  });

  it("shows and removes history under the same owner as the pending list", () => {
    const state = {
      ...stored([finished("live")], "B"),
      campaignAccounts: { twitch: "A" },
      campaignHistory: {
        twitch: [
          { accountId: "A", campaign: finished("old-a") },
          { accountId: "B", campaign: finished("old-b") },
        ],
      },
    };
    const owner = completedCampaignOwner(state, "twitch");
    expect(
      campaignsWithHistory(
        state.campaigns.twitch,
        state.campaignHistory.twitch,
        owner,
        DEFAULT_SETTINGS,
      ).map(({ id }) => id),
    ).toEqual(["live", "old-a"]);
  });

  it("keeps a cached snapshot under its original owner when the next refresh fails", async () => {
    const env = reporting([finished("x")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "B" });
    vi.mocked(env.twitch.refreshCampaigns).mockRejectedValue(new Error("offline"));
    await env.controller.tick(["twitch"]);
    expect(env.state.authHealth.twitch.accountId).toBe("B");
    expect(ids(env)).toEqual(["x"]);
    expect(env.state.campaignAccounts?.twitch).toBe("account-1");
    expect(env.state.campaignHistory).toBeUndefined();
  });

  it("transfers ownership on refresh even when the campaigns are identical", async () => {
    const env = reporting([drops("x", "locked")]);
    await env.controller.tick(["twitch"]);
    const campaigns = structuredClone(env.state.campaigns.twitch);
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "B" });
    await env.controller.tick(["twitch"]);
    expect(env.state.campaigns.twitch).toEqual(campaigns);
    expect(env.state.campaignAccounts?.twitch).toBe("B");
  });

  it("does not keep a campaign nothing was earned from", async () => {
    const env = reporting([finished("done"), drops("open", "in_progress")]);
    await env.controller.tick(["twitch"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("done")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual(["done"]);
    expect(env.state.campaignHistory).toBeUndefined();
  });

  it("takes a campaign out of the history when the platform reports it again", async () => {
    const env = reporting([finished("done")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(historyIds(env.state)).toEqual(["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("done")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual(["done"]);
    expect(env.state.campaignHistory).toBeUndefined();
  });

  it("keeps the claims of a kept campaign when the platform reports it without them", async () => {
    const env = reporting([finished("done")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([drops("done", "locked")]);
    await env.controller.tick(["twitch"]);

    expect(env.state.campaigns.twitch[0]?.rewards[0]?.status).toBe("claimed");
  });

  it("removes a kept campaign from Completed for good", async () => {
    const env = reporting([finished("done")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);

    await env.controller.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["done"],
    });

    expect(env.state.campaignHistory).toBeUndefined();
    expect(env.state.removedCampaigns?.twitch).toEqual([
      { id: "account-1\ndone", claimed: [{ id: "done-reward", claimKey: "user#done" }] },
    ]);
    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Removed 1 campaign from Completed",
    );

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("done")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
    expect(env.state.campaignHistory).toBeUndefined();
  });

  it("removes a campaign from one account's Completed only", async () => {
    // Account 1 finishes X, which leaves the list as it signs out.
    const env = reporting([finished("x")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);

    // Account 2 finishes X too, and removes it from Completed.
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "account-2",
    });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("x")]);
    await env.controller.tick(["twitch"]);
    await env.controller.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["x"],
    });
    expect(ids(env)).toEqual([]);
    expect(env.state.removedCampaigns?.twitch).toEqual([
      expect.objectContaining({ id: "account-2\nx" }),
    ]);
    // Account 1's kept copy stays.
    expect(env.state.campaignHistory?.twitch).toEqual([
      expect.objectContaining({ accountId: "account-1" }),
    ]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);

    // Account 1 signs back in: X is still in its Completed, and a refresh that
    // reports it again stores it.
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "account-1",
    });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(
      campaignsWithHistory(
        env.state.campaigns.twitch,
        env.state.campaignHistory?.twitch,
        "account-1",
        DEFAULT_SETTINGS,
      ).map(({ id }) => id),
    ).toEqual(["x"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("x")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual(["x"]);
  });

  it("applies a record without an account to every account", async () => {
    // Records made before they were kept per account have none.
    const env = harness(twitchOnly(), {
      initialState: {
        ...stored([], "account-2"),
        removedCampaigns: { twitch: [{ id: "x", claimed: [] }] },
        campaignHistory: { twitch: [{ campaign: finished("x"), accountId: "account-1" }] },
      },
    });
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "account-2",
    });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("x")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
    expect(env.state.campaignHistory).toBeUndefined();
  });
});

describe("Keep finished campaigns", () => {
  it("deletes the kept campaigns when turned off, and keeps none after", async () => {
    const env = reporting([finished("done"), finished("next")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("next")]);
    await env.controller.tick(["twitch"]);
    expect(historyIds(env.state)).toEqual(["done"]);

    await env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { keepFinishedCampaigns: false },
    });
    // Saving it deletes them, with no tick.
    expect(env.state.campaignHistory).toBeUndefined();

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
    expect(env.state.campaignHistory).toBeUndefined();
  });
});

describe("Keep finished campaigns while off", () => {
  const off = () => ({ ...twitchOnly(), keepFinishedCampaigns: false });
  const withKept = (): SchedulerState => ({
    ...stored([]),
    campaignHistory: { twitch: [{ campaign: finished("done") }] },
  });

  it("deletes the kept campaigns at startup, with farming left as it was", async () => {
    const env = harness(off(), { initialState: withKept() });

    await env.controller.handleStartup();

    expect(env.state.campaignHistory).toBeUndefined();
  });

  it("saves the settings when deleting the kept ones fails, and tries again on the next save", async () => {
    const env = harness(off(), {
      initialState: withKept(),
      saveState: vi.fn().mockRejectedValueOnce(new Error("storage unavailable")),
    });

    await env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });

    expect(env.deps.saveSettings).toHaveBeenCalledTimes(1);
    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Could not delete the kept finished campaigns: storage unavailable",
    );
    await env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { notifyNoDropsLeft: false },
    });
    // The first write, the one that failed, deleted them; the second save tries again.
    const deletions = vi
      .mocked(env.deps.saveState)
      .mock.calls.filter(([state]) => state.campaignHistory === undefined);
    expect(deletions).toHaveLength(2);
  });

  it("deletes kept campaigns left behind on any save", async () => {
    const env = harness(off(), { initialState: withKept() });

    await env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });

    expect(env.state.campaignHistory).toBeUndefined();
  });
});

describe("campaign history records", () => {
  const obtainedOn = (id: string, day: number): DropCampaign => {
    const campaign = finished(id);
    return {
      ...campaign,
      rewards: campaign.rewards.map((reward) => ({
        ...reward,
        obtainedAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
      })),
    };
  };

  it("does not evict another account's history when removing live campaigns at capacity", async () => {
    const kept = Array.from({ length: MAX_CAMPAIGN_HISTORY }, (_, index) => ({
      accountId: "B",
      campaign: obtainedOn(`old-${index}`, 1),
    }));
    const env = harness(twitchOnly(), {
      initialState: {
        ...stored([obtainedOn("x", 27), obtainedOn("y", 28)], "A"),
        campaignAccounts: { twitch: "A" },
        campaignHistory: { twitch: kept },
      },
    });
    await env.controller.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["x", "y"],
      owners: { x: "A", y: "A" },
    });
    expect(ids(env)).toEqual([]);
    expect(env.state.campaignHistory?.twitch).toEqual(kept);
    expect(env.state.removedCampaigns?.twitch).toHaveLength(2);
  });

  it("keeps the newer account's completion when both earned the same reward at capacity", async () => {
    const kept = Array.from({ length: MAX_CAMPAIGN_HISTORY - 1 }, (_, index) => ({
      accountId: "A",
      campaign: obtainedOn(`old-${index}`, 2),
    }));
    const env = harness(twitchOnly(), {
      initialState: {
        ...stored([obtainedOn("x", 1)], "A"),
        campaignAccounts: { twitch: "A" },
        campaignHistory: { twitch: kept },
      },
    });
    const recent = obtainedOn("x", 3);
    recent.rewards[0]!.claimKey = "B#x";
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({ status: "healthy", accountId: "B" });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([recent]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([]);
    await env.controller.tick(["twitch"]);
    expect(
      env.state.campaignHistory?.twitch
        ?.filter((e) => e.campaign.id === "x")
        .map((e) => e.accountId),
    ).toEqual(["B"]);
  });

  it("keeps the most recently finished campaigns past the cap", () => {
    const kept = Array.from({ length: MAX_CAMPAIGN_HISTORY }, (_, index) => ({
      campaign: obtainedOn(`old-${index}`, 2 + (index % 20)),
    }));
    const previous: SchedulerState = {
      ...stored([obtainedOn("newest", 28), obtainedOn("oldest", 1)]),
      campaignHistory: { twitch: kept },
    };

    const next = recordCampaignHistory(
      previous,
      { ...previous, campaigns: { twitch: [], kick: [] } },
      true,
    );

    const keptIds = historyIds(limitCampaignHistory(next)) ?? [];
    expect(keptIds).toHaveLength(MAX_CAMPAIGN_HISTORY);
    expect(keptIds).toContain("newest");
    expect(keptIds).not.toContain("oldest");
  });

  it("leaves a state with nothing to keep as it is", () => {
    const state = { ...stored([finished("done")]), campaignAccounts: { twitch: "account-1" } };
    expect(recordCampaignHistory(state, state, true)).toBe(state);
    expect(recordCampaignHistory(state, state, false)).toBe(state);
  });

  it("keeps the account a campaign was earned on after the sign-in drops its id", () => {
    const signedIn = stored([finished("done")]);
    const checking: SchedulerState = recordCampaignHistory(
      signedIn,
      {
        ...signedIn,
        authHealth: { ...signedIn.authHealth, twitch: { status: "checking" } },
      },
      true,
    );
    expect(checking.campaignAccounts).toEqual({ twitch: "account-1" });

    const next = recordCampaignHistory(
      checking,
      { ...checking, campaigns: { twitch: [], kick: [] } },
      true,
    );

    expect(next.campaignHistory?.twitch).toEqual([
      { campaign: expect.objectContaining({ id: "done" }), accountId: "account-1" },
    ]);
  });

  it("keeps a campaign under the account whose list it was, after a check finds another", () => {
    const previous: SchedulerState = {
      ...stored([finished("done"), finished("other")]),
      campaignAccounts: { twitch: "account-1" },
    };
    const checked = recordCampaignHistory(
      previous,
      {
        ...previous,
        authHealth: {
          ...previous.authHealth,
          twitch: { status: "healthy", accountId: "account-2" },
        },
      },
      true,
    );
    // The check alone does not change whose the list is.
    expect(checked.campaignAccounts).toEqual({ twitch: "account-1" });

    const refreshed = recordCampaignHistory(
      checked,
      {
        ...checked,
        campaignAccounts: { twitch: "account-2" },
        campaigns: { twitch: [finished("other")], kick: [] },
      },
      true,
    );

    // Account 2's list replaces account 1's: account 1's earned campaigns are
    // kept, "other" too, though account 2's list has it with its own rewards.
    expect(refreshed.campaignHistory?.twitch).toEqual([
      { campaign: expect.objectContaining({ id: "done" }), accountId: "account-1" },
      { campaign: expect.objectContaining({ id: "other" }), accountId: "account-1" },
    ]);
    expect(refreshed.campaignAccounts).toEqual({ twitch: "account-2" });

    // A refresh of account 2's own list that still has "other" keeps nothing
    // more, and leaves account 1's copy.
    const again = recordCampaignHistory(
      refreshed,
      { ...refreshed, campaigns: { twitch: [finished("other")], kick: [] } },
      true,
    );
    expect(again.campaignHistory).toEqual(refreshed.campaignHistory);
  });

  it("keeps nothing, and deletes what was kept, when keeping is off", () => {
    const previous: SchedulerState = {
      ...stored([finished("done")]),
      campaignHistory: { twitch: [{ campaign: finished("earlier") }] },
    };
    const next = recordCampaignHistory(
      previous,
      { ...previous, campaigns: { twitch: [], kick: [] } },
      false,
    );
    expect(next.campaignHistory).toBeUndefined();
  });

  it("drops unreadable records on load", () => {
    expect(normalizeCampaignHistory({ twitch: "x", kick: [null, {}, { campaign: {} }] })).toBe(
      undefined,
    );
    expect(
      normalizeCampaignHistory({
        twitch: [
          { campaign: finished("done"), accountId: "account-1" },
          { campaign: { ...finished("kick-one"), platform: "kick" } },
          { campaign: finished("done"), accountId: 5 },
          { campaign: finished("done"), accountId: "account-1" },
          { campaign: finished("done") },
        ],
      }),
      // One entry per account and campaign: an unreadable account id counts as no account.
    ).toEqual({
      twitch: [
        { campaign: finished("done"), accountId: "account-1" },
        { campaign: finished("done") },
      ],
    });
    expect(
      mergeSchedulerState({ campaignHistory: { twitch: [{ campaign: finished("done") }] } })
        .campaignHistory,
    ).toEqual({ twitch: [{ campaign: finished("done") }] });
    // A campaign with an unreadable reward is left out; the others stay.
    const damaged = { ...finished("damaged"), rewards: [null] };
    expect(
      normalizeCampaignHistory({
        twitch: [{ campaign: damaged }, { campaign: finished("done") }],
      }),
    ).toEqual({ twitch: [{ campaign: finished("done") }] });
    expect(normalizeCampaignAccounts({ twitch: "account-1", kick: 5 })).toEqual({
      twitch: "account-1",
    });
    expect(normalizeCampaignAccounts({ twitch: "" })).toBeUndefined();
  });
});
