import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DropCampaign } from "@lurkloot/shared/models";
import { earnedLoot } from "@lurkloot/shared/rewards";
import { LootList } from "../../ui/src/loot";

it("lists only claimed Loot, newest first, across repeated campaign snapshots", () => {
  const campaign = {
    platform: "twitch",
    id: "a",
    name: "Game",
    rewards: [
      { id: "old", status: "claimed", name: "Old" },
      { id: "waiting", status: "claimable", name: "Waiting" },
      { id: "marked", status: "locked", subscriptionMarked: true },
      { id: "new", status: "claimed", name: "New", obtainedAt: "2026-01-01T00:00:00Z" },
    ],
  } as DropCampaign;
  const loot = earnedLoot([campaign, campaign]);
  expect(loot.map((item) => item.reward.id)).toEqual(["new", "old"]);
  const html = renderToStaticMarkup(<LootList loot={loot} />);
  expect(html).toContain('data-loot-reward="new"');
  expect(html).not.toContain("Waiting");
});
