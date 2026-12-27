import React, { useEffect, useRef, useState } from "react";
import { useSortable } from "@dnd-kit/react/sortable";
import { AnimatePresence } from "motion/react";
import {
  AlertTriangle,
  ArrowUp,
  Award,
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Flag,
  Gift,
  Hourglass,
  Link2,
  MousePointerClick,
  Pin,
  Plus,
  RotateCcw,
  SkipForward,
  Star,
  TimerOff,
  Trash2,
  Users,
} from "lucide-react";
import type {
  CampaignMode,
  CategorySelection,
  RewardFilter,
  RewardKind,
} from "@lurkloot/shared/models";
import {
  I18nContext,
  PopupRuntimeContext,
  RewardLaneContext,
  rewardLaneKey,
  SkippedRewardContext,
  SubscriptionMarkContext,
  useT,
} from "./context";
import {
  formatClockTime,
  formatCountdown,
  formatDateTime,
  formatMinutes,
  formatRelative,
  formatSpan,
  formatViewers,
} from "./format";
import { campaignStats, campaignTimeline } from "./viewModels";
import type { CampaignTimeline, CampaignView, GameItem, RewardView, TFunction } from "./types";
import {
  DragHandle,
  ImageWithFallback,
  ProgressBar,
  RankInput,
  cn,
  preventNativeDrag,
} from "./primitives";
import { Menu } from "@base-ui/react/menu";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
import { Tip } from "./tooltip";
import { listFormat } from "./intlFormat";

/** Cards start collapsed; only a campaign that is actively being farmed is worth
 * opening on mount. Anything else (completed, upcoming, merely first) would bury
 * the list under a reward grid the user did not ask for. */
export function initialExpandedIds(campaigns: CampaignView[]): Record<string, boolean> {
  const farmingId = farmingCampaignId(campaigns);
  return farmingId ? { [farmingId]: true } : {};
}

function farmingCampaignId(campaigns: CampaignView[]): string | undefined {
  return campaigns.find(
    (campaign) => campaign.lifecycle !== "finished" && Boolean(campaign.farmingChannel),
  )?.id;
}

export function SortableCampaign(
  props: Omit<CampaignCardProps, "dragHandle" | "dimmed" | "isOverlay"> & { rank?: number },
) {
  // The new dnd-kit animates the real element, so there is no DragOverlay copy
  // and no transform/transition to apply by hand.
  const t = useT();
  const { ref, handleRef, isDragging } = useSortable({ id: props.campaign.id, index: props.index });
  return (
    <div
      ref={ref}
      data-campaign-id={props.campaign.id}
      data-campaign-rank={String(props.rank ?? props.index + 1)}
      onDragStart={preventNativeDrag}
    >
      <CampaignCard
        {...props}
        dimmed={isDragging}
        dragHandle={
          <DragHandle handleRef={handleRef} label={t("reorderItem", props.campaign.title)} />
        }
      />
    </div>
  );
}

export type CampaignCardProps = {
  campaign: CampaignView;
  index: number;
  anyFarming: boolean;
  game: GameItem;
  expanded: boolean;
  refreshing: boolean;
  onToggle(): void;
  onRefreshCampaign(id: string): void | Promise<void>;
  onToggleExclude?(id: string): void | Promise<void>;
  // "picked" adds the Farm button. Only the queue passes these: a campaign that
  // is over has nothing left to choose.
  campaignMode?: CampaignMode;
  onTogglePick?(id: string): void | Promise<void>;
  dragHandle?: React.ReactNode;
  isOverlay?: boolean;
  dimmed?: boolean;
  rankCount?: number;
  onRankMove?: (toIndex: number) => void;
  fix?: { label: string; onClick(): void };
  terminal?: boolean;
  pinned?: boolean;
  onPin?: () => void;
  // Removes a finished or expired campaign for good. Only Completed passes it.
  onRemove?: () => void;
  // Why the ranking put this row where it is, shown among the facts. Only the
  // queue passes it: nothing else on screen is ranked.
  rankReason?: string;
  onToggleFavouriteCategory?(category: CategorySelection): void | Promise<void>;
  onToggleBlockedCategory?(category: CategorySelection): void | Promise<void>;
  // The platform's reward filter, which a skipped row's reason names. Only the
  // queue passes it: no other view shows a filter miss.
  rewardFilter?: RewardFilter;
};

type Rejection = NonNullable<CampaignView["farmingRejection"]>;
const NO_REWARD_FILTER: RewardFilter = {
  kinds: [],
  subscriptions: "include",
  pinnedKinds: [],
  favouriteKinds: [],
};

const ROW_TEXT_BUTTON_CLASS =
  "shrink-0 rounded-md border border-zinc-300 px-2 py-0.5 text-meta font-semibold text-zinc-800 hover:bg-[var(--ink-soft)] dark:border-zinc-700 dark:text-zinc-100";

const rowToggleClass = (on: boolean): string =>
  cn(
    "grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors",
    on
      ? "bg-[var(--ink-soft)] text-[var(--ink-text)]"
      : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200",
  );

/** One campaign. Collapsed, a row: rank, name, progress, when it ends, a pin.
 * Opened, everything about it and everything that can be done to it, so no
 * action hides behind a menu: the rewards on a sliding row, the facts that
 * explain its place, and the actions — with Exclude asking whether it means
 * this campaign or its whole game. */
export function CampaignCard({
  campaign,
  index,
  anyFarming,
  game,
  expanded,
  refreshing,
  onToggle,
  onRefreshCampaign,
  onToggleExclude,
  campaignMode = "all",
  onTogglePick,
  dragHandle,
  isOverlay = false,
  dimmed = false,
  rankCount,
  onRankMove,
  fix,
  terminal = false,
  pinned,
  onPin,
  onRemove,
  rankReason,
  onToggleFavouriteCategory,
  onToggleBlockedCategory,
  rewardFilter = NO_REWARD_FILTER,
}: CampaignCardProps) {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const runtime = React.useContext(PopupRuntimeContext);
  const toggleSubscriptionMark = React.useContext(SubscriptionMarkContext);
  const skippedRewards = React.useContext(SkippedRewardContext);
  const stats = campaignStats(campaign);
  const timeline = campaignTimeline(campaign);
  // `terminal` is "this campaign is over": the Completed view renders expired
  // rows exactly like finished ones — one state, no rank, no rail, no warning.
  // An expired campaign is over wherever it is shown, search results included.
  const finished =
    terminal || campaign.lifecycle === "finished" || campaign.lifecycle === "expired";
  const expired = campaign.lifecycle === "expired";
  const isFarming = !terminal && Boolean(campaign.farmingChannel);
  // Only watch rewards are farmed by watching: a subscription-only campaign the
  // session happens to point at is not "farming".
  const farmingNow = isFarming && campaign.hasWatchRewards;
  const upcoming = !finished && campaign.status === "upcoming";
  const farmingRejection = isFarming || finished ? undefined : campaign.farmingRejection;
  // A skip names the kinds of the campaign's own Queue group (#932).
  const campaignFilter = campaign.rewardFilter ?? rewardFilter;
  // Awaiting a pick is a choice, not a problem: the group and the Farm button say it.
  const farmingRejectionMessage =
    farmingRejection && farmingRejection.code !== "not_picked"
      ? campaignRejectionMessage(farmingRejection, campaignFilter, t, locale)
      : undefined;
  // Fixing the first reason is not always enough (#677): say what comes next,
  // so a fix that leaves the campaign skipped does not look like it failed.
  const nextBlocker = farmingRejection ? campaign.laterBlockers?.[0] : undefined;
  const nextBlockerMessage = nextBlocker
    ? t("campaignRejectionThen", campaignRejectionMessage(nextBlocker, campaignFilter, t, locale))
    : undefined;
  const emphasized = !finished && (isFarming || (!anyFarming && index === 0 && !farmingRejection));
  const showsWatchProgress = stats.kind === "watch" || stats.kind === "mixed";
  const rewardKinds = campaign.rewardKinds ?? [];
  // The kind the reward type order ranked it by, where that order ranks it: a
  // queued campaign below the pins and favourites.
  const rankedKind =
    campaign.section === "queue"
    && (campaign.rankTier === "strategy" || campaign.rankTier === "unlinked")
      ? campaign.rewardOrderKind
      : undefined;
  const endsAt = Date.parse(campaign.ends);
  const endsSoon =
    !finished && !upcoming && !Number.isNaN(endsAt) && endsAt - Date.now() < 12 * 3_600_000;
  const claimGuidance = campaign.rewards.find((reward) => reward.claimGuidance)?.claimGuidance;
  const category = campaign.category;
  const canExclude = Boolean(onToggleExclude) && campaign.hasWatchRewards && !finished;
  // One with only a reward to claim waits for a pick too, so it needs the button.
  const canPick =
    campaignMode === "picked"
    && Boolean(onTogglePick)
    && !finished
    && (campaign.hasWatchRewards
      || campaign.picked
      || campaign.farmingRejection?.code === "not_picked");
  // While every campaign is farmed, an excluded card's fix already undoes it.
  const showQuickExclude = canExclude && (canPick || !campaign.excluded || !fix);
  const canBlock = Boolean(onToggleBlockedCategory && category) && !finished;
  const rewardsLabel = t("campaignRewardsProgress", [
    String(stats.completed),
    String(stats.totalRewards),
  ]);
  const schedule = scheduleHint(campaign, t, locale);
  const deadline: { tone: DeadlineTone; label: string; hint?: string } | undefined = finished
    ? {
        tone: expired ? "muted" : "done",
        label: t(expired ? "expiredPill" : "finished"),
        hint: schedule,
      }
    : upcoming
      ? { tone: "muted", label: startsLabel(campaign.starts, t), hint: schedule }
      : (() => {
          const label = timeLeftLabel(campaign.ends, t);
          return label ? { tone: endsSoon ? "hot" : "muted", label, hint: schedule } : undefined;
        })();
  // Watching still needed for every reward, set against the time the campaign
  // has left to run. When it cannot all fit, the row says so and the bar marks
  // how far the viewing can get before the end.
  const watchLeft =
    !finished && timeline && timeline.remainingMinutes > 0 ? timeline.remainingMinutes : undefined;
  const startsAt = Date.parse(campaign.starts);
  const windowStart =
    upcoming && !Number.isNaN(startsAt) ? Math.max(Date.now(), startsAt) : Date.now();
  const minutesToEnd = Number.isNaN(endsAt)
    ? undefined
    : Math.max(0, (endsAt - windowStart) / 60_000);
  const outOfTime =
    watchLeft !== undefined && minutesToEnd !== undefined && watchLeft > minutesToEnd;
  // When the campaign being farmed should be done: now plus the watch time
  // left. Recalculate when farming starts or the watch time changes, not as the
  // clock runs, so while the platform is slow to credit watching the estimate
  // stays put, and it moves once the credit comes in. None when the watching
  // cannot fit before the end: the watch time already warns of that.
  const estimatedCompletion = React.useMemo(
    () => (farmingNow && watchLeft !== undefined ? Date.now() + watchLeft * 60_000 : undefined),
    [farmingNow, watchLeft],
  );
  const showEstimate = estimatedCompletion !== undefined && !outOfTime;
  // The watch time as words: what is left, against the whole when some of it is
  // done, and whether it still fits before the end.
  const watchTimeValue = stats.complete
    ? t("done")
    : timeline && timeline.remainingMinutes > 0
      ? timeline.remainingMinutes < timeline.totalMinutes
        ? t("watchTimeLeftValue", formatMinutes(timeline.remainingMinutes))
        : t("watchTimeNeeded", formatMinutes(timeline.totalMinutes))
      : t("subscriptionProgressUnknown");
  const watchTimeDetail = outOfTime
    ? t("insufficientTimeRemaining")
    : !stats.complete && timeline && timeline.remainingMinutes < timeline.totalMinutes
      ? t("watchTimeOfTotal", formatMinutes(timeline.totalMinutes))
      : undefined;
  const reachable =
    outOfTime && timeline
      ? (timeline.totalMinutes - timeline.remainingMinutes + minutesToEnd!) / timeline.totalMinutes
      : undefined;
  // States that used to be pills, now icons after the title. The expanded card
  // lists the same states in words (a rejection has its own banner there).
  const notices: CampaignFlag[] = finished
    ? []
    : [
        ...(!campaign.linked
          ? [
              {
                key: "not-linked",
                tone: "danger",
                icon: <Link2 size={12} />,
                label: t("notLinked"),
              } as const,
            ]
          : []),
        ...(campaign.hasSubscriptionRewards
          ? [
              {
                key: "subscription",
                tone: "muted",
                icon: <Users size={12} />,
                label: t("subscriptionRequired"),
              } as const,
            ]
          : []),
        ...(stats.kind === "action"
          ? [
              {
                key: "action",
                tone: "muted",
                icon: <MousePointerClick size={12} />,
                label: t("actionRequired"),
              } as const,
            ]
          : []),
        ...(campaign.setAsideUntil && !farmingRejection
          ? [
              {
                key: "set-aside",
                tone: "warning",
                icon: <TimerOff size={12} />,
                // It is only farmed meanwhile when nothing else can be.
                label: farmingNow
                  ? t("campaignSetAsideFarming")
                  : t(
                      "campaignSetAside",
                      formatClockTime(Date.parse(campaign.setAsideUntil), locale),
                    ),
              } as const,
            ]
          : []),
        ...(campaign.excluded && campaign.hasWatchRewards
          ? [
              {
                key: "excluded",
                tone: "muted",
                icon: <Ban size={12} />,
                label: t("excluded"),
              } as const,
            ]
          : []),
      ];
  // A subscription-only card already heads its panel with the same words.
  const expandedNotices =
    stats.kind === "subscription"
      ? notices.filter((notice) => notice.key !== "subscription")
      : notices;
  const flags: CampaignFlag[] = farmingRejectionMessage
    ? [
        ...notices,
        {
          key: "rejected",
          tone: "warning",
          icon: <AlertTriangle size={12} />,
          label: farmingRejectionMessage,
        },
      ]
    : notices;

  return (
    <article
      data-ui="campaign"
      data-emphasized={emphasized || undefined}
      className={cn(
        "overflow-hidden rounded-[10px] border bg-white transition-shadow dark:bg-zinc-900",
        emphasized ? "border-[var(--ink)]" : "border-zinc-200 dark:border-zinc-800",
        finished && "bg-zinc-50/60 dark:bg-zinc-900/60",
        farmingRejection && "border-dashed bg-transparent dark:bg-transparent",
        isOverlay && "shadow-2xl shadow-black/25",
        dimmed && "opacity-40",
      )}
    >
      <div className="relative flex items-stretch">
        {/* Drag rail doubles as the priority column: grip and rank share a
            16px column centered in the rail so the number is a caption of the
            handle, not full-rail text. Only pins can be dragged, so a row
            without a handle shows its rank alone rather than a grip that
            would promise a drag it cannot do. */}
        {!finished ? (
          <div className="flex w-7 shrink-0 items-center justify-center">
            <div className="flex w-4 flex-col items-center gap-0.5">
              {dragHandle}
              <RankInput
                index={index}
                count={rankCount ?? 0}
                label={campaign.title}
                onMove={onRankMove}
                size="rail"
              />
            </div>
          </div>
        ) : null}
        {/* Full-area toggle behind the content, so the row's own buttons can
            sit on top of it without nesting a button inside a button. */}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={campaign.title}
          className={cn(
            "absolute inset-y-0 end-0 z-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]",
            finished ? "start-0" : "start-7",
          )}
        />
        <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-2.5 px-1.5 py-2">
          {/* The thumbnail takes the pointer so it can show its zoom; a click on
              it still toggles the row, like the rest of the row's content. */}
          <div
            onClick={onToggle}
            data-ui="thumbnail"
            className="pointer-events-auto relative flex h-9 w-9 shrink-0 items-end overflow-hidden rounded-lg shadow-inner"
          >
            <ImageWithFallback
              src={campaign.imageUrl}
              alt={campaign.title}
              fit="cover"
              zoom
              fallback={
                <div
                  className={cn(
                    "flex h-full w-full items-end bg-gradient-to-br p-1.5",
                    campaign.tint,
                  )}
                >
                  <span className="text-body font-black leading-none tracking-normal text-white drop-shadow">
                    {campaign.thumbnail}
                  </span>
                </div>
              }
            />
          </div>
          <div className="min-w-0 flex-1">
            {/* The title keeps the line to itself but for small state icons
                right after it: each names its state in a tooltip, and the
                expanded card spells it out. */}
            <div className="flex min-w-0 items-center gap-1">
              {campaign.favourited && !finished ? (
                <Star
                  size={11}
                  aria-label={t("campaignFavouriteOn", game.name)}
                  className="shrink-0 fill-current text-amber-500 dark:text-amber-400"
                />
              ) : null}
              <span
                data-ui="campaign-title"
                className="min-w-0 truncate-heading text-title font-semibold leading-tight text-zinc-900 dark:text-zinc-50"
              >
                {campaign.title}
              </span>
              {flags.map((flag) => (
                <Tip key={flag.key} label={flag.label}>
                  <span
                    data-campaign-flag={flag.key}
                    {...(flag.key === "rejected" ? { "data-farming-rejection-indicator": "" } : {})}
                    role="img"
                    aria-label={flag.label}
                    // The content layer lets clicks through to the row's
                    // toggle; a flag takes the pointer for its tooltip, so it
                    // does the toggle's job itself.
                    onClick={onToggle}
                    className={cn(
                      "pointer-events-auto inline-flex shrink-0 p-px",
                      FLAG_TONE[flag.tone],
                    )}
                  >
                    {flag.icon}
                  </span>
                </Tip>
              ))}
            </div>
            {/* The row's facts, then the estimate where the campaign is farmed.
                The estimate takes a line of its own when the row has no room
                for it, rather than squeezing the game name: the row breaks
                before it, and the outer box's negative start margin hides the
                separator it then starts its line with. */}
            <div className="mt-0.5 -ms-4 flex min-w-0 flex-wrap items-center gap-y-0.5 overflow-hidden text-body leading-tight text-zinc-500 dark:text-zinc-400">
              <div className="flex min-w-0 flex-initial items-center gap-1.5 ps-4">
                <span className="min-w-0 truncate">{game.name}</span>
                {!timeline || finished ? (
                  <>
                    <span aria-hidden className="text-zinc-300 dark:text-zinc-600">
                      ·
                    </span>
                    <span className="shrink-0 tabular">{rewardsLabel}</span>
                  </>
                ) : null}
                {deadline ? (
                  <>
                    <span aria-hidden className="text-zinc-300 dark:text-zinc-600">
                      ·
                    </span>
                    <Deadline
                      tone={deadline.tone}
                      label={deadline.label}
                      hint={deadline.hint}
                      onClick={onToggle}
                    />
                  </>
                ) : null}
                {watchLeft !== undefined ? (
                  <>
                    <span aria-hidden className="text-zinc-300 dark:text-zinc-600">
                      ·
                    </span>
                    <RowFact
                      attribute="data-campaign-watch-left"
                      icon={<Hourglass size={10} aria-hidden="true" />}
                      label={t("watchToGo", formatMinutes(watchLeft))}
                      hint={[
                        `${t("campaignFactWatchTime")}: ${watchTimeValue}`,
                        ...(watchTimeDetail ? [watchTimeDetail] : []),
                      ].join("\n")}
                      className={
                        outOfTime ? "font-medium text-amber-600 dark:text-amber-400" : undefined
                      }
                      onClick={onToggle}
                    />
                  </>
                ) : null}
              </div>
              {showEstimate ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 ps-1.5">
                  <span aria-hidden className="w-1 text-center text-zinc-300 dark:text-zinc-600">
                    ·
                  </span>
                  <RowFact
                    attribute="data-campaign-estimated-completion"
                    icon={<Flag size={10} aria-hidden="true" />}
                    label={t("estimatedCompletion", formatClockTime(estimatedCompletion, locale))}
                    hint={[
                      formatDateTime(new Date(estimatedCompletion).toISOString(), locale),
                      t("estimatedCompletionHint"),
                    ].join("\n")}
                    onClick={onToggle}
                  />
                </span>
              ) : null}
            </div>
            {timeline && !finished ? (
              <CampaignProgress
                timeline={timeline}
                reachable={reachable}
                rewardsLabel={rewardsLabel}
                onClick={onToggle}
              />
            ) : null}
          </div>
          <div className="pointer-events-auto flex shrink-0 items-center gap-1">
            {fix ? (
              <button
                type="button"
                data-queue-fix
                onClick={(event) => {
                  event.stopPropagation();
                  fix.onClick();
                }}
                title={fix.label}
                className={cn(ROW_TEXT_BUTTON_CLASS, "max-w-28 truncate")}
              >
                {fix.label}
              </button>
            ) : null}
            {canPick ? (
              <Tip label={t(campaign.picked ? "campaignFarmUndo" : "campaignFarmHint")}>
                <button
                  type="button"
                  data-campaign-farm
                  aria-pressed={Boolean(campaign.picked)}
                  aria-label={t("campaignFarmHint")}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onTogglePick!(campaign.id);
                  }}
                  className={
                    campaign.picked || fix
                      ? rowToggleClass(Boolean(campaign.picked))
                      : ROW_TEXT_BUTTON_CLASS
                  }
                >
                  {campaign.picked ? (
                    <Check size={14} aria-hidden="true" />
                  ) : fix ? (
                    // The fix already takes the room for words.
                    <Plus size={14} aria-hidden="true" />
                  ) : (
                    t("campaignFarm")
                  )}
                </button>
              </Tip>
            ) : null}
            {showQuickExclude ? (
              <Tip
                label={t(campaign.excluded ? "campaignExcludeQuickUndo" : "campaignExcludeQuick")}
              >
                <button
                  type="button"
                  data-campaign-exclude-quick
                  aria-pressed={campaign.excluded}
                  aria-label={t("campaignExcludeQuick")}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onToggleExclude!(campaign.id);
                  }}
                  className={rowToggleClass(campaign.excluded)}
                >
                  <Ban size={13} aria-hidden="true" />
                </button>
              </Tip>
            ) : null}
            {onPin ? (
              <Tip label={t(pinned ? "queueUnpin" : "queueFixPin")}>
                <button
                  type="button"
                  data-queue-pin
                  aria-pressed={Boolean(pinned)}
                  aria-label={t(pinned ? "queueUnpin" : "queueFixPin")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onPin();
                  }}
                  className={cn(
                    "grid h-6 w-6 place-items-center rounded-md transition-colors",
                    pinned
                      ? "text-[var(--ink-text)]"
                      : "text-zinc-300 hover:bg-zinc-100 hover:text-zinc-600 dark:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300",
                  )}
                >
                  <Pin size={13} fill={pinned ? "currentColor" : "none"} />
                </button>
              </Tip>
            ) : null}
            {onRemove ? (
              <Tip label={t("completedRemove")}>
                <button
                  type="button"
                  data-completed-remove
                  aria-label={t("completedRemove")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemove();
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:text-zinc-500 dark:hover:bg-red-950/40 dark:hover:text-red-300"
                >
                  <Trash2 size={13} />
                </button>
              </Tip>
            ) : null}
            {/* The chevron opens and closes the card like the row itself does.
                It sits among the row's own controls, which take their clicks,
                so it has to be a button rather than a picture of one. The
                row's full-area toggle already names the action for assistive
                technology, so this duplicate stays out of the tab order.
                Rotated with CSS: a motion element per card made every list
                mount pay for Motion's scroll measurement. */}
            <Tip label={t(expanded ? "campaignHideDetails" : "campaignShowDetails")}>
              <button
                type="button"
                data-campaign-chevron
                tabIndex={-1}
                aria-hidden
                onClick={(event) => {
                  event.stopPropagation();
                  onToggle();
                }}
                className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 rtl:-scale-x-100 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <ChevronRight
                  size={15}
                  className={cn(
                    "transition-transform duration-200 motion-reduce:transition-none",
                    expanded && "rotate-90",
                  )}
                />
              </button>
            </Tip>
          </div>
        </div>
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <div className="lurk-reveal">
            <div className="space-y-2.5 border-t border-zinc-100 p-2.5 dark:border-zinc-800">
              {farmingRejectionMessage ? (
                <div className="flex items-center gap-2 rounded-lg border border-amber-300/70 bg-amber-50 px-2 py-1.5 text-body text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    {farmingRejectionMessage}
                    {nextBlockerMessage ? (
                      <span data-campaign-next-blocker className="block opacity-80">
                        {nextBlockerMessage}
                      </span>
                    ) : null}
                  </span>
                  {fix ? (
                    <button
                      type="button"
                      onClick={fix.onClick}
                      className="shrink-0 rounded-md border border-current px-2 py-0.5 text-meta font-semibold hover:bg-amber-100 dark:hover:bg-amber-500/20"
                    >
                      {fix.label}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {expandedNotices.length > 0 ? (
                <ul data-campaign-notices className="space-y-1">
                  {expandedNotices.map((notice) => (
                    <li
                      key={notice.key}
                      className={cn(
                        "flex min-h-5 items-center gap-1.5 text-body font-medium",
                        FLAG_TONE[notice.tone],
                      )}
                    >
                      <span className="flex shrink-0">{notice.icon}</span>
                      <span className="min-w-0 flex-1">{notice.label}</span>
                      {notice.key === "not-linked" && campaign.linkUrl ? (
                        <a
                          href={campaign.linkUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(event) => event.stopPropagation()}
                          className="flex shrink-0 items-center gap-1 rounded-md border border-current px-2 py-0.5 text-meta font-semibold outline-none hover:bg-red-50 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:hover:bg-red-500/10"
                        >
                          {t("linkAccount")}
                          <ExternalLink size={10} className="opacity-70" />
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {stats.kind === "subscription" ? (
                <div className="flex items-start justify-between gap-2 rounded-xl border border-zinc-100 bg-zinc-50/70 p-2.5 dark:border-zinc-800 dark:bg-zinc-800/40">
                  <div className="min-w-0">
                    <div className="text-body font-semibold text-zinc-700 dark:text-zinc-200">
                      {t("subscriptionRequired")}
                    </div>
                    <div className="mt-0.5 text-meta text-zinc-500 dark:text-zinc-400">
                      {t("notEarnableByWatching")}
                    </div>
                  </div>
                  <div className="shrink-0 text-end">
                    <div
                      className="text-label leading-4 font-semibold tabular"
                      style={{ color: "var(--accent-text)" }}
                    >
                      {stats.completed}/{stats.totalRewards}
                    </div>
                    <div className="mt-0.5 text-micro font-medium uppercase text-zinc-400 dark:text-zinc-500">
                      {t("subscriptionRewards")}
                    </div>
                    <div className="mt-1 text-meta text-zinc-500 dark:text-zinc-400">
                      {stats.complete ? t("complete") : t("subscriptionProgressUnknown")}
                    </div>
                  </div>
                </div>
              ) : null}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="flex items-center gap-1 text-body font-semibold text-zinc-700 dark:text-zinc-200">
                    <Gift size={12} className="text-zinc-400 dark:text-zinc-500" /> {t("rewards")}
                  </span>
                  <span className="font-mono text-body font-semibold text-zinc-500 tabular dark:text-zinc-400">
                    {stats.completed}/{stats.totalRewards}
                  </span>
                </div>
                <RewardCarousel
                  rewards={campaign.rewards}
                  missed={expired}
                  onToggleSubscriptionMark={
                    toggleSubscriptionMark
                      ? (rewardId) => toggleSubscriptionMark(campaign.id, rewardId)
                      : undefined
                  }
                  onToggleSkip={
                    skippedRewards
                      ? (rewardId) =>
                          skippedRewards.toggle(
                            { id: campaign.id, endsAt: campaign.ends || undefined },
                            rewardId,
                          )
                      : undefined
                  }
                />
              </div>
              {/* When the campaign runs, how much watching it still takes and
                  what kinds of rewards it has, side by side: each boundary as a
                  date with its distance from now under it, so no countdown can
                  be read as the other. Then where it is watched, what comes
                  next and why it ranks here. See CAMPAIGN_FACT_GRID. */}
              <div className="@container">
                <div data-campaign-facts className={CAMPAIGN_FACT_GRID}>
                  <div data-campaign-times className={cn(CAMPAIGN_FACT_ROW, CAMPAIGN_FACT_TOP_ROW)}>
                    {Number.isNaN(startsAt) ? null : (
                      <Fact
                        label={t(
                          startsAt > Date.now() ? "campaignFactStarts" : "campaignFactStarted",
                        )}
                        value={formatDateTime(campaign.starts, locale)}
                        detail={formatRelative(campaign.starts, t)}
                      />
                    )}
                    {Number.isNaN(endsAt) ? null : (
                      <Fact
                        label={t(endsAt > Date.now() ? "campaignFactEnds" : "campaignFactEnded")}
                        value={formatDateTime(campaign.ends, locale)}
                        detail={formatRelative(campaign.ends, t)}
                        tone={endsSoon ? "warning" : undefined}
                      />
                    )}
                    {!finished && showsWatchProgress ? (
                      <Fact
                        label={t("campaignFactWatchTime")}
                        value={watchTimeValue}
                        detail={watchTimeDetail}
                        tone={outOfTime ? "warning" : undefined}
                      />
                    ) : null}
                    {rewardKinds.length > 0 ? (
                      <Fact
                        label={t(
                          rewardKinds.length === 1
                            ? "campaignFactRewardType"
                            : "campaignFactRewardTypes",
                        )}
                      >
                        {/* One kind per line, in the reward type order. The kind
                        the order ranked the campaign by is marked, so "Reward
                        type prioritized" under Why this rank points here. */}
                        <span className="flex flex-col">
                          {rewardKinds.map(({ kind, count }) => (
                            <span
                              key={kind}
                              data-campaign-reward-kind={kind}
                              className="inline-flex items-center gap-1"
                            >
                              {t(count === 1 ? REWARD_KIND_ONE_KEYS[kind] : REWARD_KIND_KEYS[kind])}
                              {kind === rankedKind ? (
                                <Tip label={t("rankReasonRewardType")}>
                                  <span
                                    data-campaign-reward-kind-prioritized
                                    role="img"
                                    aria-label={t("rankReasonRewardType")}
                                    className="inline-flex"
                                    style={{ color: "var(--accent-text)" }}
                                  >
                                    <ArrowUp size={12} strokeWidth={2.5} aria-hidden />
                                  </span>
                                </Tip>
                              ) : null}
                            </span>
                          ))}
                        </span>
                      </Fact>
                    ) : null}
                  </div>
                  <div className={cn(CAMPAIGN_FACT_ROW, CAMPAIGN_FACT_BOTTOM_ROW)}>
                    {!finished && farmingNow && campaign.farmingChannel ? (
                      <Fact label={t("campaignFactWatching")}>
                        {campaign.farmingChannel.url ? (
                          <a
                            href={campaign.farmingChannel.url}
                            target="_blank"
                            rel="noreferrer"
                            className="font-semibold text-zinc-900 underline decoration-zinc-300 decoration-1 underline-offset-2 hover:decoration-current dark:text-zinc-50 dark:decoration-zinc-600"
                          >
                            {campaign.farmingChannel.name}
                          </a>
                        ) : (
                          campaign.farmingChannel.name
                        )}
                        {campaign.farmingChannel.viewers != null ? (
                          <span className="text-zinc-500 dark:text-zinc-400">
                            {" "}
                            · {t("viewerCount", formatViewers(campaign.farmingChannel.viewers))}
                          </span>
                        ) : null}
                      </Fact>
                    ) : !finished ? (
                      <Fact label={t("campaignFactChannels")}>
                        <CampaignChannels campaign={campaign} />
                      </Fact>
                    ) : null}
                    {!finished
                    && !stats.complete
                    && stats.nextReward
                    && stats.nextRewardRemaining != null ? (
                      <Fact
                        label={t("campaignFactNextReward")}
                        value={`${stats.nextReward.name} · ${formatMinutes(stats.nextRewardRemaining)} ${t("left").toLowerCase()}`}
                      />
                    ) : null}
                    {rankReason ? (
                      <Fact label={t("campaignFactWhyRank")} value={rankReason} />
                    ) : null}
                  </div>
                </div>
              </div>
              {campaign.laneChoices && !finished ? (
                <LanePicker campaignId={campaign.id} choices={campaign.laneChoices} />
              ) : null}
              {claimGuidance ? (
                <div className="rounded-lg border border-amber-300/70 bg-amber-50 px-2 py-1.5 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                  <div className="flex items-center gap-1.5 text-body font-medium">
                    <Link2 size={12} className="shrink-0" />
                    <span>{t("externalGameAccountRequired")}</span>
                  </div>
                  <button
                    type="button"
                    data-claim-link
                    onClick={() => runtime?.adapter.openLink(claimGuidance.url)}
                    className="mt-1 flex w-full items-center gap-1.5 rounded-md border border-amber-300/70 bg-white/60 px-2 py-1 text-body font-medium outline-none transition-colors hover:border-amber-400 hover:bg-white focus-visible:ring-2 focus-visible:ring-amber-400 dark:border-amber-500/30 dark:bg-amber-950/20 dark:hover:bg-amber-950/40"
                  >
                    <span>{t("linkExternalGameAccount")}</span>
                    <ExternalLink size={11} className="ms-auto shrink-0 opacity-70" />
                  </button>
                </div>
              ) : null}
              <CampaignActions
                campaign={campaign}
                gameName={category?.name ?? game.name}
                finished={finished}
                refreshing={refreshing}
                pinned={pinned}
                onPin={onPin}
                onRefresh={
                  campaign.hasSubscriptionRewards
                    ? () => void onRefreshCampaign(campaign.id)
                    : undefined
                }
                onFavourite={
                  onToggleFavouriteCategory && category && !finished
                    ? () => void onToggleFavouriteCategory(category)
                    : undefined
                }
                onExclude={canExclude ? () => void onToggleExclude!(campaign.id) : undefined}
                onBlock={canBlock ? () => void onToggleBlockedCategory!(category!) : undefined}
              />
            </div>
          </div>
        )}
      </AnimatePresence>
    </article>
  );
}

// The collapsed row's deadline. A campaign with no end carries no deadline at
// all rather than "later left", and one whose end has passed says so until the
// next refresh marks it expired.
function timeLeftLabel(ends: string, t: TFunction): string | undefined {
  const at = Date.parse(ends);
  if (Number.isNaN(at)) return undefined;
  if (at <= Date.now()) return t("ended");
  return t("endsIn", formatCountdown(ends, t));
}

// The row's tooltip: both boundaries with their dates and distances from now,
// one per line, then how long the campaign runs.
function scheduleHint(campaign: CampaignView, t: TFunction, locale: string): string | undefined {
  const startsAt = Date.parse(campaign.starts);
  const endsAt = Date.parse(campaign.ends);
  const now = Date.now();
  const lines = [
    ...(Number.isNaN(startsAt)
      ? []
      : [
          `${t(startsAt > now ? "campaignFactStarts" : "campaignFactStarted")}: ${formatDateTime(campaign.starts, locale)} (${formatRelative(campaign.starts, t)})`,
        ]),
    ...(Number.isNaN(endsAt)
      ? []
      : [
          `${t(endsAt > now ? "campaignFactEnds" : "campaignFactEnded")}: ${formatDateTime(campaign.ends, locale)} (${formatRelative(campaign.ends, t)})`,
        ]),
    ...(!Number.isNaN(startsAt) && !Number.isNaN(endsAt) && endsAt > startsAt
      ? [t("campaignLasts", formatSpan(endsAt - startsAt))]
      : []),
  ];
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function startsLabel(starts: string, t: TFunction): string {
  const at = Date.parse(starts);
  return Number.isNaN(at) || at <= Date.now()
    ? t("upcomingPill")
    : t("startsIn", formatCountdown(starts, t));
}

type DeadlineTone = "hot" | "done" | "muted";

// The row's time line: how long is left, when it starts, or how it ended.
function Deadline({
  tone,
  label,
  hint,
  onClick,
}: {
  tone: DeadlineTone;
  label: string;
  hint?: string;
  onClick(): void;
}): React.ReactElement {
  return (
    <RowFact
      attribute="data-campaign-status"
      value={tone}
      icon={
        tone === "done" ? (
          <Check size={10} aria-hidden="true" />
        ) : (
          <Clock size={10} aria-hidden="true" />
        )
      }
      label={label}
      hint={hint}
      className={cn(
        tone === "hot" && "font-medium text-amber-600 dark:text-amber-400",
        tone === "done" && "font-medium text-[var(--ink-text)]",
      )}
      onClick={onClick}
    />
  );
}

// A short value on the row's second line, explained by its tooltip. With a
// tooltip it takes the pointer, so it passes clicks on to the row toggle.
function RowFact({
  attribute,
  value = "",
  icon,
  label,
  hint,
  className,
  onClick,
}: {
  attribute: string;
  value?: string;
  icon: React.ReactElement;
  label: string;
  hint?: string;
  className?: string;
  onClick(): void;
}): React.ReactElement {
  return (
    <Tip label={hint}>
      <span
        {...{ [attribute]: value }}
        onClick={hint ? onClick : undefined}
        className={cn(
          "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap tabular",
          hint && "pointer-events-auto",
          className,
        )}
      >
        {icon}
        {label}
      </span>
    </Tip>
  );
}

type CampaignFlag = {
  key: string;
  tone: keyof typeof FLAG_TONE;
  icon: React.ReactElement;
  label: string;
};

const FLAG_TONE = {
  danger: "text-red-600 dark:text-red-400",
  warning: "text-amber-600 dark:text-amber-400",
  muted: "text-zinc-500 dark:text-zinc-400",
} as const;

/** The campaign's watch progress on one bar, with a small tick where each watch
 * reward becomes claimable. Ticks the viewing has passed turn solid. Positions
 * are logical, so the bar fills from the right in a right-to-left locale. */
function CampaignProgress({
  timeline,
  reachable,
  rewardsLabel,
  onClick,
}: {
  timeline: CampaignTimeline;
  reachable?: number;
  rewardsLabel: string;
  onClick(): void;
}): React.ReactElement {
  // Rounded down, so the row never says 100% before the last reward is due.
  const percent = timeline.progress >= 1 ? 100 : Math.floor(timeline.progress * 100);
  return (
    <Tip label={rewardsLabel}>
      <div
        data-campaign-progress={percent}
        role="img"
        aria-label={`${rewardsLabel} · ${percent}%`}
        // Takes the pointer for its tooltip, so it passes the click on to the
        // row toggle the content layer otherwise lets it reach.
        onClick={onClick}
        className="pointer-events-auto mt-1 flex items-center gap-2"
      >
        <div className="relative h-[11px] min-w-0 flex-1">
          <span
            data-ui="progress-track"
            className="absolute inset-x-0 top-[3px] h-[5px] rounded-full bg-zinc-200 dark:bg-zinc-800"
          />
          {/* What the campaign ends before the viewing can reach. */}
          {reachable !== undefined ? (
            <span
              data-campaign-out-of-time
              className="absolute end-0 top-[3px] h-[5px] rounded-e-full bg-amber-500/30"
              style={{ insetInlineStart: `${reachable * 100}%` }}
            />
          ) : null}
          <span
            data-ui="progress-fill"
            data-started={timeline.progress > 0 || undefined}
            className="absolute start-0 top-[3px] h-[5px] rounded-full bg-[var(--ink)]"
            style={{ width: `${timeline.progress * 100}%` }}
          />
          {timeline.markers.map((marker) => (
            <span
              key={marker.id}
              data-reward-marker={
                marker.reached
                  ? "reached"
                  : reachable !== undefined && marker.at > reachable
                    ? "out-of-time"
                    : "pending"
              }
              className={cn(
                "absolute top-0 h-[11px] w-0.5 rounded-full",
                marker.reached
                  ? "bg-[var(--ink)]"
                  : reachable !== undefined && marker.at > reachable
                    ? "bg-amber-500/70 dark:bg-amber-400/70"
                    : "bg-zinc-300 dark:bg-zinc-600",
              )}
              // Kept inside the bar at both ends: a tick at 100% ends flush with it.
              style={{ insetInlineStart: `calc(${marker.at * 100}% - ${marker.at * 2}px)` }}
            />
          ))}
        </div>
        <span
          aria-hidden
          className="w-8 shrink-0 text-end text-meta font-medium leading-none text-zinc-500 tabular dark:text-zinc-400"
        >
          {percent}%
        </span>
      </div>
    </Tip>
  );
}

const COLLAPSED_CHANNEL_COUNT = 3;

// The channels a campaign can be farmed on. A long list starts collapsed and
// expands in place. A Twitch campaign open to every channel links to the
// game's Drops directory, where those channels are.
function CampaignChannels({ campaign }: { campaign: CampaignView }): React.ReactElement {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const linkClass = "hover:text-zinc-900 hover:underline dark:hover:text-zinc-50";
  if (campaign.channels.length === 0) {
    return campaign.categoryDropsUrl ? (
      <a
        href={campaign.categoryDropsUrl}
        target="_blank"
        rel="noreferrer"
        data-campaign-all-channels
        className={linkClass}
      >
        {t("allChannels")}
      </a>
    ) : (
      <>{t("allChannels")}</>
    );
  }
  const hidden = campaign.channels.length - COLLAPSED_CHANNEL_COUNT;
  const shown = expanded ? campaign.channels : campaign.channels.slice(0, COLLAPSED_CHANNEL_COUNT);
  return (
    <>
      {shown.map((channel, channelIndex) => (
        <React.Fragment key={channel.name}>
          {channelIndex > 0 ? ", " : null}
          <a href={channel.url} target="_blank" rel="noreferrer" className={linkClass}>
            {channel.name}
          </a>
        </React.Fragment>
      ))}
      {hidden > 0 ? (
        <>
          {" "}
          <button
            type="button"
            data-campaign-more-channels
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            className="text-zinc-500 underline decoration-zinc-300 decoration-1 underline-offset-2 hover:text-zinc-900 hover:decoration-current dark:text-zinc-400 dark:decoration-zinc-600 dark:hover:text-zinc-50"
          >
            {expanded ? t("campaignFewerChannels") : t("campaignMoreChannels", String(hidden))}
          </button>
        </>
      ) : null}
    </>
  );
}

// The card's two rows of facts. On a card at least 36rem wide they share one
// grid of auto columns, so each fact starts under the one above it: a column is
// as wide as its wider fact, with a 32px gap. A fact that is not shown is not
// rendered, so each row's children are exactly its facts, in order. The last
// fact of the second row runs to the end of the grid, so a long Why this rank
// never pushes Reward types out. Narrower, each row wraps on its own, as wide as
// its text, so no date is squeezed onto two lines.
const CAMPAIGN_FACT_GRID =
  "flex flex-col gap-2.5 @[36rem]:grid @[36rem]:grid-cols-[repeat(4,auto)] @[36rem]:justify-start @[36rem]:gap-x-8";
const CAMPAIGN_FACT_ROW = "flex flex-wrap gap-x-8 gap-y-1.5 @[36rem]:contents";
const CAMPAIGN_FACT_TOP_ROW = "@[36rem]:[&>*]:row-start-1";
const CAMPAIGN_FACT_BOTTOM_ROW =
  "@[36rem]:[&>*]:row-start-2 @[36rem]:[&>:nth-child(1):last-child]:col-[1/-1] @[36rem]:[&>:nth-child(2):last-child]:col-[2/-1] @[36rem]:[&>:nth-child(3):last-child]:col-[3/-1]";

function Fact({
  label,
  value,
  detail,
  tone,
  children,
}: {
  label: string;
  value?: string;
  // A second, quieter line under the value, such as "in 2d 4h".
  detail?: string;
  tone?: "warning";
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-meta text-zinc-500 dark:text-zinc-400">{label}</span>
      <span
        className={cn(
          "text-body font-medium tabular",
          tone === "warning"
            ? "text-amber-600 dark:text-amber-400"
            : "text-zinc-800 dark:text-zinc-100",
        )}
      >
        {value ?? children}
      </span>
      {detail ? (
        <span
          className={cn(
            "text-meta tabular",
            tone === "warning"
              ? "text-amber-600 dark:text-amber-400"
              : "text-zinc-500 dark:text-zinc-400",
          )}
        >
          {detail}
        </span>
      ) : null}
    </div>
  );
}

// Everything that can be done to one campaign, on the campaign. Exclude is one
// button with two meanings, so it asks: this campaign, or its whole game, in a
// Base UI menu portalled out of the card (which clips its overflow).
function CampaignActions({
  campaign,
  gameName,
  finished,
  refreshing,
  pinned,
  onPin,
  onRefresh,
  onFavourite,
  onExclude,
  onBlock,
}: {
  campaign: CampaignView;
  gameName: string;
  finished: boolean;
  refreshing: boolean;
  pinned?: boolean;
  onPin?: () => void;
  onRefresh?: () => void;
  onFavourite?: () => void;
  onExclude?: () => void;
  onBlock?: () => void;
}): React.ReactElement | null {
  const t = useT();
  const [portalRef, portalContainer] = usePortalContainer();
  const blocked = Boolean(campaign.categoryBlocked);
  const excludeActive = campaign.excluded || blocked;
  const hasChoice = Boolean(onExclude && onBlock);

  const excludeLabel = blocked
    ? t("campaignCategoryBlocked", gameName)
    : campaign.excluded
      ? t("excluded")
      : t("campaignExclude");

  if (
    !onPin
    && !onFavourite
    && !onExclude
    && !onBlock
    && !onRefresh
    && !campaign.pageUrl
    && !campaign.categoryDropsUrl
  )
    return null;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {onPin && !finished ? (
          <ActionChip
            pressed={Boolean(pinned)}
            onClick={onPin}
            icon={<Pin size={12} fill={pinned ? "currentColor" : "none"} />}
          >
            {pinned && campaign.pinIndex != null
              ? t("campaignPinnedAt", String(campaign.pinIndex + 1))
              : t("campaignPinToTop")}
          </ActionChip>
        ) : null}
        {onFavourite ? (
          <ActionChip
            pressed={Boolean(campaign.favourited)}
            onClick={onFavourite}
            icon={<Star size={12} fill={campaign.favourited ? "currentColor" : "none"} />}
          >
            {campaign.favourited
              ? t("campaignFavouriteOn", gameName)
              : t("campaignFavourite", gameName)}
          </ActionChip>
        ) : null}
        {hasChoice ? (
          <Menu.Root modal={false}>
            <Menu.Trigger
              ref={portalRef}
              data-campaign-exclude
              className={excludeClass(excludeActive)}
            >
              <Ban size={12} aria-hidden="true" />
              {excludeLabel}
              <ChevronDown
                size={11}
                aria-hidden="true"
                className="opacity-70 transition-transform [[data-popup-open]>&]:rotate-180"
              />
            </Menu.Trigger>
            <Menu.Portal container={portalContainer}>
              <Menu.Positioner
                align="start"
                sideOffset={4}
                collisionPadding={8}
                className={FLOATING_POSITIONER_CLASS}
              >
                <Menu.Popup
                  aria-label={t("campaignExclude")}
                  data-campaign-exclude-menu
                  className={cn(FLOATING_POPUP_CLASS, "w-[17rem]")}
                >
                  <ExcludeChoice
                    checked={campaign.excluded}
                    title={t("campaignExcludeThis")}
                    hint={
                      campaign.excluded
                        ? t("campaignExcludeThisUndo")
                        : t("campaignExcludeThisHint", gameName)
                    }
                    onClick={onExclude!}
                  />
                  <ExcludeChoice
                    checked={blocked}
                    title={t("campaignExcludeCategory", gameName)}
                    hint={
                      blocked
                        ? t("campaignExcludeCategoryUndo")
                        : t("campaignExcludeCategoryHint", gameName)
                    }
                    onClick={onBlock!}
                  />
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        ) : onExclude ? (
          <button
            type="button"
            data-campaign-exclude
            aria-pressed={campaign.excluded}
            onClick={onExclude}
            className={excludeClass(campaign.excluded)}
          >
            <Ban size={12} aria-hidden="true" />
            {campaign.excluded ? t("includeInFarming") : t("excludeFromFarming")}
          </button>
        ) : onBlock ? (
          // Only the whole game can be kept out (a campaign with nothing to
          // watch cannot be excluded on its own), so the button says so.
          <button
            type="button"
            data-campaign-exclude
            aria-pressed={blocked}
            onClick={onBlock}
            className={excludeClass(blocked)}
          >
            <Ban size={12} aria-hidden="true" />
            {blocked ? t("campaignCategoryBlocked", gameName) : t("gamesBlock", gameName)}
          </button>
        ) : null}
        {onRefresh ? (
          <ActionChip
            onClick={onRefresh}
            disabled={refreshing}
            icon={<RotateCcw size={12} className={cn(refreshing && "animate-spin")} />}
          >
            {t("subscribedRefresh")}
          </ActionChip>
        ) : null}
        {campaign.pageUrl || campaign.categoryDropsUrl ? (
          // The campaign's own page and, on Twitch, the game's Drops directory:
          // two destinations, labelled apart (#678).
          <span className="ms-auto inline-flex items-center gap-3">
            {campaign.pageUrl ? (
              <a
                href={campaign.pageUrl}
                target="_blank"
                rel="noreferrer"
                data-campaign-details-link
                className={CAMPAIGN_LINK_CLASS}
              >
                {t("campaignDropDetails")}
                {campaign.pageHost ? (
                  <span
                    data-campaign-details-host
                    className="font-normal text-zinc-500 dark:text-zinc-400"
                  >
                    {campaign.pageHost}
                  </span>
                ) : null}
                <ExternalLink size={11} aria-hidden="true" />
              </a>
            ) : null}
            {campaign.categoryDropsUrl ? (
              <a
                href={campaign.categoryDropsUrl}
                target="_blank"
                rel="noreferrer"
                data-campaign-category-drops-link
                className={CAMPAIGN_LINK_CLASS}
              >
                {t("campaignCategoryDrops")}
                <ExternalLink size={11} aria-hidden="true" />
              </a>
            ) : null}
          </span>
        ) : null}
      </div>
    </div>
  );
}

const CAMPAIGN_LINK_CLASS =
  "inline-flex items-center gap-1 text-body font-semibold text-[var(--ink-text)] hover:underline";

function excludeClass(active: boolean): string {
  return cn(
    "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
    active
      ? "border-amber-300/80 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300"
      : "border-zinc-200 text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 data-[popup-open]:border-zinc-400 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100",
  );
}

function ExcludeChoice({
  checked,
  title,
  hint,
  onClick,
}: {
  checked: boolean;
  title: string;
  hint: string;
  onClick(): void;
}): React.ReactElement {
  return (
    <Menu.CheckboxItem
      checked={checked}
      closeOnClick
      onClick={onClick}
      className="grid cursor-default select-none grid-cols-[14px_minmax(0,1fr)] items-start gap-x-2 rounded-md px-2 py-1.5 text-start outline-none data-[highlighted]:bg-zinc-100 dark:data-[highlighted]:bg-zinc-800"
    >
      <Menu.CheckboxItemIndicator className="mt-0.5 text-[var(--ink-text)]">
        <Check size={12} strokeWidth={3} />
      </Menu.CheckboxItemIndicator>
      <span className="col-start-2 row-start-1 text-body font-semibold text-zinc-800 dark:text-zinc-100">
        {title}
      </span>
      <span className="col-start-2 text-meta text-zinc-500 dark:text-zinc-400">{hint}</span>
    </Menu.CheckboxItem>
  );
}

function ActionChip({
  pressed,
  disabled,
  onClick,
  icon,
  children,
}: {
  pressed?: boolean;
  disabled?: boolean;
  onClick(): void;
  icon: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-body font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        pressed
          ? "border-zinc-400 bg-[var(--ink-soft)] text-[var(--ink-text)] dark:border-zinc-500"
          : "border-zinc-200 text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function RewardCarousel({
  rewards,
  missed = false,
  onToggleSubscriptionMark,
  onToggleSkip,
}: {
  rewards: RewardView[];
  missed?: boolean;
  onToggleSubscriptionMark?: (rewardId: string) => void;
  onToggleSkip?: (rewardId: string) => void;
}) {
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const rewardIds = rewards.map((reward) => reward.id).join("\u0000");

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;

    function updateControls(): void {
      if (!row) return;
      const maxScrollLeft = Math.max(0, row.scrollWidth - row.clientWidth);
      const isRtl = getComputedStyle(row).direction === "rtl";
      const scrollPosition = isRtl ? -row.scrollLeft : row.scrollLeft;
      setCanScrollLeft(isRtl ? scrollPosition < maxScrollLeft - 1 : scrollPosition > 1);
      setCanScrollRight(isRtl ? scrollPosition > 1 : scrollPosition < maxScrollLeft - 1);
    }

    row.addEventListener("scroll", updateControls, { passive: true });
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateControls);
    resizeObserver?.observe(row);
    Array.from(row.children).forEach((child) => resizeObserver?.observe(child));
    const frame = requestAnimationFrame(updateControls);

    return () => {
      cancelAnimationFrame(frame);
      row.removeEventListener("scroll", updateControls);
      resizeObserver?.disconnect();
    };
  }, [rewardIds]);

  function scroll(direction: -1 | 1): void {
    const row = rowRef.current;
    if (!row) return;
    const firstReward = row.firstElementChild as HTMLElement | null;
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    row.scrollBy({
      left: direction * ((firstReward?.offsetWidth ?? row.clientWidth) + gap),
      behavior: "smooth",
    });
  }

  return (
    <div className="relative -mx-0.5">
      {/* In a window frame the tiles wrap onto more lines instead of
        scrolling sideways: there is height to spare, and a scroller hid
        rewards behind its arrow. Wrapped, the row never overflows, so the
        arrows stay hidden on their own. */}
      <div
        ref={rowRef}
        className="no-scrollbar flex gap-2 overflow-x-auto px-0.5 pb-1 group-data-[frame=window]/frame:flex-wrap"
      >
        {rewards.map((reward) => (
          <RewardTile
            key={reward.id}
            reward={reward}
            missed={missed}
            onToggleSubscriptionMark={onToggleSubscriptionMark}
            onToggleSkip={onToggleSkip}
          />
        ))}
      </div>
      {canScrollLeft && (
        <Tip label={t("scrollRewardsLeft")}>
          <button
            type="button"
            onClick={() => scroll(-1)}
            aria-label={t("scrollRewardsLeft")}
            className="absolute left-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-800 outline-none transition-colors hover:border-zinc-400 hover:text-black focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        </Tip>
      )}
      {canScrollRight && (
        <Tip label={t("scrollRewardsRight")}>
          <button
            type="button"
            onClick={() => scroll(1)}
            aria-label={t("scrollRewardsRight")}
            className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-800 outline-none transition-colors hover:border-zinc-400 hover:text-black focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </Tip>
      )}
    </div>
  );
}

const REJECTION_KEYS: Record<Rejection["code"], string> = {
  excluded: "campaignRejectionExcluded",
  upcoming: "campaignRejectionUpcoming",
  expired: "campaignRejectionExpired",
  completed: "campaignRejectionCompleted",
  unlinked_campaigns_disabled: "campaignRejectionUnlinkedDisabled",
  twitch_link_required: "campaignRejectionTwitchLinkRequired",
  category_filtered: "campaignRejectionCategoryFiltered",
  category_blocked: "campaignRejectionCategoryBlocked",
  not_pinned: "campaignRejectionNotPinned",
  not_picked: "campaignRejectionNotPicked",
  reward_type_filtered: "campaignRejectionRewardKind",
  reward_types_obtained: "campaignRejectionRewardTypesObtained",
  rewards_skipped: "campaignRejectionRewardsSkipped",
  no_rewards: "campaignRejectionNoRewards",
  no_unclaimed_rewards: "campaignRejectionNoUnclaimedRewards",
  reward_prerequisites_unmet: "campaignRejectionPrerequisites",
  reward_not_started: "campaignRejectionRewardNotStarted",
  reward_window_ended: "campaignRejectionRewardWindowEnded",
  insufficient_time: "campaignRejectionInsufficientTime",
  subscription_required: "campaignRejectionSubscriptionRequired",
  action_required: "campaignRejectionActionRequired",
  no_farmable_reward: "campaignRejectionNoFarmableReward",
};

// The Rewards to farm grid's row names.
const REWARD_KIND_KEYS: Record<RewardKind, string> = {
  item: "rewardKindItem",
  badge: "rewardKindBadge",
  emote: "rewardKindEmote",
};

// One reward of a kind on a campaign card: "Badge" rather than "Badges".
const REWARD_KIND_ONE_KEYS: Record<RewardKind, string> = {
  item: "rewardKindItemOne",
  badge: "rewardKindBadgeOne",
  emote: "rewardKindEmoteOne",
};

/** Why a campaign is skipped, in words. A reward-filter miss names the half of
 * the filter that missed: the kinds the user selected, or the subscription
 * choice. */
export function campaignRejectionMessage(
  rejection: Rejection,
  filter: RewardFilter,
  t: TFunction,
  locale = "en",
): string {
  if (rejection.code === "reward_type_filtered") {
    if (rejection.filteredBy === "subscription") {
      return t(
        filter.subscriptions === "only"
          ? "campaignRejectionSubscriptionOnly"
          : "campaignRejectionSubscriptionSkipped",
      );
    }
    // A group set to farm nothing (#932) has no kinds to name.
    if (filter.kinds.length === 0) return t("campaignRejectionGroupOff");
    const labels = filter.kinds.map((kind) => t(REWARD_KIND_KEYS[kind]));
    return t("campaignRejectionRewardKind", formatDisjunction(labels, locale));
  }
  return t(REJECTION_KEYS[rejection.code], rejection.rewardName);
}

function formatDisjunction(items: string[], locale: string): string {
  try {
    return listFormat(locale, { type: "disjunction" }).format(items);
  } catch {
    return items.join(", ");
  }
}

function SubscriptionMarkControl({ marked, onToggle }: { marked: boolean; onToggle(): void }) {
  const t = useT();
  return marked ? (
    <div
      data-subscription-marked
      className="flex items-center justify-between gap-1 text-meta font-medium text-emerald-600 dark:text-emerald-400"
    >
      <span>{t("subscriptionMarkedSubscribed")}</span>
      <button
        type="button"
        data-subscription-mark-undo
        onClick={onToggle}
        className="shrink-0 font-semibold text-zinc-600 underline decoration-zinc-300 underline-offset-2 hover:decoration-current dark:text-zinc-300 dark:decoration-zinc-600"
      >
        {t("subscriptionMarkUndo")}
      </button>
    </div>
  ) : (
    <button
      type="button"
      data-subscription-mark
      onClick={onToggle}
      className="w-full rounded-md border border-zinc-200 px-1.5 py-0.5 text-meta font-semibold text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
    >
      {t("subscriptionMarkSubscribed")}
    </button>
  );
}

// Skips the reward, or says it is skipped with Undo where Skip was (#1459). Both
// are one button, so the keyboard keeps its place. Without `onToggle` it only
// says so.
function SkipControl({ reward, onToggle }: { reward: RewardView; onToggle?(): void }) {
  const t = useT();
  if (!reward.skipped && !onToggle) return null;
  return (
    <div className="mt-auto pt-1.5 text-meta font-semibold">
      {reward.skippedButNeeded && onToggle ? (
        <div
          data-reward-skip-needed
          className="mb-0.5 leading-tight font-medium text-zinc-500 dark:text-zinc-400"
        >
          {t("rewardSkippedButNeeded")}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-x-1">
        {reward.skipped ? (
          <span
            data-reward-skipped
            className="flex items-center gap-1 text-zinc-700 dark:text-zinc-200"
          >
            <SkipForward size={11} className="rtl:-scale-x-100" aria-hidden />
            {t("rewardSkipped")}
          </span>
        ) : null}
        {onToggle ? (
          <button
            type="button"
            data-reward-skip={reward.skipped ? "undo" : "skip"}
            aria-label={t(reward.skipped ? "rewardSkipUndoNamed" : "rewardSkipNamed", reward.name)}
            onClick={onToggle}
            className={cn(
              "flex min-h-6 items-center gap-1 rounded text-zinc-600 outline-none hover:text-zinc-900 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-300 dark:hover:text-zinc-50",
              reward.skipped
                && "underline decoration-zinc-300 underline-offset-2 hover:decoration-current dark:decoration-zinc-600",
            )}
          >
            {reward.skipped ? null : (
              <SkipForward size={11} className="rtl:-scale-x-100" aria-hidden />
            )}
            {t(reward.skipped ? "subscriptionMarkUndo" : "rewardSkip")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function RewardTile({
  reward,
  missed = false,
  onToggleSubscriptionMark,
  onToggleSkip,
}: {
  reward: RewardView;
  missed?: boolean;
  onToggleSubscriptionMark?: (rewardId: string) => void;
  onToggleSkip?: (rewardId: string) => void;
}) {
  const t = useT();
  // Earned and claimable come from the platform: a subscription mark is the
  // user's word that they subscribed, not that the reward was granted.
  const earned = reward.status === "claimed" || reward.status === "claimable";
  // A marked reward's watching can be done while the platform still holds it.
  const done =
    earned
    || (reward.requirement === "watch"
      && !reward.subscriptionMarked
      && (reward.progress ?? 0) >= 100);
  // An expired campaign's unearned rewards are gone, not pending. A skipped one
  // was not wanted, so it is not missed either.
  const lost = missed && !reward.obtained && !reward.skipped;
  // Never on an expired campaign: marking cannot bring a reward back.
  const markControl =
    onToggleSubscriptionMark && reward.canMarkSubscription && !missed ? (
      <SubscriptionMarkControl
        marked={reward.subscriptionMarked === true}
        onToggle={() => onToggleSubscriptionMark(reward.id)}
      />
    ) : null;
  return (
    <div
      data-ui="reward"
      data-reward-missed={lost || undefined}
      data-reward-badge={reward.badge ? "" : undefined}
      className={cn(
        "flex w-[128px] shrink-0 flex-col rounded-xl border bg-white p-2 dark:bg-zinc-900",
        lost
          ? "border-dashed border-zinc-300 dark:border-zinc-700"
          : "border-zinc-200 dark:border-zinc-800",
      )}
    >
      <div
        data-ui="reward-slot"
        className={cn(
          "relative mb-2 flex h-[68px] items-center justify-center overflow-hidden rounded-lg bg-zinc-50 dark:bg-zinc-800/40",
          lost && "opacity-50 grayscale",
          reward.skipped && !reward.skippedButNeeded && "opacity-40",
        )}
      >
        <ImageWithFallback
          src={reward.imageUrl}
          alt={reward.name}
          fit="contain"
          className="p-1"
          zoom
          fallback={
            <div
              className={cn(
                "flex h-full w-full items-center justify-center bg-gradient-to-br",
                reward.tint,
              )}
            >
              <span className="px-1 text-center text-body font-black tracking-wide text-zinc-900/70 mix-blend-multiply">
                {reward.art}
              </span>
            </div>
          }
        />
        {done && (
          <span
            data-ui="earned"
            className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-white"
          >
            <Check size={11} strokeWidth={3} />
          </span>
        )}
        {reward.badge ? (
          // Names the badge in a reward that also grants something else, where
          // the tile's name and art are the other benefit's.
          <Tip
            label={reward.badge.name ? t("rewardBadgeNamed", reward.badge.name) : t("rewardBadge")}
          >
            <span
              data-reward-badge-chip
              className="absolute left-1 top-1 flex items-center gap-0.5 rounded bg-white/90 px-1 py-px text-micro font-semibold text-zinc-700 shadow-sm dark:bg-zinc-950/85 dark:text-zinc-200"
            >
              <Award size={9} aria-hidden />
              {t("rewardBadge")}
            </span>
          </Tip>
        ) : null}
      </div>
      <Tip label={reward.name}>
        <div className="mb-1.5 line-clamp-1 text-body font-medium text-zinc-800 dark:text-zinc-200">
          {reward.name}
        </div>
      </Tip>
      {reward.requirement === "watch" ? (
        <>
          <ProgressBar value={reward.progress ?? 0} size="sm" />
          <div className="mt-1.5 flex items-center justify-between text-meta text-zinc-500 dark:text-zinc-400">
            <span
              className="font-semibold tabular"
              style={(reward.progress ?? 0) > 0 ? { color: "var(--accent-text)" } : undefined}
            >
              {reward.progress == null ? "—" : `${reward.progress.toFixed(0)}%`}
            </span>
            <span className="tabular">{formatMinutes(reward.requiredMinutes)}</span>
          </div>
          <RewardWindowLine reward={reward} />
          {lost ? (
            <div className="mt-1 text-meta font-semibold leading-tight text-amber-600 dark:text-amber-400">
              {t("rewardMissed")}
            </div>
          ) : reward.ineligibilityReason === "insufficient_time"
            && (!reward.skipped || reward.skippedButNeeded) ? (
            <div className="mt-1 text-meta font-semibold leading-tight text-amber-600 dark:text-amber-400">
              {t("insufficientTimeRemaining")}
            </div>
          ) : null}
          {reward.subscriptionMarked ? markControl : null}
        </>
      ) : reward.requirement === "subscription" ? (
        <div className="space-y-1 text-meta leading-tight text-zinc-500 dark:text-zinc-400">
          <div className="font-semibold text-zinc-700 dark:text-zinc-200">
            {t("subscriptionRequired")}
          </div>
          <div>{t("qualifyingSubscriptionsRequired", String(reward.requiredSubs ?? 1))}</div>
          {/* Twitch asks for both on some rewards: the watching is a second
              requirement, not an alternative. */}
          {reward.requiredMinutes > 0 ? (
            <div data-reward-also-watch>
              {t("rewardAlsoWatch", formatMinutes(reward.requiredMinutes))}
            </div>
          ) : null}
          {reward.subscriptionMarked && !earned ? null : (
            <div className={cn("font-medium", earned && "text-emerald-600 dark:text-emerald-400")}>
              {reward.status === "claimed"
                ? t("earned")
                : reward.status === "claimable"
                  ? t("rewardClaimable")
                  : t("subscriptionProgressUnknown")}
            </div>
          )}
          {markControl}
        </div>
      ) : (
        <div className="text-meta font-semibold text-zinc-600 dark:text-zinc-300">
          {reward.laneUnequipped ? t("rewardLaneNotEquipped") : t("actionRequired")}
        </div>
      )}
      <SkipControl
        reward={reward}
        onToggle={onToggleSkip && reward.canSkip ? () => onToggleSkip(reward.id) : undefined}
      />
    </div>
  );
}

// A reward earned once per window (#904): which window it is on, and when the
// next one opens while this one has nothing more to earn.
function RewardWindowLine({ reward }: { reward: RewardView }) {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  if (!reward.repeat) return null;
  const day = Math.min(reward.repeat.grantCount + 1, reward.repeat.times);
  return (
    <div
      data-reward-window
      className="mt-1 text-meta leading-tight text-zinc-500 dark:text-zinc-400"
    >
      <span className="tabular">
        {t("rewardRepeatProgress", [String(day), String(reward.repeat.times)])}
      </span>
      {reward.nextWindowAt ? (
        <Tip label={formatDateTime(reward.nextWindowAt, locale)}>
          <div className="font-medium">
            {t("rewardNextWindow", formatRelative(reward.nextWindowAt, t))}
          </div>
        </Tip>
      ) : null}
    </div>
  );
}

// The lanes of a reward campaign's tracks (#904). Only the equipped lane is
// earned; picking another equips it on the platform, as its own picker does.
// A pick shows as equipped from the click until the campaign catches up, and
// goes back, saying so, if the platform refuses it.
function LanePicker({
  campaignId,
  choices,
}: {
  campaignId: string;
  choices: NonNullable<CampaignView["laneChoices"]>;
}) {
  const t = useT();
  const picker = React.useContext(RewardLaneContext);
  if (!picker) return null;
  return (
    <div data-lane-picker className="space-y-1.5">
      {choices.map((choice) => {
        const key = rewardLaneKey(campaignId, choice.track);
        const picked = picker.pending[key];
        const equippedLane = picked ?? choice.lanes.find((lane) => lane.equipped)?.lane;
        return (
          <div key={choice.track}>
            <div className="mb-1 text-body font-medium text-zinc-600 dark:text-zinc-300">
              {equippedLane !== undefined ? t("rewardLanesTitle") : t("rewardLanesPick")}
            </div>
            <p data-lane-hint className="mb-1.5 text-body text-zinc-500 dark:text-zinc-400">
              {t("rewardLanesOwnedOnly")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {choice.lanes.map((lane) => {
                const equipped = lane.lane === equippedLane;
                return (
                  <button
                    key={lane.lane}
                    type="button"
                    data-lane={lane.lane}
                    data-lane-pending={picked === lane.lane ? "" : undefined}
                    aria-pressed={equipped}
                    disabled={equipped}
                    onClick={() => picker.select(campaignId, choice.track, lane.lane)}
                    className={cn(
                      "flex items-center gap-1.5 rounded-md border px-2 py-1 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
                      equipped
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                        : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-zinc-600",
                    )}
                  >
                    {lane.imageUrl ? (
                      <img src={lane.imageUrl} alt="" className="h-4 w-4 object-contain" />
                    ) : null}
                    <span>{lane.name}</span>
                    {equipped ? (
                      <span className="text-meta opacity-80">{t("rewardLaneEquipped")}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            {picker.failed.has(key) ? (
              <p role="alert" data-lane-failed className="mt-1 text-body font-medium text-red-500">
                {t("rewardLaneSelectFailed")}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
