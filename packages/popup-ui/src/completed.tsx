import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { AnimatePresence } from "motion/react";
import { ChevronRight, EyeOff } from "lucide-react";
import { useT } from "./context";
import { ViewToolbar } from "./viewToolbar";
import { CampaignCard } from "./drops";
import { fallbackGame } from "./viewModels";
import type { CampaignView, GameItem } from "./types";
import { EmptyPanel, cn } from "./primitives";
import { Segmented } from "./controls";

type CompletedTab = "finished" | "expired";

const TEXT_ACTION_CLASS =
  "shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold text-zinc-700 underline decoration-zinc-300 underline-offset-2 hover:bg-[var(--ink-soft)] hover:decoration-current dark:text-zinc-200 dark:decoration-zinc-600";

function isTerminalSection(section: CampaignView["section"]): boolean {
  return section === "completed" || section === "expired";
}

/** Campaigns that are over, kept out of the queue and out of the ranking.
 *
 * Each row carries exactly one terminal state (#569): no progress, no rank, no
 * drag handle, no "Later" pill and no farming-rejection warning — a finished
 * campaign is not waiting for anything, so nothing here may suggest it is.
 * Rewards still expand, which is the reason to come back to this view at all.
 *
 * Finished and Expired rows can be hidden (#1238). Hiding only changes this
 * list: the platform's own record is untouched, and the hidden rows stay one
 * click away in a group of their own on that tab. */
export function CompletedPanel({
  campaigns,
  gameMap,
  focus,
  refreshing,
  onRefreshCampaign,
  onSetHidden,
}: {
  campaigns: CampaignView[];
  gameMap: Record<string, GameItem>;
  focus?: { id: string; seq: number } | null;
  refreshing: boolean;
  onRefreshCampaign(id: string): void | Promise<void>;
  onSetHidden?(ids: string[], hidden: boolean): void | Promise<void>;
}): React.ReactElement {
  const t = useT();
  const [tab, setTab] = useState<CompletedTab>("finished");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  // A host that cannot save the choice cannot show hidden rows again either,
  // so it lists them all.
  const canHide = Boolean(onSetHidden);

  const finished = useMemo(
    () =>
      campaigns.filter(
        (campaign) => campaign.section === "completed" && !(canHide && campaign.hidden),
      ),
    [campaigns, canHide],
  );
  const expired = useMemo(
    () =>
      campaigns.filter(
        (campaign) => campaign.section === "expired" && !(canHide && campaign.hidden),
      ),
    [campaigns, canHide],
  );
  const hiddenFinished = useMemo(
    () =>
      canHide
        ? campaigns.filter((campaign) => campaign.section === "completed" && campaign.hidden)
        : [],
    [campaigns, canHide],
  );
  const hiddenExpired = useMemo(
    () =>
      canHide
        ? campaigns.filter((campaign) => campaign.section === "expired" && campaign.hidden)
        : [],
    [campaigns, canHide],
  );
  const rows = tab === "finished" ? finished : expired;
  const hidden = tab === "finished" ? hiddenFinished : hiddenExpired;

  // A focus request can name a campaign in either list (the status strip links
  // to a campaign that may have finished since), so follow it to its tab.
  useEffect(() => {
    if (!focus) return;
    if (expired.some((campaign) => campaign.id === focus.id)) setTab("expired");
    else if (finished.some((campaign) => campaign.id === focus.id)) setTab("finished");
    else if (hiddenExpired.some((campaign) => campaign.id === focus.id)) {
      setTab("expired");
      setShowHidden(true);
    } else if (hiddenFinished.some((campaign) => campaign.id === focus.id)) {
      setTab("finished");
      setShowHidden(true);
    }
    setExpandedIds((current) => ({ ...current, [focus.id]: true }));
  }, [focus?.id, focus?.seq]);

  const card = (campaign: CampaignView, index: number) => (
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
        onToggleHidden={
          onSetHidden && isTerminalSection(campaign.section)
            ? () => void onSetHidden([campaign.id], !campaign.hidden)
            : undefined
        }
        terminal
      />
    </div>
  );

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
        {canHide && rows.length > 0 ? (
          <button
            type="button"
            data-completed-hide-all
            onClick={() =>
              void onSetHidden!(
                rows.map((campaign) => campaign.id),
                true,
              )
            }
            className={TEXT_ACTION_CLASS}
          >
            {t("completedHideAll")}
          </button>
        ) : null}
      </ViewToolbar>

      {rows.length === 0 ? (
        <EmptyPanel>
          {t(tab === "finished" ? "completedEmptyFinished" : "completedEmptyExpired")}
        </EmptyPanel>
      ) : (
        <div data-queue-group={tab} className="space-y-1">
          {rows.map(card)}
        </div>
      )}

      {canHide && hidden.length > 0 ? (
        <div data-queue-group="hidden" className="space-y-1">
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-completed-hidden-toggle
              aria-expanded={showHidden}
              onClick={() => setShowHidden((current) => !current)}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-dashed border-zinc-200 px-2.5 py-1.5 text-start text-[11px] text-zinc-500 hover:border-zinc-400 dark:border-zinc-700 dark:text-zinc-400"
            >
              <EyeOff size={12} className="shrink-0" />
              <span className="font-semibold text-zinc-700 dark:text-zinc-200">
                {t("completedHidden")}
              </span>
              <span className="ms-auto font-mono text-[10px] tabular">{hidden.length}</span>
              <ChevronRight
                size={12}
                className={cn("shrink-0 transition-transform", showHidden && "rotate-90")}
              />
            </button>
            {showHidden ? (
              <button
                type="button"
                data-completed-unhide-all
                onClick={() =>
                  void onSetHidden!(
                    hidden.map((campaign) => campaign.id),
                    false,
                  )
                }
                className={TEXT_ACTION_CLASS}
              >
                {t("completedUnhideAll")}
              </button>
            ) : null}
          </div>
          <AnimatePresence initial={false}>
            {showHidden ? (
              <div key="hidden-rows" className="lurk-reveal space-y-1">
                {hidden.map(card)}
              </div>
            ) : null}
          </AnimatePresence>
        </div>
      ) : null}
    </section>
  );
}
