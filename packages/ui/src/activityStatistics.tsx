import { farmingStatistics, type FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import type React from "react";
import { useContext } from "react";
import { I18nContext, useT } from "./context";
import { formatMinutes } from "./format";
import { dateTimeFormat, numberFormat } from "./intlFormat";

/** What the platform's saved farming sessions add up to. Old sessions are
 * deleted and the history can be cleared, so it says which ones it counts
 * instead of reading as a lifetime total. */
export function ActivityStatistics({
  sessions,
}: {
  sessions: readonly FarmingSessionSummary[];
}): React.ReactElement {
  const t = useT();
  const { locale } = useContext(I18nContext);
  const language = locale.replace(/_/g, "-");
  const format = (value: number) =>
    numberFormat(language, { maximumFractionDigits: 0 }).format(value);
  const stats = farmingStatistics(sessions, Date.now());
  const since = Math.min(...sessions.map(({ startedAt }) => Date.parse(startedAt)));
  const tiles: Array<[key: string, value: string]> = [
    // A platform without channel point events has none to show.
    ...(stats.points > 0
      ? ([["activityStatsPoints", format(stats.points)]] as Array<[string, string]>)
      : []),
    ["rewards", format(stats.rewards)],
    ["activityStatsSessionTime", formatMinutes(Math.floor(stats.durationMs / 60_000))],
    ...(stats.points > 0 && stats.pointsPerHour !== undefined
      ? ([["activityStatsPointsPerHour", format(stats.pointsPerHour)]] as Array<[string, string]>)
      : []),
  ];
  return (
    <section
      data-activity-statistics
      aria-labelledby="activity-statistics-title"
      className="@container space-y-1.5 rounded-xl border border-zinc-200/70 bg-white/70 p-2.5 dark:border-zinc-800 dark:bg-zinc-900/50"
    >
      <h2
        id="activity-statistics-title"
        className="text-body font-semibold text-zinc-600 dark:text-zinc-300"
      >
        {t("activityStatsTitle")}
      </h2>
      <dl className="grid grid-cols-2 gap-1.5 @md:flex">
        {tiles.map(([key, value]) => (
          <div
            key={key}
            className="flex min-w-0 flex-1 flex-col-reverse justify-end rounded-lg bg-zinc-100/80 px-2 py-1 dark:bg-zinc-800/70"
          >
            <dt className="text-micro text-zinc-500 dark:text-zinc-400">{t(key)}</dt>
            <dd className="text-title font-bold tabular-nums text-zinc-800 dark:text-zinc-100">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      {Number.isFinite(since) ? (
        <p className="text-meta text-zinc-500 dark:text-zinc-400">
          {t("activityStatsCoverage", [
            format(stats.sessionCount),
            dateTimeFormat(language, { dateStyle: "medium" }).format(since),
          ])}
        </p>
      ) : null}
    </section>
  );
}
