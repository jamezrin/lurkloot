import type { Platform } from "./models";

export type CriticalFailureReason = "no_progress" | "page_context_churn";

export type FailureRecordKind =
  | "api_error"
  | "auth"
  | "context_open"
  | "watch_tab_open"
  | "no_accrual";

// One bounded, always-on breadcrumb. Recorded regardless of the diagnosticLogging
// setting (which defaults off), because the failure report is worthless without
// it. Never carries response bodies, tokens or cookies.
export interface FailureRecord {
  at: string;
  platform: Platform;
  kind: FailureRecordKind;
  code?: string;
  status?: number;
  detail?: string;
}

// A platform page that neither the background nor a tab could reach, so the
// connection failed rather than the platform. No tab opens on that origin until
// it answers a request.
export interface UnreachablePage {
  origin: string;
  since: string;
}

export interface CriticalHealthState {
  status: "ok" | "flagged";
  reason?: CriticalFailureReason;
  flaggedAt?: string;
  // Counters are deliberately NOT persisted: MV3 workers recycle constantly and
  // stale counters from an old outage must not accumulate across sessions.
  failingMs: number;
  failingTicks: number;
  // The clock for failing time, not an accrual marker: written on every
  // observation that reached a verdict, accruing or not. An inconclusive
  // observation (platform disabled, signed out) clears it instead, so the next
  // failing tick starts from a cold start rather than measuring a gap across a
  // period when nothing was being observed.
  lastObservedAt?: string;
  lastWatchedMinutes?: number;
  // Both managed page contexts and managed watch tabs, sharing one churn window.
  // Open timestamps survive worker restarts.
  managedTabOpens: readonly string[];
  // A longer window for newly created page contexts rejected by the platform.
  rejectedPageContextOpens?: readonly string[];
  // Not evidence about the platform: it outlives a dismissal and a worker
  // restart, and only an answer from the origin clears it.
  unreachablePage?: UnreachablePage;
  breakerOpen: boolean;
  dismissedAt?: string;
  cooldownUntil?: string;
  records: readonly FailureRecord[];
}

export const CRITICAL_HEALTH_RECORD_LIMIT = 30;
const FAILURE_RECORD_KINDS = new Set<FailureRecordKind>([
  "api_error",
  "auth",
  "context_open",
  "watch_tab_open",
  "no_accrual",
]);
const CRITICAL_FAILURE_REASONS = new Set<CriticalFailureReason>([
  "no_progress",
  "page_context_churn",
]);
const DETAIL_MAX_LENGTH = 200;

// Deep-frozen: it is handed out by reference as the fallback for a platform that
// has no state yet, so a stray mutation would corrupt every platform at once.
export const DEFAULT_CRITICAL_HEALTH: CriticalHealthState = Object.freeze({
  status: "ok",
  failingMs: 0,
  failingTicks: 0,
  managedTabOpens: Object.freeze([]),
  breakerOpen: false,
  records: Object.freeze([]),
});

function isoOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function normalizeOpenTimes(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .map(isoOrUndefined)
        .filter((stamp): stamp is string => stamp !== undefined)
        .slice(-CRITICAL_HEALTH_RECORD_LIMIT)
    : [];
}

function normalizeRecord(candidate: unknown): FailureRecord | undefined {
  if (!candidate || typeof candidate !== "object") return undefined;
  const value = candidate as Record<string, unknown>;
  const at = isoOrUndefined(value.at);
  const platform =
    value.platform === "twitch" || value.platform === "kick" ? value.platform : undefined;
  const kind = FAILURE_RECORD_KINDS.has(value.kind as FailureRecordKind)
    ? (value.kind as FailureRecordKind)
    : undefined;
  if (!at || !platform || !kind) return undefined;
  const record: FailureRecord = { at, platform, kind };
  if (typeof value.code === "string" && value.code.length > 0 && value.code.length <= 64)
    record.code = value.code;
  if (
    typeof value.status === "number"
    && Number.isInteger(value.status)
    && value.status >= 100
    && value.status <= 599
  ) {
    record.status = value.status;
  }
  if (typeof value.detail === "string" && value.detail.length > 0)
    record.detail = value.detail.slice(0, DETAIL_MAX_LENGTH);
  return record;
}

function normalizeUnreachablePage(candidate: unknown): UnreachablePage | undefined {
  if (!candidate || typeof candidate !== "object") return undefined;
  const { origin, since } = candidate as Record<string, unknown>;
  const at = isoOrUndefined(since);
  return typeof origin === "string" && origin.length > 0 && origin.length <= 128 && at
    ? { origin, since: at }
    : undefined;
}

export function normalizeCriticalHealth(candidate: unknown): CriticalHealthState {
  const value =
    candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>) : {};
  const status = value.status === "flagged" ? "flagged" : "ok";
  const reason = CRITICAL_FAILURE_REASONS.has(value.reason as CriticalFailureReason)
    ? (value.reason as CriticalFailureReason)
    : undefined;
  const records = Array.isArray(value.records)
    ? value.records
        .map(normalizeRecord)
        .filter((record): record is FailureRecord => record !== undefined)
        .slice(-CRITICAL_HEALTH_RECORD_LIMIT)
    : [];
  const rejectedOpens = normalizeOpenTimes(value.rejectedPageContextOpens);
  const unreachablePage = normalizeUnreachablePage(value.unreachablePage);
  const state: CriticalHealthState = {
    ...DEFAULT_CRITICAL_HEALTH,
    status,
    managedTabOpens: normalizeOpenTimes(value.managedTabOpens),
    ...(rejectedOpens.length ? { rejectedPageContextOpens: rejectedOpens } : {}),
    ...(unreachablePage ? { unreachablePage } : {}),
    breakerOpen: value.breakerOpen === true,
    records,
  };
  if (status === "flagged" && reason) state.reason = reason;
  const flaggedAt = isoOrUndefined(value.flaggedAt);
  if (status === "flagged" && flaggedAt) state.flaggedAt = flaggedAt;
  const dismissedAt = isoOrUndefined(value.dismissedAt);
  if (dismissedAt) state.dismissedAt = dismissedAt;
  const cooldownUntil = isoOrUndefined(value.cooldownUntil);
  if (cooldownUntil) state.cooldownUntil = cooldownUntil;
  return state;
}
