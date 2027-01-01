import type { DropCampaign } from "@lurkloot/shared/models";

// What claimHistory.ts reads of an inventory answer. Everything else in it is
// passed on untouched.
export interface TwitchInventoryDrop {
  id: string;
  requiredMinutesWatched?: number;
  requiredSubs?: number;
  preconditionDrops?: readonly { id: string }[] | null;
  benefitEdges?: readonly ({ benefit?: { id?: string } | null } | null)[] | null;
  self?: { isClaimed?: boolean; currentMinutesWatched?: number } | null;
}

export interface TwitchInventoryCampaign {
  id: string;
  self?: object | null;
  timeBasedDrops?: readonly TwitchInventoryDrop[] | null;
}

export interface TwitchInventoryAnswer {
  data?: {
    currentUser?: {
      id?: string;
      inventory?: {
        dropCampaignsInProgress?: readonly TwitchInventoryCampaign[] | null;
        gameEventDrops?: readonly unknown[] | null;
        earnedDropRewards?: { edges?: readonly unknown[] | null } | null;
      };
    } | null;
  };
}

export interface TwitchInventoryCapability {
  readonly id: "twitch-inventory-v1" | "twitch-inventory-v2";
  readonly hash: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly inlineQuery: string;
  // Asks for the campaigns in progress alone, without the claim history (see
  // claimHistory.ts). Absent where every read has to be a full one.
  readonly progressQuery?: string;
  // Whether the answer has the fields and ids that parsing relies on.
  matches(response: unknown): response is TwitchInventoryAnswer;
  parse(response: unknown): DropCampaign[];
  reconcileProgress(campaigns: DropCampaign[], response: unknown): DropCampaign[];
}
