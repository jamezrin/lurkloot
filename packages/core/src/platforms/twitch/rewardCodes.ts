import { errorMessage } from "@lurkloot/shared/errors";
import { rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import { redeemLink } from "../../core/rewardCodes";
import type { AdapterOperationOptions, CompletedReward, RewardCodeSource } from "../adapter";
import { twitchBenefitType } from "./parser";

// The codes Twitch keeps for reward campaigns (#1073, #1454). The inventory lists
// the rewards an account earned and says which are codes; the code of one reward
// comes from the query behind Twitch's own "reward code" dialog. Both follow
// Twitch's drops inventory page, which no longer reads the older
// completedRewardCampaigns (#1543).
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

// Twitch's page asks for 20 at a time and more as the user scrolls. Its badge
// collection asks for 100, so that many are allowed.
export const TWITCH_EARNED_REWARDS_QUERY = `query EarnedRewardCodes($after: Cursor) {
  currentUser {
    id
    inventory {
      earnedDropRewards(first: 100, after: $after) {
        edges {
          node {
            status
            expiresAt
            item { id name distributionType redemptionURL }
            campaign { id brandName }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
// Every drop the account claimed is listed, not only codes, so there can be many.
const EARNED_PAGES_PER_READ = 5;
// One still to claim has no code yet, and an expired one no longer has it.
const EARNED_STATUSES: ReadonlySet<unknown> = new Set(["CLAIMED", "FULFILLED"]);

// The whole message, once per error: an HTTP 500 also says "server error", and
// that is an outage.
const NO_CODE = /^server error(?:; server error)*$/i;
const NAME_LIMIT = 200;

export interface TwitchEarnedRewardsData {
  currentUser?: {
    id?: string;
    inventory?: {
      earnedDropRewards?: {
        edges?: Array<{ node?: TwitchEarnedReward | null } | null> | null;
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
      } | null;
    } | null;
  } | null;
}

interface TwitchEarnedReward {
  status?: string;
  expiresAt?: string | null;
  item?: {
    id?: string;
    name?: string;
    distributionType?: string;
    redemptionURL?: string | null;
  } | null;
  campaign?: { id?: string; brandName?: string | null } | null;
}

export interface TwitchRewardValueData {
  currentUser?: {
    inventory?: {
      rewardValue?: { value?: string | null; expiresAt?: string | null } | null;
    } | null;
  } | null;
}

interface TwitchRewardCodeRequests {
  // One page of the earned rewards, from the first or after a cursor.
  earned(
    after: string | undefined,
    options?: AdapterOperationOptions,
  ): Promise<{ data?: TwitchEarnedRewardsData }>;
  value(
    reward: Pick<CompletedReward, "campaignId" | "rewardId">,
    options?: AdapterOperationOptions,
  ): Promise<{ data?: TwitchRewardValueData }>;
}

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

const nameOf = (value: unknown): string =>
  typeof value === "string" ? value.trim().slice(0, NAME_LIMIT) : "";

// Twitch's date as an ISO stamp, or undefined for none it can be read as.
function isoDate(value: unknown): string | undefined {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

// A code the account earned, or undefined for any other reward. Twitch asks for
// the code by the campaign and the item, not by the earned entry's own id.
function parseEarnedCode(node: TwitchEarnedReward | null | undefined): CompletedReward | undefined {
  const { item, campaign } = node ?? {};
  if (!item || !campaign || !isId(item.id) || !isId(campaign.id)) return undefined;
  if (twitchBenefitType(item.distributionType) !== "code" || !EARNED_STATUSES.has(node?.status))
    return undefined;
  // What Twitch's page shows under the reward, such as "Minecraft".
  const gameName = nameOf(campaign.brandName);
  const redeemUrl = redeemLink(item.redemptionURL);
  const expiresAt = isoDate(node?.expiresAt);
  return {
    campaignId: campaign.id,
    rewardId: item.id,
    rewardName: nameOf(item.name) || item.id,
    hasCode: true,
    ...(gameName ? { gameName } : {}),
    ...(redeemUrl ? { redeemUrl } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

// Letters and digits only, so another way to write a space or a sign, or none at
// all, does not hide a code.
const bare = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

// Whether a link may hold the code: in its path, its query or its fragment, and
// encoded more than once, such as a link inside a link. One that cannot be
// decoded may. Losing a link is better than keeping a code.
function mayHoldCode(url: string, code: string): boolean {
  const needle = bare(code);
  if (!needle) return true;
  let text = url;
  for (let round = 0; round < 5; round += 1) {
    if (bare(text).includes(needle)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      return true;
    }
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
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
      // Only an empty value says there is none. A signed-out answer has no user, a
      // partial one no inventory or no value, and neither says anything.
      const answer: unknown = value === null ? null : value?.value;
      if (answer !== null && typeof answer !== "string") return { kind: "unavailable" };
      const code = answer?.trim();
      if (!code) return { kind: "none" };
      const expiresAt = isoDate(value?.expiresAt);
      return { kind: "code", code, ...(expiresAt ? { expiresAt } : {}) };
    } catch (error) {
      return { kind: NO_CODE.test(errorMessage(error)) ? "none" : "unavailable" };
    }
  }

  return {
    // Undefined when an answer has no list of earned rewards, which is not the
    // same as an empty one, and when a later page is refused or cannot be reached:
    // a list cut short would hide the codes that are missing from it.
    async list(options) {
      // By campaign and item: an item earned twice has one code to ask for.
      const rewards = new Map<string, CompletedReward>();
      let accountId: string | undefined;
      let after: string | undefined;
      try {
        for (let page = 0; page < EARNED_PAGES_PER_READ; page += 1) {
          const user = (await requests.earned(after, options)).data?.currentUser;
          const earned = user?.inventory?.earnedDropRewards;
          if (!Array.isArray(earned?.edges)) return undefined;
          if (isId(user?.id)) accountId = user.id;
          for (const edge of earned.edges) {
            const reward = parseEarnedCode(edge?.node);
            const key = reward && rewardCodeKey(reward);
            if (reward && key && !rewards.has(key)) rewards.set(key, reward);
          }
          if (!earned.pageInfo?.hasNextPage) break;
          const next = earned.pageInfo.endCursor;
          if (!next || next === after) return undefined;
          after = next;
        }
      } catch {
        return undefined;
      }
      return { ...(accountId ? { accountId } : {}), rewards: [...rewards.values()] };
    },
    async check(reward, options) {
      const answer = await read(reward, options);
      if (answer.kind !== "code") return { kind: answer.kind };
      const { redeemUrl } = reward;
      const expiresAt = answer.expiresAt ?? reward.expiresAt;
      return {
        kind: "code",
        ...(expiresAt ? { expiresAt } : {}),
        ...(redeemUrl && !mayHoldCode(redeemUrl, answer.code) ? { redeemUrl } : {}),
      };
    },
    async reveal(reward, options) {
      const answer = await read(reward, options);
      return answer.kind === "code" ? answer.code : undefined;
    },
  };
}
