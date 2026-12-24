import type {
  Platform,
  PlatformAuthHealth,
  PlatformProblemAlerts,
  SchedulerState,
} from "@lurkloot/shared/models";
import type { NotificationRelevance } from "../notifications/types";

// Decides when a problem the user has to act on is worth an alert (#1449), from
// verdicts other modules own: auth health (the auth probe) and the critical
// failure flag (criticalHealth.ts). The record it keeps is persisted, so a
// restart neither repeats an alert nor forgets a sign-out it was timing.

// One refusal proves little: the platforms refuse a sign-in now and then and
// accept it on the next check. It counts once two checks this far apart were
// refused with no accepted one between them. Checks that got no answer (network,
// outage, rate limit, security block) say nothing either way.
const SIGN_OUT_SETTLE_MS = 10 * 60_000;
// A sign-in that is accepted again for less than SIGN_OUT_SETTLE_MS does not end
// the problem at once, or a platform that keeps changing its answer would alert
// on every turn. If the next refusal lasts this long, it is worth a second alert.
const SIGN_OUT_RELAPSE_MS = 6 * 60 * 60_000;

export type ProblemAlert = "sign_in_needed" | "farming_stopped";

export interface ProblemObservation {
  record: PlatformProblemAlerts | undefined;
  alert?: ProblemAlert;
}

export interface ProblemContext {
  // Whether a missing credential means the platform took the sign-in away, as
  // in a browser. Elsewhere only the user removes it, and needs no alert.
  missingMeansSignedOut: boolean;
  // Off: the platform is switched off, so nothing on it is a problem.
  enabled: boolean;
  criticalFailurePromptEnabled: boolean;
  // Set for the commit that switched the platform on, with its time.
  switchedOnAt?: string;
}

function accountOf(health: PlatformAuthHealth): NonNullable<PlatformProblemAlerts["account"]> {
  return {
    ...(health.accountId ? { id: health.accountId } : {}),
    ...(health.login ? { login: health.login } : {}),
  };
}

function flagId(state: SchedulerState, platform: Platform): string | undefined {
  const health = state.criticalHealth?.[platform];
  return health?.status === "flagged" ? (health.flaggedAt ?? "unknown") : undefined;
}

function lasted(since: string, at: string, ms: number): boolean {
  return Date.parse(at) - Date.parse(since) >= ms;
}

// Notes when an answer that still stands at `checkedAt` was first given: as
// recorded, or else at the check in `before` if that one gave it. Never later
// than `checkedAt`, so a clock set back restarts the wait instead of prolonging it.
function noteSince(
  next: PlatformProblemAlerts,
  key: "refusedSince" | "acceptedSince",
  before: PlatformAuthHealth,
  gaveIt: boolean,
  checkedAt: string,
): void {
  const first = next[key] ?? (gaveIt ? before.checkedAt : undefined);
  if (first) next[key] = Date.parse(first) <= Date.parse(checkedAt) ? first : checkedAt;
}

// What one accepted commit means for `platform`. `record` is what this function
// last returned; it is the only writer.
export function observeProblems(
  record: PlatformProblemAlerts | undefined,
  previous: SchedulerState,
  state: SchedulerState,
  platform: Platform,
  context: ProblemContext,
): ProblemObservation {
  const next: PlatformProblemAlerts = { ...record };
  const before = previous.authHealth[platform];
  const health = state.authHealth[platform];
  const missing = health.status === "missing_credentials";
  const refused = isRefused(health, context);
  // An account that was signed in before this version kept a record counts too:
  // the last check says so, or the account its stored campaigns belong to does.
  // The latter outlives a sign-out, so it counts only for a refused credential:
  // one that is missing may be an account the user left long ago.
  const campaignAccount = state.campaignAccounts?.[platform];
  if (!next.account && before.status === "healthy") next.account = accountOf(before);
  else if (!next.account && campaignAccount && health.status === "invalid_credentials")
    next.account = { id: campaignAccount };

  let alert: ProblemAlert | undefined;
  if (!context.enabled) {
    // A refusal the user was told about stays the same problem when the platform
    // comes back on. One that was still being timed starts over.
    if (next.signInToldAt === undefined) delete next.refusedSince;
  } else if (context.switchedOnAt) {
    // The refusal from before the switch does not count towards the wait.
    if (refused && next.account && next.signInToldAt === undefined)
      next.refusedSince = context.switchedOnAt;
  } else if (health.status !== before.status || health.checkedAt !== before.checkedAt) {
    alert = observeSignIn(next, before, health, refused, missing, context);
  }

  const flag = flagId(state, platform);
  // A flag from before there was a record was raised before there were alerts.
  if (!record && flag && flagId(previous, platform) === flag) next.toldFailure = flag;
  if (!flag) {
    delete next.toldFailure;
  } else if (!context.enabled || !context.criticalFailurePromptEnabled) {
    next.toldFailure = flag;
  } else if (next.toldFailure !== flag) {
    const relevance = failureRelevance(next, refused);
    if (relevance !== "later") next.toldFailure = flag;
    if (relevance === "wanted") alert = "farming_stopped";
  }

  return {
    record: Object.keys(next).length > 0 ? next : undefined,
    ...(alert ? { alert } : {}),
  };
}

// Whether the last check in `state` refused the sign-in, and was made since `previous`.
export function isNewRefusal(
  previous: SchedulerState,
  state: SchedulerState,
  platform: Platform,
  context: Pick<ProblemContext, "missingMeansSignedOut">,
): boolean {
  const health = state.authHealth[platform];
  return isRefused(health, context) && health.checkedAt !== previous.authHealth[platform].checkedAt;
}

// Whether a set flag is worth an alert of its own. Signing in again is what the
// user can do, so the sign-in alert speaks for both. Until a refusal has
// settled, the flag waits to see which one it is.
function failureRelevance(record: PlatformProblemAlerts, refused: boolean): NotificationRelevance {
  if (record.signInToldAt !== undefined && record.refusedSince !== undefined) return "obsolete";
  return refused || record.refusedSince !== undefined ? "later" : "wanted";
}

// Whether the alert about the problem in `record` should still go out, given the
// current `state`. Decides the same way as raising it did.
export function problemRelevance(
  alert: ProblemAlert,
  record: PlatformProblemAlerts,
  state: SchedulerState,
  platform: Platform,
  context: ProblemContext,
): NotificationRelevance {
  const refused = isRefused(state.authHealth[platform], context);
  if (alert === "farming_stopped") {
    if (record.toldFailure === undefined || flagId(state, platform) !== record.toldFailure)
      return "obsolete";
    return context.enabled ? failureRelevance(record, refused) : "later";
  }
  if (record.signInToldAt === undefined) return "obsolete";
  // Without refusedSince it was accepted since. That ends the problem only once
  // it has lasted, so the same refusal may come back.
  return context.enabled && refused && record.refusedSince !== undefined ? "wanted" : "later";
}

function isRefused(
  health: PlatformAuthHealth,
  context: Pick<ProblemContext, "missingMeansSignedOut">,
): boolean {
  return (
    health.status === "invalid_credentials"
    || (health.status === "missing_credentials" && context.missingMeansSignedOut)
  );
}

// Applies one new check to `next`, and says whether it settles a sign-out.
//
// The first refusal, or the first accepted check after an alert, is read from
// `before` once the next check does not contradict it. Auth health is persisted
// itself, so nothing is lost, and a sign-in whose checks pass while the tick's
// own requests are rejected (two contradicting commits per tick) costs no saves
// of its own.
function observeSignIn(
  next: PlatformProblemAlerts,
  before: PlatformAuthHealth,
  health: PlatformAuthHealth,
  refused: boolean,
  missing: boolean,
  context: ProblemContext,
): ProblemAlert | undefined {
  const { checkedAt } = health;
  const accepted = before.status === "healthy";
  const wasRefused = isRefused(before, context);
  if (health.status === "healthy") {
    const account = accountOf(health);
    const switched = Boolean(account.id && next.account?.id && account.id !== next.account.id);
    next.account = account;
    delete next.refusedSince;
    if (next.signInToldAt === undefined) return undefined;
    if (checkedAt) noteSince(next, "acceptedSince", before, accepted, checkedAt);
    if (
      switched
      || !checkedAt
      || (next.acceptedSince && lasted(next.acceptedSince, checkedAt, SIGN_OUT_SETTLE_MS))
    ) {
      delete next.signInToldAt;
      delete next.acceptedSince;
    }
    return undefined;
  }
  if (missing && !refused) {
    // The user signed the account out here. Nothing is left to alert about.
    delete next.account;
    delete next.refusedSince;
    delete next.signInToldAt;
    delete next.acceptedSince;
    return undefined;
  }
  // Never signed in: there is no sign-in to lose.
  if (!checkedAt || !next.account) return undefined;
  if (refused) delete next.acceptedSince;
  else if (next.signInToldAt !== undefined)
    noteSince(next, "acceptedSince", before, accepted, checkedAt);
  noteSince(next, "refusedSince", before, wasRefused, checkedAt);
  if (!refused || !next.refusedSince) return undefined;
  const told = next.signInToldAt;
  // Still the refusal the user was told about.
  if (told !== undefined && Date.parse(next.refusedSince) <= Date.parse(told)) return undefined;
  if (
    !lasted(
      next.refusedSince,
      checkedAt,
      told === undefined ? SIGN_OUT_SETTLE_MS : SIGN_OUT_RELAPSE_MS,
    )
  )
    return undefined;
  next.signInToldAt = checkedAt;
  return "sign_in_needed";
}
