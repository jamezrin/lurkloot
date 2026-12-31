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
import { watchlistLogins } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { StateTransaction } from "./stateTransaction";
import type { ControllerCalls } from "./types";

// The Watchlist status service: reads whether each Watchlist channel is live,
// on its own job and never inside a tick, for the Watchlist's live badges.
// The scheduler never reads it; the streak lane picks the second Watchlist
// channel from it (#1458). A failed read is never an auth status, a platform
// error or a backoff. How a platform answers belongs to the adapter's optional
// fetchWatchlistStatus.

// The job only compares stamps until a read is due. A channel just added does
// not wait for it: the settings commit that added it starts the read.
const WATCHLIST_STATUS_JOB_PERIOD_MINUTES = 1;
// The live answers wait for the channel points read before they are stored, so
// one that stalls is given up.
const WATCHLIST_POINTS_READ_TIMEOUT_MS = 20 * 1000;

// The channels to ask about now: all of them once the interval is over, and
// until then only those never asked about, so adding a channel does not ask
// about the rest of the Watchlist again.
function watchlistLoginsDue(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
  now: number,
): string[] {
  if (!settings.platform[platform].enabled) return [];
  const logins = watchlistLogins(settings, platform);
  const poll = state.watchlistStatus?.[platform];
  const last = Date.parse(poll?.lastCheckedAt ?? "");
  // A stamp in the future means the clock moved backwards; treat it as stale.
  const due =
    !Number.isFinite(last) || last > now || now - last >= WATCHLIST_STATUS_POLL_INTERVAL_MS;
  return due ? logins : logins.filter((login) => !poll?.channels[login]);
}

// Whether a settings commit can leave a channel to read: it added one to an
// enabled platform's Watchlist, or turned the platform on.
function commitAddsChannels(
  previous: EngineSettings,
  settings: EngineSettings,
  platform: Platform,
): boolean {
  if (!settings.platform[platform].enabled) return false;
  const known = new Set(
    previous.platform[platform].enabled ? watchlistLogins(previous, platform) : [],
  );
  return watchlistLogins(settings, platform).some((login) => !known.has(login));
}

// The poll after a read: answered channels take the new answer, an unanswered
// one keeps its last answer while it is fresh enough, and channels no longer in
// the Watchlist are dropped. A channel not asked about this time keeps its entry
// as it was, and the interval's stamp moves only when every channel was asked
// about. A channel's picture is kept apart from its answer:
// it stays until a newer answer brings another, however old it is. The channel
// points setting is kept the same way, and its stamp moves only for the
// channels asked about this time.
function nextWatchlistStatusPoll(
  previous: WatchlistStatusPoll | undefined,
  logins: readonly string[],
  asked: readonly string[],
  answers: Readonly<Record<string, WatchlistChannelStatus>>,
  points: WatchlistPointsRead,
  checkedAt: string,
): WatchlistStatusPoll {
  const now = Date.parse(checkedAt);
  const channels: Record<string, WatchlistChannelStatusEntry> = {};
  for (const login of logins) {
    const kept = previous?.channels[login];
    if (!asked.includes(login)) {
      if (kept) channels[login] = kept;
      continue;
    }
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
  const lastCheckedAt =
    asked.length < logins.length ? (previous?.lastCheckedAt ?? checkedAt) : checkedAt;
  return { lastCheckedAt, channels };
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
  transaction: Pick<StateTransaction<S>, "onCommit">,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "createAdapter"
    | "persistPlatformState"
    | "reportBestEffort"
    | "trackBackgroundWork"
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
    trackBackgroundWork,
    withEventCollector,
    withStateLock,
  } = lateBound(calls);
  // One read per platform at a time: a fire that lands while the last read is
  // still out skips that platform rather than stacking requests.
  const reading = new Map<Platform, AbortController>();
  // Platforms a settings commit wanted read while a read was out. That read may
  // have started from the list before the commit, so they get one more after it.
  const readAgain = new Set<Platform>();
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
    readAgain.clear();
    for (const operation of reading.values()) operation.abort(new Error(reason));
  }

  function runWatchlistStatusPolls(): Promise<void> {
    return poll(PLATFORMS);
  }

  // A Watchlist channel nobody has asked about is read as soon as the save that
  // added it is stored. The hook returns before the read, so neither the save
  // nor another service's hook waits for it.
  transaction.onCommit((change) => {
    if (change.kind !== "settings" || change.startup) return;
    const platforms = PLATFORMS.filter((platform) =>
      commitAddsChannels(change.previous, change.settings, platform),
    );
    if (platforms.length === 0) return;
    trackBackgroundWork(
      poll(platforms, { afterCommit: true }).catch((error) =>
        reportBestEffort([
          {
            category: "diagnostic",
            level: "debug",
            message: `Watchlist status read after a settings save failed: ${errorMessage(error)}`,
          },
        ]),
      ),
    );
  });

  async function poll(
    platforms: readonly Platform[],
    { afterCommit = false }: { afterCommit?: boolean } = {},
  ): Promise<void> {
    const generation = abortGeneration;
    if (!current(generation)) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (!current(generation)) return;
    const now = Date.now();
    await Promise.all(
      platforms.map(async (platform) => {
        if (unsupported.has(platform)) return;
        const asked = watchlistLoginsDue(settings, state, platform, now);
        if (asked.length === 0) return;
        if (reading.has(platform)) {
          // Only a commit asks for another read, so a channel whose answer
          // cannot be stored is never read in a loop.
          if (afterCommit) readAgain.add(platform);
          return;
        }
        await readPlatform(platform, settings, state, asked, generation);
        if (readAgain.delete(platform)) await poll([platform], { afterCommit: true });
      }),
    );
  }

  async function readPlatform(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    asked: readonly string[],
    generation: number,
  ): Promise<void> {
    const operation = new AbortController();
    reading.set(platform, operation);
    try {
      await withEventCollector(async (emit, events) => {
        let adapter: PlatformAdapter | undefined;
        const checkedAt = new Date().toISOString();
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
          answers = await adapter.fetchWatchlistStatus(asked, { signal: operation.signal });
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
            points.asked = asked.filter(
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
        const answered = asked.filter((login) => answers[login]).length;
        if (answered < asked.length) {
          emit({
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watchlist status read answered ${answered} of ${asked.length} channels`,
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
                  watchlistLogins(settings, platform),
                  asked,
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
