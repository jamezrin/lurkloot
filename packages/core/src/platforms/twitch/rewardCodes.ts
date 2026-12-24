import { errorMessage } from "@lurkloot/shared/errors";
import { redeemLink } from "../../core/rewardCodes";
import type { AdapterOperationOptions, CompletedReward, RewardCodeSource } from "../adapter";

// The codes Twitch keeps for reward campaigns (#1073, #1454). The inventory lists
// the campaigns an account completed; the code of one reward comes from the
// query behind Twitch's own "reward code" dialog.
//
// Twitch answers that query with "server error" for a reward that has no code.
// Anything else it refuses (an integrity check this sign-in does not pass, a
// lost session, a query it no longer knows) says nothing about the reward.
//
// Nothing here passes on an error's message, or a link that holds the code.

export const TWITCH_REWARD_CODE_QUERY = {
  operationName: "RewardCodeModal",
  sha256Hash: "b48d2bd6e80366684092d14c97ced7a86497246c4dab0f3d877c7a308eefdd7f",
} as const;

// The whole message, once per error: an HTTP 500 also says "server error", and
// that is an outage.
const NO_CODE = /^server error(?:; server error)*$/i;
const NAME_LIMIT = 200;

export interface TwitchCompletedRewardsData {
  currentUser?: {
    id?: string;
    inventory?: {
      completedRewardCampaigns?: Array<{
        id?: string;
        name?: string;
        externalURL?: string;
        game?: { displayName?: string; name?: string } | null;
        rewards?: Array<{ id?: string; name?: string; redemptionURL?: string } | null> | null;
      } | null> | null;
    } | null;
  } | null;
}

export interface TwitchRewardValueData {
  currentUser?: {
    inventory?: {
      rewardValue?: { value?: string | null; expiresAt?: string | null } | null;
    } | null;
  } | null;
}

interface TwitchRewardCodeRequests {
  inventory(options?: AdapterOperationOptions): Promise<{ data?: TwitchCompletedRewardsData }>;
  value(
    reward: Pick<CompletedReward, "campaignId" | "rewardId">,
    options?: AdapterOperationOptions,
  ): Promise<{ data?: TwitchRewardValueData }>;
}

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

const nameOf = (value: unknown): string =>
  typeof value === "string" ? value.trim().slice(0, NAME_LIMIT) : "";

// Undefined when the answer has no list of completed campaigns, which is not the
// same as an empty one.
function parseTwitchCompletedRewards(
  data: TwitchCompletedRewardsData | undefined,
): { accountId?: string; rewards: CompletedReward[] } | undefined {
  const user = data?.currentUser;
  const campaigns = user?.inventory?.completedRewardCampaigns;
  if (!Array.isArray(campaigns)) return undefined;
  const rewards = campaigns.flatMap((campaign): CompletedReward[] => {
    if (!campaign || !isId(campaign.id)) return [];
    const campaignId = campaign.id;
    const gameName = nameOf(campaign.game?.displayName ?? campaign.game?.name);
    return (Array.isArray(campaign.rewards) ? campaign.rewards : []).flatMap((reward) => {
      if (!reward || !isId(reward.id)) return [];
      const redeemUrl = redeemLink(reward.redemptionURL) ?? redeemLink(campaign.externalURL);
      return [
        {
          campaignId,
          rewardId: reward.id,
          rewardName: nameOf(reward.name) || nameOf(campaign.name) || reward.id,
          ...(gameName ? { gameName } : {}),
          ...(redeemUrl ? { redeemUrl } : {}),
        },
      ];
    });
  });
  return { ...(isId(user?.id) ? { accountId: user.id } : {}), rewards };
}

function holdsCode(url: string, code: string): boolean {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    // Not encoded text; compared as it is.
  }
  const needle = code.toLowerCase();
  return [url, decoded].some((text) => text.toLowerCase().includes(needle));
}

export function createTwitchRewardCodes(requests: TwitchRewardCodeRequests): RewardCodeSource {
  async function read(
    reward: Pick<CompletedReward, "campaignId" | "rewardId">,
    options?: AdapterOperationOptions,
  ): Promise<
    { kind: "code"; code: string; expiresAt?: string } | { kind: "none" | "unavailable" }
  > {
    try {
      const { data } = await requests.value(reward, options);
      const value = data?.currentUser?.inventory?.rewardValue;
      const code = typeof value?.value === "string" ? value.value.trim() : "";
      // Only an answer that reached the reward says there is none: a signed-out
      // one has no user, and a partial one no inventory.
      if (!code) return { kind: value === undefined ? "unavailable" : "none" };
      const expiresAt = Date.parse(value?.expiresAt ?? "");
      return {
        kind: "code",
        code,
        ...(Number.isFinite(expiresAt) ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
      };
    } catch (error) {
      return { kind: NO_CODE.test(errorMessage(error)) ? "none" : "unavailable" };
    }
  }

  return {
    async list(options) {
      try {
        return parseTwitchCompletedRewards((await requests.inventory(options)).data);
      } catch {
        return undefined;
      }
    },
    async check(reward, options) {
      const answer = await read(reward, options);
      if (answer.kind !== "code") return { kind: answer.kind };
      const { redeemUrl } = reward;
      return {
        kind: "code",
        ...(answer.expiresAt ? { expiresAt: answer.expiresAt } : {}),
        ...(redeemUrl && !holdsCode(redeemUrl, answer.code) ? { redeemUrl } : {}),
      };
    },
    async reveal(reward, options) {
      const answer = await read(reward, options);
      return answer.kind === "code" ? answer.code : undefined;
    },
  };
}
