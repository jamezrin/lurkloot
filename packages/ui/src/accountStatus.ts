import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { Platform, PlatformAuthStatus } from "@lurkloot/shared/models";
import { automationPresentation } from "./automationStatus";

export type AccountStatusTone = "ok" | "muted" | "warning";

/** How an account's sign-in reads on the host's Accounts page: its label key and
 * tone. Unknown (not read yet) reads as checking. */
export function accountStatusDisplay(
  status: PlatformAuthStatus | undefined,
): readonly [labelKey: string, tone: AccountStatusTone] {
  switch (status) {
    case "healthy":
      return ["appAccountSignedIn", "ok"];
    case undefined:
    case "checking":
      return ["appAccountChecking", "muted"];
    case "missing_credentials":
      return ["appAccountSignedOut", "muted"];
    case "invalid_credentials":
      return ["appAccountRejected", "warning"];
    default:
      return ["appAccountUnavailable", "warning"];
  }
}

interface AccountStatus {
  labelKey: string;
  // Substitutions for labelKey's placeholders.
  labelArgs?: string[];
  tone: AccountStatusTone;
}

/** An account as the switcher lists it. */
export interface AccountEntry {
  id: string;
  platform: Platform;
  login?: string;
  status: AccountStatus;
  // It stays as it is until the user does something about it.
  needsUser: boolean;
}

/** An account of the list as the switcher shows it. The status comes from the
 * status strip's own mapping, so the two cannot disagree. `accounts` is the whole
 * list, to name the account this one repeats. */
export function accountEntry(
  account: AccountView,
  accounts: readonly AccountView[] = [],
): AccountEntry {
  const { id, platform, login, repeats } = account;
  const named = { id, platform, ...(login ? { login } : {}) };
  // First, because it has no engine: the rest of what is said of it is not why
  // it does not farm.
  if (repeats !== undefined) {
    const other = accounts.find((each) => each.id === repeats);
    return {
      ...named,
      status: {
        labelKey: "accountRepeats",
        // Both are the same user, so its own name will do.
        labelArgs: [other?.login ?? login ?? repeats],
        tone: "warning",
      },
      needsUser: true,
    };
  }
  const status = farmingStatus(account);
  // What stops an account that the user turned off or signed out can wait until it
  // farms again.
  const failing =
    account.enabled
    && account.auth.status !== "missing_credentials"
    && account.farming?.failing === true;
  return {
    ...named,
    // A critical failure has no words of its own here, so the colour tells which
    // account the mark on the switcher is about.
    status: failing ? { ...status, tone: "warning" } : status,
    needsUser: failing || status.labelKey === "accountSignInAgain",
  };
}

function farmingStatus({ platform, enabled, auth, farming }: AccountView): AccountStatus {
  const { state } = automationPresentation({
    platform,
    enabled,
    pending: false,
    authHealth: auth,
    session: farming?.session,
    manualClosePaused: farming?.manualClosePaused,
  });
  switch (state) {
    case "paused":
    case "paused_tab_closed":
    case "paused_scheduled":
    case "stopping":
      return { labelKey: "pausedStatus", tone: "muted" };
    case "starting":
    case "checking":
      return { labelKey: "automationChecking", tone: "muted" };
    case "needs_sign_in":
      return auth.status === "invalid_credentials"
        ? { labelKey: "accountSignInAgain", tone: "warning" }
        : { labelKey: "appAccountSignedOut", tone: "muted" };
    case "blocked":
    case "unavailable":
      return { labelKey: "appAccountUnavailable", tone: "warning" };
    case "running":
      if (farming?.session.status === "watching") return { labelKey: "accountFarming", tone: "ok" };
      // The platform answered with errors, which says nothing of its drops.
      return farming?.session.status === "error"
        ? { labelKey: "appAccountUnavailable", tone: "warning" }
        : { labelKey: "accountNothingToFarm", tone: "muted" };
  }
}
