import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { DragDropProvider } from "@dnd-kit/react";
import { AnimatePresence } from "motion/react";
import { createPortal } from "react-dom";
import { ArrowUpRight, ChevronRight, Clock3, Pin, Plus } from "lucide-react";
import type {
  CampaignMode,
  CategorySelection,
  Platform,
  PriorityMode,
  RewardFilter,
  UnlinkedCampaignMode,
} from "@lurkloot/shared/models";
import { defaultRewardFilter, isRewardFilterNarrowed } from "@lurkloot/shared/rewardFilter";
import { I18nContext, PopupRuntimeContext, SkippedRewardContext, useT } from "./context";
import { COLLAPSED_SETTINGS_SECTIONS_KEY, GUIDE_SKIPPED_URL } from "./constants";
import { openHttpsLink } from "./links";
import { filterCampaigns } from "./campaignSearch";
import {
  CampaignCard,
  SortableCampaign,
  campaignRejectionMessage,
  initialExpandedIds,
} from "./drops";
import { fallbackGame } from "./viewModels";
import type { CampaignRankTier, RankRule } from "./viewModels";
import type { CampaignView, GameItem } from "./types";
import {
  EmptyPanel,
  SearchBox,
  cn,
  reorderFromDragEnd,
  scrollIntoPanel,
  type SortableDragEndEvent,
} from "./primitives";
import { TEXT_ACTION_CLASS } from "./controls";
import { Dropdown } from "./dropdown";
import { budgetTaker, useMountBudget } from "./mountBudget";
import { CampaignModeSwitch, RewardFilterMenu } from "./rewardFilterMenu";
import { ViewToolbar } from "./viewToolbar";

// Each strategy's reason line on a campaign card ranked by it.
const STRATEGY_RANK_REASON: Record<PriorityMode, string> = {
  ending_soonest: "rankReasonEnding",
  lowest_availability: "rankReasonAvailability",
};

// The reason line for each rule that places a campaign in tiers 3 and 4
// (rankRules).
const RANK_RULE_REASON: Record<Exclude<RankRule, "pinned" | "favourite">, string> = {
  ending_before_daily: "rankReasonEndingBeforeDaily",
  repeat_window: "rankReasonRepeatWindow",
  reward_type: "rankReasonRewardType",
  availability: "rankReasonAvailability",
  ending: "rankReasonEnding",
};

const TIER_LABEL_KEYS: Record<CampaignRankTier, string> = {
  pinned: "queueGroupPinned",
  favourite: "queueGroupFavourite",
  strategy: "queueGroupStrategy",
  unlinked: "queueGroupUnlinked",
};

// Only pins have a hand-made order. Everything below them is ranked by the
// favourite games' order and then the strategy, so it is neither draggable nor
// given a rank editor: moving one of those rows would mean pinning it, which
// the pin button already says plainly.
const pinnedOf = (queued: CampaignView[]): CampaignView[] =>
  queued.filter((campaign) => campaign.rankTier === "pinned");

// Held back by nothing but the user's pick.
const isNotPicked = (campaign: CampaignView): boolean =>
  campaign.section === "skipped" && campaign.farmingRejection?.code === "not_picked";

// Where a pin moved to slot `toIndex` of the visible pins goes in the full pin
// list: it takes the place of the pin now in that slot. A campaign type can skip some
// pins, so the visible slot and the real position are not the same number.
function pinPosition(visiblePins: CampaignView[], toIndex: number): number {
  const displaced = visiblePins[Math.max(0, Math.min(toIndex, visiblePins.length - 1))];
  return displaced?.pinIndex ?? toIndex;
}

/** Where the queue puts the campaigns outside it (action required, skipped,
 * upcoming). The window frame's combined drops page provides an element below
 * the queue's scrolling list, so they stay in view; without one they follow
 * the queue, as in the popup. */
export const NotInQueueSlotContext = React.createContext<HTMLElement | null>(null);

// Rows a fresh list mounts before its first paint. The rest follow at once,
// as a transition: a click that opens the list, or a keystroke that swaps in
// search results, is answered by the first screenful instead of waiting for
// every card to mount, and the remaining cards render as interruptible work.
export const FIRST_PAINT_ROWS = 12;

export function QueuePanel({
  campaigns,
  gameMap,
  focus,
  refreshing,
  strategy,
  pinnedCount,
  unlinkedCampaigns,
  platform,
  rewardFilter: liveRewardFilter,
  showSubscriptionChoice,
  onRewardFilterChange,
  onStrategyChange,
  onUnpinAll,
  onUnlinkedCampaignsChange,
  onRefreshCampaign,
  onPinChange,
  campaignMode,
  onCampaignModeChange,
  onTogglePick,
  onToggleExclude,
  onToggleFavouriteCategory,
  onToggleBlockedCategory,
  onOpenGames,
  onOpenSettings,
}: {
  campaigns: CampaignView[];
  gameMap: Record<string, GameItem>;
  focus?: { id: string; seq: number } | null;
  refreshing: boolean;
  strategy: PriorityMode;
  pinnedCount: number;
  unlinkedCampaigns: UnlinkedCampaignMode;
  // The platform the queue lists; its reward filter is the toolbar's menu.
  platform: Platform;
  rewardFilter: RewardFilter;
  // Whether the menu asks about subscription rewards (showsSubscriptionChoice).
  showSubscriptionChoice: boolean;
  onRewardFilterChange(filter: RewardFilter): void | Promise<void>;
  onStrategyChange(strategy: PriorityMode): void | Promise<void>;
  onUnpinAll(): void | Promise<void>;
  onUnlinkedCampaignsChange(value: UnlinkedCampaignMode): void | Promise<void>;
  onRefreshCampaign(id: string): void | Promise<void>;
  onPinChange(campaignId: string, position: number | null): void | Promise<void>;
  // "picked" farms only the campaigns the user picks: their cards get a Farm
  // button, and the undecided ones a group of their own.
  campaignMode: CampaignMode;
  onCampaignModeChange(mode: CampaignMode): void | Promise<void>;
  onTogglePick(id: string): void | Promise<void>;
  onToggleExclude(id: string): void | Promise<void>;
  onToggleFavouriteCategory?(category: CategorySelection): void | Promise<void>;
  onToggleBlockedCategory?(category: CategorySelection): void | Promise<void>;
  onOpenGames(): void;
  // Opens Settings, scrolled to a group when one is named.
  onOpenSettings(groupId?: string): void;
}): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  // Rows are memoised on their props, and a poll can hand over an equal filter
  // as a new object: keep the same one while its contents are unchanged.
  const kindsKey = [
    liveRewardFilter.pinnedKinds,
    liveRewardFilter.favouriteKinds,
    liveRewardFilter.kinds,
    liveRewardFilter.kindOrder ?? "",
  ].join("|");
  const rewardFilter = useMemo(() => liveRewardFilter, [kindsKey, liveRewardFilter.subscriptions]);
  const rewardFilterNarrowed = isRewardFilterNarrowed(rewardFilter, platform);
  const [searchInput, setQuery] = useState("");
  // The box answers every keystroke at once; the filtered list follows as
  // deferred work, since swapping between the full list and the results
  // remounts every card and used to hold the keystroke up until it was done.
  const query = useDeferredValue(searchInput);
  const [showSkipped, setShowSkipped] = useState(false);
  const [showActionRequired, setShowActionRequired] = useState(false);
  const [showUpcoming, setShowUpcoming] = useState(false);
  // Open from the start: these are the campaigns waiting for an answer.
  const [showNotPicked, setShowNotPicked] = useState(true);
  const notInQueueFold = useNotInQueueFold();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() =>
    initialExpandedIds(campaigns),
  );
  const listRef = useRef<HTMLDivElement>(null);
  const notInQueueSlot = React.useContext(NotInQueueSlotContext);
  const searching = query.trim().length > 0;

  const queued = useMemo(
    () => campaigns.filter((campaign) => campaign.section === "queue"),
    [campaigns],
  );
  const notPicked = useMemo(() => campaigns.filter(isNotPicked), [campaigns]);
  // Skipped splits by who can fix it (#677): a setting in Lurkloot, or only the
  // user, outside it.
  const skipped = useMemo(
    () =>
      campaigns.filter(
        (campaign) =>
          campaign.section === "skipped" && !campaign.needsOutsideAction && !isNotPicked(campaign),
      ),
    [campaigns],
  );
  const filteredCount = skipped.filter(
    (campaign) => campaign.farmingRejection?.code === "reward_type_filtered",
  ).length;
  const actionRequired = useMemo(
    () =>
      campaigns.filter((campaign) => campaign.section === "skipped" && campaign.needsOutsideAction),
    [campaigns],
  );
  const upcoming = useMemo(
    () => campaigns.filter((campaign) => campaign.section === "upcoming"),
    [campaigns],
  );
  const searchResults = useMemo(
    () => filterCampaigns(campaigns, gameMap, query),
    [campaigns, gameMap, query],
  );
  // A campaign asked for from elsewhere must be on the page to scroll to.
  const withinBudget = budgetTaker(
    useMountBudget(
      `${platform}:${searching ? "search" : "queue"}`,
      Boolean(focus),
      FIRST_PAINT_ROWS,
    ),
  );
  const anyFarming = queued.some((campaign) => Boolean(campaign.farmingChannel));

  // Campaigns arrive after mount, and the farmed one changes while the popup is
  // open. Expand the new one when that happens, but never collapse anything: a
  // card the user toggled by hand stays the way they left it.
  const farmingId = queued.find((campaign) => Boolean(campaign.farmingChannel))?.id;
  const autoExpandedId = useRef<string | undefined>(farmingId);
  useEffect(() => {
    if (!farmingId || farmingId === autoExpandedId.current) return;
    autoExpandedId.current = farmingId;
    setExpandedIds((current) => ({ ...current, [farmingId]: true }));
  }, [farmingId]);

  // Jump to a campaign requested from elsewhere (the "Farming {campaign}" link
  // in the status strip): clear anything that could hide the card first.
  useEffect(() => {
    if (!focus) return;
    setQuery("");
    const target = campaigns.find((campaign) => campaign.id === focus.id);
    if (target?.section === "skipped") {
      if (isNotPicked(target)) setShowNotPicked(true);
      else if (target.needsOutsideAction) setShowActionRequired(true);
      else setShowSkipped(true);
    }
    if (target?.section === "upcoming") setShowUpcoming(true);
    if (target?.section === "skipped" || target?.section === "upcoming") notInQueueFold.open();
    setExpandedIds((current) => ({ ...current, [focus.id]: true }));
  }, [focus?.id, focus?.seq]);

  useEffect(() => {
    if (!focus || searching) return;
    const frame = requestAnimationFrame(() => {
      const cards = [listRef.current, notInQueueSlot].flatMap((root) => [
        ...(root?.querySelectorAll<HTMLElement>("[data-campaign-id]") ?? []),
      ]);
      const card = cards.find((node) => node.dataset.campaignId === focus.id);
      scrollIntoPanel(card, "smooth");
    });
    return () => cancelAnimationFrame(frame);
  }, [
    focus?.id,
    focus?.seq,
    searching,
    showSkipped,
    showActionRequired,
    showUpcoming,
    showNotPicked,
    notInQueueFold.collapsed,
  ]);

  // Picking or excluding moves the card to another group, which mounts it anew
  // and drops the keyboard's place. Put it back on the same button, unless the
  // user has moved on or the card's new group is closed.
  const lastChoice = useRef<{ id: string; button: string } | undefined>(undefined);
  useEffect(() => {
    const choice = lastChoice.current;
    lastChoice.current = undefined;
    if (!choice || document.activeElement !== document.body) return;
    const card = [listRef.current, notInQueueSlot]
      .flatMap((panel) => [...(panel?.querySelectorAll<HTMLElement>("[data-campaign-id]") ?? [])])
      .find((node) => node.dataset.campaignId === choice.id);
    card?.querySelector<HTMLElement>(`[${choice.button}]`)?.focus({ preventScroll: true });
  }, [campaigns]);

  // Every row gets the same actions object for the life of the panel, and each
  // action reads the latest props through a ref. Rows are memoised, so a row
  // re-renders only when something it shows changed — not because the parent
  // re-rendered and minted a fresh arrow for every card.
  const latest = useRef({
    queued,
    pinnedCount,
    onPinChange,
    onTogglePick,
    onToggleExclude,
    onRefreshCampaign,
    onToggleFavouriteCategory,
    onToggleBlockedCategory,
    onOpenGames,
    onOpenSettings,
    platform,
    onRewardFilterChange,
    onUnlinkedCampaignsChange,
  });
  latest.current = {
    queued,
    pinnedCount,
    onPinChange,
    onTogglePick,
    onToggleExclude,
    onRefreshCampaign,
    onToggleFavouriteCategory,
    onToggleBlockedCategory,
    onOpenGames,
    onOpenSettings,
    platform,
    onRewardFilterChange,
    onUnlinkedCampaignsChange,
  };
  const actions = useMemo<RowActions>(
    () => ({
      toggle: (id) => setExpandedIds((current) => ({ ...current, [id]: !current[id] })),
      refresh: (id) => void latest.current.onRefreshCampaign(id),
      togglePick: (id) => {
        lastChoice.current = { id, button: "data-campaign-farm" };
        void latest.current.onTogglePick(id);
      },
      toggleExclude: (id) => {
        lastChoice.current = { id, button: "data-campaign-exclude-quick" };
        void latest.current.onToggleExclude(id);
      },
      togglePin: (campaign) =>
        void latest.current.onPinChange(
          campaign.id,
          campaign.pinned ? null : latest.current.pinnedCount,
        ),
      pinLast: (id) => void latest.current.onPinChange(id, latest.current.pinnedCount),
      rankMove: (id, toIndex) => {
        const pins = pinnedOf(latest.current.queued);
        if (pins.some((campaign) => campaign.id === id))
          void latest.current.onPinChange(id, pinPosition(pins, toIndex));
      },
      // A search result's rank is its place among all pins.
      pinAt: (id, position) => void latest.current.onPinChange(id, position),
      favourite: (category) => void latest.current.onToggleFavouriteCategory?.(category),
      block: (category) => void latest.current.onToggleBlockedCategory?.(category),
      openGames: () => latest.current.onOpenGames(),
      openSettings: () => latest.current.onOpenSettings(),
      farmUnlinkedLast: () => void latest.current.onUnlinkedCampaignsChange("last"),
      farmAll: () =>
        void latest.current.onRewardFilterChange(defaultRewardFilter(latest.current.platform)),
    }),
    [],
  );
  const categoryActions = {
    canFavourite: Boolean(onToggleFavouriteCategory),
    canBlock: Boolean(onToggleBlockedCategory),
  };

  // Stable for the same reason as the row actions: the drag provider hands its
  // handler to every sortable card, so a fresh one per render re-rendered them all.
  // Dragging only ever reorders the pins among themselves.
  const endDrag = React.useCallback((event: SortableDragEndEvent): void => {
    const pins = pinnedOf(latest.current.queued);
    const next = reorderFromDragEnd(pins, event);
    if (next === pins) return;
    const movedId = event.operation.source?.id;
    const toIndex = next.findIndex((campaign) => campaign.id === movedId);
    if (toIndex === -1 || pins[toIndex]?.id === movedId) return;
    void latest.current.onPinChange(String(movedId), pinPosition(pins, toIndex));
  }, []);

  const strategyOptions: Array<{ value: PriorityMode; label: string }> = [
    { value: "ending_soonest", label: t("endingSoonest") },
    { value: "lowest_availability", label: t("lowAvailabilityFirst") },
  ];

  const tiers: CampaignRankTier[] = ["pinned", "favourite", "strategy", "unlinked"];
  // The strategy orders the unlinked group too, so when no row sits under
  // "Then by" its picker moves to the unlinked divider instead of vanishing.
  const strategyTier: CampaignRankTier = queued.some((campaign) => campaign.rankTier === "strategy")
    ? "strategy"
    : "unlinked";
  // The layer of the ranking that placed a queued campaign, in words: the
  // card shows it among its facts so the order never has to be guessed.
  function rankReason(campaign: CampaignView): string {
    if (campaign.rankTier === "pinned" && campaign.pinIndex != null)
      return t("rankReasonPinned", String(campaign.pinIndex + 1));
    if (campaign.rankTier === "favourite" && campaign.favouriteIndex != null) {
      return t("rankReasonFavourite", [
        campaign.category?.name ?? gameMap[campaign.gameId]?.name ?? campaign.title,
        String(campaign.favouriteIndex + 1),
      ]);
    }
    // The ranking says which rule placed it (rankRules). Which kind it is
    // shows in the card's own Reward types fact, marked there, so the reason
    // line stays short.
    const rule = campaign.rankRule;
    const reasons = [
      campaign.rankTier === "unlinked" ? t("rankReasonUnlinked") : undefined,
      t(
        rule && rule !== "pinned" && rule !== "favourite"
          ? RANK_RULE_REASON[rule]
          : STRATEGY_RANK_REASON[strategy],
      ),
    ];
    return reasons.filter(Boolean).join(" · ");
  }

  // Campaigns outside the queue: action required, skipped and upcoming.
  // Rendered after the queue, or in the host's slot for them when it gives one.
  // The section folds under its divider, and stays the way the user left it.
  const notInQueueCount =
    notPicked.length + actionRequired.length + skipped.length + upcoming.length;
  const notInQueueOpen = !notInQueueFold.collapsed;
  // Called after the queue's own rows, which spend the mount budget first.
  const renderNotInQueue = () => (
    <>
      {notInQueueCount > 0 ? (
        <GroupDivider
          label={t("queueNotInQueue")}
          fold={{
            expanded: notInQueueOpen,
            count: notInQueueCount,
            onToggle: notInQueueFold.toggle,
          }}
        />
      ) : null}

      {notInQueueOpen && notPicked.length > 0 ? (
        <Disclosure
          group="not-picked"
          label={t("queueNotPicked")}
          count={notPicked.length}
          expanded={showNotPicked}
          onToggle={() => setShowNotPicked((current) => !current)}
        >
          {/* A closed group mounts no rows, so it leaves the budget alone. */}
          {(showNotPicked ? withinBudget(notPicked) : []).map((campaign, index) => (
            <div key={campaign.id} data-campaign-id={campaign.id}>
              <QueueRow
                kind="skipped"
                campaign={campaign}
                index={index}
                anyFarming={anyFarming}
                game={gameMap[campaign.gameId]}
                expanded={Boolean(expandedIds[campaign.id])}
                refreshing={refreshing}
                actions={actions}
                campaignMode={campaignMode}
                rewardFilter={rewardFilter}
                {...categoryActions}
              />
            </div>
          ))}
        </Disclosure>
      ) : null}

      {notInQueueOpen && actionRequired.length > 0 ? (
        <Disclosure
          group="action-required"
          label={t("queueActionRequired")}
          count={actionRequired.length}
          hint={t("queueActionRequiredHint")}
          expanded={showActionRequired}
          onToggle={() => setShowActionRequired((current) => !current)}
        >
          {actionRequired.map((campaign, index) => (
            <div key={campaign.id} data-campaign-id={campaign.id}>
              <QueueRow
                kind="skipped"
                campaign={campaign}
                index={index}
                anyFarming={anyFarming}
                game={gameMap[campaign.gameId]}
                expanded={Boolean(expandedIds[campaign.id])}
                refreshing={refreshing}
                actions={actions}
                campaignMode={campaignMode}
                rewardFilter={rewardFilter}
                {...categoryActions}
              />
            </div>
          ))}
        </Disclosure>
      ) : null}

      {notInQueueOpen && skipped.length > 0 ? (
        <Disclosure
          group="skipped"
          label={t("queueSkipped")}
          count={skipped.length}
          hint={
            filteredCount > 0
              ? t("queueSkippedByFilter", String(filteredCount))
              : [
                  ...new Set(
                    skipped.map((campaign) => {
                      const rejection = campaign.farmingRejection;
                      return (
                        rejection
                        && campaignRejectionMessage(
                          rejection,
                          campaign.rewardFilter ?? rewardFilter,
                          t,
                          locale,
                        )
                      );
                    }),
                  ),
                ]
                  .filter(Boolean)
                  .slice(0, 2)
                  .join(" · ")
          }
          expanded={showSkipped}
          onToggle={() => setShowSkipped((current) => !current)}
        >
          {skipped.map((campaign, index) => (
            <div key={campaign.id} data-campaign-id={campaign.id}>
              <QueueRow
                kind="skipped"
                campaign={campaign}
                index={index}
                anyFarming={anyFarming}
                game={gameMap[campaign.gameId]}
                expanded={Boolean(expandedIds[campaign.id])}
                refreshing={refreshing}
                actions={actions}
                campaignMode={campaignMode}
                rewardFilter={rewardFilter}
                {...categoryActions}
              />
            </div>
          ))}
          <SkippedGuideLink />
        </Disclosure>
      ) : null}

      {notInQueueOpen && upcoming.length > 0 ? (
        <Disclosure
          group="upcoming"
          label={t("queueUpcoming")}
          count={upcoming.length}
          expanded={showUpcoming}
          onToggle={() => setShowUpcoming((current) => !current)}
        >
          {upcoming.map((campaign, index) => (
            <div key={campaign.id} data-campaign-id={campaign.id}>
              <QueueRow
                kind="upcoming"
                campaign={campaign}
                index={index}
                anyFarming={anyFarming}
                game={gameMap[campaign.gameId]}
                expanded={Boolean(expandedIds[campaign.id])}
                refreshing={refreshing}
                actions={actions}
                campaignMode={campaignMode}
                rewardFilter={rewardFilter}
                {...categoryActions}
              />
            </div>
          ))}
        </Disclosure>
      ) : null}
    </>
  );

  return (
    <section className="space-y-1.5">
      <ViewToolbar>
        <CampaignModeSwitch
          value={campaignMode}
          onChange={(mode) => void onCampaignModeChange(mode)}
        />
      </ViewToolbar>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <SearchBox
            compact
            value={searchInput}
            onChange={setQuery}
            placeholder={t("campaignSearchPlaceholder")}
          />
        </div>
        <RewardFilterMenu
          platform={platform}
          filter={rewardFilter}
          showSubscriptions={showSubscriptionChoice}
          unlinkedCampaigns={unlinkedCampaigns}
          onChange={(filter) => void onRewardFilterChange(filter)}
          onUnlinkedCampaignsChange={(value) => void onUnlinkedCampaignsChange(value)}
        />
      </div>

      {campaigns.length === 0 ? (
        <EmptyPanel>{t("noCampaigns")}</EmptyPanel>
      ) : searching ? (
        searchResults.length === 0 ? (
          <p className="px-1 py-6 text-center text-label leading-4 text-zinc-400 dark:text-zinc-500">
            {t("campaignSearchNoResults", query.trim())}
          </p>
        ) : (
          <div data-queue-group="search" className="space-y-1">
            {withinBudget(searchResults).map((campaign, index) => {
              const queueIndex = queued.findIndex((entry) => entry.id === campaign.id);
              return (
                <div
                  key={campaign.id}
                  data-campaign-id={campaign.id}
                  {...(queueIndex === -1 ? {} : { "data-campaign-rank": String(queueIndex + 1) })}
                >
                  <QueueRow
                    kind="search"
                    campaign={campaign}
                    index={
                      campaign.pinned && campaign.pinIndex != null
                        ? campaign.pinIndex
                        : queueIndex === -1
                          ? index
                          : queueIndex
                    }
                    anyFarming={anyFarming}
                    game={gameMap[campaign.gameId]}
                    expanded={Boolean(expandedIds[campaign.id])}
                    refreshing={refreshing}
                    // #564: a rank only means something among pins, so a pinned
                    // search result can be placed without leaving the query.
                    rankCount={pinnedCount}
                    rankReason={campaign.section === "queue" ? rankReason(campaign) : undefined}
                    actions={actions}
                    campaignMode={campaignMode}
                    rewardFilter={rewardFilter}
                    {...categoryActions}
                  />
                </div>
              );
            })}
          </div>
        )
      ) : (
        <div ref={listRef} data-tour="queue-list" className="space-y-1">
          {tiers.map((tier) => {
            const rows = queued.filter((campaign) => campaign.rankTier === tier);
            if (rows.length === 0) return null;
            const pinned = tier === "pinned";
            const group = (
              <div key={tier} data-queue-group={tier} className="space-y-1">
                <GroupDivider
                  label={t(TIER_LABEL_KEYS[tier])}
                  hint={
                    tier === strategyTier ? (
                      // The strategy lives where it acts: it ranks exactly
                      // the rows under this divider, so the divider's hint is
                      // the picker and reads "Then by <mode>".
                      <Dropdown
                        label={t("queueStrategyLabel")}
                        value={strategy}
                        options={strategyOptions}
                        onChange={(value) => void onStrategyChange(value as PriorityMode)}
                        attributes={{ "data-queue-strategy": "" }}
                        className="rounded-md px-1 py-0.5 text-meta font-semibold text-zinc-700 hover:bg-[var(--ink-soft)] focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] aria-expanded:bg-[var(--ink-soft)] dark:text-zinc-200"
                      />
                    ) : pinned ? (
                      t("queueGroupPinnedHint")
                    ) : undefined
                  }
                  action={
                    pinned && pinnedCount > 0
                      ? {
                          label: t("queueUnpinAll", String(pinnedCount)),
                          onClick: () => void onUnpinAll(),
                          attribute: "data-queue-unpin-all",
                        }
                      : tier === "favourite"
                        ? { label: t("queueEditFavourites"), onClick: onOpenGames }
                        : undefined
                  }
                />
                {withinBudget(rows).map((campaign) => (
                  <QueueRow
                    key={campaign.id}
                    kind={pinned ? "sortable" : "ranked"}
                    campaign={campaign}
                    index={queued.indexOf(campaign)}
                    anyFarming={anyFarming}
                    game={gameMap[campaign.gameId]}
                    expanded={Boolean(expandedIds[campaign.id])}
                    refreshing={refreshing}
                    // Only pins edit their rank, so only they need the count: a
                    // ranked row given it would re-render whenever its group
                    // grows or shrinks, with nothing on it changed.
                    rankCount={pinned ? rows.length : undefined}
                    rankReason={rankReason(campaign)}
                    actions={actions}
                    campaignMode={campaignMode}
                    rewardFilter={rewardFilter}
                    {...categoryActions}
                  />
                ))}
              </div>
            );
            // The pins are the only sortable list, in a drag scope of their
            // own: no drop target exists outside them, so a row can never be
            // dragged into a group that orders itself.
            return pinned ? (
              <DragDropProvider key={tier} onDragEnd={endDrag}>
                {group}
              </DragDropProvider>
            ) : (
              group
            );
          })}

          {queued.length === 0 ? (
            <EmptyPanel>
              {t(
                notPicked.length > 0
                  ? "queueEmptyNotPicked"
                  : rewardFilterNarrowed
                    ? "queueEmptyRewardTypes"
                    : "queueEmpty",
              )}
            </EmptyPanel>
          ) : null}

          {notInQueueSlot ? createPortal(renderNotInQueue(), notInQueueSlot) : renderNotInQueue()}
        </div>
      )}
    </section>
  );
}

type RowActions = {
  toggle(id: string): void;
  refresh(id: string): void;
  togglePick(id: string): void;
  toggleExclude(id: string): void;
  togglePin(campaign: CampaignView): void;
  pinLast(id: string): void;
  rankMove(id: string, toIndex: number): void;
  pinAt(id: string, position: number): void;
  favourite(category: CategorySelection): void;
  block(category: CategorySelection): void;
  openGames(): void;
  openSettings(): void;
  farmUnlinkedLast(): void;
  farmAll(): void;
};

/** One campaign row in the queue, in whichever group it sits. Memoised: its
 * props are the campaign view (kept across polls when unchanged), plain
 * values and the panel's stable actions, so opening one card or a poll with
 * nothing new re-renders no other row. */
const QueueRow = React.memo(function QueueRow({
  kind,
  campaign,
  index,
  anyFarming,
  game,
  expanded,
  refreshing,
  rankCount,
  rankReason,
  actions,
  campaignMode,
  canFavourite,
  canBlock,
  rewardFilter,
}: {
  kind: "search" | "sortable" | "ranked" | "skipped" | "upcoming";
  campaign: CampaignView;
  index: number;
  anyFarming: boolean;
  game?: GameItem;
  expanded: boolean;
  refreshing: boolean;
  rankCount?: number;
  rankReason?: string;
  actions: RowActions;
  campaignMode: CampaignMode;
  canFavourite: boolean;
  canBlock: boolean;
  rewardFilter: RewardFilter;
}): React.ReactElement {
  const t = useT();
  const skippedRewards = React.useContext(SkippedRewardContext);
  const onUndoSkips = skippedRewards ? () => skippedRewards.clear(campaign.id) : undefined;
  const queued = campaign.section === "queue";
  const props = {
    campaign,
    index,
    anyFarming,
    game: game ?? fallbackGame(campaign, index, t),
    expanded,
    refreshing,
    onToggle: () => actions.toggle(campaign.id),
    onRefreshCampaign: actions.refresh,
    campaignMode,
    onTogglePick: actions.togglePick,
    onToggleExclude: actions.toggleExclude,
    onToggleFavouriteCategory: canFavourite ? actions.favourite : undefined,
    onToggleBlockedCategory: canBlock ? actions.block : undefined,
    rewardFilter,
  };
  if (kind === "sortable") {
    return (
      <SortableCampaign
        {...props}
        rank={index + 1}
        rankCount={rankCount}
        onRankMove={(toIndex) => actions.rankMove(campaign.id, toIndex)}
        pinned={campaign.pinned}
        onPin={() => actions.togglePin(campaign)}
        rankReason={rankReason}
      />
    );
  }
  // A queued row below the pins: its rank is shown, not edited, and pinning it
  // is the way to give it a hand-made place.
  if (kind === "ranked") {
    return (
      <div data-campaign-id={campaign.id} data-campaign-rank={String(index + 1)}>
        <CampaignCard
          {...props}
          pinned={false}
          onPin={() => actions.togglePin(campaign)}
          rankReason={rankReason}
        />
      </div>
    );
  }
  if (kind === "search") {
    return (
      <CampaignCard
        {...props}
        // A skipped result keeps the action that puts it back in the queue
        // (while only pins farm, that is pinning it).
        fix={
          campaign.section === "skipped"
            ? skippedFix(
                campaign,
                campaignMode,
                {
                  onToggleExclude: actions.toggleExclude,
                  onOpenGames: actions.openGames,
                  onOpenSettings: actions.openSettings,
                  onFarmUnlinkedLast: actions.farmUnlinkedLast,
                  onFarmAll: actions.farmAll,
                  onPin: () => actions.pinLast(campaign.id),
                  onUndoSkips,
                },
                t,
              )
            : undefined
        }
        rankCount={rankCount}
        onRankMove={
          campaign.pinned && campaign.pinIndex != null
            ? (toIndex) => actions.pinAt(campaign.id, toIndex)
            : undefined
        }
        onPin={queued ? () => actions.togglePin(campaign) : undefined}
        pinned={campaign.pinned}
        rankReason={rankReason}
      />
    );
  }
  if (kind === "skipped") {
    return (
      <CampaignCard
        {...props}
        fix={skippedFix(
          campaign,
          campaignMode,
          {
            onToggleExclude: actions.toggleExclude,
            onOpenGames: actions.openGames,
            onOpenSettings: actions.openSettings,
            onFarmUnlinkedLast: actions.farmUnlinkedLast,
            onFarmAll: actions.farmAll,
            onPin: () => actions.pinLast(campaign.id),
            onUndoSkips,
          },
          t,
        )}
      />
    );
  }
  return <CampaignCard {...props} />;
});

// The action that puts a skipped campaign back in the queue. Every reason the
// evaluation can give either has one, or is a state the user fixes on the
// platform itself (an unlinked account), where the row explains and stops.
function skippedFix(
  campaign: CampaignView,
  campaignMode: CampaignMode,
  handlers: {
    onToggleExclude(id: string): void | Promise<void>;
    onOpenGames(): void;
    onOpenSettings(): void;
    onFarmUnlinkedLast(): void;
    onFarmAll(): void;
    onPin(): void;
    onUndoSkips?(): void;
  },
  t: (key: string, substitutions?: string | string[]) => string,
): { label: string; onClick(): void } | undefined {
  const code = campaign.farmingRejection?.code;
  if (!code) return undefined;
  // While only picked campaigns are farmed, the card's Farm and Exclude buttons
  // undo an exclusion and make a pick.
  if (code === "not_picked" || (code === "excluded" && campaignMode === "picked")) return undefined;
  if (code === "excluded")
    return {
      label: t("queueFixInclude"),
      onClick: () => void handlers.onToggleExclude(campaign.id),
    };
  if (code === "not_pinned") return { label: t("queueFixPin"), onClick: handlers.onPin };
  if (code === "reward_type_filtered" || code === "reward_types_obtained")
    return { label: t("queueFixFarmAll"), onClick: handlers.onFarmAll };
  if (code === "rewards_skipped" && handlers.onUndoSkips)
    return { label: t("queueFixUndoSkips"), onClick: handlers.onUndoSkips };
  if (code === "category_blocked" || code === "category_filtered")
    return { label: t("queueFixGames"), onClick: handlers.onOpenGames };
  // "Farm last" queues it without moving it ahead of the linked campaigns.
  if (code === "unlinked_campaigns_disabled")
    return { label: t("queueFixFarmLast"), onClick: handlers.onFarmUnlinkedLast };
  if (code === "insufficient_time")
    return { label: t("queueFixSettings"), onClick: handlers.onOpenSettings };
  return undefined;
}

// A group's label. Each divider names the layer that placed the rows under it,
// so the order is explainable without help text.
// The key the "Not in the queue" fold is kept under, beside Settings' folded
// sections. No Settings section id has this shape.
export const NOT_IN_QUEUE_FOLD_ID = "queue.notInQueue";

/** Whether the Queue's "Not in the queue" section is folded. The user's choice
 * is stored and survives the popup closing; `open` unfolds it for this visit
 * only, for a link to a campaign inside it, without touching that choice.
 * Until the stored choice is read, and wherever none can be, it is open. */
function useNotInQueueFold(): { collapsed: boolean; toggle(): void; open(): void } {
  const runtime = React.useContext(PopupRuntimeContext);
  const adapter = runtime && !runtime.preview ? runtime.adapter : undefined;
  const [stored, setStored] = useState(false);
  const [visit, setVisit] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!adapter) return;
    let mounted = true;
    adapter.getStorage(COLLAPSED_SETTINGS_SECTIONS_KEY).then(
      (values) => {
        const map = values[COLLAPSED_SETTINGS_SECTIONS_KEY] as
          | Readonly<Record<string, unknown>>
          | undefined;
        if (mounted) setStored(map?.[NOT_IN_QUEUE_FOLD_ID] === true);
      },
      () => undefined,
    );
    return () => {
      mounted = false;
    };
  }, [adapter]);
  const collapsed = visit ?? stored;
  return {
    collapsed,
    toggle() {
      setVisit(!collapsed);
      void adapter
        ?.patchStorage(COLLAPSED_SETTINGS_SECTIONS_KEY, { [NOT_IN_QUEUE_FOLD_ID]: !collapsed })
        .catch(() => {});
    },
    open() {
      setVisit(false);
    },
  };
}

function GroupDivider({
  label,
  hint,
  action,
  fold,
}: {
  label: string;
  hint?: React.ReactNode;
  action?: { label: string; onClick(): void; attribute?: string };
  // A divider that folds the groups under it: the label becomes its button,
  // with the number of campaigns it hides.
  fold?: { expanded: boolean; count: number; onToggle(): void };
}): React.ReactElement {
  return (
    <div className="flex items-center gap-2 pt-2">
      {fold ? (
        <button
          type="button"
          data-queue-fold
          aria-expanded={fold.expanded}
          onClick={fold.onToggle}
          className="-mx-1 flex min-w-0 items-center gap-1.5 rounded-md px-1 text-body font-semibold text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          <ChevronRight
            size={12}
            aria-hidden
            className={cn("shrink-0 transition-transform", fold.expanded && "rotate-90")}
          />
          <span className="truncate">{label}</span>
          <span className="shrink-0 font-mono text-meta font-normal tabular">{fold.count}</span>
        </button>
      ) : (
        <span className="text-body font-semibold text-zinc-500 dark:text-zinc-400">{label}</span>
      )}
      {typeof hint === "string" ? (
        <span className="truncate text-meta text-zinc-400 dark:text-zinc-500">{hint}</span>
      ) : hint ? (
        <div className="-ms-1 min-w-0">{hint}</div>
      ) : null}
      <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
      {/* The group's own action sits on its divider: Unpin all only exists
          while there are pins, which is exactly when this divider does. */}
      {action ? (
        <button
          type="button"
          {...(action.attribute ? { [action.attribute]: "" } : {})}
          onClick={action.onClick}
          className={TEXT_ACTION_CLASS}
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

// Under the skipped campaigns: the guide's list of skip reasons and their fixes.
function SkippedGuideLink(): React.ReactElement | null {
  const t = useT();
  const runtime = React.useContext(PopupRuntimeContext);
  if (!runtime) return null;
  return (
    <button
      type="button"
      data-queue-guide-link="skipped"
      onClick={() => openHttpsLink(GUIDE_SKIPPED_URL, runtime.adapter.openLink)}
      className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1 text-start text-body text-zinc-500 outline-none hover:text-zinc-800 focus-visible:ring-2 focus-visible:ring-zinc-400 dark:text-zinc-400 dark:hover:text-zinc-100"
    >
      <span>{t("queueSkippedGuide")}</span>
      <ArrowUpRight size={11} className="shrink-0 opacity-70" />
    </button>
  );
}

function Disclosure({
  group,
  label,
  count,
  hint,
  expanded,
  onToggle,
  children,
}: {
  group: string;
  label: string;
  count: number;
  hint?: string;
  expanded: boolean;
  onToggle(): void;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div data-queue-group={group} className="space-y-1">
      <button
        type="button"
        data-queue-disclosure={group}
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-xl border border-dashed border-zinc-200 px-2.5 py-1.5 text-start text-body text-zinc-500 hover:border-zinc-400 dark:border-zinc-700 dark:text-zinc-400"
      >
        {group === "upcoming" ? (
          <Clock3 size={12} className="shrink-0" />
        ) : group === "not-picked" ? (
          <Plus size={12} className="shrink-0" />
        ) : (
          <Pin size={12} className="shrink-0" />
        )}
        {/* Two columns, so a long hint wraps under itself and not under the label. */}
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="max-w-1/2 shrink-0 font-semibold text-zinc-700 dark:text-zinc-200">
            {label}
          </span>
          {hint ? (
            <span data-queue-disclosure-hint className="min-w-0 flex-1 break-words">
              {hint}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 font-mono text-meta tabular">{count}</span>
        <ChevronRight
          size={12}
          className={cn("shrink-0 transition-transform", expanded && "rotate-90")}
        />
      </button>
      <AnimatePresence initial={false}>
        {expanded ? (
          <div key={`${group}-rows`} className="lurk-reveal space-y-1">
            {children}
          </div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
