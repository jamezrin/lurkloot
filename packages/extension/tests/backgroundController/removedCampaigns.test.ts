import { describe, expect, it, vi } from "vitest";
import type { DropCampaign, DropReward, SchedulerState } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  dropRemovedCampaigns,
  normalizeRemovedCampaigns,
  rememberedClaims,
  removeCampaigns,
  removeCampaignsFinishedByChoices,
} from "@lurkloot/core/removedCampaigns";
import {
  canRemoveFromCompleted,
  isRemovedFromCompleted,
  accountCampaignKey,
  removalsOf,
  removedAccountId,
  removedCampaignId,
} from "@lurkloot/shared/campaignFilters";
import { DEFAULT_STATE } from "../../src/core/storage";
import { allDiagnostics, deferred, farming, harness } from "../helpers/backgroundController";

// Campaigns removed from Completed (#1238): deleted from the stored campaigns,
// and kept out of them however often the platform reports them again.

const drops = (
  id: string,
  status: DropReward["status"],
  overrides: Partial<DropCampaign> = {},
): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  status: "active",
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
const expired = (id: string) => drops(id, "in_progress", { status: "expired" });

const stored = (campaigns: DropCampaign[]): SchedulerState => ({
  ...DEFAULT_STATE,
  authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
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
  return env;
}

const ids = (env: ReturnType<typeof harness>) => env.state.campaigns.twitch.map(({ id }) => id);
const rememberedClaimIds = (state: SchedulerState) =>
  rememberedClaims(state, "twitch", { keepFinishedCampaigns: true }).flatMap(({ rewards }) =>
    rewards.filter(({ status }) => status === "claimed").map(({ id }) => id),
  );

const remove = (env: ReturnType<typeof harness>, campaignIds: string[]) =>
  env.controller.handleMessage({
    type: "removeCompletedCampaigns",
    platform: "twitch",
    campaignIds,
  });

describe("removing campaigns from Completed", () => {
  it("deletes finished and expired campaigns and ignores any other id", async () => {
    const env = reporting([finished("done"), expired("ended"), drops("open", "in_progress")]);

    const snapshot = await remove(env, ["done", "ended", "open", "unknown"]);

    expect(ids(env)).toEqual(["open"]);
    expect(snapshot).toMatchObject({ state: { campaigns: { twitch: [{ id: "open" }] } } });
    expect(env.state.removedCampaigns?.twitch?.map(({ id }) => id)).toEqual(["done", "ended"]);
    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Removed 2 campaigns from Completed",
    );
  });

  it("never stores a removed campaign again while the platform keeps reporting it", async () => {
    const env = reporting([finished("done"), finished("kept"), expired("ended")]);
    await remove(env, ["done", "ended"]);

    for (let tick = 0; tick < 20; tick += 1) {
      await env.controller.tick(["twitch"]);
      expect(ids(env)).toEqual(["kept"]);
    }
    // A removed campaign is not news on every tick.
    const changes = allDiagnostics(env).filter(({ message }) =>
      message.startsWith("Campaign inventory changed"),
    );
    expect(changes).toHaveLength(0);
  });

  it("stays removed when the platform leaves it out and reports it again", async () => {
    const env = reporting([finished("done"), finished("kept")]);
    await remove(env, ["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("kept")]);
    await env.controller.tick(["twitch"]);
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([finished("done"), finished("kept")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual(["kept"]);
  });

  it("stays removed when the removal lands during a tick", async () => {
    const env = reporting([finished("done"), finished("kept")]);
    const refresh = deferred<DropCampaign[]>();
    vi.mocked(env.twitch.refreshCampaigns).mockReturnValueOnce(refresh.promise);

    const ticking = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    await env.rawController.handleMessage({
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["done"],
    });
    refresh.resolve([finished("done"), { ...finished("kept"), name: "Renamed" }]);
    await ticking;

    expect(ids(env)).toEqual(["kept"]);
    expect(env.state.campaigns.twitch[0]?.name).toBe("Renamed");
  });

  it("stays removed when the platform stops reporting its claim", async () => {
    const env = reporting([finished("done")]);
    await remove(env, ["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([drops("done", "locked")]);
    await env.controller.tick(["twitch"]);

    expect(ids(env)).toEqual([]);
  });

  it("farms a removed campaign that has a new reward, then drops it once that is claimed", async () => {
    const env = reporting([finished("done")]);
    await remove(env, ["done"]);
    const [old] = finished("done").rewards;
    const added = { ...old!, id: "added", claimKey: "user#added", watchedMinutes: 0 };
    const reopened = (status: DropReward["status"]): DropCampaign => ({
      ...drops("done", "claimed"),
      rewards: [old!, { ...added, status }],
    });

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([reopened("in_progress")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual(["done"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([reopened("claimed")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
    expect(env.state.removedCampaigns?.twitch).toEqual([
      {
        id: "done",
        claimed: [
          { id: "done-reward", claimKey: "user#done" },
          { id: "added", claimKey: "user#added" },
        ],
      },
    ]);
  });

  it("still claims a reward left in a removed expired campaign", async () => {
    const ended = drops("ended", "claimable", { status: "expired" });
    const env = reporting([ended]);
    await remove(env, ["ended"]);

    await env.controller.tick(["twitch"]);

    expect(env.twitch.claimReward).toHaveBeenCalledOnce();
    expect(ids(env)).toEqual([]);
    expect(env.state.removedCampaigns?.twitch?.[0]?.claimed).toEqual([
      { id: "ended-reward", claimKey: "user#ended" },
    ]);
  });

  it("does not repeat the no-drops alert once nothing is left in Completed", async () => {
    const env = reporting([finished("done")]);
    await env.controller.tick(["twitch"]);
    const before = env.deps.createNotification.mock.calls.length;
    await remove(env, ["done"]);

    for (let tick = 0; tick < 5; tick += 1) await env.controller.tick(["twitch"]);

    expect(env.deps.createNotification.mock.calls).toHaveLength(before);
  });
});

describe("removing a campaign the reward filter finishes while it runs", () => {
  // A claimed badge beside a subscription item, with subscriptions skipped.
  const partly = (status: DropCampaign["status"] = "active"): DropCampaign => ({
    id: "partly",
    platform: "twitch",
    name: "partly",
    status,
    rewards: [
      {
        id: "partly-badge",
        name: "Badge",
        benefits: [{ name: "Badge", type: "badge" }],
        requirement: "watch",
        requiredMinutes: 60,
        watchedMinutes: 60,
        status: "claimed",
        claimKey: "user#partly",
      },
      {
        id: "partly-sub",
        name: "Subscriber item",
        benefits: [{ name: "Subscriber item", type: "item" }],
        requirement: "subscription",
        requiredSubs: 1,
        requiredMinutes: 0,
        watchedMinutes: 0,
        status: "locked",
      },
    ],
  });
  const byRewardFilter = () => {
    const settings = twitchOnly();
    return {
      ...settings,
      completedByRewardFilter: true,
      platform: {
        ...settings.platform,
        twitch: {
          ...settings.platform.twitch,
          rewardFilter: {
            ...settings.platform.twitch.rewardFilter,
            subscriptions: "skip" as const,
          },
        },
      },
    };
  };

  it("records it and keeps it stored until it is over", async () => {
    const env = harness(byRewardFilter(), { initialState: stored([partly()]) });
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([partly()]);

    await remove(env, ["partly"]);

    expect(env.state.removedCampaigns?.twitch?.map(({ id }) => id)).toEqual(["partly"]);
    expect(allDiagnostics(env).map(({ message }) => message)).toContain(
      "Removed 1 campaign from Completed",
    );
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual(["partly"]);

    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([partly("expired")]);
    await env.controller.tick(["twitch"]);
    expect(ids(env)).toEqual([]);
  });

  it("is offered, and hidden, only while the choices finish it", () => {
    const removed = [{ id: "partly" }];
    expect(canRemoveFromCompleted(partly(), byRewardFilter())).toBe(true);
    expect(isRemovedFromCompleted(partly(), removed, byRewardFilter())).toBe(true);
    expect(isRemovedFromCompleted(partly(), undefined, byRewardFilter())).toBe(false);
    // Another account's removal leaves this account's copy.
    const elsewhere = [{ id: accountCampaignKey("partly", "account-2"), claimed: [] }];
    expect(
      isRemovedFromCompleted(partly(), removalsOf(elsewhere, "account-1"), byRewardFilter()),
    ).toBe(false);
    // With the option off it is Skipped, which a removal never hides.
    const off = { ...byRewardFilter(), completedByRewardFilter: false };
    expect(canRemoveFromCompleted(partly(), off)).toBe(false);
    expect(isRemovedFromCompleted(partly(), removed, off)).toBe(false);
    // Choices that leave it a reward to farm bring it back.
    const subs = byRewardFilter();
    const farmsSubs = {
      ...subs,
      platform: {
        ...subs.platform,
        twitch: {
          ...subs.platform.twitch,
          rewardFilter: { ...subs.platform.twitch.rewardFilter, subscriptions: "include" as const },
        },
      },
    };
    expect(isRemovedFromCompleted(partly(), removed, farmsSubs)).toBe(false);
  });

  it("records a kept one the platform stopped reporting while it runs", async () => {
    const env = harness(byRewardFilter(), {
      initialState: { ...stored([]), campaignHistory: { twitch: [{ campaign: partly() }] } },
    });

    await remove(env, ["partly"]);

    // With its claim, which the history may lose before the campaign ends.
    expect(env.state.removedCampaigns?.twitch).toEqual([
      { id: "partly", claimed: [{ id: "partly-badge", claimKey: "user#partly" }] },
    ]);
    expect(env.state.campaignHistory?.twitch?.map(({ campaign }) => campaign.id)).toEqual([
      "partly",
    ]);
    const forgotten = { ...env.state, campaignHistory: undefined };
    expect(rememberedClaimIds(forgotten)).toContain("partly-badge");
    // Once it is over, it leaves the history.
    const over = dropRemovedCampaigns({
      ...env.state,
      campaignHistory: { twitch: [{ campaign: partly("expired") }] },
    });
    expect(over.campaignHistory).toBeUndefined();
  });

  it("judges it with the subscription marks applied, as the popup lists it", () => {
    const settings = byRewardFilter();
    const farmsSubs = {
      ...settings,
      platform: {
        ...settings.platform,
        twitch: {
          ...settings.platform.twitch,
          rewardFilter: {
            ...settings.platform.twitch.rewardFilter,
            subscriptions: "include" as const,
          },
        },
      },
    };
    const state = { ...stored([]), campaignHistory: { twitch: [{ campaign: partly() }] } };
    // Its subscription item is left to farm, until it is marked.
    expect(removeCampaignsFinishedByChoices(state, "twitch", ["partly"], farmsSubs)).toBe(state);

    const marked = {
      ...farmsSubs,
      platform: {
        ...farmsSubs.platform,
        twitch: { ...farmsSubs.platform.twitch, subscribedRewardMarks: ["partly:partly-sub"] },
      },
    };
    expect(
      removeCampaignsFinishedByChoices(state, "twitch", ["partly"], marked).removedCampaigns,
    ).toEqual({
      twitch: [{ id: "partly", claimed: [{ id: "partly-badge", claimKey: "user#partly" }] }],
    });
  });

  it("ignores it with Finish campaigns by Rewards to farm off", async () => {
    const env = harness(
      { ...byRewardFilter(), completedByRewardFilter: false },
      { initialState: stored([partly()]) },
    );

    await remove(env, ["partly"]);

    expect(env.state.removedCampaigns).toBeUndefined();
  });
});

describe("removed campaign records", () => {
  it("writes nothing for an id that is not over", () => {
    const state = stored([drops("open", "in_progress")]);
    expect(removeCampaigns(state, "twitch", ["open", "unknown"])).toBe(state);
  });

  it("leaves a state with nothing to drop as it is", () => {
    const state = removeCampaigns(stored([finished("done"), finished("kept")]), "twitch", ["done"]);
    expect(dropRemovedCampaigns(state)).toBe(state);
  });

  it("drops unreadable records on load", () => {
    expect(normalizeRemovedCampaigns({ twitch: "x", kick: [null, {}, { id: "" }] })).toBe(
      undefined,
    );
    expect(
      normalizeRemovedCampaigns({
        twitch: [
          { id: "done", claimed: [{ id: "r", claimKey: "k", extra: 1 }, null] },
          { id: "b" },
        ],
      }),
    ).toEqual({
      twitch: [
        { id: "done", claimed: [{ id: "r", claimKey: "k" }] },
        { id: "b", claimed: [] },
      ],
    });
  });

  it("keeps one record per account and campaign on load", () => {
    expect(
      normalizeRemovedCampaigns({
        twitch: [
          { id: "account-1\ndone", claimed: [] },
          { id: "account-2\ndone", claimed: [] },
          // The account in a field of its own, as an earlier build wrote it.
          { id: "done", claimed: [{ id: "r" }], accountId: "account-1" },
          { id: "done", claimed: [], accountId: 5 },
        ],
      }),
    ).toEqual({
      twitch: [
        { id: "account-1\ndone", claimed: [{ id: "r" }] },
        { id: "account-2\ndone", claimed: [] },
        { id: "done", claimed: [] },
      ],
    });
  });

  it("keeps each account's record apart through a build that keys records by id alone", () => {
    const records = [
      { id: "account-1\ndone", claimed: [{ id: "r", claimKey: "account-1#done#r" }] },
      { id: "account-2\ndone", claimed: [{ id: "r", claimKey: "account-2#done#r" }] },
      { id: "legacy", claimed: [] },
    ];
    // What an older build keeps of them: one record per id.
    const older = [...new Map(records.map((record) => [record.id, record])).values()];
    expect(normalizeRemovedCampaigns({ twitch: older })).toEqual({ twitch: records });
    // None names a campaign the older build stores, so it keeps none out for
    // every account.
    expect(older.map(({ id }) => id)).not.toContain("done");
  });

  it("applies an account's records, and those without an account, to it", () => {
    const records = [
      { id: accountCampaignKey("a", "account-1"), claimed: [] },
      { id: accountCampaignKey("b", "account-2"), claimed: [] },
      { id: accountCampaignKey("c", undefined), claimed: [] },
    ];
    expect(removalsOf(records, "account-1")?.map(removedCampaignId)).toEqual(["a", "c"]);
    expect(records.map(removedAccountId)).toEqual(["account-1", "account-2", undefined]);
    // While no account is known, every record applies.
    expect(removalsOf(records, undefined)).toBe(records);
  });
});

describe("removal records and the account a campaign is removed for", () => {
  const claimedBy = (id: string, accountId: string): DropCampaign => {
    const campaign = finished(id);
    return {
      ...campaign,
      rewards: campaign.rewards.map((reward) => ({ ...reward, claimKey: `${accountId}#${id}#r` })),
    };
  };

  it("keeps every account's claims when a record without an account drops their copies", () => {
    const state: SchedulerState = {
      ...stored([]),
      removedCampaigns: { twitch: [{ id: "x", claimed: [] }] },
      campaignHistory: {
        twitch: [
          { campaign: claimedBy("x", "account-1"), accountId: "account-1" },
          { campaign: claimedBy("x", "account-2"), accountId: "account-2" },
        ],
      },
    };

    const next = dropRemovedCampaigns(state);

    expect(next.campaignHistory).toBeUndefined();
    expect(next.removedCampaigns?.twitch?.[0]?.claimed).toEqual([
      { id: "x-reward", claimKey: "account-1#x#r" },
      { id: "x-reward", claimKey: "account-2#x#r" },
    ]);
  });

  it("removes a campaign only for the account the popup listed it under", () => {
    // Account 2 is signed in, but no refresh has replaced account 1's list yet;
    // account 2 has a kept copy of the same campaign.
    const state: SchedulerState = {
      ...stored([finished("x")]),
      authHealth: {
        twitch: { status: "healthy", accountId: "account-2" },
        kick: { status: "healthy" },
      },
      campaignAccounts: { twitch: "account-1" },
      campaignHistory: { twitch: [{ campaign: finished("x"), accountId: "account-2" }] },
    };

    const removed = removeCampaigns(state, "twitch", ["x"], { x: "account-1" });
    expect(removed.removedCampaigns?.twitch).toEqual([
      { id: "account-1\nx", claimed: [{ id: "x-reward", claimKey: "user#x" }] },
    ]);
    expect(removed.campaigns.twitch).toEqual([]);
    expect(removed.campaignHistory).toEqual(state.campaignHistory);

    // Listed under another account than the one it belongs to now, or under
    // none: left alone.
    expect(removeCampaigns(state, "twitch", ["x"], { x: "account-2" })).toBe(state);
    expect(removeCampaigns(state, "twitch", ["x"], {})).toBe(state);
  });

  it("reads no claims from kept campaigns while keeping them is off", () => {
    const state: SchedulerState = {
      ...stored([]),
      campaignHistory: { twitch: [{ campaign: finished("kept") }] },
    };
    expect(rememberedClaims(state, "twitch", { keepFinishedCampaigns: true })).toHaveLength(1);
    expect(rememberedClaims(state, "twitch", { keepFinishedCampaigns: false })).toEqual([]);
  });
});
