import type {
  DropCampaign,
  DropReward,
  EngineSettings,
  Platform,
  RewardFilter,
  RewardFilterMiss,
  RewardKind,
  SubscriptionRewardMode,
} from "./models";
import { campaignRankTier } from "./ranking";
import { rewardRequiresSubscription } from "./rewards";
import { skippedRewardIds } from "./skippedRewards";

export const REWARD_KINDS: readonly RewardKind[] = ["item", "badge", "emote"];

// The Rewards to farm grid's default row order, and the reward type order a
// platform starts from when the user turns it on (#1189). Stored kinds lists
// keep REWARD_KINDS order.
export const REWARD_KIND_PRIORITY: readonly RewardKind[] = ["badge", "emote", "item"];

export const PLATFORM_REWARD_KINDS: Record<Platform, readonly RewardKind[]> = {
  twitch: ["item", "badge", "emote"],
  kick: ["item"],
};

export const SUBSCRIPTION_REWARD_MODES: readonly SubscriptionRewardMode[] = [
  "include",
  "skip",
  "only",
];

// The Queue groups that each choose their reward kinds (#932): pinned
// campaigns, campaigns of a favourite game, and every other campaign.
export type RewardGroup = "pinned" | "favourite" | "other";
export const REWARD_GROUPS: readonly RewardGroup[] = ["pinned", "favourite", "other"];

const GROUP_FIELDS: Record<RewardGroup, "pinnedKinds" | "favouriteKinds" | "kinds"> = {
  pinned: "pinnedKinds",
  favourite: "favouriteKinds",
  other: "kinds",
};

export function rewardGroupKinds(filter: RewardFilter, group: RewardGroup): RewardKind[] {
  return filter[GROUP_FIELDS[group]];
}

export function withRewardGroupKinds(
  filter: RewardFilter,
  group: RewardGroup,
  kinds: RewardKind[],
): RewardFilter {
  return { ...filter, [GROUP_FIELDS[group]]: kinds };
}

export function defaultRewardFilter(platform: Platform): RewardFilter {
  const all = PLATFORM_REWARD_KINDS[platform];
  return {
    kinds: [...all],
    subscriptions: "include",
    pinnedKinds: [...all],
    favouriteKinds: [...all],
  };
}

// A kinds list as stored, in platform order. An empty list farms nothing from
// its group (#932); a list naming only kinds the platform lacks farms every
// kind it has, as it always did; anything that is not a list is undefined, so
// the caller picks its default.
function normalizeKinds(value: unknown, platform: Platform): RewardKind[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return [];
  const supported = PLATFORM_REWARD_KINDS[platform];
  const kinds = REWARD_KINDS.filter((kind) => supported.includes(kind) && value.includes(kind));
  return kinds.length > 0 ? kinds : [...supported];
}

export function normalizeRewardFilter(value: unknown, platform: Platform): RewardFilter {
  const record =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const kinds = normalizeKinds(record.kinds, platform) ?? [...PLATFORM_REWARD_KINDS[platform]];
  const subscriptions = SUBSCRIPTION_REWARD_MODES.find((mode) => mode === record.subscriptions);
  // A filter saved before the groups existed has no group lists: they follow
  // `kinds`, so nothing farms differently until the user edits a group.
  const kindOrder = normalizeKindOrder(record.kindOrder, platform);
  return {
    kinds,
    subscriptions: subscriptions ?? "include",
    pinnedKinds: normalizeKinds(record.pinnedKinds, platform) ?? [...kinds],
    favouriteKinds: normalizeKinds(record.favouriteKinds, platform) ?? [...kinds],
    ...(kindOrder ? { kindOrder } : {}),
  };
}

// A reward type order as stored: the platform's kinds in the order given,
// with any left out appended in REWARD_KIND_PRIORITY order. Undefined (off)
// when it is not a list, or on a platform with a single kind, where an order
// means nothing.
function normalizeKindOrder(value: unknown, platform: Platform): RewardKind[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const supported = PLATFORM_REWARD_KINDS[platform];
  if (supported.length < 2) return undefined;
  const order: RewardKind[] = [];
  for (const kind of [...value, ...REWARD_KIND_PRIORITY]) {
    if (supported.includes(kind) && !order.includes(kind)) order.push(kind);
  }
  return order;
}

// The grid's row order: the reward type order when one is set, else the
// default, limited to the kinds the platform has.
export function rewardKindRows(filter: RewardFilter, platform: Platform): RewardKind[] {
  const supported = PLATFORM_REWARD_KINDS[platform];
  return (filter.kindOrder ?? REWARD_KIND_PRIORITY).filter((kind) => supported.includes(kind));
}

// The filter with reward type order turned on, starting from the default
// order, or off. Off forgets the order.
export function withKindOrder(filter: RewardFilter, platform: Platform, on: boolean): RewardFilter {
  const rest = { ...filter };
  delete rest.kindOrder;
  if (!on) return rest;
  const order = normalizeKindOrder([...REWARD_KIND_PRIORITY], platform);
  return order ? { ...rest, kindOrder: order } : rest;
}

// The filter with `kind` moved one place up (-1) or down (1) in its reward
// type order. Unchanged when ordering is off or the kind is already at that end.
export function moveKindInOrder(
  filter: RewardFilter,
  kind: RewardKind,
  offset: -1 | 1,
): RewardFilter {
  const order = filter.kindOrder;
  if (!order) return filter;
  const index = order.indexOf(kind);
  const target = index + offset;
  if (index === -1 || target < 0 || target >= order.length) return filter;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return { ...filter, kindOrder: next };
}

export function isRewardFilterNarrowed(filter: RewardFilter, platform: Platform): boolean {
  const normalized = normalizeRewardFilter(filter, platform);
  const all = PLATFORM_REWARD_KINDS[platform].length;
  return (
    normalized.subscriptions !== "include"
    || REWARD_GROUPS.some((group) => rewardGroupKinds(normalized, group).length < all)
  );
}

// Whether only pinned campaigns are farmed: the favourite and other groups
// farm no kinds (#932). It replaced the farmPinnedOnly switch.
export function farmsPinnedOnly(filter: RewardFilter, platform: Platform): boolean {
  const normalized = normalizeRewardFilter(filter, platform);
  return normalized.favouriteKinds.length === 0 && normalized.kinds.length === 0;
}

function tickedKinds(filter: RewardFilter): number {
  return REWARD_GROUPS.reduce((count, group) => count + rewardGroupKinds(filter, group).length, 0);
}

// The filter after ticking a whole Queue group (#934): every kind the platform
// has, or none when the group already farms all of them. Undefined when that
// would leave the whole filter farming nothing, which the grid never allows.
export function toggleRewardGroup(
  filter: RewardFilter,
  platform: Platform,
  group: RewardGroup,
): RewardFilter | undefined {
  const all = PLATFORM_REWARD_KINDS[platform];
  const kinds = rewardGroupKinds(filter, group);
  const full = all.every((kind) => kinds.includes(kind));
  const next = withRewardGroupKinds(filter, group, full ? [] : [...all]);
  return tickedKinds(next) === 0 ? undefined : next;
}

// The filter after ticking one kind in every Queue group (#934), or unticking
// it everywhere when every group already farms it. Undefined when that would
// leave the whole filter farming nothing.
export function toggleRewardKind(
  filter: RewardFilter,
  platform: Platform,
  kind: RewardKind,
): RewardFilter | undefined {
  if (!PLATFORM_REWARD_KINDS[platform].includes(kind)) return undefined;
  const full = REWARD_GROUPS.every((group) => rewardGroupKinds(filter, group).includes(kind));
  const next = REWARD_GROUPS.reduce((current, group) => {
    const kinds = rewardGroupKinds(current, group);
    return withRewardGroupKinds(
      current,
      group,
      REWARD_KINDS.filter((entry) => (entry === kind ? !full : kinds.includes(entry))),
    );
  }, filter);
  return tickedKinds(next) === 0 ? undefined : next;
}

// Whether the Queue groups farm different kinds from one another.
export function rewardGroupsDiffer(filter: RewardFilter, platform: Platform): boolean {
  const normalized = normalizeRewardFilter(filter, platform);
  const other = normalized.kinds.join();
  return normalized.pinnedKinds.join() !== other || normalized.favouriteKinds.join() !== other;
}

// The campaign's Queue group, for its reward kinds. A pinned campaign of a
// favourite game is pinned, as in the Queue; an unlinked one farmed last is an
// "other" campaign.
export function campaignRewardGroup(campaign: DropCampaign, settings: EngineSettings): RewardGroup {
  const tier = campaignRankTier(campaign, settings);
  return tier === "pinned" ? "pinned" : tier === "favourite" ? "favourite" : "other";
}

// One campaign's filter also leaves out the rewards the user skipped in it
// (#1459).
export interface CampaignRewardFilter extends RewardFilter {
  skippedRewardIds?: readonly string[];
}

// The filter one campaign is judged by: its group's kinds, the shared
// subscription mode and the campaign's skipped rewards. Every group list holds
// those same kinds, so whatever reads the result (isRewardFilterNarrowed,
// rewardMatchesFilter) sees exactly that campaign's filter.
export function campaignRewardFilter(
  campaign: DropCampaign,
  settings: EngineSettings,
  group: RewardGroup = campaignRewardGroup(campaign, settings),
): CampaignRewardFilter {
  const platformSettings = settings.platform[campaign.platform];
  const filter = normalizeRewardFilter(platformSettings.rewardFilter, campaign.platform);
  const kinds = rewardGroupKinds(filter, group);
  const skipped = skippedRewardIds(platformSettings, campaign.id);
  return {
    kinds: [...kinds],
    subscriptions: filter.subscriptions,
    pinnedKinds: [...kinds],
    favouriteKinds: [...kinds],
    ...(skipped.length > 0 ? { skippedRewardIds: skipped } : {}),
  };
}

export function rewardKinds(reward: Pick<DropReward, "benefits">): RewardKind[] {
  const kinds = new Set<RewardKind>(
    (reward.benefits ?? []).map(({ type }) =>
      type === "badge" ? "badge" : type === "emote" ? "emote" : "item",
    ),
  );
  if (kinds.size === 0) kinds.add("item");
  return [...kinds];
}

export interface CampaignRewardKind {
  kind: RewardKind;
  // How many of the campaign's rewards are of this kind. A reward of two kinds
  // counts once for each.
  count: number;
}

// Every kind among the campaign's rewards, for the card's Reward types fact:
// in the platform's grid row order (its reward type order when one is set).
// Every reward counts, earned or not, so the first kind is not always the one
// that ranked the campaign (rewardOrderKind, which reads only rewards still to
// earn).
export function campaignRewardKinds(
  campaign: Pick<DropCampaign, "platform" | "rewards">,
  settings?: EngineSettings,
): CampaignRewardKind[] {
  const counts = new Map<RewardKind, number>();
  for (const reward of campaign.rewards)
    for (const kind of rewardKinds(reward)) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const rows = settings
    ? rewardKindRows(
        normalizeRewardFilter(settings.platform[campaign.platform].rewardFilter, campaign.platform),
        campaign.platform,
      )
    : REWARD_KIND_PRIORITY;
  return [...rows, ...REWARD_KINDS.filter((kind) => !rows.includes(kind))].flatMap((kind) => {
    const count = counts.get(kind);
    return count ? [{ kind, count }] : [];
  });
}

export function rewardMatchesFilter(reward: DropReward, filter: CampaignRewardFilter): boolean {
  return !filter.skippedRewardIds?.includes(reward.id) && rewardMatchesTypes(reward, filter);
}

// The Rewards to farm half of the filter, whether or not the reward is skipped.
export function rewardMatchesTypes(reward: DropReward, filter: RewardFilter): boolean {
  if (!rewardKinds(reward).some((kind) => filter.kinds.includes(kind))) return false;
  return subscriptionMatches(reward, filter.subscriptions);
}

function subscriptionMatches(reward: DropReward, mode: SubscriptionRewardMode): boolean {
  if (mode === "include") return true;
  const requires = rewardRequiresSubscription(reward);
  // A marked subscription is the user's word it was made: skip lets it through.
  if (mode === "skip") return !requires || reward.subscriptionMarked === true;
  return requires;
}

// Judged by the types alone: a skipped reward is no reason to change them.
export function campaignFilterMiss(
  campaign: Pick<DropCampaign, "rewards">,
  filter: RewardFilter,
): RewardFilterMiss | undefined {
  if (campaign.rewards.some((reward) => rewardMatchesTypes(reward, filter))) return undefined;
  const kindHit = campaign.rewards.some((reward) =>
    rewardKinds(reward).some((kind) => filter.kinds.includes(kind)),
  );
  return kindHit ? "subscription" : "kind";
}
