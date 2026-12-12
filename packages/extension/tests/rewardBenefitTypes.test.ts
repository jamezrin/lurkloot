import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { DropCampaign } from "@lurkloot/shared/models";

// Reward benefit types are LurkLoot's own vocabulary (RewardBenefitType,
// #1073). A platform's own type names stop at its parser, and campaigns stored
// in the older Twitch-shaped form are converted on load.

const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = resolve(here, "../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === "node_modules" ? [] : sourceFiles(full);
    return /\.(?:ts|tsx)$/.test(full) ? [full] : [];
  });
}

function storedCampaign(rewards: unknown[]): DropCampaign {
  return {
    id: "stored",
    platform: "twitch",
    name: "Stored",
    status: "active",
    rewards,
  } as unknown as DropCampaign;
}

describe("reward benefit types", () => {
  it("keeps platform benefit type names inside the platform modules", () => {
    const roots = ["shared/src", "popup-ui/src", "core/src", "app-ui/src", "cli/src"].map((root) =>
      resolve(packagesDir, root),
    );
    const allowed = [
      resolve(packagesDir, "core/src/platforms"),
      // Converts what older builds stored; frozen, not a platform mapping.
      resolve(packagesDir, "core/src/core/storedCampaigns.ts"),
    ];
    const offenders = roots
      .flatMap(sourceFiles)
      .filter((file) => !allowed.some((root) => file.startsWith(root)))
      .filter((file) =>
        /\bdistributionType\b|\bbenefitType\b|"DIRECT_ENTITLEMENT"/.test(
          readFileSync(file, "utf8"),
        ),
      )
      .map((file) => relative(packagesDir, file));
    expect(offenders).toEqual([]);
  });

  it("converts benefits stored in the older Twitch-shaped form on load", () => {
    const state = mergeSchedulerState({
      campaigns: {
        twitch: [
          storedCampaign([
            {
              id: "mixed",
              name: "Float Skin",
              benefitType: "DIRECT_ENTITLEMENT",
              benefits: [
                { id: "skin", distributionType: "DIRECT_ENTITLEMENT" },
                { id: "badge", distributionType: "BADGE" },
                { id: "new", distributionType: "SOMETHING_NEW" },
                { id: "untyped" },
              ],
            },
          ]),
        ],
        kick: [],
      },
    });
    const [reward] = state.campaigns.twitch[0]!.rewards;
    expect(reward).not.toHaveProperty("benefitType");
    expect(reward!.benefits).toEqual([
      { id: "skin", type: "item" },
      { id: "badge", type: "badge" },
      { id: "new", type: "unknown" },
      { id: "untyped" },
    ]);
  });

  it("turns a stored first-benefit type into the reward's benefit", () => {
    const state = mergeSchedulerState({
      campaigns: {
        twitch: [
          storedCampaign([
            { id: "old", name: "Old Badge", imageUrl: "badge.png", benefitType: "BADGE" },
          ]),
        ],
        kick: [],
      },
    });
    expect(state.campaigns.twitch[0]!.rewards[0]!.benefits).toEqual([
      { name: "Old Badge", imageUrl: "badge.png", type: "badge" },
    ]);
  });

  it("leaves campaigns in the current shape, and untyped rewards, as they are", () => {
    const current = storedCampaign([
      { id: "code", name: "Code", benefits: [{ id: "c", type: "code" }] },
      { id: "kick", name: "Kick item" },
    ]);
    const state = mergeSchedulerState({ campaigns: { twitch: [current], kick: [] } });
    expect(state.campaigns.twitch[0]).toEqual(current);
  });
});
