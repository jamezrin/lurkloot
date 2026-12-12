import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type WatchStreakList,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import type { PlatformAdapter, WatchStreakSource } from "../platforms/adapter";
import { WATCH_STREAK_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { ControllerCalls } from "./types";

// The streak lane (#1272): reads the account's watch streaks from any platform
// whose adapter has a WatchStreakSource, on its own job and never inside a
// tick. It is the only writer of `watchStreakLists`. A failed read is never an
// auth status, a platform error or a backoff.

// The job only compares stamps until a read is due, so a sign-in is read within
// a minute.
const WATCH_STREAK_JOB_PERIOD_MINUTES = 1;
const WATCH_STREAK_READ_INTERVAL_MS = 5 * 60 * 1000;

export const WATCH_STREAK_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [WATCH_STREAK_ALARM_NAME]: { run: (runner) => runner.runWatchStreaks() },
};

// Only a healthy sign-in names its account, and a list is worth nothing without
// knowing whose it is.
function signedInAccount(state: SchedulerState, platform: Platform): string | undefined {
  const health = state.authHealth[platform];
  return health.status === "healthy" ? health.accountId : undefined;
}

function readDue(list: WatchStreakList | undefined, accountId: string, now: number): boolean {
  if (list?.accountId !== accountId) return true;
  const last = Date.parse(list.checkedAt);
  // A stamp in the future means the clock moved backwards; treat it as stale.
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= WATCH_STREAK_READ_INTERVAL_MS;
}

// Drops a list that belongs to an account no longer signed in.
function withoutForeignList(
  state: SchedulerState,
  platform: Platform,
  accountId: string,
): SchedulerState | undefined {
  const list = state.watchStreakLists?.[platform];
  if (!list || list.accountId === accountId) return undefined;
  const { [platform]: _dropped, ...watchStreakLists } = state.watchStreakLists ?? {};
  return { ...state, watchStreakLists };
}

export function createWatchStreakLane<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    "commitState" | "createAdapter" | "reportBestEffort" | "withEventCollector" | "withStateLock"
  >,
): Pick<ControllerCalls<S>, "abortWatchStreaks" | "ensureWatchStreakJob" | "runWatchStreaks"> {
  const { commitState, createAdapter, reportBestEffort, withEventCollector, withStateLock } =
    lateBound(calls);
  // One run per platform at a time: a fire that lands while the last read is
  // still out skips that platform rather than stacking requests.
  const running = new Map<Platform, AbortController>();
  // Platforms whose adapter has no watch streaks.
  const unsupported = new Set<Platform>();
  // Moved by every abort (shutdown, host reset), and captured before a run
  // loads anything, so one that straddles an abort never reads or commits.
  let abortGeneration = 0;
  const current = (generation: number) =>
    generation === abortGeneration
    && !lifecycleSlice.controllerShutdown
    // Closed for the length of a host reset, as for claim commits.
    && lifecycleSlice.observersOpen;

  async function ensureWatchStreakJob(): Promise<void> {
    await ports.jobs.ensure(WATCH_STREAK_ALARM_NAME, {
      periodInMinutes: WATCH_STREAK_JOB_PERIOD_MINUTES,
    });
  }

  function abortWatchStreaks(reason: string): void {
    abortGeneration += 1;
    for (const operation of running.values()) operation.abort(new Error(reason));
  }

  async function runWatchStreaks(): Promise<void> {
    const generation = abortGeneration;
    if (!current(generation)) return;
    const [settings, state] = await Promise.all([
      ports.storage.loadSettings(),
      ports.storage.loadState(),
    ]);
    if (!current(generation)) return;
    const now = Date.now();
    await Promise.all(
      PLATFORMS.map(async (platform) => {
        if (unsupported.has(platform) || running.has(platform)) return;
        if (!settings.platform[platform].enabled) return;
        const accountId = signedInAccount(state, platform);
        if (accountId === undefined) return;
        if (!readDue(state.watchStreakLists?.[platform], accountId, now)) return;
        await readPlatform(platform, accountId, settings, generation);
      }),
    );
  }

  // Applies `change` to the latest state while the account is still signed in.
  // The platform lock is held for the write alone: a whole-state commit builds
  // on a copy it loaded under every lock, and would otherwise undo this one.
  async function commitList(
    platform: Platform,
    accountId: string,
    isCurrent: () => boolean,
    change: (latest: SchedulerState) => SchedulerState | undefined,
  ): Promise<void> {
    await withStateLock(
      () =>
        commitState([platform], isCurrent, (latest) =>
          signedInAccount(latest, platform) === accountId ? change(latest) : undefined,
        ),
      [platform],
    );
  }

  async function readPlatform(
    platform: Platform,
    accountId: string,
    settings: S,
    generation: number,
  ): Promise<void> {
    const operation = new AbortController();
    running.set(platform, operation);
    const isCurrent = () => !operation.signal.aborted && current(generation);
    try {
      await withEventCollector(async (emit, events) => {
        let adapter: PlatformAdapter | undefined;
        let read: Awaited<ReturnType<WatchStreakSource["read"]>> | undefined;
        const checkedAt = new Date().toISOString();
        try {
          adapter = createAdapter(platform, settings, emit);
          if (!adapter.watchStreaks) {
            unsupported.add(platform);
            return;
          }
          await commitList(platform, accountId, isCurrent, (latest) =>
            withoutForeignList(latest, platform, accountId),
          );
          if (!isCurrent()) return;
          read = await adapter.watchStreaks.read({ signal: operation.signal });
          if (read.accountId !== accountId) {
            read = undefined;
            throw new Error("the list belongs to another account");
          }
        } catch (error) {
          if (operation.signal.aborted) return;
          emit({
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watch streak read failed: ${errorMessage(error)}`,
          });
        }
        adapter?.flushRouteDiagnostics?.(emit);
        const entries = read?.entries;
        await commitList(platform, accountId, isCurrent, (latest) => {
          const previous = latest.watchStreakLists?.[platform];
          const list: WatchStreakList = entries
            ? { accountId, checkedAt, fetchedAt: checkedAt, entries }
            : {
                accountId,
                checkedAt,
                ...(previous?.fetchedAt ? { fetchedAt: previous.fetchedAt } : {}),
                entries: previous?.entries ?? [],
              };
          return { ...latest, watchStreakLists: { ...latest.watchStreakLists, [platform]: list } };
        });
        await reportBestEffort(events);
      });
    } catch (error) {
      if (!operation.signal.aborted) {
        await reportBestEffort([
          {
            category: "diagnostic",
            platform,
            level: "debug",
            message: `Watch streak commit failed: ${errorMessage(error)}`,
          },
        ]);
      }
    } finally {
      running.delete(platform);
    }
  }

  return { abortWatchStreaks, ensureWatchStreakJob, runWatchStreaks };
}
