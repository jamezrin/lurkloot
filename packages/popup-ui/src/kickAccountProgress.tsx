import React from "react";
import { Popover } from "@base-ui/react/popover";
import { Flame, Info, Zap } from "lucide-react";
import type { KickAccountProgress, KickStreak, KickStreakDayStatus } from "@lurkloot/shared/models";
import { I18nContext, useT } from "./context";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { numberFormat } from "./intlFormat";
import { useCloseOnOutsideScroll } from "./outsideScroll";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
import { cn } from "./primitives";

// Kick's viewer level beside its switch, set as an outlined pill held apart
// from the switch so it reads as a stat rather than the switch's label: the
// level, the daily streak and any recharges, with a bar along the pill's bottom
// edge filling toward the next level. Hovering or pressing it opens a card with
// the exact XP and the streak's week, laid out like kick.com's own streak card.
// Drawn here rather than with Kick's art, which stays on Kick.

// Stands in for the level while the short label is split around it.
const LEVEL_SLOT = "\u0001";

// Whole percent toward the next level, rounded down as Kick shows it, so the
// popup never claims a percent the account has not reached yet.
export function kickLevelPercent(progress: KickAccountProgress): number {
  const span = progress.progressXp + progress.xpToNextLevel;
  if (span <= 0) return 0;
  return Math.min(100, Math.max(0, Math.floor((progress.progressXp * 100) / span)));
}

// The run length to show. kick.com's rule: a broken run that no recharge can
// save is already over, so it reads as zero until today's reward starts a new
// one.
export function kickStreakShownLength(streak: KickStreak): number {
  return streak.broken && streak.rechargeableDays === undefined ? 0 : streak.length;
}

// Whether today's day is already kept. The daily reward says so directly; a
// window still holding a pending day says it is not.
export function kickStreakTodayKept(progress: KickAccountProgress): boolean {
  if (progress.dailyReward) return progress.dailyReward.claimed;
  return !progress.streak?.days.some((day) => day.status === "pending");
}

const DAY_CLASS: Record<KickStreakDayStatus, string> = {
  claimed: "bg-[var(--platform-kick)]",
  recharged: "bg-sky-400 dark:bg-sky-500",
  pending: "border-2 border-[var(--platform-kick-text)] bg-transparent",
  future: "bg-zinc-200 dark:bg-zinc-800",
  missing: "border-2 border-dashed border-red-400 bg-transparent dark:border-red-500",
};

function StreakWeek({ streak }: { streak: KickStreak }): React.ReactElement {
  return (
    <div aria-hidden data-kick-streak-week className="flex gap-1 px-1">
      {streak.days.map((day) => (
        <div
          key={day.number}
          data-kick-streak-day={day.status}
          className="flex min-w-0 flex-1 flex-col items-center gap-1"
        >
          <span
            className={cn(
              "block h-3.5 w-full -skew-x-[20deg] rounded-[3px]",
              DAY_CLASS[day.status],
            )}
          />
          <span
            className={cn(
              "text-meta font-semibold leading-none tabular",
              day.status === "pending"
                ? "text-zinc-900 dark:text-zinc-50"
                : "text-zinc-500 dark:text-zinc-400",
            )}
          >
            {day.status === "missing" ? "–" : day.number}
          </span>
        </div>
      ))}
    </div>
  );
}

function StatChip({
  icon,
  value,
  label,
  attribute,
  tone,
}: {
  icon: React.ReactNode;
  value: string;
  label: string;
  attribute: string;
  tone: string;
}): React.ReactElement {
  return (
    <span
      {...{ [attribute]: "" }}
      title={label}
      className={cn(
        "flex items-center gap-1 rounded-md bg-zinc-100 px-1.5 py-1 text-body font-semibold leading-none tabular dark:bg-zinc-800",
        tone,
      )}
    >
      {icon}
      <span aria-hidden>{value}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

function StreakFooter({ progress }: { progress: KickAccountProgress }): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const number = numberFormat(locale.replace(/_/g, "-"));
  const streak = progress.streak;
  const reward = progress.dailyReward;
  let text: string;
  if (streak?.broken) {
    text =
      streak.rechargeableDays === undefined
        ? t("kickStreakBroken")
        : t("kickStreakBrokenRecharge", number.format(streak.rechargeableDays));
  } else if (kickStreakTodayKept(progress)) {
    text = t("kickStreakTodayKept");
  } else if (reward && reward.progressMinutes >= reward.thresholdMinutes) {
    text = t("kickStreakTodayReady");
  } else if (reward) {
    text = t("kickStreakTodayProgress", [
      number.format(reward.progressMinutes),
      number.format(reward.thresholdMinutes),
    ]);
  } else {
    text = t("kickStreakHint");
  }
  return (
    <p
      data-kick-streak-footer
      className="flex items-start gap-1.5 border-t border-zinc-200 pt-2 text-body leading-snug text-zinc-500 dark:border-zinc-800 dark:text-zinc-400"
    >
      <Info size={12} aria-hidden className="mt-px shrink-0" />
      <span>{text}</span>
    </p>
  );
}

function KickProgressCard({
  progress,
  percent,
  summary,
}: {
  progress: KickAccountProgress;
  percent: number;
  summary: string;
}): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const number = numberFormat(locale.replace(/_/g, "-"));
  const streak = progress.streak;
  const shownLength = streak ? kickStreakShownLength(streak) : 0;
  const kept = kickStreakTodayKept(progress);
  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <p className="text-label font-semibold text-zinc-900 dark:text-zinc-50">{summary}</p>
        <p data-kick-level-xp className="text-body text-zinc-500 tabular dark:text-zinc-400">
          {t("kickLevelXp", [
            number.format(progress.progressXp),
            number.format(progress.progressXp + progress.xpToNextLevel),
          ])}
        </p>
        <span
          aria-hidden
          className="block h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
        >
          <span
            className="block h-full rounded-full bg-[var(--platform-kick-text)]"
            style={{ width: `${percent}%` }}
          />
        </span>
      </div>
      {streak ? (
        <div
          data-kick-streak-card
          className="space-y-2 border-t border-zinc-200 pt-2.5 dark:border-zinc-800"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-label font-semibold text-zinc-900 dark:text-zinc-50">
              {t("kickStreakTitle")}
            </span>
            <span className="flex items-center gap-1">
              <StatChip
                attribute="data-kick-streak-length"
                icon={
                  <Flame
                    size={12}
                    aria-hidden
                    className={kept ? "text-orange-500 dark:text-orange-400" : "text-zinc-400"}
                  />
                }
                value={number.format(shownLength)}
                label={t("kickStreakDays", number.format(shownLength))}
                tone="text-zinc-900 dark:text-zinc-50"
              />
              <StatChip
                attribute="data-kick-streak-recharges"
                icon={<Zap size={12} aria-hidden className="fill-current" />}
                value={number.format(streak.recharges)}
                label={t("kickStreakRecharges", number.format(streak.recharges))}
                tone="text-sky-600 dark:text-sky-400"
              />
            </span>
          </div>
          <StreakWeek streak={streak} />
          <StreakFooter progress={progress} />
        </div>
      ) : null}
    </div>
  );
}

export function KickAccountProgressView({
  progress,
}: {
  progress: KickAccountProgress;
}): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const [portalRef, container] = usePortalContainer();
  const [open, setOpen] = React.useState(false);
  const popupRef = React.useRef<HTMLDivElement>(null);
  useCloseOnOutsideScroll(open, () => setOpen(false), popupRef, container);
  const percent = kickLevelPercent(progress);
  const number = numberFormat(locale.replace(/_/g, "-"));
  const streak = progress.streak;
  const shownLength = streak ? kickStreakShownLength(streak) : 0;
  const kept = kickStreakTodayKept(progress);
  const recharges = streak && streak.recharges > 0 ? streak.recharges : undefined;
  const summary = t("kickLevelSummary", [
    number.format(progress.level),
    String(percent),
    number.format(progress.level + 1),
  ]);
  const levelLabel = t("kickLevelShort", LEVEL_SLOT).split(LEVEL_SLOT);
  const label = [
    summary,
    ...(shownLength > 0 ? [t("kickStreakDays", number.format(shownLength))] : []),
    ...(recharges ? [t("kickStreakRecharges", number.format(recharges))] : []),
  ].join(". ");
  return (
    <Popover.Root modal={false} open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={portalRef}
        openOnHover
        delay={150}
        aria-label={label}
        data-account-progress="kick"
        className="relative me-1.5 inline-flex shrink-0 items-center overflow-hidden rounded-full border border-[var(--surface-edge)] px-2.5 py-[5px] text-body leading-none outline-none transition-colors hover:border-zinc-400 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:hover:border-zinc-600"
      >
        <span className="flex items-center gap-1 whitespace-nowrap font-semibold text-zinc-900 tabular dark:text-zinc-50">
          <span>
            {levelLabel[0] ? (
              <span className="font-medium text-zinc-500 dark:text-zinc-400">{levelLabel[0]}</span>
            ) : null}
            <span data-kick-level>{number.format(progress.level)}</span>
            {levelLabel[1] ? (
              <span className="font-medium text-zinc-500 dark:text-zinc-400">{levelLabel[1]}</span>
            ) : null}
          </span>
          {shownLength > 0 ? (
            <>
              <span aria-hidden className="font-medium text-zinc-400 dark:text-zinc-500">
                ·
              </span>
              <span className="flex items-center gap-0.5">
                <Flame
                  size={11}
                  aria-hidden
                  // Lit once today's day is kept; grey while today's reward is
                  // still to come, so the pill says whether today is done.
                  data-kick-streak-today={kept ? "kept" : "open"}
                  className={cn(
                    "shrink-0",
                    kept
                      ? "text-orange-500 dark:text-orange-400"
                      : "text-zinc-400 dark:text-zinc-500",
                  )}
                />
                <span data-kick-streak>{number.format(shownLength)}</span>
              </span>
            </>
          ) : null}
          {recharges ? (
            <span className="flex items-center gap-0.5 text-sky-600 dark:text-sky-400">
              <Zap size={10} aria-hidden className="shrink-0 fill-current" />
              <span data-kick-recharges>{number.format(recharges)}</span>
            </span>
          ) : null}
        </span>
        <span
          aria-hidden
          className="absolute inset-x-2.5 bottom-0 h-[2px] overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
        >
          {percent > 0 ? (
            <span
              data-kick-level-bar
              className="block h-full rounded-full bg-[var(--platform-kick-text)]"
              style={{ width: `${percent}%` }}
            />
          ) : null}
        </span>
      </Popover.Trigger>
      <Popover.Portal container={container}>
        <Popover.Positioner
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className={FLOATING_POSITIONER_CLASS}
        >
          <Popover.Popup
            ref={popupRef}
            aria-label={summary}
            data-kick-progress-card
            className={cn(
              FLOATING_POPUP_CLASS,
              "w-[17rem] max-w-[calc(var(--available-width)/var(--window-zoom,1))] p-3 shadow-lg",
            )}
          >
            <KickProgressCard progress={progress} percent={percent} summary={summary} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
