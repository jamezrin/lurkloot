import type { ActivityEvent, PageContextOpenReason } from "@lurkloot/shared/events";
import type {
  CriticalFailureReason,
  CriticalHealthState,
  FailureRecord,
  UnreachablePage,
} from "@lurkloot/shared/criticalHealth";
import {
  CRITICAL_HEALTH_RECORD_LIMIT,
  DEFAULT_CRITICAL_HEALTH,
} from "@lurkloot/shared/criticalHealth";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";

// Deliberately conservative constants, not settings. The prompt tells the user
// the extension is broken; a false positive is worse than a late one.
export const FAILING_WINDOW_MS = 45 * 60 * 1000;
// A floor on observations, so a handful of ticks can never flag on wall-clock time alone.
// Under MAX_TICK_DELTA_MS below it is implied rather than binding (reaching the window takes
// FAILING_WINDOW_MS / MAX_TICK_DELTA_MS + 1 ticks); it is kept explicit so tightening either
// constant cannot silently reintroduce a low-evidence flag.
export const MIN_FAILING_TICKS = 6;
// A single tick may report a huge delta after the browser was suspended. Clamp it
// so wall-clock sleep can never substitute for observed failing time.
export const MAX_TICK_DELTA_MS = 5 * 60 * 1000;
export const TAB_CHURN_WINDOW_MS = 10 * 60 * 1000;
export const TAB_CHURN_LIMIT = 5;
// A failing page can be reopened at the 30-minute backoff cap. Five such
// rejections are evidence of a loop even though they never share ten minutes.
const REJECTED_CONTEXT_WINDOW_MS = 3 * 60 * 60 * 1000;
const COOLDOWN_MS = FAILING_WINDOW_MS;

export interface CriticalHealthObservation {
  at: number;
  // The tick ended in error. The scheduler sets this for platform backoff, for a
  // campaign refresh failure, and for any error thrown later in the farming
  // work (which is also what leaves the session in status "error"). A tick that
  // reached no conclusion at all — platform disabled, authentication unhealthy —
  // is NOT failing: it reports a neutral observation instead, so the pruning
  // still runs without charging failing time.
  failing: boolean;
  // watchedMinutes increased for the active reward this tick.
  //
  // Today this field cannot affect the outcome, and that is by design rather than
  // by accident. The prompt fires only on sustained API failure or managed-tab
  // churn — a deliberate product decision to keep it reserved for the cases we can
  // be certain about — so the reducer uses a strict AND and the scheduler's only
  // accrual observation reports `progressed` alongside `failing: false`, which
  // already takes the reset branch on its own. A healthy API that accrues nothing
  // is out of scope here; it is covered separately by the stuck detector (#53) and
  // its own gentler notification. Do NOT "fix" this by making a healthy tick count
  // as failing. The field is retained so the reducer stays correct for any future
  // caller that genuinely reports progress during a failing tick.
  progressed: boolean;
  // An accrual precondition broke mid-window (channel offline, category change,
  // heartbeat unhealthy, fallback, pause, manual watch, target switch).
  preconditionBroke: boolean;
  // The tick reached no verdict at all — the platform is disabled, or signed
  // out — as opposed to concluding that it is healthy. Without this the two are
  // indistinguishable: a clean tick that simply did not accrue this minute
  // reports the same three booleans as the seeded neutral observation, and only
  // carries watchedMinutes to tell them apart.
  //
  // It exists so the reducer can decline to treat "no information" as evidence
  // of a clean tick. Everything else about the reset branch still applies: an
  // inconclusive observation must keep clearing the failing counters, keep
  // pruning the churn window, and keep releasing the breaker, because a
  // platform that only ever takes an early exit still has to be able to
  // recover.
  inconclusive?: boolean;
  watchedMinutes?: number;
  record?: Omit<FailureRecord, "at" | "platform">;
}

export interface CriticalHealthTransition {
  state: SchedulerState;
  event?: ActivityEvent;
}

// A managed tab this extension opened. Only page contexts carry a PageContextOpenReason,
// so the union keeps watch-tab opens from having to invent one.
export type PageContextOpenAccountingReason =
  | PageContextOpenReason
  | "integrity_rejection_recovery"
  | "integrity_readiness"
  | "proactive_integrity_refresh";

export type ManagedTabOpen =
  | {
      source: "page_context";
      reason: PageContextOpenAccountingReason;
    }
  | { source: "watch_tab" };

function breadcrumb(open: ManagedTabOpen): Omit<FailureRecord, "at" | "platform"> {
  return open.source === "page_context"
    ? { kind: "context_open", code: open.reason }
    : { kind: "watch_tab_open" };
}

function current(state: SchedulerState, platform: Platform): CriticalHealthState {
  return state.criticalHealth?.[platform] ?? DEFAULT_CRITICAL_HEALTH;
}

function withHealth(
  state: SchedulerState,
  platform: Platform,
  health: CriticalHealthState,
): SchedulerState {
  return { ...state, criticalHealth: { ...state.criticalHealth, [platform]: health } };
}

function appendRecord(
  records: readonly FailureRecord[],
  platform: Platform,
  at: number,
  record: Omit<FailureRecord, "at" | "platform"> | undefined,
): readonly FailureRecord[] {
  if (!record) return records;
  return [...records, { ...record, at: new Date(at).toISOString(), platform }].slice(
    -CRITICAL_HEALTH_RECORD_LIMIT,
  );
}

function inCooldown(health: CriticalHealthState, at: number): boolean {
  return health.cooldownUntil !== undefined && at < Date.parse(health.cooldownUntil);
}

// The trim is only safe because `churning` tests `>= TAB_CHURN_LIMIT` against the same
// constant: keeping exactly TAB_CHURN_LIMIT stamps is enough to trip and to keep the
// breaker open. If either the limit or that comparison changes, this must change in step
// or the trim silently discards evidence.
function pruneOpens(
  opens: readonly string[],
  at: number,
  windowMs = TAB_CHURN_WINDOW_MS,
): string[] {
  return opens.filter((stamp) => at - Date.parse(stamp) <= windowMs).slice(-TAB_CHURN_LIMIT);
}

// While flagged the breaker stays open until the user dismisses. While unflagged it is
// held open only by live churn evidence, so the window drains on its own — an open
// breaker suppresses new opens — and the platform recovers without a prompt. This never
// opens the breaker; only crossing the threshold in recordManagedTabOpen, or
// recordRejectedManagedPageContext, or holdManagedTabBreaker on a flagged platform, does that.
function releaseBreaker(
  health: CriticalHealthState,
  opens: readonly string[],
  rejectedOpens: readonly string[],
): boolean {
  if (health.status === "flagged") return health.breakerOpen;
  return health.breakerOpen && (opens.length > 0 || rejectedOpens.length >= TAB_CHURN_LIMIT);
}

function flag(
  health: CriticalHealthState,
  platform: Platform,
  at: number,
  reason: CriticalFailureReason,
): { health: CriticalHealthState; event: ActivityEvent } {
  return {
    health: {
      ...health,
      status: "flagged",
      reason,
      flaggedAt: new Date(at).toISOString(),
    },
    event: {
      category: "activity",
      code: "critical_failure_detected",
      level: "error",
      platform,
      data: { reason },
    },
  };
}

export function observeCriticalHealth(
  state: SchedulerState,
  platform: Platform,
  observation: CriticalHealthObservation,
): CriticalHealthTransition {
  const health = current(state, platform);
  const records = appendRecord(health.records, platform, observation.at, observation.record);
  const lastObservedAt = health.lastObservedAt ? Date.parse(health.lastObservedAt) : undefined;
  // Re-evaluated every tick as open timestamps age out of their windows.
  // Deliberately NOT driven by the tick looking clean: an open breaker pauses the
  // platform, so ticks look clean by construction and that would undo the mitigation.
  const managedTabOpens = pruneOpens(health.managedTabOpens, observation.at);
  const rejectedPageContextOpens = pruneOpens(
    health.rejectedPageContextOpens ?? [],
    observation.at,
    REJECTED_CONTEXT_WINDOW_MS,
  );
  const breakerOpen = releaseBreaker(health, managedTabOpens, rejectedPageContextOpens);

  // Any of these means the platform is not in a continuous no-value episode.
  if (!observation.failing || observation.progressed || observation.preconditionBroke) {
    const { lastObservedAt: _previousObservedAt, ...carried } = health;
    const reset: CriticalHealthState = {
      ...carried,
      failingMs: 0,
      failingTicks: 0,
      managedTabOpens,
      ...(health.rejectedPageContextOpens ? { rejectedPageContextOpens } : {}),
      breakerOpen,
      records,
      // An inconclusive observation clears the stamp instead of advancing it.
      // It is the tick clock for *failing* time, so a tick that concluded
      // nothing is not a reading to measure the next gap from. Clearing sends
      // the next genuinely failing tick down the cold-start path below, which
      // charges delta = 0 — it under-counts, so it can only ever flag later,
      // never sooner. Advancing it would also rewrite storage every tick for a
      // platform that is doing nothing, and the stamp does not even survive the
      // round trip (normalizeCriticalHealth drops it on load).
      ...(observation.inconclusive
        ? {}
        : { lastObservedAt: new Date(observation.at).toISOString() }),
    };
    if (observation.watchedMinutes !== undefined)
      reset.lastWatchedMinutes = observation.watchedMinutes;
    return { state: withHealth(state, platform, reset) };
  }

  // Only the very first observation of a platform charges nothing, because the reset
  // branch above also stamps lastObservedAt. So the gap between the last clean tick and
  // the first failing tick counts as failing time, while a cold start under-counts by one
  // tick. Both are deliberate: charging the gap keeps a platform that fails right after a
  // clean tick honest, and under-counting a cold start only ever flags later, never sooner.
  const delta =
    lastObservedAt === undefined
      ? 0
      : Math.min(Math.max(observation.at - lastObservedAt, 0), MAX_TICK_DELTA_MS);
  const next: CriticalHealthState = {
    ...health,
    failingMs: health.failingMs + delta,
    failingTicks: health.failingTicks + 1,
    lastObservedAt: new Date(observation.at).toISOString(),
    managedTabOpens,
    ...(health.rejectedPageContextOpens ? { rejectedPageContextOpens } : {}),
    breakerOpen,
    records,
  };
  if (observation.watchedMinutes !== undefined)
    next.lastWatchedMinutes = observation.watchedMinutes;

  const ready = next.failingMs >= FAILING_WINDOW_MS && next.failingTicks >= MIN_FAILING_TICKS;
  if (!ready || next.status === "flagged" || inCooldown(next, observation.at)) {
    return { state: withHealth(state, platform, next) };
  }

  const flagged = flag(next, platform, observation.at, "no_progress");
  return { state: withHealth(state, platform, flagged.health), event: flagged.event };
}

export function recordManagedTabOpen(
  state: SchedulerState,
  platform: Platform,
  at: number,
  open: ManagedTabOpen,
): CriticalHealthTransition {
  const health = current(state, platform);
  // Page contexts and watch tabs share one window: a reopen storm of either kind is the
  // same symptom, and the real-world report that motivated this was watch tabs alone.
  const opens = pruneOpens([...health.managedTabOpens, new Date(at).toISOString()], at);
  const churning = opens.length >= TAB_CHURN_LIMIT;
  // The breaker is applied independently of the prompt: a platform already flagged for
  // another reason, or inside a post-dismissal cooldown, still needs the reopen loop
  // stopped even though it emits no new event. It never closes here — observeCriticalHealth
  // owns the release once the evidence ages out.
  const next: CriticalHealthState = {
    ...health,
    managedTabOpens: opens,
    breakerOpen: health.breakerOpen || churning,
    records: appendRecord(health.records, platform, at, breadcrumb(open)),
  };

  return applyChurnFlag(state, platform, at, next, churning);
}

// The owner calls this at most once for a newly created context, when document
// inspection or a page challenge rejects it. Reusing it never adds evidence.
export function recordRejectedManagedPageContext(
  state: SchedulerState,
  platform: Platform,
  at: number,
): CriticalHealthTransition {
  const health = current(state, platform);
  const rejectedPageContextOpens = pruneOpens(
    [...(health.rejectedPageContextOpens ?? []), new Date(at).toISOString()],
    at,
    REJECTED_CONTEXT_WINDOW_MS,
  );
  const churning = rejectedPageContextOpens.length >= TAB_CHURN_LIMIT;
  return applyChurnFlag(
    state,
    platform,
    at,
    {
      ...health,
      rejectedPageContextOpens,
      breakerOpen: health.breakerOpen || churning,
    },
    churning,
  );
}

// Mirrors the registry's hold on opening tabs (see noteUnreachablePage). A
// failed connection says nothing about the platform, so it flags nothing.
export function recordUnreachablePage(
  state: SchedulerState,
  platform: Platform,
  page: UnreachablePage | undefined,
): SchedulerState {
  const { unreachablePage: previous, ...health } = current(state, platform);
  if (previous?.origin === page?.origin && previous?.since === page?.since) return state;
  return withHealth(state, platform, { ...health, ...(page ? { unreachablePage: page } : {}) });
}

// Whether the platform can take one tick more than its own without the churn
// detector reading the tabs that tick opens as a loop (#1456). A tick opens at
// most a watch tab and a page context, so both must still fit under the limit.
// It reads the detector's own evidence, so a tab that was already open, another
// reward and a page context all count.
export function hasRoomForExtraTick(
  state: SchedulerState,
  platform: Platform,
  at: number,
): boolean {
  const health = current(state, platform);
  const opens = pruneOpens(health.managedTabOpens, at);
  const rejected = pruneOpens(
    health.rejectedPageContextOpens ?? [],
    at,
    REJECTED_CONTEXT_WINDOW_MS,
  );
  return (
    !health.breakerOpen
    && opens.length + 2 < TAB_CHURN_LIMIT
    && rejected.length + 1 < TAB_CHURN_LIMIT
  );
}

// Entries can share a timestamp. Subtract occurrences present at the start of
// the tick so two physical opens at the same time still count twice.
function newEntries<T>(before: readonly T[], latest: readonly T[], key: (entry: T) => string): T[] {
  const counts = new Map<string, number>();
  for (const entry of before) {
    const id = key(entry);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return latest.filter((entry) => {
    const id = key(entry);
    const count = counts.get(id) ?? 0;
    if (count === 0) return true;
    counts.set(id, count - 1);
    return false;
  });
}

// A platform tick can open at most one watch tab. If it also closed the tab
// before publication, the opening registry no longer has it. Preserve only
// the open, never the discarded decision's health observation.
export function recordDiscardedWatchOpen(
  draft: SchedulerState,
  before: SchedulerState,
  latest: SchedulerState,
  platform: Platform,
): CriticalHealthTransition {
  const watchOpens = (state: SchedulerState) =>
    current(state, platform).records.filter(({ kind }) => kind === "watch_tab_open");
  const [opened] = newEntries(watchOpens(before), watchOpens(draft), ({ at }) => at);
  return opened
    ? recordManagedTabOpen(latest, platform, Date.parse(opened.at), { source: "watch_tab" })
    : { state: latest };
}

// Keep the tick's observation and add only the new page-context evidence
// persisted during its effects. Older entries may have aged out in the tick.
export function rebaseCriticalHealth(
  draft: SchedulerState,
  before: SchedulerState,
  latest: CriticalHealthState,
  platform: Platform,
  at: number,
): CriticalHealthTransition {
  // The tick never writes the unreachable page, so the saved one stands.
  const { unreachablePage: _stale, ...health } = current(draft, platform);
  const baseline = current(before, platform);
  const mergeOpens = (
    prior: readonly string[],
    tick: readonly string[],
    saved: readonly string[],
  ) =>
    [...tick, ...newEntries(prior, saved, (stamp) => stamp)].sort(
      (left, right) => Date.parse(left) - Date.parse(right),
    );
  const managedTabOpens = pruneOpens(
    mergeOpens(baseline.managedTabOpens, health.managedTabOpens, latest.managedTabOpens),
    at,
  );
  const rejectedPageContextOpens = pruneOpens(
    mergeOpens(
      baseline.rejectedPageContextOpens ?? [],
      health.rejectedPageContextOpens ?? [],
      latest.rejectedPageContextOpens ?? [],
    ),
    at,
    REJECTED_CONTEXT_WINDOW_MS,
  );
  const contextRecords = newEntries(
    baseline.records.filter(({ kind }) => kind === "context_open"),
    latest.records.filter(({ kind }) => kind === "context_open"),
    ({ at, code }) => JSON.stringify([at, code]),
  );
  const records = [...health.records, ...contextRecords]
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(-CRITICAL_HEALTH_RECORD_LIMIT);
  // A watch tab from the tick and a page context from the separate commit can
  // cross the churn limit together even when neither did so on its own.
  const churning =
    managedTabOpens.length >= TAB_CHURN_LIMIT || rejectedPageContextOpens.length >= TAB_CHURN_LIMIT;
  return applyChurnFlag(
    draft,
    platform,
    at,
    {
      ...health,
      ...(latest.status === "flagged"
        ? { status: latest.status, reason: latest.reason, flaggedAt: latest.flaggedAt }
        : {}),
      ...(latest.unreachablePage ? { unreachablePage: latest.unreachablePage } : {}),
      managedTabOpens,
      ...(health.rejectedPageContextOpens || latest.rejectedPageContextOpens
        ? { rejectedPageContextOpens }
        : {}),
      breakerOpen: health.breakerOpen || latest.breakerOpen || churning,
      records,
    },
    churning,
  );
}

function applyChurnFlag(
  state: SchedulerState,
  platform: Platform,
  at: number,
  health: CriticalHealthState,
  churning: boolean,
): CriticalHealthTransition {
  if (!churning || health.status === "flagged" || inCooldown(health, at)) {
    return { state: withHealth(state, platform, health) };
  }

  const flagged = flag(health, platform, at, "page_context_churn");
  return { state: withHealth(state, platform, flagged.health), event: flagged.event };
}

// A managed tab the platform keeps rejecting (#794) is reopened after every
// backoff, and backoff spaces those opens too far apart for the churn window to
// trip. Once the platform is flagged the user has been told, so the next
// rejected open holds the breaker until they dismiss, as a churn flag would.
export function holdManagedTabBreaker(state: SchedulerState, platform: Platform): SchedulerState {
  const health = current(state, platform);
  if (health.status !== "flagged" || health.breakerOpen) return state;
  return withHealth(state, platform, { ...health, breakerOpen: true });
}

export function dismissCriticalFailure(
  state: SchedulerState,
  platform: Platform,
  at: number,
): CriticalHealthTransition {
  const health = current(state, platform);
  if (health.status !== "flagged") return { state };

  const reason = health.reason ?? "no_progress";
  const next: CriticalHealthState = {
    ...DEFAULT_CRITICAL_HEALTH,
    ...(health.unreachablePage ? { unreachablePage: health.unreachablePage } : {}),
    records: health.records,
    dismissedAt: new Date(at).toISOString(),
    cooldownUntil: new Date(at + COOLDOWN_MS).toISOString(),
  };

  return {
    state: withHealth(state, platform, next),
    event: {
      category: "activity",
      code: "critical_failure_cleared",
      level: "info",
      platform,
      data: { reason },
    },
  };
}

// Task 7 gates creation of BOTH managed tab kinds on this.
export function isManagedTabBreakerOpen(state: SchedulerState, platform: Platform): boolean {
  return current(state, platform).breakerOpen;
}
