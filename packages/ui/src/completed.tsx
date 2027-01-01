import type { Platform, RewardCodeList } from "@lurkloot/shared/models";
import { isRewardCodeUsable, rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "./context";
import { ViewToolbar } from "./viewToolbar";
import { CampaignCard } from "./drops";
import { filterCampaigns } from "./campaignSearch";
import { filterLoot, type LootItem, LootList, lootKey } from "./loot";
import { type RewardCodeActions, RewardCodesSection } from "./rewardCodes";
import { completedTabOrder, fallbackGame } from "./viewModels";
import type { CampaignView, GameItem } from "./types";
import { EmptyPanel, SearchBox, cn } from "./primitives";
import { Segmented, TEXT_ACTION_CLASS } from "./controls";

type CompletedTab = "finished" | "expired" | "loot";

const TAB_LABEL_KEYS: Record<CompletedTab, string> = {
  finished: "completedTabFinished",
  expired: "completedTabExpired",
  loot: "completedTabLoot",
};

/** The signed-in account's reward codes, and what the popup does with them. */
interface CompletedCodes extends RewardCodeActions {
  // Whose they are. A code shown for one account must not stay for the next one.
  owner: string;
  list: RewardCodeList | undefined;
  hasCodeRewards: boolean;
}

/** Campaigns that are over, kept out of the queue and out of the ranking.
 *
 * Each row carries exactly one terminal state (#569): no progress, no rank, no
 * drag handle, no "Later" pill and no farming-rejection warning — a finished
 * campaign is not waiting for anything, so nothing here may suggest it is.
 * Rewards still expand, which is the reason to come back to this view at all.
 *
 * Each tab lists the newest first: Finished by when Lurkloot saw a campaign
 * finished, Expired by when it ended (completedTabOrder). Loot lists the
 * claimed rewards of every listed campaign, including those still in the queue.
 *
 * Reward codes sit above the tabs. In Loot, a code whose reward is listed is in
 * that reward's row instead, so only the others are above.
 *
 * One search goes for all three tabs. "Remove all" is away while it filters, as
 * it would be unclear whether it takes the rows left out.
 *
 * Rows can be removed for good (#1238), one at a time or a whole tab at once.
 * There is no way back, so removing a tab asks for a second click. */
export function CompletedPanel({
  accountId,
  platform,
  campaigns,
  loot,
  codes,
  gameMap,
  focus,
  refreshing,
  onRefreshCampaign,
  onRemove,
}: {
  accountId?: string;
  platform?: Platform;
  campaigns: CampaignView[];
  // The claimed rewards, newest first. Omitted, there is no Loot tab.
  loot?: readonly LootItem[];
  codes?: CompletedCodes;
  gameMap: Record<string, GameItem>;
  focus?: { id: string; seq: number } | null;
  refreshing: boolean;
  onRefreshCampaign(id: string): void | Promise<void>;
  onRemove?(ids: string[]): void | Promise<void>;
}): React.ReactElement {
  const t = useT();
  const [tab, setTab] = useState<CompletedTab>("finished");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";

  // Reset while rendering, so no frame filters one account's lists by what was
  // typed for another's.
  const owner = JSON.stringify([platform, accountId, codes?.owner]);
  const [searchOwner, setSearchOwner] = useState(owner);
  if (searchOwner !== owner) {
    setSearchOwner(owner);
    setQuery("");
  }

  const finished = useMemo(
    () =>
      completedTabOrder(
        campaigns.filter((campaign) => campaign.section === "completed"),
        "finished",
      ),
    [campaigns],
  );
  const expired = useMemo(
    () =>
      completedTabOrder(
        campaigns.filter((campaign) => campaign.section === "expired"),
        "expired",
      ),
    [campaigns],
  );
  const shownFinished = filterCampaigns(finished, gameMap, query);
  const shownExpired = filterCampaigns(expired, gameMap, query);
  const shownLoot = loot && filterLoot(loot, query);
  const rows = tab === "loot" ? [] : tab === "finished" ? shownFinished : shownExpired;
  const rowIds = rows.map((campaign) => campaign.id);

  // The campaigns can still be the last account's for a moment after another
  // one signs in, and the same campaign and reward then name that account's
  // claim. A code goes beside a reward only when both are one account's.
  const lootKeys = new Set(loot?.map(lootKey));
  const codesInLoot = new Map(
    tab === "loot" && accountId !== undefined && codes?.list?.accountId === accountId
      ? codes.list.records
          .filter((record) => isRewardCodeUsable(record, Date.now()))
          .map((record) => [rewardCodeKey(record), record] as const)
          // By the whole Loot list, so that a search leaving a reward out does
          // not move its code above the tabs.
          .filter(([key]) => lootKeys.has(key))
      : [],
  );

  // A focus request can name a campaign in either list (the status strip links
  // to a campaign that may have finished since), so follow it to its tab.
  useEffect(() => {
    if (!focus) return;
    // The search could leave it out.
    setQuery("");
    if (expired.some((campaign) => campaign.id === focus.id)) setTab("expired");
    else if (finished.some((campaign) => campaign.id === focus.id)) setTab("finished");
    setExpandedIds((current) => ({ ...current, [focus.id]: true }));
  }, [focus?.id, focus?.seq]);

  const list = (
    <section data-tour="completed-list" className="space-y-1.5">
      <ViewToolbar>
        <Segmented<CompletedTab>
          label={t("navCompleted")}
          value={tab}
          itemAttribute="data-completed-tab"
          options={(
            [
              ["finished", shownFinished.length],
              ["expired", shownExpired.length],
              ...(shownLoot ? [["loot", shownLoot.length] as const] : []),
            ] as const
          ).map(([value, count]) => ({
            value,
            label: t(TAB_LABEL_KEYS[value]),
            count,
          }))}
          onChange={(value: CompletedTab) => setTab(value)}
        />
        {onRemove
        && !searching
        && rows.length > 0
        && rows.every((row) => row.canRemove !== false) ? (
          <RemoveAllButton
            key={JSON.stringify([platform, accountId, tab, rowIds])}
            onConfirm={() => void onRemove(rowIds)}
          />
        ) : null}
      </ViewToolbar>

      {searching || finished.length + expired.length + (loot?.length ?? 0) > 0 ? (
        <SearchBox
          compact
          value={query}
          onChange={setQuery}
          placeholder={t("campaignSearchPlaceholder")}
        />
      ) : null}

      {searching && (tab === "loot" ? !shownLoot?.length : rows.length === 0) ? (
        <p
          role="status"
          data-completed-no-results
          className="px-1 py-6 text-center text-label leading-4 text-zinc-400 dark:text-zinc-500"
        >
          {t(tab === "loot" ? "lootSearchNoResults" : "campaignSearchNoResults", query.trim())}
        </p>
      ) : tab === "loot" ? (
        <LootList
          key={owner}
          loot={shownLoot ?? []}
          platform={platform}
          codes={codes && { ...codes, byReward: codesInLoot }}
        />
      ) : rows.length === 0 ? (
        <EmptyPanel>
          {t(tab === "finished" ? "completedEmptyFinished" : "completedEmptyExpired")}
        </EmptyPanel>
      ) : (
        <div data-queue-group={tab} className="space-y-1">
          {rows.map((campaign, index) => (
            <div key={campaign.id} data-campaign-id={campaign.id}>
              <CampaignCard
                campaign={campaign}
                index={index}
                anyFarming={false}
                game={gameMap[campaign.gameId] ?? fallbackGame(campaign, index, t)}
                expanded={Boolean(expandedIds[campaign.id])}
                refreshing={refreshing}
                onToggle={() =>
                  setExpandedIds((current) => ({
                    ...current,
                    [campaign.id]: !current[campaign.id],
                  }))
                }
                onRefreshCampaign={onRefreshCampaign}
                onRemove={
                  onRemove && campaign.canRemove !== false
                    ? () => void onRemove([campaign.id])
                    : undefined
                }
                terminal
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
  if (!codes || !platform) return list;
  return (
    <div className="space-y-3">
      <RewardCodesSection
        key={codes.owner}
        platform={platform}
        list={codes.list}
        hasCodeRewards={codes.hasCodeRewards}
        shownElsewhere={codesInLoot}
        onReveal={codes.onReveal}
        onMarkRedeemed={codes.onMarkRedeemed}
      />
      {list}
    </div>
  );
}

// Remount on any change to the list or its owner. Returning to the original
// list must not revive an earlier confirmation.
function RemoveAllButton({ onConfirm }: { onConfirm(): void }) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  return (
    <button
      type="button"
      data-completed-remove-all
      onClick={() => {
        setArmed(!armed);
        if (armed) onConfirm();
      }}
      className={cn(TEXT_ACTION_CLASS, armed && "text-red-600! dark:text-red-300!")}
    >
      {t(armed ? "completedRemoveAllConfirm" : "completedRemoveAll")}
    </button>
  );
}
