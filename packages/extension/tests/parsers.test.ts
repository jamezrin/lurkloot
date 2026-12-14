import { describe, expect, it } from "vitest";
import {
  applySubscriptionMarks,
  isBadgeReward,
  subscriptionMarkKey,
} from "@lurkloot/shared/rewards";
import { readFileSync } from "node:fs";
import {
  findKickUnitMismatches,
  mergeKickProgress,
  parseKickCampaigns,
} from "@lurkloot/core/kick/parser";
import {
  campaignHasClaimableReward,
  mergeTwitchCampaignProgress,
  parseTwitchCampaigns,
  parseTwitchInventory,
  twitchStreamCategoryMatches,
  withCampaignStatus,
} from "@lurkloot/core/twitch/parser";
import { createTwitchInventory } from "@lurkloot/core/twitch";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { campaignStats, campaignViewFromCampaign } from "../../ui/src/viewModels";

describe("Kick parsers", () => {
  it("normalizes campaigns and merges progress", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: 10,
          name: "Kick Drops",
          category_id: 42,
          channels: [{ slug: "creator" }],
          rewards: [{ id: 99, name: "Skin", required_minutes: 30 }],
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      progress: [
        {
          campaign_id: 10,
          reward_id: 99,
          watched_minutes: 30,
          claim_id: "claim-99",
        },
      ],
    });

    expect(merged[0].allowedChannels).toEqual(["creator"]);
    expect(merged[0].connectionUrls).toEqual(["https://kick.com/creator"]);
    expect(merged[0].rewards[0].status).toBe("claimable");
    expect(merged[0].rewards[0].claimId).toBe("claim-99");
    expect(merged[0].rewards[0].isWatchBased).toBe(true);
  });

  it("keeps a fully claimed Kick campaign so the finished filter can decide", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "completed",
          status: "active",
          rewards: [{ id: "reward", required_units: 30, claimed: true }],
        },
      ],
    });

    expect(campaigns.map((campaign) => [campaign.id, campaign.status])).toEqual([
      ["completed", "completed"],
    ]);
  });

  it("resolves relative reward image paths to absolute ext.kick.com URLs", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: 1,
          rewards: [
            { id: "rel", image_url: "drops/reward-image/abc.png", required_units: 60 },
            { id: "slashed", image_url: "/drops/reward-image/def.png", required_units: 60 },
            { id: "absolute", image_url: "https://files.kick.com/x.png", required_units: 60 },
            { id: "none", required_units: 60 },
          ],
        },
      ],
    });

    const [rel, slashed, absolute, none] = campaigns[0].rewards;
    expect(rel.imageUrl).toBe("https://ext.kick.com/drops/reward-image/abc.png");
    expect(slashed.imageUrl).toBe("https://ext.kick.com/drops/reward-image/def.png");
    expect(absolute.imageUrl).toBe("https://files.kick.com/x.png");
    expect(none.imageUrl).toBeUndefined();
  });

  it("merges campaign-level Kick progress with nested rewards", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          category: { id: "cat", name: "Game" },
          rewards: [{ id: "reward", name: "Reward", required_minutes: 100 }],
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "campaign",
          status: "in progress",
          category: { id: "cat2", name: "Updated Game" },
          rewards: [{ id: "reward", progress: 0.25, required_units: 100 }],
        },
      ],
    });

    expect(merged[0].categoryId).toBe("cat2");
    expect(merged[0].gameName).toBe("Updated Game");
    expect(merged[0].rewards[0].watchedMinutes).toBe(25);
    expect(merged[0].rewards[0].status).toBe("in_progress");
  });

  it("reads campaign-level Kick progress units as minutes for tiered rewards", () => {
    // Mirrors the live /api/v1/drops/progress shape: one cumulative counter,
    // tiered rewards sharing it, no per-reward minutes or claim_id.
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "01CAMPAIGN",
          status: "active",
          category: { id: 13, name: "Rust", slug: "rust" },
          channels: [],
          rewards: [
            { id: "r1", name: "Box", required_units: 120 },
            { id: "r2", name: "Crossbow", required_units: 240 },
          ],
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "01CAMPAIGN",
          status: "active",
          user_app_connected: true,
          progress_units: 150,
          rewards: [
            { id: "r1", claimed: true, progress: 1, required_units: 120 },
            { id: "r2", claimed: false, progress: 0.625, required_units: 240 },
          ],
        },
      ],
    });

    expect(merged[0].accountLinked).toBe(true);
    // Kick's units are minutes: 150 units is 150 minutes. The first 120-minute
    // tier is complete and claimed; the 240-minute tier is partway.
    expect(merged[0].rewards[0].requiredMinutes).toBe(120);
    expect(merged[0].rewards[0].watchedMinutes).toBe(120);
    expect(merged[0].rewards[0].status).toBe("claimed");
    expect(merged[0].rewards[1].requiredMinutes).toBe(240);
    expect(merged[0].rewards[1].watchedMinutes).toBe(150);
    expect(merged[0].rewards[1].status).toBe("in_progress");
  });

  it("agrees with Kick's own per-reward fraction on a live Stake Pulse response", () => {
    // Trimmed from the real /drops/progress payload attached to issue #815:
    // progress_units 440 against 300..2100 minute tiers. Kick reports
    // `progress` as progress_units / required_units, so both are minutes.
    const tiers = [
      { id: "t5", required_units: 300, progress: 1 },
      { id: "t10", required_units: 600, progress: 0.73333335 },
      { id: "t15", required_units: 900, progress: 0.4888889 },
      { id: "t35", required_units: 2100, progress: 0.20952381 },
    ];
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "stake",
          status: "active",
          starts_at: "2026-10-14T03:30:00Z",
          ends_at: "2026-10-17T14:00:00Z",
          rewards: tiers.map(({ id, required_units }) => ({ id, required_units })),
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      data: [{ id: "stake", status: "in progress", progress_units: 440, rewards: tiers }],
    });

    expect(merged[0].rewards.map((reward) => reward.requiredMinutes)).toEqual([
      300, 600, 900, 2100,
    ]);
    expect(merged[0].rewards.map((reward) => reward.status)).toEqual([
      "claimable",
      "in_progress",
      "in_progress",
      "in_progress",
    ]);
    for (const [index, reward] of merged[0].rewards.entries()) {
      expect(reward.watchedMinutes / reward.requiredMinutes).toBeCloseTo(tiers[index].progress, 5);
    }
  });

  describe("findKickUnitMismatches", () => {
    const tiers = [
      { id: "t10", required_units: 600, progress: 0.73333335 },
      { id: "t15", required_units: 900, progress: 0.4888889 },
    ];

    it("finds nothing when progress_units and Kick's fraction share a unit", () => {
      expect(
        findKickUnitMismatches({ data: [{ id: "stake", progress_units: 440, rewards: tiers }] }),
      ).toEqual([]);
    });

    it("reports rewards whose fraction disagrees with progress_units / required_units", () => {
      // Half-minute progress_units against minute requirements would halve the ratio.
      const mismatches = findKickUnitMismatches({
        data: [{ id: "stake", progress_units: 880, rewards: tiers }],
      });

      expect(mismatches).toEqual([
        { campaignId: "stake", rewardId: "t10", reported: 0.73333335, expected: 1 },
        { campaignId: "stake", rewardId: "t15", reported: 0.4888889, expected: 880 / 900 },
      ]);
    });

    it("ignores finished, claimed and unmeasurable rewards", () => {
      expect(
        findKickUnitMismatches({
          data: [
            {
              id: "done",
              progress_units: 4234,
              rewards: [
                { id: "capped", required_units: 120, progress: 1 },
                { id: "claimed", required_units: 240, progress: 0.4, claimed: true },
                { id: "no-requirement", progress: 0.4 },
              ],
            },
            { id: "no-counter", rewards: [{ id: "r", required_units: 60, progress: 0.4 }] },
          ],
        }),
      ).toEqual([]);
    });
  });

  it("gates a Kick campaign when the account app is not connected and surfaces the link URL", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "c",
          status: "active",
          connect_url: "https://accounts.krafton.com/auth/kick/callback",
          rewards: [{ id: "r", required_units: 60 }],
        },
      ],
    });
    // connect_url from the campaigns endpoint becomes the account-link URL.
    expect(campaigns[0].accountLinkUrl).toBe("https://accounts.krafton.com/auth/kick/callback");

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "c",
          user_app_connected: false,
          connect_url: "https://kick.facepunch.com",
          progress_units: 0,
          rewards: [{ id: "r", required_units: 60 }],
        },
      ],
    });
    expect(merged[0].accountLinked).toBe(false);
    // The progress endpoint's connect_url wins when present (it is the live one).
    expect(merged[0].accountLinkUrl).toBe("https://kick.facepunch.com");
  });

  it("does not mark a first-party KICK drop unlinked when there is no connect URL", () => {
    // Football/ED'S-style drops report user_app_connected:false with an empty
    // connect_url — there is nothing to link, so they must stay linked. They do
    // carry an info `url` that should be surfaced.
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "c",
          status: "active",
          connect_url: "",
          url: "https://about.kick.com/news-and-press/9-football_drop",
          rewards: [{ id: "r", required_units: 60 }],
        },
      ],
    });
    expect(campaigns[0].url).toBe("https://about.kick.com/news-and-press/9-football_drop");

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "c",
          user_app_connected: false,
          connect_url: "",
          progress_units: 0,
          rewards: [{ id: "r", required_units: 60 }],
        },
      ],
    });
    expect(merged[0].accountLinked).toBe(true);
  });

  it("normalizes bucketed Kick campaign and progress responses", () => {
    const campaigns = parseKickCampaigns({
      data: {
        active: [
          {
            id: "active-campaign",
            title: "Active Drops",
            category: { id: "game", name: "Game", slug: "game" },
            drops: [{ id: "reward", title: "Reward", minutes_required: 80 }],
          },
        ],
        upcoming: [
          {
            id: "future-campaign",
            title: "Future Drops",
            start_date: "2999-01-01T00:00:00.000Z",
            rewards: [{ id: "future-reward", required_minutes: 30 }],
          },
        ],
        expired: [
          {
            id: "expired-campaign",
            title: "Expired Drops",
            rewards: [{ id: "expired-reward", required_minutes: 30 }],
          },
        ],
        completed: [
          {
            id: "completed-campaign",
            title: "Completed Drops",
            rewards: [{ id: "completed-reward", required_minutes: 30 }],
          },
        ],
      },
    });

    const merged = mergeKickProgress(campaigns, {
      data: {
        current: [
          {
            campaign_id: "active-campaign",
            reward_id: "reward",
            percentage: 50,
          },
        ],
      },
    });

    expect(merged.map((campaign) => campaign.id)).toEqual(["active-campaign", "future-campaign"]);
    expect(merged[0]).toMatchObject({
      status: "active",
      categoryId: "game",
      gameName: "Game",
      slug: "game",
      isGeneralDrop: true,
    });
    expect(merged[0].rewards[0]).toMatchObject({
      watchedMinutes: 40,
      status: "in_progress",
    });
    expect(merged[1].status).toBe("upcoming");
  });

  it("classifies ended Kick campaigns without dropping them from discovery", () => {
    const campaigns = parseKickCampaigns({
      data: {
        campaigns: [
          {
            id: "active-campaign",
            status: "active",
            endsAt: "2999-01-01T00:00:00.000Z",
            rewards: [{ id: "active-reward", required_minutes: 30 }],
          },
          {
            id: "ended-status",
            status: "ended",
            rewards: [{ id: "ended-reward", required_minutes: 30 }],
          },
          {
            id: "past-end",
            status: "active",
            endAt: "2020-01-01T00:00:00.000Z",
            rewards: [{ id: "past-reward", required_minutes: 30 }],
          },
          {
            id: "finished-status",
            status: "finished",
            rewards: [{ id: "finished-reward", required_minutes: 30 }],
          },
        ],
      },
    });

    expect(campaigns.map((campaign) => [campaign.id, campaign.status])).toEqual([
      ["active-campaign", "active"],
      ["ended-status", "expired"],
      ["past-end", "expired"],
      ["finished-status", "expired"],
    ]);
  });

  it("treats whole-number Kick progress values as percentages", () => {
    const campaigns = parseKickCampaigns([
      {
        id: "campaign",
        rewards: [{ id: "reward", required_minutes: 200 }],
      },
    ]);

    const merged = mergeKickProgress(campaigns, [
      {
        campaign_id: "campaign",
        reward_id: "reward",
        progress: 25,
      },
    ]);

    expect(merged[0].rewards[0].watchedMinutes).toBe(50);
    expect(merged[0].rewards[0].status).toBe("in_progress");
  });

  it("reads Kick reward duration units as minutes", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          rewards: [{ id: "reward", name: "Reward", required_units: 90 }],
        },
      ],
    });

    expect(campaigns[0].rewards[0].requiredMinutes).toBe(90);
  });

  it("keeps a multi-hour Kick reward at its full duration", () => {
    // Stake Pulse "5 Hours" ships as required_units 300 (issue #815).
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          starts_at: "2026-10-14T03:30:00Z",
          ends_at: "2026-10-17T14:00:00Z",
          rewards: [
            { id: "reward", name: "Stake Pulse - 5 Tickets (5 Hours)", required_units: 300 },
          ],
        },
      ],
    });

    expect(campaigns[0].rewards[0].requiredMinutes).toBe(300);
  });

  it("caps a Kick reward at the campaign window, as Kick's own client does", () => {
    // A flash drop whose requirement outlasts its window is shown (and earned)
    // as the window length; this is the 2-minute drop behind issue #413.
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          starts_at: "2026-10-14T10:00:00Z",
          ends_at: "2026-10-14T10:02:00Z",
          rewards: [{ id: "reward", required_units: 10 }],
        },
      ],
    });

    expect(campaigns[0].rewards[0].requiredMinutes).toBe(2);
  });

  it("ignores a missing or inverted Kick campaign window when reading durations", () => {
    const campaigns = parseKickCampaigns({
      data: [
        { id: "no-window", status: "active", rewards: [{ id: "reward", required_units: 4 }] },
        {
          id: "inverted",
          status: "active",
          starts_at: "2026-10-14T10:02:00Z",
          ends_at: "2026-10-14T10:00:00Z",
          rewards: [{ id: "reward", required_units: 4 }],
        },
      ],
    });

    expect(campaigns.map((campaign) => campaign.rewards[0].requiredMinutes)).toEqual([4, 4]);
  });

  it("derives fractional Kick progress from the reward requirement", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          rewards: [{ id: "reward", required_units: 4 }],
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "campaign",
          rewards: [{ id: "reward", progress: 0.25, required_units: 4 }],
        },
      ],
    });

    expect(merged[0].rewards[0]).toMatchObject({
      requiredMinutes: 4,
      watchedMinutes: 1,
      status: "in_progress",
    });
  });

  it("keeps explicit Kick minute fields in minutes", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          status: "active",
          rewards: [{ id: "reward", required_minutes: 4 }],
        },
      ],
    });

    const merged = mergeKickProgress(campaigns, {
      data: [
        {
          id: "campaign",
          progress: 0.25,
          rewards: [{ id: "reward", progress: 0.25 }],
        },
      ],
    });

    expect(merged[0].rewards[0]).toMatchObject({
      requiredMinutes: 4,
      watchedMinutes: 1,
      status: "in_progress",
    });
  });

  it("marks zero-duration Kick rewards as non-watch rewards", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          rewards: [{ id: "missing-duration" }, { id: "zero-duration", required_units: 0 }],
        },
      ],
    });

    expect(campaigns[0].rewards).toMatchObject([
      { requirement: "action", isWatchBased: false },
      { requirement: "action", isWatchBased: false },
    ]);
  });

  it("classifies positive-duration Kick rewards as watch rewards", () => {
    const campaigns = parseKickCampaigns({
      data: [
        {
          id: "campaign",
          rewards: [{ id: "watch", required_units: 30 }],
        },
      ],
    });

    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "watch",
      isWatchBased: true,
    });
  });
});

describe("Twitch parsers", () => {
  // Wraps a bare campaign list in an inventory payload that carries no per-tier
  // claim state, matching what campaign details / reward campaigns look like.
  const inventoryOf = (campaigns: unknown[]) =>
    ({ data: { currentUser: { inventory: { dropCampaigns: campaigns } } } }) as Parameters<
      typeof mergeTwitchCampaignProgress
    >[1];

  it.each([
    { data: { currentUser: { inventory: {} } } },
    { data: { currentUser: { inventory: { unrelated: [] } } } },
    { data: { currentUser: { inventory: { dropCampaigns: undefined } } } },
    { data: { currentUser: { inventory: { gameEventDrops: {} } } } },
  ])("rejects v1 inventory responses without a proven queried field", (response) => {
    const capability = createTwitchInventory("twitch-inventory-v1");

    expect(() => capability.parse(response)).toThrow(
      "twitch-inventory-v1 inventory response schema mismatch",
    );
  });

  it.each([
    { data: { currentUser: null } },
    { data: { currentUser: { inventory: { dropCampaignsInProgress: null } } } },
    { data: { currentUser: { inventory: { dropCampaigns: [] } } } },
    { data: { currentUser: { inventory: { gameEventDrops: null } } } },
  ])("accepts supported nullable or array v1 inventory shapes", (response) => {
    const capability = createTwitchInventory("twitch-inventory-v1");

    expect(() => capability.parse(response)).not.toThrow();
  });

  it("reports the selected inventory capability when its response schema is malformed", () => {
    const capability = createTwitchInventory("twitch-inventory-v1");

    expect(() =>
      capability.parse({ data: { currentUser: { inventory: { dropCampaignsInProgress: {} } } } }),
    ).toThrow("twitch-inventory-v1 inventory response schema mismatch");
  });

  it.each([
    { data: { currentUser: { inventory: { dropCampaignsInProgress: [null] } } } },
    {
      data: {
        currentUser: { inventory: { dropCampaigns: [{ id: "campaign", timeBasedDrops: [null] }] } },
      },
    },
    { data: { currentUser: { inventory: { gameEventDrops: ["owned-benefit"] } } } },
  ])("rejects malformed entries inside v1 inventory arrays", (response) => {
    const capability = createTwitchInventory("twitch-inventory-v1");

    expect(() => capability.parse(response)).toThrow(
      "twitch-inventory-v1 inventory response schema mismatch",
    );
  });

  it("normalizes the proven v1 inventory fixture", () => {
    // Composed only from the canonical v1 shapes already covered below: nested
    // inventory campaigns, gameEventDrops ownership, self-edge claim IDs,
    // account linking, and nullable dates. This is not a network capture.
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/twitch-inventory-v1.json", import.meta.url), "utf8"),
    );
    const campaigns = parseTwitchInventory(fixture);

    expect(campaigns).toHaveLength(2);
    expect(campaigns[0]).toMatchObject({
      id: "active-campaign",
      startsAt: null,
      endsAt: null,
      accountLinked: false,
      accountLinkUrl: "https://accounts.example.test/link",
    });
    expect(campaigns[0].rewards[0]).toMatchObject({
      id: "claimable-reward",
      benefitIds: ["claimable-benefit"],
      claimId: "sanitized-user#active-campaign#claimable-reward",
      status: "claimable",
      availableFrom: null,
      availableUntil: null,
    });
    expect(campaigns[1]).toMatchObject({
      id: "owned-campaign",
      accountLinked: true,
      status: "completed",
    });
    expect(campaigns[1].rewards[0]).toMatchObject({
      id: "owned-reward",
      benefitIds: ["owned-benefit"],
      status: "claimed",
      watchedMinutes: 120,
    });
  });

  it("owns v1 progress reconciliation behind the inventory capability", () => {
    const capability = createTwitchInventory("twitch-inventory-v1");
    const campaigns = [
      {
        id: "campaign",
        platform: "twitch" as const,
        name: "Campaign",
        status: "active" as const,
        rewards: [
          {
            id: "reward",
            name: "Reward",
            requiredMinutes: 60,
            watchedMinutes: 0,
            status: "locked" as const,
          },
        ],
      },
    ];
    const response = {
      data: {
        currentUser: {
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "campaign",
                timeBasedDrops: [
                  { id: "reward", requiredMinutesWatched: 60, self: { currentMinutesWatched: 25 } },
                ],
              },
            ],
          },
        },
      },
    };

    expect(capability.reconcileProgress(campaigns, response)[0].rewards[0]).toMatchObject({
      watchedMinutes: 25,
      status: "in_progress",
    });
  });

  it("classifies subscription-only campaigns as waiting for a qualifying subscription", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "subscription-campaign",
        name: "Jubilee Badge",
        timeBasedDrops: [
          { id: "subscription", name: "Jubilee Badge", requiredMinutesWatched: 0, requiredSubs: 1 },
        ],
      },
    ]);

    expect(campaigns[0]).toMatchObject({
      eligibility: "waiting_for_subscription",
      eligibilityReason: "Waiting for a qualifying subscription",
    });
    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "subscription",
      requiredSubs: 1,
      isWatchBased: false,
    });
  });

  it("classifies unknown zero-minute rewards as action-gated with no farmable rewards", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "action-campaign",
        timeBasedDrops: [{ id: "purchase", name: "Purchase Reward" }],
      },
    ]);

    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "action",
      isWatchBased: false,
    });
    expect(campaigns[0].eligibility).toBe("no_rewards");
  });

  it("marks claimed subscription-only campaigns completed", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "claimed-subscription-campaign",
        timeBasedDrops: [
          {
            id: "subscription",
            requiredSubs: 1,
            self: { isClaimed: true },
          },
        ],
      },
    ]);

    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "subscription",
      status: "claimed",
    });
    expect(campaigns[0].status).toBe("completed");
    expect(campaigns[0].eligibility).toBe("completed");
  });

  it("keeps only watch-based rewards in mixed campaigns", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "mixed-campaign",
        name: "Detroit Badge Drop",
        timeBasedDrops: [
          {
            id: "subscription",
            name: "Detroit Blue LED",
            requiredMinutesWatched: 0,
            requiredSubs: 1,
          },
          { id: "watch", name: "Android Triangle", requiredMinutesWatched: 60 },
          {
            id: "combined",
            name: "Watch and Subscribe",
            requiredMinutesWatched: 60,
            requiredSubs: 1,
          },
        ],
      },
    ]);

    expect(
      campaigns[0].rewards
        .filter((reward) => reward.isWatchBased !== false)
        .map((reward) => reward.id),
    ).toEqual(["watch"]);
    expect(campaigns[0].rewards.find((reward) => reward.id === "combined")).toMatchObject({
      requirement: "subscription",
      requiredSubs: 1,
      isWatchBased: false,
      status: "locked",
    });
    expect(campaigns[0].eligibility).toBe("eligible");
  });

  it("does not farm a mixed watch-and-subscription reward without a real claim instance", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "mixed-only",
        self: { isAccountConnected: true },
        timeBasedDrops: [
          {
            id: "combined",
            requiredMinutesWatched: 60,
            requiredSubs: 1,
            self: { currentMinutesWatched: 60 },
          },
        ],
      },
    ]);

    expect(campaigns[0].eligibility).toBe("waiting_for_subscription");
    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "subscription",
      isWatchBased: false,
      status: "in_progress",
      claimId: undefined,
    });
  });

  it("makes an obtained mixed-requirement reward claimable with Twitch's real instance id", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "mixed-obtained",
        timeBasedDrops: [
          {
            id: "combined",
            requiredMinutesWatched: 60,
            requiredSubs: 1,
            self: { currentMinutesWatched: 60, dropInstanceID: "mixed-instance" },
          },
        ],
      },
    ]);

    expect(campaigns[0].rewards[0]).toMatchObject({
      isWatchBased: false,
      status: "claimable",
      claimId: "mixed-instance",
    });
  });

  it("keeps linked native badge and emote watch rewards farmable", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "native-rewards",
        self: { isAccountConnected: true },
        timeBasedDrops: [
          {
            id: "badge",
            requiredMinutesWatched: 30,
            benefitEdges: [{ benefit: { id: "badge-benefit", distributionType: "BADGE" } }],
          },
          {
            id: "emote",
            requiredMinutesWatched: 60,
            benefitEdges: [{ benefit: { id: "emote-benefit", distributionType: "EMOTE" } }],
          },
        ],
      },
    ]);

    expect(campaigns[0].eligibility).toBe("eligible");
    expect(campaigns[0].rewards).toMatchObject([
      { benefits: [{ type: "badge" }], isWatchBased: true },
      { benefits: [{ type: "emote" }], isWatchBased: true },
    ]);
  });

  it("keeps every benefit's type, so a badge after another benefit is still a badge", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "mixed-benefits",
        self: { isAccountConnected: true },
        timeBasedDrops: [
          {
            id: "supporter",
            requiredMinutesWatched: 30,
            requiredSubs: 1,
            benefitEdges: [
              {
                benefit: {
                  id: "skin",
                  name: "Float Skin",
                  imageAssetURL: "https://static-cdn.jtvnw.net/skin.png",
                  distributionType: "DIRECT_ENTITLEMENT",
                },
              },
              {
                benefit: {
                  id: "badge",
                  name: "Supporter Badge",
                  imageAssetURL: "https://static-cdn.jtvnw.net/badge.png",
                  distributionType: "BADGE",
                },
              },
              // No type reported: kept, but left unclassified.
              { benefit: { id: "mystery", name: "Mystery" } },
            ],
          },
        ],
      },
    ]);

    const [parsed] = campaigns[0]!.rewards;
    expect(parsed).toMatchObject({
      name: "Float Skin",
      imageUrl: "https://static-cdn.jtvnw.net/skin.png",
      benefitIds: ["skin", "badge", "mystery"],
      requirement: "subscription",
      benefits: [
        {
          id: "skin",
          name: "Float Skin",
          imageUrl: "https://static-cdn.jtvnw.net/skin.png",
          type: "item",
        },
        {
          id: "badge",
          name: "Supporter Badge",
          imageUrl: "https://static-cdn.jtvnw.net/badge.png",
          type: "badge",
        },
        { id: "mystery", name: "Mystery" },
      ],
    });
    expect(isBadgeReward(parsed!)).toBe(true);
  });

  // Twitch's drops page hides Connect for badge-only and emote-only campaigns
  // even when isAccountConnected is false; EWC 2026 was one (#94, #828).
  it.each([
    ["BADGE", "https://www.twitch.tv/"],
    ["EMOTE", undefined],
  ])("treats a disconnected %s-only campaign as linked", (distributionType, accountLinkURL) => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "native-only",
        self: { isAccountConnected: false },
        accountLinkURL,
        timeBasedDrops: [
          {
            id: "native",
            requiredMinutesWatched: 30,
            benefitEdges: [{ benefit: { id: "native-benefit", distributionType } }],
          },
        ],
      },
    ]);

    expect(campaigns[0]).toMatchObject({ accountLinked: true, eligibility: "eligible" });
  });

  it("keeps a disconnected campaign that mixes a badge with an in-game item unlinked", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "mixed",
        self: { isAccountConnected: false },
        accountLinkURL: "https://example.test/connect",
        timeBasedDrops: [
          {
            id: "badge",
            requiredMinutesWatched: 30,
            benefitEdges: [{ benefit: { id: "badge-benefit", distributionType: "BADGE" } }],
          },
          {
            id: "item",
            requiredMinutesWatched: 60,
            benefitEdges: [
              { benefit: { id: "item-benefit", distributionType: "DIRECT_ENTITLEMENT" } },
            ],
          },
        ],
      },
    ]);

    expect(campaigns[0]).toMatchObject({ accountLinked: false, eligibility: "account_not_linked" });
  });

  it.each([
    ["no link URL", undefined],
    ["an empty link URL", ""],
    ["a Twitch-hosted link URL", "https://www.twitch.tv/drops/inventory"],
  ])("keeps a disconnected in-game item campaign unlinked with %s", (_label, accountLinkURL) => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "item-campaign",
        self: { isAccountConnected: false },
        accountLinkURL,
        timeBasedDrops: [
          {
            id: "item",
            requiredMinutesWatched: 60,
            benefitEdges: [
              { benefit: { id: "item-benefit", distributionType: "DIRECT_ENTITLEMENT" } },
            ],
          },
        ],
      },
    ]);

    expect(campaigns[0]).toMatchObject({ accountLinked: false, eligibility: "account_not_linked" });
  });

  it("keeps a disconnected campaign unlinked when it links through Twitch OAuth to a publisher", () => {
    const accountLinkURL =
      "https://id.twitch.tv/oauth2/authorize?client_id=9awx3xtp59477gdaslg318amuimqp8"
      + "&redirect_uri=https%3A%2F%2Fwww.kakele.io%2Fdrops&response_type=code&scope=user:read:email";
    const campaigns = parseTwitchCampaigns([
      {
        id: "kakele-like",
        self: { isAccountConnected: false },
        accountLinkURL,
        timeBasedDrops: [
          {
            id: "token",
            requiredMinutesWatched: 60,
            benefitEdges: [
              { benefit: { id: "token-benefit", distributionType: "DIRECT_ENTITLEMENT" } },
            ],
          },
        ],
      },
    ]);

    expect(campaigns[0]).toMatchObject({
      accountLinked: false,
      accountLinkUrl: accountLinkURL,
      eligibility: "account_not_linked",
    });
  });

  it("keeps a genuine disconnected Twitch campaign unlinked when it provides a link URL", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "genuine-unlinked",
        self: { isAccountConnected: false },
        accountLinkURL: "https://example.test/connect",
        timeBasedDrops: [{ id: "drop", requiredMinutesWatched: 60 }],
      },
    ]);

    expect(campaigns[0]).toMatchObject({
      accountLinked: false,
      accountLinkUrl: "https://example.test/connect",
      eligibility: "account_not_linked",
    });
  });

  it("does not unlock a watch reward whose paid prerequisite was excluded", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "paid-prerequisite-campaign",
        timeBasedDrops: [
          { id: "subscription", requiredMinutesWatched: 0, requiredSubs: 1 },
          { id: "watch", requiredMinutesWatched: 60, preconditionDrops: [{ id: "subscription" }] },
        ],
      },
    ]);

    expect(campaigns[0].rewards).toHaveLength(2);
    expect(campaigns[0].rewards.find((reward) => reward.id === "watch")?.preconditionsMet).toBe(
      false,
    );
  });

  it("makes an obtained subscription reward claimable only with Twitch's real instance id", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "subscription-campaign",
        timeBasedDrops: [
          {
            id: "subscription",
            requiredMinutesWatched: 0,
            requiredSubs: 1,
            self: { dropInstanceID: "subscription-instance" },
          },
        ],
      },
    ]);

    expect(campaigns[0].rewards[0]).toMatchObject({
      isWatchBased: false,
      status: "claimable",
      claimId: "subscription-instance",
    });
  });

  it("does not call a Twitch-confirmed claimable subscription reward waiting", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "claimable-subscription-campaign",
        timeBasedDrops: [
          {
            id: "subscription",
            requiredSubs: 1,
            self: { dropInstanceID: "subscription-instance" },
          },
        ],
      },
    ]);

    expect(campaign.status).toBe("active");
    expect(campaign.eligibility).toBe("no_rewards");
    expect(campaign.eligibilityReason).not.toContain("Waiting");
    expect(campaign.rewards[0].status).toBe("claimable");
  });

  it("does not synthesize a claim id for subscription rewards", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          id: "user-id",
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "subscription-campaign",
                timeBasedDrops: [
                  {
                    id: "subscription",
                    requiredSubs: 1,
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0]).toMatchObject({
      requirement: "subscription",
      status: "locked",
      claimId: undefined,
    });
  });

  it("normalizes inventory campaigns with ACL and claim ids", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                game: { id: "game", name: "Game" },
                detailsURL: "https://www.twitch.tv/drops/campaigns/abc",
                allow: { channels: [{ login: "Streamer" }] },
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    startAt: "2026-05-01T00:00:00.000Z",
                    endAt: "2026-06-01T00:00:00.000Z",
                    requiredMinutesWatched: 60,
                    benefitEdges: [
                      {
                        benefit: {
                          id: "benefit",
                          name: "Cape",
                          imageAssetURL: "https://image",
                          distributionType: "DIRECT_ENTITLEMENT",
                        },
                      },
                    ],
                    self: { currentMinutesWatched: 60, dropInstanceID: "instance" },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].allowedChannels).toEqual(["streamer"]);
    expect(campaigns[0].connectionUrls).toEqual(["https://www.twitch.tv/streamer"]);
    expect(campaigns[0].url).toBe("https://www.twitch.tv/drops/campaigns/abc");
    expect(campaigns[0].rewards[0].imageUrl).toBe("https://image");
    expect(campaigns[0].rewards[0].status).toBe("claimable");
    expect(campaigns[0].rewards[0].claimId).toBe("instance");
  });

  it.each([
    { isEnabled: false, allowedChannels: [], isGeneralDrop: true },
    { isEnabled: true, allowedChannels: ["eventchannel"], isGeneralDrop: false },
    { isEnabled: undefined, allowedChannels: ["eventchannel"], isGeneralDrop: false },
  ])(
    "reads an allow list with isEnabled $isEnabled as $allowedChannels",
    ({ isEnabled, allowedChannels, isGeneralDrop }) => {
      const [campaign] = parseTwitchCampaigns([
        {
          id: "event",
          game: { id: "509663", slug: "special-events" },
          allow: { isEnabled, channels: [{ name: "EventChannel" }] },
        },
      ]);

      expect(campaign).toMatchObject({ allowedChannels, isGeneralDrop });
    },
  );

  it.each([
    {
      label: "the campaign's category",
      streamed: "509663",
      campaign: { categoryId: "509663" },
      matches: true,
    },
    {
      label: "a regular campaign's other category",
      streamed: "509658",
      campaign: { categoryId: "33214", allowedChannels: ["eventchannel"] },
      matches: false,
    },
    {
      label: "a Special Events allow list",
      streamed: "509658",
      campaign: { categoryId: "509663", allowedChannels: ["eventchannel"] },
      matches: true,
    },
    {
      label: "an IRL allow list",
      streamed: "509658",
      campaign: { categoryId: "509672", allowedChannels: ["eventchannel"] },
      matches: true,
    },
    {
      label: "Special Events without an allow list",
      streamed: "509658",
      campaign: { categoryId: "509663", allowedChannels: [] },
      matches: false,
    },
    {
      label: "no campaign and no fallback",
      streamed: "509658",
      campaign: undefined,
      matches: true,
    },
  ])(
    "matches the streamed category against $label: $matches",
    ({ streamed, campaign, matches }) => {
      expect(twitchStreamCategoryMatches(streamed, campaign)).toBe(matches);
    },
  );

  it("compares with the fallback category when there is no campaign", () => {
    expect(twitchStreamCategoryMatches("509658", undefined, "509658")).toBe(true);
    expect(twitchStreamCategoryMatches("33214", undefined, "509658")).toBe(false);
  });

  it("reconstructs the claim id as userID#campaignID#dropID when Twitch omits the self edge id", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          id: "user-id",
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                game: { id: "game", name: "Game" },
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    requiredMinutesWatched: 60,
                    self: { currentMinutesWatched: 60, isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("claimable");
    expect(campaigns[0].rewards[0].claimId).toBe("user-id#abc#drop");
  });

  it("falls back to no claim id only when the current user id is unknown", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                game: { id: "game", name: "Game" },
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    requiredMinutesWatched: 60,
                    self: { currentMinutesWatched: 60, isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("claimable");
    expect(campaigns[0].rewards[0].claimId).toBeUndefined();
  });

  it("treats a Twitch reward as claimed when its benefit was awarded during the drop's own window", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                benefit: { id: "shared-benefit" },
                lastAwardedAt: "2026-06-15T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                startAt: "2026-06-01T00:00:00.000Z",
                endAt: "2026-07-01T00:00:00.000Z",
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    startAt: "2026-06-01T00:00:00.000Z",
                    endAt: "2026-07-01T00:00:00.000Z",
                    requiredMinutesWatched: 60,
                    benefitEdges: [{ benefit: { id: "shared-benefit", name: "Cape" } }],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("claimed");
    expect(campaigns[0].status).toBe("completed");
  });

  it("does not treat a benefit awarded outside the drop's own window as claiming it", () => {
    // The campaign has to still be running for the status assertion below to mean
    // anything, so its window is relative to now rather than a fixed date that
    // silently turns this into an expired-campaign test once it passes.
    const day = 24 * 60 * 60 * 1000;
    const at = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString();
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                benefit: { id: "shared-benefit" },
                lastAwardedAt: at(-60),
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                startAt: at(-15),
                endAt: at(15),
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    startAt: at(-15),
                    endAt: at(15),
                    requiredMinutesWatched: 60,
                    benefitEdges: [{ benefit: { id: "shared-benefit", name: "Cape" } }],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("locked");
    expect(campaigns[0].status).toBe("active");
  });

  it("treats a Twitch reward as claimed via owned benefit even when self reports isClaimed false", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                id: "owned-benefit",
                name: "Canned Tomatoes",
                lastAwardedAt: "2026-06-15T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "arc",
                name: "Update 1.29.0",
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Canned Tomatoes",
                    requiredMinutesWatched: 120,
                    benefitEdges: [{ benefit: { id: "owned-benefit", name: "Canned Tomatoes" } }],
                    self: { currentMinutesWatched: 0, isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("claimed");
    expect(campaigns[0].status).toBe("completed");
    expect(campaigns[0].eligibility).toBe("completed");
  });

  it("keeps v2 progress authoritative when an earlier campaign awarded the same benefit", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            earnedDropRewards: { edges: [] },
            gameEventDrops: [
              {
                id: "reused-lootbox",
                lastAwardedAt: "2026-07-01T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "midseason",
                timeBasedDrops: [
                  {
                    id: "current-lootbox",
                    requiredMinutesWatched: 420,
                    benefitEdges: [{ benefit: { id: "reused-lootbox", name: "RoT S3 Lootbox" } }],
                    self: { currentMinutesWatched: 210, isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0]).toMatchObject({
      watchedMinutes: 210,
      status: "in_progress",
    });
  });

  // Hunt: Showdown grants one "Supply Crate" benefit across several watch tiers, so
  // owning the benefit says nothing about which tiers are still unclaimed. Only the
  // per-tier self edge can answer that.
  it("keeps a shared-benefit Twitch tier claimable when its self edge reports isClaimed false", () => {
    const tier = (id: string, requiredMinutesWatched: number, isClaimed: boolean) => ({
      id,
      name: "Supply Crate",
      requiredMinutesWatched,
      benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
      self: { currentMinutesWatched: 240, isClaimed, dropInstanceID: `user#hunt#${id}` },
    });
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [{ id: "supply-crate", lastAwardedAt: "2026-07-25T12:33:11.274Z" }],
            dropCampaignsInProgress: [
              {
                id: "hunt",
                name: "Hunt 1896 (Week 1, Pt. 2)",
                status: "ACTIVE",
                endAt: "2026-07-26T14:59:59.999Z",
                timeBasedDrops: [
                  tier("tier-30", 30, true),
                  tier("tier-60", 60, true),
                  tier("tier-120", 120, true),
                  tier("tier-180", 180, false),
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards.map((reward) => reward.status)).toEqual([
      "claimed",
      "claimed",
      "claimed",
      "claimable",
    ]);
    expect(campaigns[0].rewards[3].claimId).toBe("user#hunt#tier-180");
    expect(campaigns[0].status).not.toBe("completed");
    expect(campaignHasClaimableReward(campaigns[0])).toBe(true);
  });

  it("keeps the pending tier claimable for the captured shared-benefit inventory", () => {
    // Real gql Inventory capture (user id sanitized, endAt pushed out so the
    // campaign never expires): Hunt awards one Supply Crate benefit at 30/60/120/
    // 180 minutes, the benefit is owned, and only the 180 tier is unclaimed.
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/huntSharedBenefit.json", import.meta.url), "utf8"),
    );
    const [campaign] = createTwitchInventory("twitch-inventory-v1").parse(fixture);

    expect(campaign.rewards.map((reward) => reward.status)).toEqual([
      "claimed",
      "claimed",
      "claimed",
      "claimable",
      "claimed",
    ]);
    expect(campaign.status).toBe("active");
    expect(campaign.eligibility).toBe("eligible");
    expect(campaignHasClaimableReward(campaign)).toBe(true);
    expect(campaign.rewards[3].claimId).toBe(
      "sanitized-user#26935687-0a71-4e48-a978-71f63abd8e1f#29773938-2614-11f1-a132-0a58a9feac02",
    );
  });

  // Regression: once every tier is claimed the campaign leaves
  // dropCampaignsInProgress, so no self edge survives to say which tiers are
  // claimed. Without the owned-benefit fallback the shared tiers read as
  // unclaimed forever and the scheduler re-farms a finished campaign.
  it("treats shared-benefit tiers as claimed when the campaign has no progress data", () => {
    const details = parseTwitchCampaigns([
      {
        id: "hunt",
        name: "Hunt 1896 (Week 1, Pt. 2)",
        timeBasedDrops: [30, 60, 120, 180].map((minutes) => ({
          id: `tier-${minutes}`,
          name: "Supply Crate",
          requiredMinutesWatched: minutes,
          benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
        })),
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [{ id: "supply-crate", lastAwardedAt: "2026-07-25T13:33:09.586Z" }],
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    expect(merged[0].rewards.map((reward) => reward.status)).toEqual([
      "claimed",
      "claimed",
      "claimed",
      "claimed",
    ]);
    expect(merged[0].status).toBe("completed");
    expect(merged[0].eligibility).toBe("completed");
    expect(campaignHasClaimableReward(merged[0])).toBe(false);
  });

  // earnedDropRewards is per claim and campaign-scoped, so it settles the
  // shared-benefit question outright instead of inferring it from benefit ids.
  describe("twitch-inventory-v2 earned rewards", () => {
    const HUNT = "26935687-0a71-4e48-a978-71f63abd8e1f";
    const CRATE = "9a0d24bc-2604-11f1-9ba4-0a58a9feac02";

    const huntDetails = () =>
      parseTwitchCampaigns([
        {
          id: HUNT,
          name: "Hunt 1896 (Week 1, Pt. 2)",
          timeBasedDrops: [30, 60, 120, 180].map((minutes) => ({
            id: `tier-${minutes}`,
            name: "Supply Crate",
            requiredMinutesWatched: minutes,
            benefitEdges: [{ benefit: { id: CRATE, name: "Supply Crate" } }],
          })),
        },
      ]);

    const inventoryWithCrateClaims = (claims: number) => ({
      data: {
        currentUser: {
          id: "sanitized-user",
          inventory: {
            gameEventDrops: [{ id: CRATE, lastAwardedAt: "2026-07-25T13:33:09.586Z" }],
            earnedDropRewards: {
              edges: Array.from({ length: claims }, (_, index) => ({
                node: {
                  id: CRATE,
                  item: { id: CRATE },
                  campaign: { id: HUNT },
                  status: "CLAIMED",
                  earnedAt: `2026-07-25T1${index}:00:00.000Z`,
                },
              })),
            },
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    it("claims exactly as many tiers as the campaign has earned edges", () => {
      const merged = mergeTwitchCampaignProgress(huntDetails(), inventoryWithCrateClaims(3));

      // Three claims cover the three cheapest tiers; the 180 tier is still owed.
      expect(merged[0].rewards.map((reward) => reward.status)).toEqual([
        "claimed",
        "claimed",
        "claimed",
        "locked",
      ]);
      expect(merged[0].status).not.toBe("completed");
    });

    it("completes the campaign once every tier has an earned edge", () => {
      const merged = mergeTwitchCampaignProgress(huntDetails(), inventoryWithCrateClaims(4));

      expect(merged[0].rewards.every((reward) => reward.status === "claimed")).toBe(true);
      expect(merged[0].status).toBe("completed");
      expect(campaignHasClaimableReward(merged[0])).toBe(false);
    });

    it("ignores edges that are not CLAIMED", () => {
      const inventory = inventoryWithCrateClaims(4);
      inventory.data.currentUser.inventory.earnedDropRewards.edges.forEach((edge) => {
        (edge.node as { status: string }).status = "PENDING";
      });

      const merged = mergeTwitchCampaignProgress(huntDetails(), inventory);

      // Falls back to the owned-benefit behaviour rather than trusting a count.
      expect(merged[0].rewards.map((reward) => reward.status)).toEqual([
        "claimed",
        "claimed",
        "claimed",
        "claimed",
      ]);
    });

    it("does not let one campaign's claims settle another's tiers", () => {
      const inventory = inventoryWithCrateClaims(4);
      inventory.data.currentUser.inventory.earnedDropRewards.edges.forEach((edge) => {
        (edge.node.campaign as { id: string }).id = "another-campaign";
      });
      inventory.data.currentUser.inventory.gameEventDrops = [];

      const merged = mergeTwitchCampaignProgress(huntDetails(), inventory);

      expect(merged[0].rewards.every((reward) => reward.status === "locked")).toBe(true);
    });

    it("resolves the captured Hunt inventory through the v2 capability", () => {
      const fixture = JSON.parse(
        readFileSync(
          new URL("./fixtures/twitch-inventory-v2-earned.json", import.meta.url),
          "utf8",
        ),
      );
      const merged = createTwitchInventory("twitch-inventory-v2").reconcileProgress(
        huntDetails(),
        fixture,
      );

      expect(merged[0].rewards.every((reward) => reward.status === "claimed")).toBe(true);
      expect(merged[0].status).toBe("completed");
    });
  });

  it("keeps a shared-benefit tier claimable when merging progress into campaign details", () => {
    const details = parseTwitchCampaigns([
      {
        id: "hunt",
        name: "Hunt 1896 (Week 1, Pt. 2)",
        timeBasedDrops: [
          {
            id: "tier-120",
            name: "Supply Crate",
            requiredMinutesWatched: 120,
            benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
          },
          {
            id: "tier-180",
            name: "Supply Crate",
            requiredMinutesWatched: 180,
            benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [{ id: "supply-crate", lastAwardedAt: "2026-07-25T12:33:11.274Z" }],
            dropCampaignsInProgress: [
              {
                id: "hunt",
                timeBasedDrops: [
                  {
                    id: "tier-120",
                    requiredMinutesWatched: 120,
                    benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
                    self: {
                      currentMinutesWatched: 240,
                      isClaimed: true,
                      dropInstanceID: "user#hunt#tier-120",
                    },
                  },
                  {
                    id: "tier-180",
                    requiredMinutesWatched: 180,
                    benefitEdges: [{ benefit: { id: "supply-crate", name: "Supply Crate" } }],
                    self: {
                      currentMinutesWatched: 240,
                      isClaimed: false,
                      dropInstanceID: "user#hunt#tier-180",
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(merged[0].rewards.map((reward) => reward.status)).toEqual(["claimed", "claimable"]);
    expect(merged[0].status).not.toBe("completed");
  });

  it("infers a Twitch reward is claimed from a matching benefit awarded during the drop window", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                benefit: { id: "benefit" },
                lastAwardedAt: "2026-06-15T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "abc",
                name: "Twitch Drops",
                startAt: "2026-06-01T00:00:00.000Z",
                endAt: "2026-07-01T00:00:00.000Z",
                timeBasedDrops: [
                  {
                    id: "drop",
                    name: "Cape",
                    requiredMinutesWatched: 60,
                    benefitEdges: [{ benefit: { id: "benefit", name: "Cape" } }],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0].rewards[0].status).toBe("claimed");
    expect(campaigns[0].status).toBe("completed");
  });

  it("normalizes reward campaigns nested directly under Twitch inventory", () => {
    const campaigns = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            dropCampaigns: [
              {
                id: "campaign",
                name: "Inventory Reward Campaign",
                status: "ACTIVE",
                game: { id: "game", slug: "fortnite", displayName: "Fortnite" },
                timeBasedDrops: [
                  {
                    id: "drop",
                    requiredMinutesWatched: 30,
                    benefitEdges: [{ benefit: { id: "benefit", name: "Back Bling" } }],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaigns[0]).toMatchObject({
      id: "campaign",
      name: "Inventory Reward Campaign",
      gameName: "Fortnite",
      eligibility: "eligible",
    });
  });

  it("merges Twitch inventory progress into campaign details", () => {
    const details = parseTwitchCampaigns([
      {
        id: "campaign",
        name: "Details",
        game: { slug: "game-slug", displayName: "Game" },
        timeBasedDrops: [
          {
            id: "drop",
            name: "Reward",
            requiredMinutesWatched: 120,
            benefitEdges: [{ benefit: { id: "benefit", name: "Reward" } }],
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "campaign",
                timeBasedDrops: [
                  {
                    id: "drop",
                    requiredMinutesWatched: 120,
                    self: {
                      currentMinutesWatched: 45,
                      dropInstanceID: "claim-id",
                      isClaimed: false,
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(merged[0].isGeneralDrop).toBe(true);
    expect(merged[0].connectionUrls?.[0]).toContain("/directory/category/game-slug");
    expect(merged[0].rewards[0].watchedMinutes).toBe(45);
    expect(merged[0].rewards[0].status).toBe("in_progress");
  });

  it("keeps merged v2 progress authoritative when an earlier campaign awarded the same benefit", () => {
    const details = parseTwitchCampaigns([
      {
        id: "midseason",
        timeBasedDrops: [
          {
            id: "current-lootbox",
            requiredMinutesWatched: 420,
            benefitEdges: [{ benefit: { id: "reused-lootbox", name: "RoT S3 Lootbox" } }],
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            earnedDropRewards: { edges: [] },
            gameEventDrops: [
              {
                id: "reused-lootbox",
                lastAwardedAt: "2026-07-01T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [
              {
                id: "midseason",
                timeBasedDrops: [
                  {
                    id: "current-lootbox",
                    requiredMinutesWatched: 420,
                    self: { currentMinutesWatched: 210, isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(merged[0].rewards[0]).toMatchObject({
      watchedMinutes: 210,
      status: "in_progress",
    });
  });

  it("keeps a completed reused reward claimable after it leaves v2 progress", () => {
    const details = parseTwitchCampaigns([
      {
        id: "midseason",
        timeBasedDrops: [
          {
            id: "current-lootbox",
            startAt: "2026-07-15T00:00:00.000Z",
            endAt: "2026-08-04T00:00:00.000Z",
            requiredMinutesWatched: 420,
            benefitEdges: [{ benefit: { id: "reused-lootbox", name: "RoT S3 Lootbox" } }],
            self: {
              currentMinutesWatched: 420,
              isClaimed: false,
              dropInstanceID: "user#midseason#current-lootbox",
            },
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            earnedDropRewards: { edges: [] },
            gameEventDrops: [
              {
                // Awarded during the prior Overwatch season, before this drop's window opened.
                id: "reused-lootbox",
                lastAwardedAt: "2026-04-01T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    expect(merged[0].rewards[0]).toMatchObject({
      watchedMinutes: 420,
      status: "claimable",
      claimId: "user#midseason#current-lootbox",
    });
  });

  it("uses owned-benefit completion when a watched reward has no claim instance", () => {
    const details = parseTwitchCampaigns([
      {
        id: "completed-campaign",
        timeBasedDrops: [
          {
            id: "completed-reward",
            requiredMinutesWatched: 120,
            benefitEdges: [{ benefit: { id: "owned-benefit", name: "Owned Reward" } }],
            self: {
              currentMinutesWatched: 120,
              isClaimed: false,
            },
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            earnedDropRewards: { edges: [] },
            gameEventDrops: [{ id: "owned-benefit" }],
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    expect(merged[0].rewards[0]).toMatchObject({
      status: "claimed",
      claimId: undefined,
    });
  });

  it("marks a tracked campaign completed when its benefit is owned but it dropped out of in-progress", () => {
    const details = parseTwitchCampaigns([
      {
        id: "campaign",
        name: "Update 1.29.0",
        timeBasedDrops: [
          {
            id: "drop",
            name: "Canned Tomatoes",
            requiredMinutesWatched: 120,
            benefitEdges: [{ benefit: { id: "owned-benefit", name: "Canned Tomatoes" } }],
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                id: "owned-benefit",
                name: "Canned Tomatoes",
                lastAwardedAt: "2026-06-15T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    expect(merged[0].rewards[0].status).toBe("claimed");
    expect(merged[0].rewards[0].watchedMinutes).toBe(120);
    expect(merged[0].status).toBe("completed");
    expect(merged[0].eligibility).toBe("completed");
  });

  it("keeps a genuinely in-progress reused-benefit reward in progress when it drops out of the progress payload", () => {
    const details = parseTwitchCampaigns([
      {
        id: "midseason",
        timeBasedDrops: [
          {
            id: "current-lootbox",
            startAt: "2026-07-15T00:00:00.000Z",
            endAt: "2026-08-04T00:00:00.000Z",
            requiredMinutesWatched: 420,
            benefitEdges: [{ benefit: { id: "reused-lootbox", name: "RoT S3 Lootbox" } }],
            self: { currentMinutesWatched: 210, isClaimed: false },
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(details, {
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [
              {
                // Awarded during the prior Overwatch season, before this drop's window opened.
                id: "reused-lootbox",
                lastAwardedAt: "2026-04-01T12:00:00.000Z",
              },
            ],
            dropCampaignsInProgress: [],
          },
        },
      },
    });

    expect(merged[0].rewards[0]).toMatchObject({
      status: "in_progress",
      watchedMinutes: 210,
    });
  });

  it("does not treat an old owned benefit as the current campaign's subscription reward", () => {
    const [campaign] = parseTwitchInventory({
      data: {
        currentUser: {
          inventory: {
            gameEventDrops: [{ id: "reused-benefit", lastAwardedAt: "2025-06-15T12:00:00.000Z" }],
            dropCampaignsInProgress: [
              {
                id: "current-subscription-campaign",
                timeBasedDrops: [
                  {
                    id: "current-subscription-drop",
                    requiredSubs: 1,
                    benefitEdges: [{ benefit: { id: "reused-benefit", name: "Returning Reward" } }],
                    self: { isClaimed: false },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(campaign.status).toBe("active");
    expect(campaign.eligibility).toBe("waiting_for_subscription");
    expect(campaign.rewards[0]).toMatchObject({
      requirement: "subscription",
      status: "locked",
      watchedMinutes: 0,
    });
  });

  it("keeps a mixed campaign active when only its watch reward is claimed", () => {
    const details = parseTwitchCampaigns([
      {
        id: "mixed-campaign",
        timeBasedDrops: [
          {
            id: "watch",
            requiredMinutesWatched: 30,
          },
          {
            id: "subscription",
            requiredSubs: 1,
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(
      details,
      inventoryOf([
        {
          id: "mixed-campaign",
          timeBasedDrops: [
            {
              id: "watch",
              requiredMinutesWatched: 30,
              self: { currentMinutesWatched: 30, isClaimed: true },
            },
            {
              id: "subscription",
              requiredSubs: 1,
            },
          ],
        },
      ]),
    );

    expect(merged[0].status).toBe("active");
    expect(merged[0].eligibility).toBe("eligible");
    expect(merged[0].rewards).toMatchObject([
      { requirement: "watch", status: "claimed" },
      { requirement: "subscription", status: "locked" },
    ]);
  });

  it("completes a mixed campaign when every tracked reward is claimed", () => {
    const details = parseTwitchCampaigns([
      {
        id: "mixed-campaign",
        timeBasedDrops: [
          {
            id: "watch",
            requiredMinutesWatched: 30,
          },
          {
            id: "subscription",
            requiredSubs: 1,
          },
        ],
      },
    ]);

    const merged = mergeTwitchCampaignProgress(
      details,
      inventoryOf([
        {
          id: "mixed-campaign",
          timeBasedDrops: [
            {
              id: "watch",
              requiredMinutesWatched: 30,
              self: { currentMinutesWatched: 30, isClaimed: true },
            },
            {
              id: "subscription",
              requiredSubs: 1,
              self: { isClaimed: true },
            },
          ],
        },
      ]),
    );

    expect(merged[0].status).toBe("completed");
    expect(merged[0].eligibility).toBe("completed");
    expect(merged[0].rewards.every((reward) => reward.status === "claimed")).toBe(true);
  });

  it("evaluates Twitch reward preconditions from claimed prior drops", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "campaign",
        name: "Chain",
        timeBasedDrops: [
          {
            id: "first",
            name: "First",
            requiredMinutesWatched: 30,
            self: { currentMinutesWatched: 30, isClaimed: true },
          },
          {
            id: "second",
            name: "Second",
            requiredMinutesWatched: 60,
            preconditionDrops: [{ id: "first" }],
          },
        ],
      },
    ]);

    expect(campaigns[0].rewards[1].preconditionsMet).toBe(true);
  });

  it("marks all-claimed Twitch campaigns as completed and not eligible", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "campaign",
        name: "Done",
        status: "ACTIVE",
        timeBasedDrops: [
          {
            id: "drop",
            requiredMinutesWatched: 30,
            self: { currentMinutesWatched: 30, isClaimed: true },
          },
        ],
      },
    ]);

    expect(campaigns[0].status).toBe("completed");
    expect(campaigns[0].eligibility).toBe("completed");
  });

  it("preserves upcoming and no-reward Twitch campaign states", () => {
    const campaigns = parseTwitchCampaigns([
      {
        id: "future",
        name: "Future",
        status: "UPCOMING",
        startAt: "2999-01-01T00:00:00.000Z",
        endAt: "2999-01-02T00:00:00.000Z",
        timeBasedDrops: [
          {
            id: "drop",
            requiredMinutesWatched: 30,
          },
        ],
      },
      {
        id: "empty",
        name: "Empty",
        status: "ACTIVE",
        timeBasedDrops: [],
      },
    ]);

    expect(campaigns[0].status).toBe("upcoming");
    expect(campaigns[0].eligibility).toBe("upcoming");
    expect(campaigns[1].status).toBe("active");
    expect(campaigns[1].eligibility).toBe("no_rewards");
  });

  it("downgrades a campaign status and re-derives eligibility with withCampaignStatus", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "campaign",
        name: "Campaign",
        timeBasedDrops: [
          { id: "drop", requiredMinutesWatched: 60, self: { currentMinutesWatched: 20 } },
        ],
      },
    ]);
    expect(campaign.status).toBe("active");
    expect(campaign.eligibility).toBe("eligible");

    const expired = withCampaignStatus(campaign, "expired");
    expect(expired.status).toBe("expired");
    expect(expired.eligibility).toBe("expired");
    expect(expired.eligibilityReason).toBe("Campaign has ended");
    // original is untouched
    expect(campaign.status).toBe("active");
  });

  it("re-derives subscription eligibility with withCampaignStatus", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "subscription-campaign",
        timeBasedDrops: [{ id: "subscription", requiredSubs: 1 }],
      },
    ]);

    const active = withCampaignStatus(campaign, "active");

    expect(active.eligibility).toBe("waiting_for_subscription");
    expect(active.eligibilityReason).toBe("Waiting for a qualifying subscription");
  });

  it("keeps an active-status fallback completed when every reward is claimed", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "claimed-mixed-campaign",
        timeBasedDrops: [
          { id: "watch", requiredMinutesWatched: 60, self: { isClaimed: true } },
          { id: "subscription", requiredSubs: 1, self: { isClaimed: true } },
        ],
      },
    ]);

    const active = withCampaignStatus(campaign, "active");

    expect(active.eligibility).toBe("completed");
    expect(active.eligibilityReason).toBe("All rewards are claimed");
  });

  it("detects claimable rewards with campaignHasClaimableReward", () => {
    const [inProgress] = parseTwitchCampaigns([
      {
        id: "in-progress",
        name: "In progress",
        timeBasedDrops: [
          { id: "drop", requiredMinutesWatched: 60, self: { currentMinutesWatched: 20 } },
        ],
      },
    ]);
    const [claimable] = parseTwitchCampaigns([
      {
        id: "claimable",
        name: "Claimable",
        timeBasedDrops: [
          { id: "drop", requiredMinutesWatched: 60, self: { currentMinutesWatched: 60 } },
        ],
      },
    ]);

    expect(campaignHasClaimableReward(inProgress)).toBe(false);
    expect(campaignHasClaimableReward(claimable)).toBe(true);
  });
});

describe("Twitch account linking reconciliation", () => {
  it.each([true, false])(
    "uses explicit fresh inventory linking state %s over cached details",
    (connected) => {
      const details = parseTwitchCampaigns([
        {
          id: "campaign",
          accountLinkURL: "https://account.wbgames.com/connect/twitch",
          self: { isAccountConnected: !connected },
          timeBasedDrops: [{ id: "drop", requiredMinutesWatched: 30 }],
        },
      ]);
      const merged = mergeTwitchCampaignProgress(details, {
        data: {
          currentUser: {
            inventory: {
              dropCampaignsInProgress: [
                {
                  id: "campaign",
                  self: { isAccountConnected: connected },
                  timeBasedDrops: [
                    { id: "drop", requiredMinutesWatched: 30, self: { currentMinutesWatched: 21 } },
                  ],
                },
              ],
            },
          },
        },
      });
      expect(merged[0]).toMatchObject({
        accountLinked: connected,
        accountLinkUrl: "https://account.wbgames.com/connect/twitch",
        eligibility: connected ? "eligible" : "account_not_linked",
      });
    },
  );

  it("preserves detail linking state when inventory omits the connection field", () => {
    const details = parseTwitchCampaigns([
      {
        id: "campaign",
        accountLinkURL: "https://account.wbgames.com/connect/twitch",
        self: { isAccountConnected: false },
        timeBasedDrops: [{ id: "drop", requiredMinutesWatched: 30 }],
      },
    ]);
    const merged = mergeTwitchCampaignProgress(details, {
      data: { currentUser: { inventory: { dropCampaignsInProgress: [{ id: "campaign" }] } } },
    });
    expect(merged[0].accountLinked).toBe(false);
  });
});

// Twitch sends a campaign's tiers in no fixed order, and the popup's reward
// list, its "Next reward" and the scheduler's watch target all read them in
// order. A nine-tier campaign arrived as 5–9 hours, then 1–4 hours.
describe("Twitch reward order", () => {
  const HOURS_AS_SENT = [5, 6, 7, 8, 9, 1, 2, 3, 4];
  const tier = (hours: number) => ({
    id: `tier-${hours}h`,
    name: `${hours} hours`,
    requiredMinutesWatched: hours * 60,
  });
  const ids = (campaign: DropCampaign) => campaign.rewards.map((reward) => reward.id);
  const idleSession: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };

  it("lists watch tiers by the watch time they need", () => {
    const [campaign] = parseTwitchCampaigns([
      { id: "rotated", timeBasedDrops: HOURS_AS_SENT.map(tier) },
    ]);

    expect(ids(campaign)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((hours) => `tier-${hours}h`));
  });

  it("puts a tier after the tiers it waits for, counting their watch time", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "chain",
        timeBasedDrops: [
          // Claimable at 3 hours: 2 hours after "first", which needs 1.
          { ...tier(2), id: "second", preconditionDrops: [{ id: "first" }] },
          { ...tier(1), id: "first" },
          { ...tier(2.5), id: "alone" },
        ],
      },
    ]);

    expect(ids(campaign)).toEqual(["first", "alone", "second"]);
  });

  it("lists subscription tiers after watch tiers, fewest subscriptions first", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "mixed",
        timeBasedDrops: [
          { id: "two-subs", requiredSubs: 2 },
          { id: "one-sub", requiredSubs: 1 },
          tier(2),
          { id: "three-subs", requiredSubs: 3 },
          tier(1),
        ],
      },
    ]);

    expect(ids(campaign)).toEqual(["tier-1h", "tier-2h", "one-sub", "two-subs", "three-subs"]);
  });

  it("keeps Twitch's order between tiers that need the same", () => {
    const [campaign] = parseTwitchCampaigns([
      {
        id: "ties",
        timeBasedDrops: [
          { ...tier(1), id: "b" },
          { ...tier(1), id: "a" },
          { ...tier(1), id: "c" },
        ],
      },
    ]);

    expect(ids(campaign)).toEqual(["b", "a", "c"]);
  });

  it("reorders a combined tier when its subscription is marked and unmarked", () => {
    const [parsed] = parseTwitchCampaigns([
      {
        id: "mixed",
        timeBasedDrops: [{ ...tier(1), requiredSubs: 1 }, tier(2)],
      },
    ]);
    expect(ids(parsed)).toEqual(["tier-2h", "tier-1h"]);
    const marked = applySubscriptionMarks(parsed, [subscriptionMarkKey("mixed", "tier-1h")]);
    expect(ids(marked)).toEqual(["tier-1h", "tier-2h"]);
    expect(campaignStats(campaignViewFromCampaign(marked, idleSession, false)).nextReward?.id).toBe(
      "tier-1h",
    );
    expect(ids(applySubscriptionMarks(marked, []))).toEqual(ids(parsed));
  });

  it("orders by the updated requirements after merging progress", () => {
    const [parsed] = parseTwitchCampaigns([{ id: "changed", timeBasedDrops: [tier(1), tier(2)] }]);
    const [updated] = mergeTwitchCampaignProgress([parsed], {
      data: {
        currentUser: {
          id: "viewer",
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "changed",
                timeBasedDrops: [{ ...tier(1), requiredMinutesWatched: 180 }, tier(2)],
              },
            ],
          },
        },
      },
    });
    expect(ids(updated)).toEqual(["tier-2h", "tier-1h"]);
  });

  it("keeps circular tiers stable after reachable watch rewards on refresh", () => {
    const [parsed] = parseTwitchCampaigns([
      {
        id: "circular",
        timeBasedDrops: [
          { ...tier(1), id: "a", preconditionDrops: [{ id: "b" }] },
          { ...tier(1), id: "b", preconditionDrops: [{ id: "a" }] },
          tier(3),
        ],
      },
    ]);
    const [updated] = mergeTwitchCampaignProgress([parsed], {
      data: { currentUser: { id: "viewer", inventory: { dropCampaignsInProgress: [] } } },
    });
    expect(ids(updated)).toEqual(ids(parsed));
    expect(ids(parsed)).toEqual(["tier-3h", "a", "b"]);
  });

  it("orders cached details the progress is merged into", () => {
    const [parsed] = parseTwitchCampaigns([
      { id: "cached", timeBasedDrops: HOURS_AS_SENT.map(tier) },
    ]);
    // As details stored before rewards were ordered on parse.
    const cached = { ...parsed, rewards: [...parsed.rewards].reverse() };

    const [merged] = mergeTwitchCampaignProgress([cached], {
      data: { currentUser: { id: "viewer", inventory: { dropCampaignsInProgress: [] } } },
    });

    expect(ids(merged)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((hours) => `tier-${hours}h`));
  });

  it("names the nearest unfinished tier as the next reward and the watch target", () => {
    // 3h42m watched: the 1–3 hour tiers are claimed, the 4 hour tier is 18
    // minutes away, and the 5 hour tier an hour and 18 minutes.
    const watched = 222;
    const [details] = parseTwitchCampaigns([
      { id: "hold-the-point", timeBasedDrops: HOURS_AS_SENT.map(tier) },
    ]);
    const [campaign] = mergeTwitchCampaignProgress([details], {
      data: {
        currentUser: {
          id: "viewer",
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "hold-the-point",
                timeBasedDrops: HOURS_AS_SENT.map((hours) => ({
                  ...tier(hours),
                  self: {
                    currentMinutesWatched: Math.min(watched, hours * 60),
                    isClaimed: hours <= 3,
                  },
                })),
              },
            ],
          },
        },
      },
    });

    const stats = campaignStats(campaignViewFromCampaign(campaign, idleSession, false));
    expect(stats.nextReward?.id).toBe("tier-4h");
    expect(stats.nextRewardRemaining).toBeCloseTo(18);
    expect(campaign.rewards.find((reward) => reward.status === "in_progress")?.id).toBe("tier-4h");
  });
});
