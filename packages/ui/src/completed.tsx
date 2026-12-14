import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "./context";
import { ViewToolbar } from "./viewToolbar";
import { CampaignCard } from "./drops";
import { completedTabOrder, fallbackGame } from "./viewModels";
import type { CampaignView, GameItem } from "./types";
import { EmptyPanel, cn } from "./primitives";
import { Segmented, TEXT_ACTION_CLASS } from "./controls";

type CompletedTab = "finished" | "expired";

/** Campaigns that are over, kept out of the queue and out of the ranking.
 *
 * Each row carries exactly one terminal state (#569): no progress, no rank, no
 * drag handle, no "Later" pill and no farming-rejection warning — a finished
 * campaign is not waiting for anything, so nothing here may suggest it is.
 * Rewards still expand, which is the reason to come back to this view at all.
 *
 * Each tab lists the newest first: Finished by when Lurkloot saw a campaign
 * finished, Expired by when it ended (completedTabOrder).
 *
 * Rows can be removed for good (#1238), one at a time or a whole tab at once.
 * There is no way back, so removing a tab asks for a second click. */
export function CompletedPanel({
  campaigns,
  gameMap,
  focus,
  refreshing,
  onRefreshCampaign,
  onRemove,
}: {
  campaigns: CampaignView[];
  gameMap: Record<string, GameItem>;
  focus?: { id: string; seq: number } | null;
  refreshing: boolean;
  onRefreshCampaign(id: string): void | Promise<void>;
  onRemove?(ids: string[]): void | Promise<void>;
}): React.ReactElement {
  const t = useT();
  const [tab, setTab] = useState<CompletedTab>("finished");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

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
  const rows = tab === "finished" ? finished : expired;
  // The rows the first click asked to remove. Any other set of rows (another
  // tab or platform, a campaign that just ended) asks again, so the second
  // click only ever removes what the first one showed.
  const [armedRows, setArmedRows] = useState<string>();
  const rowIds = rows.map((campaign) => campaign.id);
  const rowsKey = JSON.stringify(rowIds);
  const removeAllArmed = armedRows === rowsKey;

  // A focus request can name a campaign in either list (the status strip links
  // to a campaign that may have finished since), so follow it to its tab.
  useEffect(() => {
    if (!focus) return;
    if (expired.some((campaign) => campaign.id === focus.id)) setTab("expired");
    else if (finished.some((campaign) => campaign.id === focus.id)) setTab("finished");
    setExpandedIds((current) => ({ ...current, [focus.id]: true }));
  }, [focus?.id, focus?.seq]);

  return (
    <section data-tour="completed-list" className="space-y-1.5">
      <ViewToolbar>
        <Segmented<CompletedTab>
          label={t("navCompleted")}
          value={tab}
          itemAttribute="data-completed-tab"
          options={(
            [
              ["finished", finished.length],
              ["expired", expired.length],
            ] as const
          ).map(([value, count]) => ({
            value,
            label: t(value === "finished" ? "completedTabFinished" : "completedTabExpired"),
            count,
          }))}
          onChange={(value: CompletedTab) => setTab(value)}
        />
        {onRemove && rows.length > 0 && rows.every((row) => row.canRemove !== false) ? (
          <button
            type="button"
            data-completed-remove-all
            onClick={() => {
              if (!removeAllArmed) {
                setArmedRows(rowsKey);
                return;
              }
              setArmedRows(undefined);
              void onRemove(rowIds);
            }}
            className={cn(TEXT_ACTION_CLASS, removeAllArmed && "text-red-600! dark:text-red-300!")}
          >
            {t(removeAllArmed ? "completedRemoveAllConfirm" : "completedRemoveAll")}
          </button>
        ) : null}
      </ViewToolbar>

      {rows.length === 0 ? (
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
}
