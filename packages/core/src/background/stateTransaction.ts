import type { EngineEvent } from "@lurkloot/shared/events";
import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type PlatformSettings,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { normalizeRewardFilter, rewardGroupKinds } from "@lurkloot/shared/rewardFilter";
import { refreshSkippedRewards } from "@lurkloot/shared/skippedRewards";
import type { PlatformAdapter } from "../platforms/adapter";
import {
  currentManagedPageContextTabs,
  currentManagedPageContextTabsRevision,
  type TabRegistry,
} from "../core/tabRegistry";
import {
  type CampaignsLeaving,
  campaignsLeaving,
  hasCampaignsToKeep,
  limitCampaignHistory,
  recordCampaignHistory,
} from "../core/campaignHistory";
import { dropRemovedCampaigns } from "../core/removedCampaigns";
import { stampObtainedRewards } from "../core/obtainedRewards";
import { heartbeatContextKey, validTablessHeartbeatCadence } from "../core/heartbeatCadence";
import { jsonEquivalent, mergePlatformState, schedulerStateEquivalent } from "./platformState";

// The state transaction (#585): the locks that serialize settings and
// scheduler-state writes, the commits made under them, and the hooks that
// observe accepted commits. docs/architecture.md ("Commits and locks")
// describes the model.

// Locks in acquisition order. A lock may only be taken while every lock held by
// the same operation comes earlier in this list.
export const TRANSACTION_LOCKS = ["settings", "twitch", "kick", "heartbeat", "commit"] as const;
export type TransactionLock = (typeof TRANSACTION_LOCKS)[number];

// Test instrumentation. The host leaves it out; the test suite supplies one
// backed by node:async_hooks so each operation knows which locks it holds.
export interface LockTracker {
  // The locks held by the calling operation, in acquisition order.
  held(): readonly TransactionLock[];
  // Runs `operation` (and everything it starts) as holding `held`.
  run<T>(held: readonly TransactionLock[], operation: () => T): T;
  // A lock-order violation or nested commit. Reported as well as thrown, since
  // a best-effort caller may swallow the rejection.
  violation(error: Error): void;
}

export class LockOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockOrderError";
  }
}

// What a settings commit changes for one platform:
// - "discovery": discovery and selection are both out of date;
// - "selection": only the order, or only campaigns left out, so discovery holds
//   and only selection is redone.
// A platform the patch does not touch has no entry.
export type SettingsEffect = "discovery" | "selection";
export type SettingsEffects = Partial<Record<Platform, SettingsEffect>>;

// Settings that only decide the order campaigns are farmed in. Discovery does
// not read them, so saving one keeps the discovered campaigns and channels.
// A pin or a star also decides what is farmed, so it needs its channels found,
// when its Queue group farms other reward kinds than the group it leaves
// (#932): pinning or starring then moves the campaign onto a different filter,
// and an empty group (only pins farming, say) is skipped by discovery.
const RANKING_SETTING_KEYS = new Set(["priorityMode"]);
const RANKING_PLATFORM_SETTING_KEYS = new Set(["favouriteCategories", "campaignPins"]);
// Read by the streak lane on its own job (#1272). Neither discovery nor the
// choice of what to farm depends on them.
const STREAK_PLATFORM_SETTING_KEYS = new Set([
  "watchStreakDefault",
  "watchStreakChannels",
  "watchStreakIgnoredChannels",
  "watchlistSecondChannel",
]);

// Whether moving a campaign into `group` leaves its reward kinds as they were.
// A pin can move a campaign out of the favourite group as well as out of the
// rest; a star only moves an unpinned one out of the rest.
function groupMoveKeepsKinds(
  current: Pick<EngineSettings, "platform">,
  platform: Platform,
  group: "pinned" | "favourite",
): boolean {
  const filter = normalizeRewardFilter(current.platform[platform].rewardFilter, platform);
  const kinds = rewardGroupKinds(filter, group).join();
  if (kinds !== filter.kinds.join()) return false;
  return group === "favourite" || kinds === filter.favouriteKinds.join();
}

// Whether the list as saved only takes campaigns out of farming: one more
// excluded, or one pick fewer (in "picked" mode no picks means none, not all).
// Discovery has looked up every campaign that is left. Lifting an exclusion or
// picking brings back one it skipped, so that rediscovers.
function onlyLeavesCampaignsOut(key: string, value: unknown, current: PlatformSettings): boolean {
  if (!Array.isArray(value)) return false;
  if (key === "excludedCampaignIds")
    return current.excludedCampaignIds.every((id) => value.includes(id));
  return key === "pickedCampaignIds" && value.every((id) => current.pickedCampaignIds.includes(id));
}

function isRankingOnlyPlatformKey(
  key: string,
  value: unknown,
  current: Pick<EngineSettings, "platform">,
  platform: Platform,
): boolean {
  if (onlyLeavesCampaignsOut(key, value, current.platform[platform])) return true;
  if (STREAK_PLATFORM_SETTING_KEYS.has(key)) return true;
  if (!RANKING_PLATFORM_SETTING_KEYS.has(key)) return false;
  if (key === "campaignPins") return groupMoveKeepsKinds(current, platform, "pinned");
  return groupMoveKeepsKinds(current, platform, "favourite");
}

export function isRankingOnlyPatch(
  patch: SettingsPatch,
  current: Pick<EngineSettings, "platform">,
): boolean {
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  return keys.every((key) => {
    if (key !== "platform") return RANKING_SETTING_KEYS.has(key);
    return PLATFORMS.every((platform) => {
      const platformPatch = patch.platform?.[platform];
      if (!platformPatch) return true;
      return Object.entries(platformPatch).every(([platformKey, value]) =>
        isRankingOnlyPlatformKey(platformKey, value, current, platform),
      );
    });
  });
}

export function settingsPatchEffects(
  patch: SettingsPatch,
  current: Pick<EngineSettings, "platform">,
): SettingsEffects {
  const keys = Object.keys(patch);
  const platforms =
    keys.every((key) => key === "platform") && patch.platform
      ? PLATFORMS.filter((platform) => patch.platform?.[platform] !== undefined)
      : PLATFORMS;
  // Anything the ranking-only rules do not recognize counts as "discovery": the
  // safe default, since it only costs an extra refresh.
  const effect: SettingsEffect = isRankingOnlyPatch(patch, current) ? "selection" : "discovery";
  return Object.fromEntries(platforms.map((platform) => [platform, effect]));
}

// A commit guard: the operation's expected generation, as an abort signal or a
// predicate. A commit whose guard no longer holds is "stale" and writes nothing.
// Work that already happened (a claim, a tab opened or closed) commits without
// a guard, so it merges even after its operation was superseded.
export type CommitGuard = AbortSignal | (() => boolean);

export type CommitResult =
  | {
      readonly status: "accepted";
      readonly previous: SchedulerState;
      readonly state: SchedulerState;
    }
  | { readonly status: "unchanged"; readonly state: SchedulerState }
  | { readonly status: "stale" };

export interface CommitOptions {
  // Write even when the result is equivalent to the stored state.
  writeEquivalent?: boolean;
  // Runs synchronously after the save, before the commit lock is released.
  afterSave?(state: SchedulerState): void;
}

export interface PreparedSettingsCommit<S> {
  readonly previous: S;
  readonly patch: SettingsPatch;
  readonly settings: S;
  readonly effects: SettingsEffects;
}

export type CommittedChange<S> =
  | {
      readonly kind: "state";
      readonly platforms: readonly Platform[];
      readonly previous: SchedulerState;
      readonly state: SchedulerState;
      // When the commit was accepted (ms since the epoch). A hook that judges
      // time-dependent facts, such as a manual watch's freshness, judges both
      // sides at this moment rather than whenever it happens to run.
      readonly committedAt: number;
    }
  | {
      readonly kind: "settings";
      readonly previous: S;
      // The patch as saved, computed from `previous`. A hook keys on what the
      // save asked for (say, a platform switched off) rather than re-deriving it.
      readonly patch: SettingsPatch;
      readonly settings: S;
      readonly effects: SettingsEffects;
      // Written by the host's startup reconcile (lifecycle.ts), which brings
      // every service up itself. Services do not react to it.
      readonly startup: boolean;
    };

// A tick that committed its decision, whether or not that changed the stored
// state (#695). The services that follow a tick (the discovery-signal
// observers, the channel-points push) reconcile against it from their own
// hook. A superseded or failed tick concludes nothing.
export interface TickConclusion<S> {
  readonly platforms: readonly Platform[];
  // The state the tick committed.
  readonly state: SchedulerState;
  readonly settings: S;
  readonly adapters: Record<Platform, PlatformAdapter>;
  // Aborted once the tick is cancelled: a hook then does nothing.
  readonly signal: AbortSignal;
  // Each observer's epoch, read under the tick's lock when it committed. A
  // stop since then bumps it, so a reconcile against this commit backs off.
  readonly observerEpochs: {
    readonly discoverySignals: Partial<Record<Platform, number>>;
    readonly channelPointsPush: number;
    readonly chatPresence: Partial<Record<Platform, number>>;
  };
  // Tags a hook's own diagnostics with the tick, as the tick tags its own.
  correlate(events: readonly EngineEvent[]): EngineEvent[];
  // Hands the tick work it waits for before it ends. A hook starts long work
  // (an observer opening its socket) and returns, rather than awaiting it:
  // the hook lane would otherwise hold up every later hook on the platform,
  // such as the stop an auth invalidation commits meanwhile.
  follow(work: Promise<void>): void;
}

export type TickConclusionHook<S> = (tick: TickConclusion<S>) => void | Promise<void>;

// Called once per accepted commit, in registration order, after the locks
// guarding the commit are released. A hook that changes state makes its own
// commit; it is queued like any other, never nested in the one it observes.
export type CommitHook<S> = (change: CommittedChange<S>) => void | Promise<void>;

export interface StateTransactionPorts<S extends EngineSettings> {
  loadSettings(): Promise<S>;
  saveSettings(settings: S): Promise<void>;
  loadState(): Promise<SchedulerState>;
  saveState(state: SchedulerState): Promise<void>;
  applySettingsPatch?(current: S, patch: SettingsPatch): S;
  lockTracker?: LockTracker;
  // Reports a failure that costs the commit nothing but upkeep.
  warn?(message: string): void;
  // The controller's tab registry, whose page-context snapshot the commit merges.
  tabRegistry: TabRegistry;
}

// The end of every campaign the popup can still list, of any account: those
// Completed keeps and the stored ones, whose end is the newer.
function listedCampaignEnds(
  state: SchedulerState,
  platform: Platform,
): ReadonlyMap<string, string | undefined> {
  return new Map(
    [
      ...(state.campaignHistory?.[platform] ?? []).map(({ campaign }) => campaign),
      ...state.campaigns[platform],
    ].map(({ id, endsAt }) => [id, endsAt]),
  );
}

// Count absent timestamps against the campaigns that will actually be stored.
// The history keeps what leaves the list first, so a removal drops it from both.
function prepareCampaigns(
  latest: SchedulerState,
  next: SchedulerState,
  keepFinishedCampaigns: boolean,
  leaving: CampaignsLeaving,
): SchedulerState {
  const recorded = recordCampaignHistory(latest, next, keepFinishedCampaigns, leaving);
  const remaining = dropRemovedCampaigns(recorded);
  return stampObtainedRewards(latest, limitCampaignHistory(remaining));
}

export function createStateTransaction<S extends EngineSettings>(ports: StateTransactionPorts<S>) {
  const tracker = ports.lockTracker;
  const chains: Record<Exclude<TransactionLock, "heartbeat">, Promise<unknown>> = {
    settings: Promise.resolve(),
    twitch: Promise.resolve(),
    kick: Promise.resolve(),
    commit: Promise.resolve(),
  };
  const hooks: CommitHook<S>[] = [];
  const tickHooks: TickConclusionHook<S>[] = [];
  // One hook queue per platform. A state commit's hooks queue on the lanes of
  // the platforms it wrote, a settings commit's on every lane, so hooks for one
  // platform's commits run in commit order and never wait on the other's.
  const hookLanes: Record<Platform, Promise<void>> = {
    twitch: Promise.resolve(),
    kick: Promise.resolve(),
  };

  // Checks the lock order for the calling operation and returns `operation`
  // wrapped to run as holding `lock` as well.
  function admit<T>(lock: TransactionLock, operation: () => Promise<T>): () => Promise<T> {
    if (!tracker) return operation;
    const held = tracker.held();
    const rank = TRANSACTION_LOCKS.indexOf(lock);
    const blocking = held.find((heldLock) => TRANSACTION_LOCKS.indexOf(heldLock) >= rank);
    if (blocking) {
      const error = new LockOrderError(
        lock === "commit" && blocking === "commit"
          ? "Nested state commit: a commit cannot start while its operation holds the commit lock"
          : `Lock order violation: acquiring ${lock} while holding ${held.join(" → ")}`,
      );
      tracker.violation(error);
      return () => Promise.reject(error);
    }
    return () => tracker.run([...held, lock], operation);
  }

  function withLock<T>(
    lock: Exclude<TransactionLock, "heartbeat">,
    operation: () => Promise<T>,
  ): Promise<T> {
    // Awaited, and released through its own promise rather than a .then() on
    // the result: V8 follows an async stack trace only through a promise with a
    // single reaction, and the test lock tracker reads that trace to find the
    // call site of locked I/O.
    const previous = chains[lock];
    let release!: () => void;
    chains[lock] = new Promise<void>((resolve) => {
      release = resolve;
    });
    return admit(lock, async () => {
      try {
        await previous;
        return await operation();
      } finally {
        release();
      }
    })();
  }

  function withSettingsLock<T>(operation: () => Promise<T>): Promise<T> {
    return withLock("settings", operation);
  }

  function withPlatformLock<T>(platform: Platform, operation: () => Promise<T>): Promise<T> {
    return withLock(platform, operation);
  }

  // Takes each requested platform's lock in the fixed order Twitch → Kick.
  function withStateLock<T>(
    operation: () => Promise<T>,
    platforms: readonly Platform[] = PLATFORMS,
  ): Promise<T> {
    const targets = PLATFORMS.filter((platform) => platforms.includes(platform));
    const acquire = (index: number): Promise<T> => {
      const platform = targets[index];
      if (!platform) return operation();
      return withPlatformLock(platform, () => acquire(index + 1));
    };
    return acquire(0);
  }

  // A heartbeat lane is its own queue (heartbeat.ts). The transaction only
  // records it for the lock-order and locked-I/O checks.
  function trackHeartbeatLane<T>(operation: () => Promise<T>): Promise<T> {
    return admit("heartbeat", operation)();
  }

  function holds(lock: TransactionLock): boolean {
    return tracker?.held().includes(lock) ?? true;
  }

  function isStale(guard: CommitGuard | undefined): boolean {
    if (!guard) return false;
    return typeof guard === "function" ? !guard() : guard.aborted;
  }

  function notify(
    change: CommittedChange<S>,
    locks: readonly Exclude<TransactionLock, "heartbeat" | "commit">[],
  ): void {
    enqueueHooks(hooks, change, change.kind === "state" ? change.platforms : PLATFORMS, locks);
  }

  // Queues `registered` to run with `value` on `lanes`, once `locks` are
  // released.
  function enqueueHooks<T>(
    registered: readonly ((value: T) => void | Promise<void>)[],
    value: T,
    lanes: readonly Platform[],
    locks: readonly Exclude<TransactionLock, "heartbeat" | "commit">[],
  ): void {
    if (registered.length === 0) return;
    // The tails of the locks guarding this commit, as they are now: the hooks
    // run once the committing operation (and anything queued before it) has
    // released them, not while the commit's caller still holds them.
    const released = Promise.all(locks.map((lock) => chains[lock]));
    const run = async () => {
      await released;
      for (const hook of [...registered]) {
        try {
          await hook(value);
        } catch {
          // A hook's failure is its own; it cannot undo an accepted commit.
        }
      }
    };
    const previous = Promise.all(lanes.map((lane) => hookLanes[lane]));
    const queued = previous.then(() => (tracker ? tracker.run([], run) : run()));
    for (const lane of lanes) hookLanes[lane] = queued;
  }

  // Publishes a tick's conclusion to the hooks that follow ticks. Called with
  // the tick's platform locks held; the hooks queue on those platforms' lanes
  // behind its commit's own hooks.
  function concludeTick(tick: TickConclusion<S>): void {
    enqueueHooks(tickHooks, tick, tick.platforms, ["settings", ...tick.platforms]);
  }

  function onTickConcluded(hook: TickConclusionHook<S>): () => void {
    tickHooks.push(hook);
    return () => {
      const index = tickHooks.indexOf(hook);
      if (index !== -1) tickHooks.splice(index, 1);
    };
  }

  function onCommit(hook: CommitHook<S>): () => void {
    hooks.push(hook);
    return () => {
      const index = hooks.indexOf(hook);
      if (index !== -1) hooks.splice(index, 1);
    };
  }

  // Counts saves. Every save goes through saveStateDirect, so an unchanged
  // count means storage still holds what an earlier load returned.
  let stateRevision = 0;

  async function saveStateDirect(state: SchedulerState): Promise<void> {
    const { events: _legacyEvents, ...operationalState } = state as SchedulerState & {
      events?: unknown;
    };
    stateRevision += 1;
    await ports.saveState(operationalState);
  }

  // Whether to keep the campaigns `next` drops (keepFinishedCampaigns). The
  // settings are read only when it drops one worth keeping, or brings a history
  // the stored state does not hold (one built from a copy read before the
  // history was deleted), which few commits do. Read without the settings lock:
  // a commit racing the setting being turned off may keep one campaign more,
  // which the popup does not show.
  async function keepsFinishedCampaigns(
    latest: SchedulerState,
    next: SchedulerState,
    leaving: CampaignsLeaving,
  ): Promise<boolean> {
    const bringsHistory =
      next.campaignHistory !== undefined
      && next.campaignHistory !== latest.campaignHistory
      && !jsonEquivalent(next.campaignHistory, latest.campaignHistory);
    if (!bringsHistory && !hasCampaignsToKeep(leaving)) return true;
    return (await ports.loadSettings()).keepFinishedCampaigns;
  }

  // Deletes the kept campaigns while keepFinishedCampaigns is off. It writes
  // nothing when there are none, so it is safe to run again, as a retry of a
  // deletion that failed. The settings transitions run it after each settings
  // save and at startup.
  async function forgetFinishedCampaigns(settings: S): Promise<void> {
    if (settings.keepFinishedCampaigns) return;
    await commit([], undefined, (latest) =>
      latest.campaignHistory ? { ...latest, campaignHistory: undefined } : undefined,
    );
  }

  // Reads the stored scheduler state between commits.
  function readState(): Promise<SchedulerState> {
    return withLock("commit", () => ports.loadState());
  }

  // Reads settings and scheduler state as one consistent pair.
  function readSettingsAndState(): Promise<[S, SchedulerState]> {
    return withSettingsLock(() =>
      withLock("commit", () => Promise.all([ports.loadSettings(), ports.loadState()])),
    );
  }

  // The commit primitive: load the stored state, check the guard, apply
  // `mutate` synchronously, and save when the result differs. `mutate` returns
  // undefined to write nothing. Only `platforms` may change; the caller holds
  // their locks when the change depends on in-memory lifecycle state.
  function commit(
    platforms: readonly Platform[],
    guard: CommitGuard | undefined,
    mutate: (latest: SchedulerState) => SchedulerState | undefined,
    options: CommitOptions = {},
  ): Promise<CommitResult> {
    return withLock("commit", async () => {
      if (isStale(guard)) return { status: "stale" };
      const latest = await ports.loadState();
      if (isStale(guard)) return { status: "stale" };
      const changed = mutate(latest);
      const leaving = changed ? campaignsLeaving(latest, changed) : {};
      const keep = changed ? await keepsFinishedCampaigns(latest, changed, leaving) : true;
      if (isStale(guard)) return { status: "stale" };
      // Both commit paths also carry forward when each reward was obtained.
      const next = changed && prepareCampaigns(latest, changed, keep, leaving);
      if (
        next === undefined
        || (!options.writeEquivalent && schedulerStateEquivalent(latest, next))
      ) {
        return { status: "unchanged", state: latest };
      }
      await saveStateDirect(next);
      options.afterSave?.(next);
      notify({ kind: "state", platforms, previous: latest, state: next, committedAt: Date.now() }, [
        "settings",
        ...platforms,
      ]);
      return { status: "accepted", previous: latest, state: next };
    });
  }

  // Commits one platform's part of `snapshot`, merged into the latest stored
  // state. The live page-context registry and a still-current heartbeat cadence
  // win over the snapshot, since both move outside the platform lock.
  function commitPlatformSnapshot(
    platform: Platform,
    snapshot: SchedulerState,
    guard?: CommitGuard,
    onPersisted?: (state: SchedulerState) => void,
  ): Promise<CommitResult> {
    return withLock("commit", async () => {
      // The registry can change while storage I/O is in flight (for example a
      // page-context fallback reported by the heartbeat watcher). Retry the
      // short merge when its revision moved, so the last write is a compare-
      // and-swap style recapture rather than a stale snapshot overwrite.
      let result: CommitResult | undefined;
      while (true) {
        const latest = await ports.loadState();
        const currentSession = latest.sessions[platform];
        const nextSession = snapshot.sessions[platform];
        const currentCadence = validTablessHeartbeatCadence(currentSession);
        const nextCadence = validTablessHeartbeatCadence(nextSession);
        const retainsHeartbeatAuthority =
          currentCadence !== undefined
          && nextCadence !== undefined
          && currentCadence.generation === nextCadence.generation
          && currentCadence.contextKey === nextCadence.contextKey
          && heartbeatContextKey(currentSession) === currentCadence.contextKey
          && heartbeatContextKey(nextSession) === nextCadence.contextKey;
        const pageContextRevision = currentManagedPageContextTabsRevision(ports.tabRegistry);
        const livePageContexts = currentManagedPageContextTabs(ports.tabRegistry);
        const mergeSourcePageContexts = { ...snapshot.managedPageContextTabs };
        const livePageContext = livePageContexts[platform];
        if (livePageContext) mergeSourcePageContexts[platform] = livePageContext;
        else delete mergeSourcePageContexts[platform];
        const stateForMerge = {
          ...snapshot,
          managedPageContextTabs: mergeSourcePageContexts,
        };
        const mergeSource = retainsHeartbeatAuthority
          ? {
              ...stateForMerge,
              sessions: {
                ...snapshot.sessions,
                [platform]: {
                  ...nextSession,
                  lastHeartbeatAt: currentSession.lastHeartbeatAt,
                  lastHeartbeatOk: currentSession.lastHeartbeatOk,
                  heartbeatChecks: currentSession.heartbeatChecks,
                  tablessHeartbeat: currentCadence,
                },
              },
            }
          : stateForMerge;
        const mergedPlatform = mergePlatformState(latest, mergeSource, platform);
        const leaving = campaignsLeaving(latest, mergedPlatform);
        const keep = await keepsFinishedCampaigns(latest, mergedPlatform, leaving);
        if (isStale(guard)) {
          // An earlier pass may already have written; its hooks still run, but
          // the superseded operation publishes nothing.
          if (result?.status === "accepted") {
            notify(
              {
                kind: "state",
                platforms: [platform],
                previous: result.previous,
                state: result.state,
                committedAt: Date.now(),
              },
              ["settings", platform],
            );
          }
          return { status: "stale" };
        }
        const merged = prepareCampaigns(latest, mergedPlatform, keep, leaving);
        // A tick that decided nothing still restamps lastTickAt, so an
        // unguarded write churns storage every poll interval forever. The
        // disabled platform is the clearest case: its tick reaches the
        // scheduler's disabled branch and rebuilds the very same session on
        // every pass, and both tick alarms keep firing whether or not the
        // platform is enabled. Skip the write and leave lastTickAt where it
        // was — storage already holds this state, so callers must still treat
        // it as persisted, and `latest` (not `merged`) is what they observe.
        if (schedulerStateEquivalent(latest, merged)) {
          result =
            result?.status === "accepted"
              ? { ...result, state: latest }
              : { status: "unchanged", state: latest };
        } else {
          await saveStateDirect(merged);
          result = {
            status: "accepted",
            previous: result?.status === "accepted" ? result.previous : latest,
            state: merged,
          };
        }
        if (currentManagedPageContextTabsRevision(ports.tabRegistry) === pageContextRevision) {
          if (result.status === "accepted") {
            notify(
              {
                kind: "state",
                platforms: [platform],
                previous: result.previous,
                state: result.state,
                committedAt: Date.now(),
              },
              ["settings", platform],
            );
          } else {
            result = { status: "unchanged", state: latest };
          }
          onPersisted?.(result.state);
          return result;
        }
      }
    });
  }

  // Loads the settings once and works out the commit: the patch computed from
  // the stored value, the resulting settings, and each platform's effect. The
  // caller holds the settings lock and saves with saveSettingsCommit. Whatever
  // the patch, the stored skips are brought up to date with it.
  async function prepareSettingsCommit(
    update: (current: S) => SettingsPatch,
    apply: ((current: S, patch: SettingsPatch) => S) | undefined = ports.applySettingsPatch,
  ): Promise<PreparedSettingsCommit<S>> {
    if (!holds("settings")) {
      const error = new LockOrderError("A settings commit must hold the settings lock");
      tracker?.violation(error);
      throw error;
    }
    const previous = await ports.loadSettings();
    const patch = update(previous);
    const effects = settingsPatchEffects(patch, previous);
    if (!apply) {
      throw new Error("applySettingsPatch dependency is required to mutate settings");
    }
    const settings = await withCurrentSkips(previous, apply(previous, patch));
    return { previous, patch, settings, effects };
  }

  // Brings the skipped rewards up to date (refreshSkippedRewards) in `settings`
  // itself: a host can know the object applySettingsPatch returned by identity,
  // as the CLI's settings hub does. Only `previous`, returned unpatched, is
  // copied first. Done on saves and at startup, since only a save adds a skip,
  // so the engine never writes settings on its own. No effect follows: neither
  // an end nor a campaign that is gone has a part in farming.
  async function withCurrentSkips(previous: S, settings: S): Promise<S> {
    if (!PLATFORMS.some((name) => settings.platform[name].skippedRewards?.length)) return settings;
    // Only the read may fail: the save, which can be the one that turns farming
    // off, goes through without the upkeep, and the next one makes up for it.
    const state = await withLock("commit", async () => {
      try {
        return await ports.loadState();
      } catch (error) {
        ports.warn?.(`Could not bring the skipped rewards up to date: ${errorMessage(error)}`);
        return undefined;
      }
    });
    if (!state) return settings;
    const now = Date.now();
    let result = settings;
    for (const name of PLATFORMS) {
      // An empty list, as after a lost sign-in, says nothing about any campaign.
      if (state.campaigns[name].length === 0) continue;
      const skips = settings.platform[name].skippedRewards ?? [];
      const skippedRewards = refreshSkippedRewards(skips, listedCampaignEnds(state, name), now);
      if (skippedRewards === skips) continue;
      if (result === previous) result = { ...settings };
      result.platform = {
        ...result.platform,
        [name]: { ...result.platform[name], skippedRewards },
      };
    }
    return result;
  }

  async function saveSettingsCommit(
    prepared: PreparedSettingsCommit<S>,
    { startup = false }: { startup?: boolean } = {},
  ): Promise<void> {
    await ports.saveSettings(prepared.settings);
    notify(
      {
        kind: "settings",
        previous: prepared.previous,
        patch: prepared.patch,
        settings: prepared.settings,
        effects: prepared.effects,
        startup,
      },
      ["settings"],
    );
  }

  // Runs `operation` as holding no locks: the controller's public entry points
  // are host events, never part of whatever operation happens to be running.
  function detach<T>(operation: () => T): T {
    return tracker ? tracker.run([], operation) : operation();
  }

  // Resolves once every hook for the commits made so far to `platforms` (by
  // default, every platform) has run.
  async function settleCommitHooks(platforms: readonly Platform[] = PLATFORMS): Promise<void> {
    await Promise.all(platforms.map((platform) => hookLanes[platform]));
  }

  return {
    withSettingsLock,
    withPlatformLock,
    withStateLock,
    trackHeartbeatLane,
    readState,
    stateRevision: (): number => stateRevision,
    readSettingsAndState,
    commit,
    commitPlatformSnapshot,
    prepareSettingsCommit,
    saveSettingsCommit,
    forgetFinishedCampaigns,
    onCommit,
    concludeTick,
    onTickConcluded,
    settleCommitHooks,
    detach,
  };
}

export type StateTransaction<S extends EngineSettings> = ReturnType<
  typeof createStateTransaction<S>
>;
