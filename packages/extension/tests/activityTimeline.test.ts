import { describe, expect, it } from "vitest";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import { buildActivityTimeline, buildRewardView, groupTimelineByDay } from "@lurkloot/popup-ui";

const t = (key: string, substitutions?: string | string[]) =>
  [
    key,
    ...(Array.isArray(substitutions) ? substitutions : substitutions ? [substitutions] : []),
  ].join(":");

function summary(
  id: string,
  startedAt: string,
  endedAt?: string,
  overrides: Partial<FarmingSessionSummary> = {},
): FarmingSessionSummary {
  return {
    id,
    platform: "twitch",
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    tallies: {},
    rewardCounts: {},
    ...overrides,
  };
}

function drop(id: string, at: string, sessionId?: string | null): ActivityHistoryRecord {
  return {
    id,
    at,
    category: "activity",
    code: "reward_claimed",
    level: "info",
    platform: "twitch",
    ...(sessionId !== undefined ? { sessionId } : {}),
    data: {
      campaignId: "c",
      campaignName: "Season 12 Drops",
      rewardId: id,
      rewardName: "Golden Pickaxe",
      rewardImageUrl: "https://static-cdn.jtvnw.net/reward.png",
      gameName: "Rust",
      gameImageUrl: "https://static-cdn.jtvnw.net/rust.jpg",
      channel: "shroud",
      campaignUrl: "https://www.twitch.tv/drops/campaigns",
      method: "automatic",
    },
  } as ActivityHistoryRecord;
}

function interruption(id: string, at: string, sessionId?: string): ActivityHistoryRecord {
  return {
    id,
    at,
    category: "activity",
    code: "interruption",
    level: "warn",
    ...(sessionId ? { platform: "twitch", sessionId } : {}),
    data: { reason: "runtime_restart" },
  } as ActivityHistoryRecord;
}

describe("activity timeline", () => {
  it("files rows by session, outside a session per day, and legacy rows under Earlier", () => {
    const sessions = [
      summary("open", "2026-10-30T10:00:00.000Z"),
      summary("past", "2026-10-29T18:00:00.000Z", "2026-10-29T22:00:00.000Z"),
    ];
    const events = [
      drop("in-open", "2026-10-30T11:00:00.000Z", "open"),
      interruption("status-open", "2026-10-30T10:30:00.000Z", "open"),
      drop("in-past", "2026-10-29T19:00:00.000Z", "past"),
      drop("outside", "2026-10-29T12:00:00.000Z", null),
      drop("legacy", "2026-10-20T12:00:00.000Z"),
    ];

    const blocks = buildActivityTimeline(sessions, events, "twitch");

    expect(blocks.map((block) => block.type)).toEqual(["session", "session", "outside", "earlier"]);
    const [open, past, outside, earlier] = blocks;
    expect(open).toMatchObject({ type: "session", open: true, summary: { id: "open" } });
    expect(open!.rewards.map((row) => row.id)).toEqual(["in-open"]);
    expect(open!.status.map((row) => row.id)).toEqual(["status-open"]);
    expect(past).toMatchObject({ type: "session", open: false });
    expect(past!.rewards.map((row) => row.id)).toEqual(["in-past"]);
    expect(outside!.rewards.map((row) => row.id)).toEqual(["outside"]);
    expect(earlier!.rewards.map((row) => row.id)).toEqual(["legacy"]);
  });

  it("files a platformless row under the session open when it happened", () => {
    const sessions = [summary("open", "2026-10-30T10:00:00.000Z")];
    const blocks = buildActivityTimeline(
      sessions,
      [interruption("global", "2026-10-30T10:15:00.000Z")],
      "twitch",
    );

    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.status.map((row) => row.id)).toEqual(["global"]);
  });

  it("groups sessions, outside rows and older rows under the day they belong to", () => {
    const local = (day: string, time: string) => new Date(`${day}T${time}`).toISOString();
    const sessions = [
      summary("today", local("2026-10-30", "10:00:00")),
      summary("yesterday", local("2026-10-29", "18:00:00"), local("2026-10-29", "20:00:00")),
    ];
    const events = [
      drop("in-today", local("2026-10-30", "11:00:00"), "today"),
      drop("in-yesterday", local("2026-10-29", "19:00:00"), "yesterday"),
      drop("outside-yesterday", local("2026-10-29", "09:00:00"), null),
      drop("legacy-a", local("2026-10-20", "12:00:00")),
      drop("legacy-b", local("2026-10-19", "12:00:00")),
    ];

    const days = groupTimelineByDay(buildActivityTimeline(sessions, events, "twitch"));

    expect(days.map((day) => day.day)).toEqual([
      "2026-10-30",
      "2026-10-29",
      "2026-10-20",
      "2026-10-19",
    ]);
    expect(days[1]!.blocks.map((block) => block.type)).toEqual(["session", "outside"]);
    expect(days[2]!.blocks).toEqual([
      expect.objectContaining({ type: "earlier", day: "2026-10-20" }),
    ]);
  });

  it("leaves out a closed session with nothing in it", () => {
    const blocks = buildActivityTimeline(
      [summary("empty", "2026-10-29T18:00:00.000Z", "2026-10-29T18:01:00.000Z")],
      [],
      "twitch",
    );
    expect(blocks).toEqual([]);
  });
});

describe("reward views", () => {
  it("shows a drop with its art, the game's box art and where it came from", () => {
    expect(buildRewardView(drop("d", "2026-10-30T11:00:00.000Z", "s"), t)).toMatchObject({
      layout: "drop",
      title: "Golden Pickaxe",
      imageUrl: "https://static-cdn.jtvnw.net/reward.png",
      overlayImageUrl: "https://static-cdn.jtvnw.net/rust.jpg",
      subtitleLead: "Rust",
      subtitle: "Season 12 Drops · shroud",
      linkUrl: "https://www.twitch.tv/drops/campaigns",
    });
  });

  it("leads a drop's subtitle with its campaign when the game is unknown", () => {
    const row = drop("d", "2026-10-30T11:00:00.000Z", "s") as Extract<
      ActivityHistoryRecord,
      { code: "reward_claimed" }
    >;
    const view = buildRewardView({ ...row, data: { ...row.data, gameName: undefined } }, t);
    expect(view).toMatchObject({ subtitleLead: "Season 12 Drops", subtitle: "shroud" });
  });

  it("shows a Kick card in portrait with its rarity and consolation", () => {
    const view = buildRewardView(
      {
        id: "card",
        at: "2026-10-30T11:00:00.000Z",
        category: "activity",
        code: "reward_obtained",
        level: "info",
        platform: "kick",
        sessionId: "s",
        data: {
          kind: "challenge_card",
          source: { platform: "kick" },
          rarity: "legendary",
          imageUrl: "https://files.kick.com/cards/legendary.png",
          details: [
            { key: "recurrence", value: "daily" },
            { key: "consolationMinutes", value: 30 },
          ],
        },
      },
      t,
    );
    expect(view).toMatchObject({
      layout: "card",
      title: "rewardCardTitle:Legendary",
      imageUrl: "https://files.kick.com/cards/legendary.png",
      rarity: "legendary",
    });
    expect(view?.chips.map((chip) => chip.label)).toEqual([
      "Legendary",
      "daily",
      "rewardConsolationMinutes:30",
    ]);
  });

  it("titles a card by its name when known and labels its kind", () => {
    const view = buildRewardView(
      {
        id: "named",
        at: "2026-10-30T11:00:00.000Z",
        category: "activity",
        code: "reward_obtained",
        level: "info",
        platform: "kick",
        data: {
          kind: "challenge_card",
          source: { platform: "kick" },
          rarity: "uncommon",
          name: "Aloo",
          details: [
            { key: "recurrence", value: "daily" },
            { key: "cardType", value: "emote" },
          ],
        },
      },
      t,
    );
    expect(view?.title).toBe("Aloo");
    expect(view?.chips.map((chip) => chip.label)).toEqual(["Uncommon", "rewardKindEmote", "daily"]);
  });

  it("keys a card's rarity in lower case whatever case the platform sends", () => {
    const view = buildRewardView(
      {
        id: "card",
        at: "2026-10-30T11:00:00.000Z",
        category: "activity",
        code: "reward_obtained",
        level: "info",
        platform: "kick",
        data: { kind: "challenge_card", source: { platform: "kick" }, rarity: "Legendary" },
      },
      t,
    );
    expect(view?.rarity).toBe("legendary");
    expect(view?.title).toBe("rewardCardTitle:Legendary");
  });

  it("shows an opened pack with its per-edition counts", () => {
    const view = buildRewardView(
      {
        id: "pack",
        at: "2026-10-30T11:00:00.000Z",
        category: "activity",
        code: "reward_obtained",
        level: "info",
        platform: "twitch",
        data: {
          kind: "extension_pack",
          source: { platform: "twitch", extension: "nopixel" },
          channel: "buddha",
          amount: 3,
          details: [
            { key: "edition_normal", value: 2 },
            { key: "edition_gold", value: 1 },
          ],
        },
      },
      t,
    );
    expect(view).toMatchObject({
      layout: "pack",
      title: "rewardPackTitle:3",
      subtitleLead: "NoPixelV",
      subtitle: "buddha",
    });
    expect(view?.chips.map((chip) => chip.label)).toEqual([
      "rewardEditionNormal:2",
      "rewardEditionGold:1",
    ]);
  });

  it("shows a kind it has no layout for through the generic row", () => {
    const view = buildRewardView(
      {
        id: "future",
        at: "2026-10-30T11:00:00.000Z",
        category: "activity",
        code: "reward_obtained",
        level: "info",
        platform: "twitch",
        data: {
          kind: "extension_trophy",
          source: { platform: "twitch", extension: "fortnite" },
          name: "Llama",
          details: [{ key: "tier", value: 2 }],
        },
      } as unknown as ActivityHistoryRecord,
      t,
    );
    expect(view).toMatchObject({ layout: "generic", title: "Llama", subtitleLead: "Fortnite" });
    expect(view?.subtitle).toBeUndefined();
    expect(view?.chips.map((chip) => chip.label)).toEqual(["tier: 2"]);
  });

  it("is not a reward for status rows", () => {
    expect(buildRewardView(interruption("i", "2026-10-30T11:00:00.000Z"), t)).toBeUndefined();
  });
});
