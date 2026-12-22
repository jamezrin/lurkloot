import React from "react";
import { AlertTriangle, Ban, CircleOff, Flame } from "lucide-react";
import type {
  PlatformAuthHealth,
  WatchStreakDayOutcome,
  WatchStreakDefault,
  WatchStreakList,
} from "@lurkloot/shared/models";
import {
  channelStreakRun,
  dayKeyToDate,
  localDayKey,
  shiftDayKey,
  summarizeWatchStreakHistory,
  type WatchStreakHistory,
  type WatchStreakHistorySort,
} from "@lurkloot/shared/watchStreakHistory";
import {
  viewWatchStreakRows,
  WATCH_STREAK_DEFAULTS,
  type WatchStreakChoice,
  type WatchStreakRowStatus,
  type WatchStreakSort,
  type WatchStreakView,
  watchStreaksOff,
} from "@lurkloot/shared/watchStreaks";
import { I18nContext, useT } from "./context";
import { Segmented, TextCheckbox } from "./controls";
import { cn, CompactRow, EmptyPanel, EmptyPanelAction, Pill } from "./primitives";
import { Tip } from "./tooltip";
import type { WatchStreakRowView } from "./types";
import { PageCard } from "./pageCard";
import { useWatchStreakHistorySort } from "./watchStreakHistorySort";

// The Watchlist's Streaks tab: which streaks are kept by default, the account's
// own streaks with a flame each (#1272), then twelve weeks of what Lurkloot saw
// as a heatmap (#897). The counts in the rows are the platform's. The history is
// Lurkloot's own record, so its copy never calls those numbers the platform's.

const HEATMAP_WEEKS = 12;
const STRIP_DAYS = 14;

export const WATCH_STREAK_DEFAULT_KEYS: Readonly<Record<WatchStreakDefault, string>> = {
  picked: "watchStreakDefaultPicked",
  watchlist: "watchStreakDefaultWatchlist",
  all: "watchStreakDefaultAll",
};

/** Watch streaks on the Watchlist. Only offered where the platform's settings
 * have them. */
export interface IdleWatchlistStreaks {
  // What the user chose, read the same way the engine reads it.
  choice: WatchStreakChoice;
  // Undefined while the platform's list cannot be read.
  rows?: readonly WatchStreakRowView[];
  // What Lurkloot saw of each channel, per day.
  history?: WatchStreakHistory;
  onToggle(login: string, kept: boolean): void;
  onDefaultChange(value: WatchStreakDefault): void;
}

/** The list when it is the signed-in account's. A probe that could not tell who
 * is signed in keeps the last one. */
export function signedInStreakList(
  list: WatchStreakList | undefined,
  auth: PlatformAuthHealth,
): WatchStreakList | undefined {
  if (auth.status === "missing_credentials" || auth.status === "invalid_credentials")
    return undefined;
  return auth.accountId === undefined || auth.accountId === list?.accountId ? list : undefined;
}

/** The "Keep streaks on" setting, the same one as in Settings. */
export function WatchStreakDefaultField({
  streaks,
}: {
  streaks: IdleWatchlistStreaks;
}): React.ReactElement {
  const t = useT();
  return (
    <div data-watch-streak-default className="space-y-1 px-1 pb-1">
      <div className="text-body font-semibold text-zinc-700 dark:text-zinc-200">
        {t("watchStreakDefaultTitle")}
      </div>
      <Segmented<WatchStreakDefault>
        label={t("watchStreakDefaultTitle")}
        value={streaks.choice.watchStreakDefault}
        itemAttribute="data-watch-streak-default-option"
        options={WATCH_STREAK_DEFAULTS.map((value) => ({
          value,
          label: t(WATCH_STREAK_DEFAULT_KEYS[value]),
        }))}
        onChange={streaks.onDefaultChange}
      />
      <p className="text-meta text-zinc-400 dark:text-zinc-500">
        {t("watchStreakDefaultDescription")}
      </p>
    </div>
  );
}

export function WatchStreaksTab({
  streaks,
  view,
  onViewChange,
  setting = true,
  controls = true,
  onShowChannels,
  fill = false,
  withHistory = true,
  now = Date.now(),
}: {
  streaks: IdleWatchlistStreaks;
  // How the rows are filtered and ordered (useWatchStreakView), read once by
  // the caller so the controls and the rows agree wherever each is drawn.
  view: WatchStreakView;
  onViewChange(change: WatchStreakView): void;
  // Whether the setting is drawn here rather than by the caller.
  setting?: boolean;
  // Whether the filter and order controls are drawn here rather than by the
  // caller (WatchStreakListControls).
  controls?: boolean;
  onShowChannels(): void;
  // Without rows, the prompt to add a channel takes the whole card.
  fill?: boolean;
  // Whether the history is drawn under the rows. As cards, it has a card of
  // its own (WatchStreakHistoryPageCard) instead.
  withHistory?: boolean;
  now?: number;
}): React.ReactElement {
  const t = useT();
  const { rows, history, onToggle } = streaks;
  const empty = rows?.length === 0;
  const shown = rows ? viewWatchStreakRows(rows, view) : [];
  const prompt = (
    <EmptyPanel fill={fill}>
      <EmptyPanelAction
        message={t("watchStreaksEmpty")}
        label={t("watchStreaksAddChannels")}
        onClick={onShowChannels}
        attributes={{ "data-watch-streaks-show-channels": "" }}
      />
    </EmptyPanel>
  );
  if (fill && empty && !(withHistory && hasAnyDay(history))) return prompt;
  return (
    <div
      data-watch-streaks-tab
      className={cn(
        "space-y-2",
        // The rows scroll by themselves only to keep the history under them
        // close. Without it, the card's own body is the one scroll.
        !withHistory && "[&_[data-watch-streak-rows]]:max-h-none",
      )}
    >
      {setting ? <WatchStreakDefaultField streaks={streaks} /> : null}
      {rows === undefined ? (
        <EmptyPanel>
          <span data-watch-streaks-unavailable>{t("watchStreaksUnavailable")}</span>
        </EmptyPanel>
      ) : empty ? (
        prompt
      ) : (
        <>
          {controls ? <StreakListControls view={view} onChange={onViewChange} /> : null}
          {shown.length > 0 ? (
            <ul
              data-watch-streak-rows
              // A long list scrolls by itself, so the setting above it and the
              // history under it stay close.
              className="nice-scroll max-h-[22rem] space-y-1.5 overflow-y-auto"
            >
              {shown.map((row) => (
                <StreakRow
                  key={row.login}
                  row={row}
                  days={history?.[row.login]}
                  onToggle={onToggle}
                />
              ))}
            </ul>
          ) : (
            <EmptyPanel>
              <span data-watch-streaks-none-followed>
                {t(
                  // "None followed" only when that is known of every row: a row
                  // whose follow is unknown may be one the account follows.
                  rows.every(({ followed }) => followed !== undefined)
                    ? "watchStreaksNoneFollowed"
                    : "watchStreaksFollowsUnknown",
                )}
              </span>
            </EmptyPanel>
          )}
          <p
            data-watch-streaks-hint
            className="flex items-start gap-1 px-1 text-meta text-zinc-400 dark:text-zinc-500"
          >
            <Flame size={10} aria-hidden className="mt-px shrink-0 text-orange-500" />
            {t("watchStreaksHint")}
          </p>
        </>
      )}
      {withHistory && hasWatchStreakHistory(streaks) ? (
        <WatchStreakHistoryCard history={history} now={now} />
      ) : null}
    </div>
  );
}

/** The filter and order controls on their own, for a caller that keeps them in
 * view above the scrolling rows. Drawn only when there are rows to filter. */
export function WatchStreakListControls({
  streaks: { rows },
  view,
  onChange,
}: {
  streaks: IdleWatchlistStreaks;
  view: WatchStreakView;
  onChange(change: WatchStreakView): void;
}): React.ReactElement | null {
  return rows?.length ? <StreakListControls view={view} onChange={onChange} /> : null;
}

// Above the rows: only followed channels, and the order. Both are a view of the
// same list; neither changes which streaks are kept.
function StreakListControls({
  view: { followedOnly = false, sort = "due" },
  onChange,
}: {
  view: WatchStreakView;
  onChange(change: WatchStreakView): void;
}): React.ReactElement {
  const t = useT();
  return (
    <div
      data-watch-streaks-controls
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-1"
    >
      <TextCheckbox
        checked={followedOnly}
        onChange={(checked) => onChange({ followedOnly: checked })}
        attributes={{ "data-watch-streaks-followed-only": "" }}
      >
        {t("watchStreaksFollowedOnly")}
      </TextCheckbox>
      <Segmented<WatchStreakSort>
        label={t("watchStreaksSort")}
        value={sort}
        itemAttribute="data-watch-streaks-sort"
        options={[
          { value: "due", label: t("watchStreaksSortDue") },
          { value: "count", label: t("watchStreaksSortCount") },
        ]}
        onChange={(next) => onChange({ sort: next })}
      />
    </div>
  );
}

function StreakRow({
  row,
  days,
  onToggle,
}: {
  row: WatchStreakRowView;
  // What Lurkloot saw of the channel, per day.
  days?: Readonly<Record<string, WatchStreakDayOutcome>>;
  onToggle: IdleWatchlistStreaks["onToggle"];
}): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const { login, displayName, imageUrl, count, kept, blocked, status, pointsOff } = row;
  const name = displayName ?? login;
  return (
    <li data-watch-streak-row={login}>
      <CompactRow
        avatar={name.slice(0, 2).toUpperCase()}
        avatarImageUrl={imageUrl}
        avatarStyle={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" }}
        title={name}
        subtitle={
          // No channel points, so no streak bonus to keep: the lane skips it.
          pointsOff ? (
            <span data-watch-streaks-not-possible>{t("watchStreaksNotPossible")}</span>
          ) : count > 0 ? (
            t("watchStreakCount", new Intl.NumberFormat(locale.replace(/_/g, "-")).format(count))
          ) : watchStreaksOff(row, days, Date.now()) ? (
            // The tracker credits days the platform never counts: say why.
            <Tip label={t("watchStreaksOffHint")}>
              <span data-watch-streaks-off>{t("watchStreaksOff")}</span>
            </Tip>
          ) : (
            t("watchStreakNew")
          )
        }
        trailing={
          blocked ? (
            <BlockedChannelPill />
          ) : (
            <span className="flex shrink-0 items-center gap-1.5">
              {pointsOff ? <ChannelPointsOffPill /> : <WatchStreakStatus status={status} />}
              <WatchStreakToggle
                name={name}
                enabled={kept}
                onToggle={(enabled) => onToggle(login, enabled)}
              />
            </span>
          )
        }
      />
    </li>
  );
}

export function WatchStreakHistoryCard({
  history,
  now = Date.now(),
  titled = true,
}: {
  history: WatchStreakHistory | undefined;
  now?: number;
  // Off inside a card whose header already names it: only the window shows.
  titled?: boolean;
}): React.ReactElement {
  const t = useT();
  const { locale } = React.useContext(I18nContext);
  const tag = locale.replace(/_/g, "-");
  const summary = summarizeWatchStreakHistory(history, now);
  const today = localDayKey(now);
  const number = new Intl.NumberFormat(tag);
  const dayFormat = new Intl.DateTimeFormat(tag, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  // The channels the strips have something to show for: the longest run first,
  // or by name. A tie on the run goes by name too.
  const [sort, setSort] = useWatchStreakHistorySort();
  const firstDay = shiftDayKey(today, 1 - STRIP_DAYS);
  const byName = new Intl.Collator(tag, { sensitivity: "base", numeric: true });
  const channels = Object.entries(history ?? {})
    .filter(([, days]) => Object.keys(days).some((key) => key >= firstDay))
    .map(([channel, days]) => ({ channel, run: channelStreakRun(days).run }))
    .sort(
      (left, right) =>
        (sort === "run" ? right.run - left.run : 0) || byName.compare(left.channel, right.channel),
    )
    .map(({ channel }) => channel);
  const formatDay = (key: string) => dayFormat.format(dayKeyToDate(key));

  return (
    <section
      data-watch-streak-history
      aria-label={t("watchStreakHistoryTitle")}
      className="@container overflow-hidden rounded-xl border border-[var(--surface-edge)] bg-white dark:bg-zinc-900"
    >
      {/* Too narrow for the calendar and the stats side by side (the popup's
          Streaks tab), the stats go under the calendar as one row. */}
      <div className="flex items-stretch @max-[24rem]:flex-col">
        <div className="min-w-0 flex-1 px-3 pt-2.5 pb-3">
          <div className="mb-1.5 flex items-center gap-1.5">
            <Flame size={12} aria-hidden className="shrink-0 text-orange-500" />
            {titled ? (
              <span className="text-body font-semibold text-zinc-900 dark:text-zinc-50">
                {t("watchStreakHistoryTitle")}
              </span>
            ) : null}
            <span className="truncate text-meta text-zinc-400 dark:text-zinc-500">
              {t("watchStreakHistoryWindow")}
            </span>
          </div>
          <Heatmap
            today={today}
            credited={summary.credited}
            missedOnly={summary.missedOnly}
            tag={tag}
            describe={(key, count) =>
              t("watchStreakHistoryDayTip", [formatDay(key), number.format(count)])
            }
          />
        </div>
        <dl className="flex w-32 shrink-0 flex-col justify-center divide-y divide-[var(--surface-edge)] border-s border-[var(--surface-edge)] @max-[24rem]:w-auto @max-[24rem]:flex-row @max-[24rem]:divide-x @max-[24rem]:divide-y-0 @max-[24rem]:border-s-0 @max-[24rem]:border-t">
          <Stat
            id="total"
            value={number.format(summary.totalCredited)}
            label={t("watchStreakHistoryTotal")}
          />
          <Stat
            id="current"
            value={number.format(summary.currentDayRun)}
            label={t("watchStreakHistoryDayRun")}
          />
          <Stat
            id="best"
            value={number.format(summary.bestDayRun)}
            label={t("watchStreakHistoryBestRun")}
            flame={summary.bestDayRun > 0}
          />
        </dl>
      </div>

      {channels.length > 0 ? (
        <div className="border-t border-[var(--surface-edge)] px-3 py-2">
          <div className="mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-meta font-semibold tracking-wide text-zinc-400 uppercase dark:text-zinc-500">
              {t("watchStreakHistoryChannels", String(STRIP_DAYS))}
            </span>
            {channels.length > 1 ? (
              <Segmented<WatchStreakHistorySort>
                label={t("watchStreakHistorySort")}
                value={sort}
                onChange={setSort}
                itemAttribute="data-watch-streak-strip-sort"
                options={[
                  { value: "run", label: t("watchStreakHistorySortRun") },
                  { value: "name", label: t("watchStreakHistorySortName") },
                ]}
              />
            ) : null}
          </div>
          <ul className="divide-y divide-[var(--surface-edge)]">
            {channels.map((channel) => (
              <ChannelStrip
                key={channel}
                channel={channel}
                days={history?.[channel]}
                today={today}
                formatDay={formatDay}
                formatNumber={(value) => number.format(value)}
              />
            ))}
          </ul>
        </div>
      ) : null}

      <p className="border-t border-[var(--surface-edge)] px-3 py-1.5 text-meta text-zinc-400 dark:text-zinc-500">
        {summary.totalCredited === 0 && !hasAnyDay(history)
          ? t("watchStreakHistoryEmpty")
          : t("watchStreakHistoryNote")}
      </p>
    </section>
  );
}

/** Whether there is a history to show: a day on record, or a listed channel
 * whose days are still to come. */
export function hasWatchStreakHistory({ rows, history }: IdleWatchlistStreaks): boolean {
  return hasAnyDay(history) || Boolean(rows?.length);
}

/** The history as a card of the Watchlist page, under the Streaks card. Its
 * body scrolls on its own, so neither card scrolls the other away. */
export function WatchStreakHistoryPageCard({
  history,
  className,
  now,
}: {
  history: WatchStreakHistory | undefined;
  className?: string;
  now?: number;
}): React.ReactElement {
  return (
    <PageCard
      headingId="watchlist-section-history"
      labelKey="watchStreakHistoryTitle"
      attributes={{ "data-watchlist-section": "history" }}
      className={className}
    >
      <WatchStreakHistoryCard history={history} now={now} titled={false} />
    </PageCard>
  );
}

function hasAnyDay(history: WatchStreakHistory | undefined): boolean {
  return Object.values(history ?? {}).some((days) => Object.keys(days).length > 0);
}

function Stat({
  id,
  value,
  label,
  flame = false,
}: {
  id: string;
  value: string;
  label: string;
  flame?: boolean;
}): React.ReactElement {
  return (
    <div
      data-watch-streak-stat={id}
      className="flex min-w-0 flex-col-reverse px-2 py-1.5 text-center @max-[24rem]:flex-1"
    >
      <dt className="truncate text-meta text-zinc-400 dark:text-zinc-500">{label}</dt>
      <dd className="flex items-center justify-center gap-0.5 text-sm font-semibold text-zinc-900 tabular dark:text-zinc-50">
        {flame ? <Flame size={12} aria-hidden className="text-orange-500" /> : null}
        {value}
      </dd>
    </div>
  );
}

const WATCH_STREAK_STATUS = {
  keeping: { key: "watchStreakKeeping", tone: "accent" },
  due: { key: "watchStreakDue", tone: "outline" },
  counted: { key: "watchStreakCounted", tone: "live" },
  offline: { key: "watchStreakOffline", tone: "muted" },
  not_confirmed: { key: "watchStreakNotConfirmed", tone: "warning" },
} as const satisfies Record<
  WatchStreakRowStatus,
  { key: string; tone: "outline" | "accent" | "live" | "warning" | "muted" }
>;

function WatchStreakStatus({ status }: { status: WatchStreakRowStatus }): React.ReactElement {
  const t = useT();
  const { key, tone } = WATCH_STREAK_STATUS[status];
  return (
    <span data-watch-streak-status={status} className="flex">
      <Pill tone={tone}>{t(key)}</Pill>
    </span>
  );
}

/** The flame switch that keeps a channel's streak or leaves it. */
// In place of a channel's flame and status when it is on the platform's blocked
// channels: Lurkloot never watches it, so neither would say anything true.
export function BlockedChannelPill(): React.ReactElement {
  const t = useT();
  const hint = t("blockedChannelHint");
  return (
    <Tip label={hint}>
      <span role="img" aria-label={hint} data-channel-blocked="">
        <Pill tone="outline">
          <Ban size={9} aria-hidden />
          {t("blockedChannel")}
        </Pill>
      </span>
    </Tip>
  );
}

// The channel has turned channel points off: watching it earns none, so a
// Watchlist or streak there gains nothing.
export function ChannelPointsOffPill(): React.ReactElement {
  const t = useT();
  const hint = t("channelPointsOffHint");
  return (
    <Tip label={hint}>
      <span role="img" aria-label={hint} data-channel-points-off="">
        <Pill tone="warning">
          <CircleOff size={9} aria-hidden />
          {t("channelPointsOff")}
        </Pill>
      </span>
    </Tip>
  );
}

export function WatchStreakToggle({
  name,
  enabled,
  onToggle,
}: {
  name: string;
  enabled: boolean;
  onToggle(enabled: boolean): void;
}): React.ReactElement {
  const t = useT();
  const label = t("watchlistStreakToggle", name);
  return (
    <Tip label={label}>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        data-watchlist-streak-toggle
        onClick={(event) => {
          event.stopPropagation();
          onToggle(!enabled);
        }}
        className={
          enabled
            ? "flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-orange-500/12 text-orange-600 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-orange-400"
            : "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors outline-none hover:bg-zinc-100 hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        }
      >
        <Flame size={13} aria-hidden />
      </button>
    </Tip>
  );
}

// Monday-first weeks, oldest on the left, ending with the current week.
function heatmapWeeks(today: string): string[][] {
  const weekday = (dayKeyToDate(today).getDay() + 6) % 7;
  const firstMonday = shiftDayKey(today, -weekday - (HEATMAP_WEEKS - 1) * 7);
  return Array.from({ length: HEATMAP_WEEKS }, (_, week) =>
    Array.from({ length: 7 }, (_, day) => shiftDayKey(firstMonday, week * 7 + day)),
  );
}

function heatLevel(count: number): string {
  if (count >= 3) return "bg-orange-500";
  if (count === 2) return "bg-orange-500/70";
  return "bg-orange-500/45";
}

function Heatmap({
  today,
  credited,
  missedOnly,
  tag,
  describe,
}: {
  today: string;
  credited: Readonly<Record<string, number>>;
  missedOnly: ReadonlySet<string>;
  tag: string;
  describe(key: string, count: number): string;
}): React.ReactElement {
  const weeks = heatmapWeeks(today);
  const month = new Intl.DateTimeFormat(tag, { month: "short" });
  return (
    <div data-watch-streak-heatmap className="flex justify-center px-3 pt-1.5 pb-2.5">
      <div
        className="grid grid-flow-col gap-[3px]"
        style={{ gridTemplateRows: "auto repeat(7, 15px)" }}
      >
        {weeks.map((week, index) => {
          const first = dayKeyToDate(week[0]!);
          const previous = index > 0 ? dayKeyToDate(weeks[index - 1]![0]!) : undefined;
          const label =
            !previous || previous.getMonth() !== first.getMonth() ? month.format(first) : "";
          return (
            <React.Fragment key={week[0]}>
              <span
                aria-hidden
                className="h-3 w-[15px] overflow-visible text-micro leading-3 whitespace-nowrap text-zinc-400 dark:text-zinc-500"
              >
                {label}
              </span>
              {week.map((key) => {
                if (key > today) return <span key={key} aria-hidden className="size-[15px]" />;
                const count = credited[key] ?? 0;
                return (
                  <Tip key={key} label={describe(key, count)}>
                    <span
                      data-day={key}
                      data-count={count}
                      className={cn(
                        "size-[15px] rounded-[3px]",
                        count > 0
                          ? heatLevel(count)
                          : missedOnly.has(key)
                            ? "bg-rose-500/25"
                            : "bg-zinc-100 dark:bg-zinc-800",
                        key === today
                          && "ring-1 ring-orange-500 ring-offset-1 ring-offset-white dark:ring-offset-zinc-900",
                      )}
                    />
                  </Tip>
                );
              })}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
}

const CELL_KEY = {
  credited: "watchStreakHistoryCellCredited",
  missed: "watchStreakHistoryCellMissed",
} as const satisfies Record<WatchStreakDayOutcome, string>;

function ChannelStrip({
  channel,
  days,
  today,
  formatDay,
  formatNumber,
}: {
  channel: string;
  days: Readonly<Record<string, WatchStreakDayOutcome>> | undefined;
  today: string;
  formatDay(key: string): string;
  formatNumber(value: number): string;
}): React.ReactElement {
  const t = useT();
  const { run, atRisk } = channelStreakRun(days);
  const strip = Array.from({ length: STRIP_DAYS }, (_, index) =>
    shiftDayKey(today, index - (STRIP_DAYS - 1)),
  );
  return (
    <li data-watch-streak-channel={channel} className="flex items-center gap-2 py-1.5">
      <span
        className={cn(
          "w-28 shrink-0 truncate text-body font-medium",
          atRisk ? "text-rose-600 dark:text-rose-400" : "text-zinc-700 dark:text-zinc-200",
        )}
      >
        {channel}
      </span>
      <span className="flex min-w-0 flex-1 gap-[2px]">
        {strip.map((key) => {
          const outcome = days?.[key];
          return (
            <Tip
              key={key}
              label={t(outcome ? CELL_KEY[outcome] : "watchStreakHistoryCellNone", formatDay(key))}
            >
              <span
                data-day={key}
                data-outcome={outcome ?? "none"}
                className={cn(
                  "h-3 min-w-0 flex-1 rounded-[3px]",
                  outcome === "credited"
                    ? "bg-orange-500"
                    : outcome === "missed"
                      ? "bg-rose-500/60"
                      : "bg-zinc-100 dark:bg-zinc-800",
                  key === today && "ring-1 ring-orange-500/70",
                )}
              />
            </Tip>
          );
        })}
      </span>
      <Tip
        label={
          atRisk
            ? t("watchStreakHistoryAtRisk", formatNumber(run))
            : t("watchStreakHistoryRunTip", formatNumber(run))
        }
      >
        <span
          data-watch-streak-run={run}
          className={cn(
            "flex w-10 shrink-0 items-center justify-end gap-0.5 text-body font-semibold tabular",
            run > 0 ? "text-orange-600 dark:text-orange-400" : "text-zinc-400 dark:text-zinc-500",
          )}
        >
          {atRisk ? <AlertTriangle size={10} aria-hidden className="text-rose-500" /> : null}
          <Flame size={11} aria-hidden className={run > 0 ? "text-orange-500" : undefined} />
          {formatNumber(run)}
        </span>
      </Tip>
    </li>
  );
}
