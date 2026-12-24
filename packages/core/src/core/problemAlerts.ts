import type {
  Platform,
  PlatformAuthHealth,
  PlatformProblemAlerts,
  SchedulerState,
} from "@lurkloot/shared/models";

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

// The earlier of the two, so a clock set back restarts the wait instead of
// prolonging it.
function earliest(since: string | undefined, at: string): string {
  return since && Date.parse(since) <= Date.parse(at) ? since : at;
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
  const refused =
    health.status === "invalid_credentials" || (missing && context.missingMeansSignedOut);
  // An account that was signed in before this version kept a record counts too.
  if (!next.account && before.status === "healthy") next.account = accountOf(before);

  let alert: ProblemAlert | undefined;
  if (!context.enabled) {
    // A refusal the user was told about stays the same problem when the platform
    // comes back on. One that was still being timed starts over.
    if (next.signInToldAt === undefined) delete next.refusedSince;
  } else if (health.status !== before.status || health.checkedAt !== before.checkedAt) {
    alert = observeSignIn(next, health, refused, missing);
  }

  const flag = flagId(state, platform);
  // A flag from before there was a record was raised before there were alerts.
  if (!record && flag && flagId(previous, platform) === flag) next.toldFailure = flag;
  if (!flag) {
    delete next.toldFailure;
  } else if (!context.enabled || !context.criticalFailurePromptEnabled) {
    next.toldFailure = flag;
  } else if (next.toldFailure !== flag) {
    // Signing in again is what the user can do, so that alert speaks for both.
    // Until a refusal has settled, the flag waits to see which one it is.
    const signInTold = next.signInToldAt !== undefined && next.refusedSince !== undefined;
    if (signInTold) next.toldFailure = flag;
    else if (!refused && next.refusedSince === undefined) {
      next.toldFailure = flag;
      alert = "farming_stopped";
    }
  }

  return {
    record: Object.keys(next).length > 0 ? next : undefined,
    ...(alert ? { alert } : {}),
  };
}

// Applies one new check to `next`, and says whether it settles a sign-out.
function observeSignIn(
  next: PlatformProblemAlerts,
  health: PlatformAuthHealth,
  refused: boolean,
  missing: boolean,
): ProblemAlert | undefined {
  const { checkedAt } = health;
  if (health.status === "healthy") {
    const account = accountOf(health);
    const switched = Boolean(account.id && next.account?.id && account.id !== next.account.id);
    next.account = account;
    delete next.refusedSince;
    if (next.signInToldAt === undefined) return undefined;
    if (checkedAt) next.acceptedSince = earliest(next.acceptedSince, checkedAt);
    if (
      switched
      || !checkedAt
      || !next.acceptedSince
      || lasted(next.acceptedSince, checkedAt, SIGN_OUT_SETTLE_MS)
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
  if (!refused || !checkedAt || !next.account) return undefined;
  delete next.acceptedSince;
  next.refusedSince = earliest(next.refusedSince, checkedAt);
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
