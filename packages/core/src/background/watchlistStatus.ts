import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type WatchlistChannelStatus,
  type WatchlistChannelStatusEntry,
  type WatchlistStatusPoll,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import {
  freshWatchlistStatus,
  WATCHLIST_STATUS_POLL_INTERVAL_MS,
  watchlistPointsDue,
} from "@lurkloot/shared/watchlistStatus";
import type { PlatformAdapter } from "../platforms/adapter";
import { WATCHLIST_STATUS_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { ControllerCalls } from "./types";

// The Watchlist status service: reads whether each Watchlist channel is live,
// on its own job and never inside a tick, for the Watchlist's live badges.
// The scheduler never reads it; the streak lane picks the second Watchlist
// channel from it (#1458). A failed read is never an auth status, a platform
// error or a backoff. How a platform answers belongs to the adapter's optional
// fetchWatchlistStatus.

// The job only compares stamps until a read is due, so a channel just added to
// the Watchlist is read within a minute.
const WATCHLIST_STATUS_JOB_PERIOD_MINUTES = 1;
// The live answers wait for the channel points read before they are stored, so
// one that stalls is given up.
const WATCHLIST_POINTS_READ_TIMEOUT_MS = 20 * 1000;

function watchlistLogins(settings: EngineSettings, platform: Platform): string[] {
  return [
    ...new Set(
      settings.platform[platform].watchlistChannels
        .map((username) => username.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

function watchlistStatusDue(
  poll: WatchlistStatusPoll | undefined,
  logins: readonly string[],
  now: number,
): boolean {
  // A channel never asked about is read now rather than at the next interval.
  if (logins.some((login) => !poll?.channels[login])) return true;
  const last = Date.parse(poll?.lastCheckedAt ?? "");
  // A stamp in the future means the clock moved backwards; treat it as stale.
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= WATCHLIST_STATUS_POLL_INTERVAL_MS;
}

function watchlistStatusWanted(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
  now: number,
): boolean {
  const logins = watchlistLogins(settings, platform);
  return (
    settings.platform[platform].enabled
    && logins.length > 0
    && watchlistStatusDue(state.watchlistStatus?.[platform], logins, now)
  );
}

// The poll after a read: answered channels take the new answer, an unanswered
// one keeps its last answer while it is fresh enough, and channels no longer in
// the Watchlist are dropped. A channel's picture is kept apart from its answer:
// it stays until a newer answer brings another, however old it is. The channel
// points setting is kept the same way, and its stamp moves only for the
// channels asked about this time.
function nextWatchlistStatusPoll(
  previous: WatchlistStatusPoll | undefined,
  logins: readonly string[],
  answers: Readonly<Record<string, WatchlistChannelStatus>>,
  points: WatchlistPointsRead,
  checkedAt: string,
): WatchlistStatusPoll {
  const now = Date.parse(checkedAt);
  const channels: Record<string, WatchlistChannelStatusEntry> = {};
  for (const login of logins) {
    const kept = previous?.channels[login];
    const answer = answers[login];
    const pointsEnabled = points.answers[login] ?? kept?.pointsEnabled;
    const pointsCheckedAt = points.asked.includes(login) ? checkedAt : kept?.pointsCheckedAt;
    const pointsFields = {
      ...(pointsEnabled !== undefined ? { pointsEnabled } : {}),
      ...(pointsCheckedAt ? { pointsCheckedAt } : {}),
    };
    if (answer) {
      const { imageUrl = kept?.imageUrl, ...status } = answer;
      channels[login] = {
        checkedAt,
        status,
        fetchedAt: checkedAt,
        ...(imageUrl ? { imageUrl } : {}),
        ...pointsFields,
      };
      continue;
    }
    const status = freshWatchlistStatus(kept, now);
    channels[login] = {
      checkedAt,
      ...(status ? { status, fetchedAt: kept?.fetchedAt } : {}),
      ...(kept?.imageUrl ? { imageUrl: kept.imageUrl } : {}),
      ...pointsFields,
    };
  }
  return { lastCheckedAt: checkedAt, channels };
}

// The channels whose channel points setting was asked about this time, and the
// answers that came back.
interface WatchlistPointsRead {
  asked: readonly string[];
  answers: Readonly<Record<string, boolean>>;
}

export const WATCHLIST_STATUS_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [WATCHLIST_STATUS_ALARM_NAME]: { run: (runner) => runner.runWatchlistStatusPolls() },
};

export function createWatchlistStatus<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "createAdapter"
    | "persistPlatformState"
    | "reportBestEffort"
    | "withEventCollector"
    | "withStateLock"
  >,
): Pick<
  ControllerCalls<S>,
  "abortWatchlistStatusPolls" | "ensureWatchlistStatusJob" | "runWatchlistStatusPolls"
> {
  const {
    createAdapter,
    persistPlatformState,
    reportBestEffort,
    withEventCollector,
    withStateLock,
  } = lateBound(calls);
  // One read per platform at a time: a fire that lands while the last read is
  // still out skips that platform rather than stacking requests.
  const reading = new Map<Platform, AbortController>();
  // Platforms whose adapter cannot read channel status.
  const unsupported = new Set<Platform>();
  // Moved by every abort (shutdown, host reset). A poll captures it before it
  // loads anything, so one whose loads or read straddle an abort, including one
  // that had not registered a read yet, never reads or commits.
  let abortGeneration = 0;
  const current = (generation: number) =>
    generation === abortGeneration
    && !lifecycleSlice.controllerShutdown
    // Closed for the length of a host reset, as for claim commits.
    && lifecycleSlice.observersOpen;

  async function ensureWatchlistStatusJob(): Promise<void> {
    await ports.jobs.ensure(WATCHLIST_STATUS_ALARM_NAME, {
      periodInMinutes: WATCHLIST_STATUS_JOB_PERIOD_MINUTES,
    });
  }

  function abortWatchlistStatusPolls(reason: string): void {
    abortGeneration += 1;
    for (const operation of reading.values()) operation.abort(new Error(reason));
  }

  async function runWatchlistStatusPolls(): Promise<void> {
    const generation = abortGeneration;
    if (!current(generation)) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (!current(generation)) return;
    const now = Date.now();
    await Promise.all(
      PLATFORMS.filter(
        (platform) =>
          !unsupported.has(platform)
          && !reading.has(platform)
          && watchlistStatusWanted(settings, state, platform, now),
      ).map((platform) => readPlatform(platform, settings, state, generation)),
    );
  }

  async function readPlatform(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    generation: number,
  ): Promise<void> {
    const operation = new AbortController();
    reading.set(platform, operation);
    try {
      await withEventCollector(async (emit, events) => {
        let adapter: PlatformAdapter | undefined;
        const checkedAt = new Date().toISOString();
        const logins = watchlistLogins(settings, platform);
        let answers: Record<string, WatchlistChannelStatus> = {};
        const points: { asked: string[]; answers: Record<string, boolean> } = {
          asked: [],
          answers: {},
        };
        try {
          adapter = createAdapter(platform, settings, emit);
          if (!adapter.fetchWatchlistStatus) {
            unsupported.add(platform);
            return;
          }
          answers = await adapter.fetchWatchlistStatus(logins, { signal: operation.signal });
        } catch (error) {
          if (operation.signal.aborted) return;
          emit({
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watchlist status read failed: ${errorMessage(error)}`,
          });
        }
        // Its own request and its own interval: a failure leaves the setting as
        // it was and never costs the live badges.
        if (adapter?.fetchChannelPointsEnabled && !operation.signal.aborted) {
          const previous = state.watchlistStatus?.[platform];
          const now = Date.parse(checkedAt);
          try {
            // Settings saved during the live read count: a channel removed since,
            // or a platform turned off, is not asked about.
            const latest = await ports.storage.loadSettings();
            if (operation.signal.aborted) return;
            const wanted = new Set(
              latest.platform[platform].enabled ? watchlistLogins(latest, platform) : [],
            );
            points.asked = logins.filter(
              (login) => wanted.has(login) && watchlistPointsDue(previous?.channels[login], now),
            );
            if (points.asked.length > 0)
              points.answers = await adapter.fetchChannelPointsEnabled(points.asked, {
                signal: AbortSignal.any([
                  operation.signal,
                  AbortSignal.timeout(WATCHLIST_POINTS_READ_TIMEOUT_MS),
                ]),
              });
          } catch (error) {
            if (operation.signal.aborted) return;
            emit({
              category: "diagnostic",
              platform,
              level: "debug",
              message: `Watchlist channel points read failed: ${errorMessage(error)}`,
            });
          }
        }
        adapter?.flushRouteDiagnostics?.(emit);
        if (operation.signal.aborted || !current(generation)) return;
        const answered = logins.filter((login) => answers[login]).length;
        if (answered < logins.length) {
          emit({
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watchlist status read answered ${answered} of ${logins.length} channels`,
          });
        }
        await withStateLock(async () => {
          const latest = await ports.storage.loadState();
          await persistPlatformState(
            platform,
            {
              ...latest,
              watchlistStatus: {
                ...latest.watchlistStatus,
                [platform]: nextWatchlistStatusPoll(
                  latest.watchlistStatus?.[platform],
                  logins,
                  answers,
                  points,
                  checkedAt,
                ),
              },
            },
            () => !operation.signal.aborted && current(generation),
          );
        }, [platform]);
        await reportBestEffort(events);
      });
    } catch (error) {
      if (!operation.signal.aborted) {
        await reportBestEffort([
          {
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watchlist status commit failed: ${errorMessage(error)}`,
          },
        ]);
      }
    } finally {
      reading.delete(platform);
    }
  }

  return { abortWatchlistStatusPolls, ensureWatchlistStatusJob, runWatchlistStatusPolls };
}
