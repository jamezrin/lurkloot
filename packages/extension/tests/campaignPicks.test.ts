import { describe, expect, it } from "vitest";
import {
  awaitsPick,
  campaignModePatch,
  toggleExclusionPatch,
  togglePickPatch,
  type CampaignChoiceSettings,
} from "@lurkloot/shared/campaignPicks";
import type { DropCampaign, RewardStatus } from "@lurkloot/shared/models";

function choice(patch: Partial<CampaignChoiceSettings> = {}): CampaignChoiceSettings {
  return {
    campaignMode: "picked",
    pickedCampaignIds: [],
    excludedCampaignIds: [],
    campaignPins: [],
    ...patch,
  };
}

function open(
  id: string,
  watchedMinutes = 0,
  status: RewardStatus = "locked",
): Pick<DropCampaign, "id" | "rewards"> {
  return {
    id,
    rewards: [{ id: `${id}-r`, name: id, requiredMinutes: 60, watchedMinutes, status }],
  };
}

describe("picking campaigns to farm", () => {
  it.each([
    ["undecided", choice(), { pickedCampaignIds: ["a"], excludedCampaignIds: [] }],
    [
      "picked",
      choice({ pickedCampaignIds: ["a", "b"] }),
      { pickedCampaignIds: ["b"], excludedCampaignIds: [] },
    ],
    [
      "excluded",
      choice({ excludedCampaignIds: ["a", "b"] }),
      { pickedCampaignIds: ["a"], excludedCampaignIds: ["b"] },
    ],
    // An exclusion wins, so Farm on an id in both lists must farm it.
    [
      "in both lists",
      choice({ pickedCampaignIds: ["a"], excludedCampaignIds: ["a"] }),
      { pickedCampaignIds: ["a"], excludedCampaignIds: [] },
    ],
  ])("Farm on a campaign that is %s", (_name, settings, expected) => {
    expect(togglePickPatch(settings, "a")).toEqual(expected);
  });

  it.each([
    ["undecided", choice(), { pickedCampaignIds: [], excludedCampaignIds: ["a"] }],
    [
      "picked",
      choice({ pickedCampaignIds: ["a", "b"] }),
      { pickedCampaignIds: ["b"], excludedCampaignIds: ["a"] },
    ],
    [
      "excluded",
      choice({ excludedCampaignIds: ["a"] }),
      { pickedCampaignIds: [], excludedCampaignIds: [] },
    ],
  ])("Exclude on a campaign that is %s", (_name, settings, expected) => {
    expect(toggleExclusionPatch(settings, "a")).toEqual(expected);
  });

  it("picks pinned and started campaigns when the mode is switched on", () => {
    const settings = choice({
      campaignMode: "all",
      pickedCampaignIds: ["old"],
      excludedCampaignIds: ["no"],
      campaignPins: ["pin", "gone"],
    });
    expect(
      campaignModePatch(settings, "picked", [
        open("pin"),
        open("started", 5),
        open("earned", 60, "claimed"),
        open("new"),
        open("no", 5),
      ]),
    ).toEqual({
      campaignMode: "picked",
      pickedCampaignIds: ["old", "pin", "started", "earned"],
    });
  });

  it("changes only the mode when switched back", () => {
    expect(campaignModePatch(choice({ pickedCampaignIds: ["a"] }), "all", [open("b", 5)])).toEqual({
      campaignMode: "all",
    });
  });

  it("waits for a pick only in picked mode", () => {
    expect(awaitsPick("a", choice())).toBe(true);
    expect(awaitsPick("a", choice({ pickedCampaignIds: ["a"] }))).toBe(false);
    expect(awaitsPick("a", choice({ campaignMode: "all" }))).toBe(false);
  });
});
