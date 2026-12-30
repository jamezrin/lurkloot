import type { CampaignCategory, CategorySelection, DropCampaign, PlatformSettings } from "./models";

// Sentinel id for the synthetic "No category" selection. Some drop campaigns
// carry no game/category at all (e.g. Kick's org-wide event drops, where the
// reward category_id is 0). They are real and farmable, so we let users pick
// this pseudo-category to farm exactly those. The value is namespaced so it can
// never collide with a real platform category id or name.
export const NO_CATEGORY_ID = "__none__";

// Twitch's directory page for a game, filtered to Drops-enabled streams.
export function twitchCategoryDropsUrl(slug: string): string {
  return `https://www.twitch.tv/directory/category/${encodeURIComponent(slug)}?filter=drops&sort=VIEWER_COUNT`;
}

// The game a campaign is for. Everything here that matches a campaign against a
// category list reads only this, so a saved reward code can be matched too.
export type CampaignGame = Pick<DropCampaign, "categoryId" | "gameName" | "categories">;

// A campaign has no category when it carries neither a category id nor a game
// name. Such a campaign only ever matches the "No category" selection.
export function isUncategorizedCampaign(campaign: CampaignGame): boolean {
  return !campaign.categoryId && !campaign.gameName && !campaign.categories?.length;
}

// Position of one category, given by id or name, in a selection list
// (case-insensitive); -1 when absent.
function selectionIndex(names: readonly (string | undefined)[], list: CategorySelection[]): number {
  const candidates = names
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toLowerCase());
  return list.findIndex(
    (category) =>
      candidates.includes(category.id.toLowerCase())
      || candidates.includes(category.name.toLowerCase()),
  );
}

// Position of a campaign's category in a selection list, by id or name
// (case-insensitive); -1 when absent. Campaigns sometimes carry only a gameName.
// An uncategorized campaign matches only the synthetic NO_CATEGORY_ID entry. A
// campaign that spans several categories takes the best place any of them has.
export function categoryListIndex(campaign: CampaignGame, list: CategorySelection[]): number {
  if (list.length === 0) return -1;
  if (campaign.categories?.length) {
    const indexes = campaign.categories
      .map((category) => selectionIndex([category.id, category.name], list))
      .filter((index) => index !== -1);
    return indexes.length > 0 ? Math.min(...indexes) : -1;
  }
  if (isUncategorizedCampaign(campaign))
    return list.findIndex((category) => category.id === NO_CATEGORY_ID);
  return selectionIndex([campaign.categoryId, campaign.gameName], list);
}

// The categories of a multi-category campaign that the user's settings let it
// be watched in: not blocked, and selected when the mode is "only selected".
// Undefined for a campaign with a single category.
export function allowedCampaignCategories(
  campaign: Pick<DropCampaign, "categories">,
  platformSettings: Pick<PlatformSettings, "categoryMode" | "categories"> &
    Partial<Pick<PlatformSettings, "blockedCategories">>,
): CampaignCategory[] | undefined {
  if (!campaign.categories?.length) return undefined;
  const blocked = platformSettings.blockedCategories ?? [];
  return campaign.categories.filter(
    (category) =>
      selectionIndex([category.id, category.name], blocked) === -1
      && (platformSettings.categoryMode === "all"
        || selectionIndex([category.id, category.name], platformSettings.categories) !== -1),
  );
}

// The campaign as channel selection should see it: a multi-category campaign
// keeps only the categories it may be watched in, so a blocked category is
// never searched or accepted.
export function campaignForWatching<T extends Pick<DropCampaign, "categories">>(
  campaign: T,
  platformSettings: Pick<PlatformSettings, "categoryMode" | "categories"> &
    Partial<Pick<PlatformSettings, "blockedCategories">>,
): T {
  const allowed = allowedCampaignCategories(campaign, platformSettings);
  return allowed ? { ...campaign, categories: allowed } : campaign;
}

// The single definition of "does this campaign's category pass the user's
// filter". Farming eligibility (campaignFarming), campaign visibility and
// scheduler rejection summaries (campaignFilters, scheduler) all call this, so
// they cannot disagree about what a mode means.
//
// "exclude" with an empty list passes everything, which falls out of
// categoryListIndex short-circuiting to -1 on an empty list — the
// empty-exclude-is-all rule is asserted directly in categories.test.ts so it
// stays true if that short circuit ever changes.
export function campaignPassesCategoryFilter(
  campaign: DropCampaign,
  platformSettings: Pick<PlatformSettings, "categoryMode" | "categories"> &
    Partial<Pick<PlatformSettings, "blockedCategories">>,
): boolean {
  if (isCampaignCategoryBlocked(campaign, platformSettings)) return false;
  // A campaign that spans several categories passes only when one category is
  // both allowed and unblocked: the one it can be watched in
  // (campaignForWatching). Judging the two halves on different categories
  // would pass a campaign no channel search could ever serve.
  if (campaign.categories?.length)
    return (allowedCampaignCategories(campaign, platformSettings)?.length ?? 0) > 0;
  if (platformSettings.categoryMode === "all") return true;
  return categoryListIndex(campaign, platformSettings.categories) !== -1;
}

// A blocked category is never farmed, in either mode. Blocking is the only
// denylist: it replaced the old "exclude" category mode, so one campaign can no
// longer be both allowed by the mode and refused by the list it is stored in.
export function isCampaignCategoryBlocked(
  campaign: CampaignGame,
  platformSettings: Partial<Pick<PlatformSettings, "blockedCategories">>,
): boolean {
  const blocked = platformSettings.blockedCategories;
  if (!blocked?.length) return false;
  // A campaign that spans several categories is blocked only when every one of
  // them is: it can still be watched in the rest (campaignForWatching).
  if (campaign.categories?.length)
    return campaign.categories.every(
      (category) => selectionIndex([category.id, category.name], blocked) !== -1,
    );
  return categoryListIndex(campaign, blocked) !== -1;
}

// The favourites that rank, in the user's order. A blocked game keeps its star,
// so unblocking restores it, but holds no place: the number the Games view
// shows and the one a queued campaign cites both count only these.
export function rankedFavouriteCategories(
  platformSettings: Partial<Pick<PlatformSettings, "favouriteCategories" | "blockedCategories">>,
): CategorySelection[] {
  const favourites = platformSettings.favouriteCategories ?? [];
  const blocked = platformSettings.blockedCategories;
  if (!blocked?.length) return favourites;
  const blockedIds = new Set(blocked.map((category) => category.id.toLowerCase()));
  return favourites.filter((category) => !blockedIds.has(category.id.toLowerCase()));
}

// Position of a campaign's category among the user's favourites, or -1. This is
// the only way a category can affect ranking: the allowlist filters, favourites
// rank, and a blocked category ranks nowhere because it is never farmed.
export function favouriteCategoryIndex(
  campaign: CampaignGame,
  platformSettings: Partial<Pick<PlatformSettings, "favouriteCategories" | "blockedCategories">>,
): number {
  if (!platformSettings.favouriteCategories?.length) return -1;
  if (isCampaignCategoryBlocked(campaign, platformSettings)) return -1;
  return categoryListIndex(campaign, rankedFavouriteCategories(platformSettings));
}
