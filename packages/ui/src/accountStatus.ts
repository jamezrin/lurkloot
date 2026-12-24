import type { AccountView } from "@lurkloot/shared/controlPlane";
import { PLATFORMS, type Platform, type PlatformAuthStatus } from "@lurkloot/shared/models";
import { type AutomationPresentation, automationPresentation } from "./automationStatus";
import { twitchExtensionProviderEntry } from "./twitchExtensions";

export type AccountStatusTone = "ok" | "muted" | "warning";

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
    && signInStatus(account) !== "missing_credentials"
    && account.farming?.failing === true;
  return {
    ...named,
    // A critical failure has no words of its own here, so the colour tells which
    // account the mark on the switcher is about.
    status: failing ? { ...status, tone: "warning" } : status,
    needsUser: failing || status.labelKey === "accountSignInAgain",
  };
}

/** What is known of the account's sign-in. The engine checks it now and then, and
 * never while the account is off. So what is saved decides when the last check is
 * from before somebody signed in or out. */
export function signInStatus({ auth }: Pick<AccountView, "auth">): PlatformAuthStatus {
  if (auth.credential.status === "unavailable") return "unavailable";
  if (auth.credential.source === "none") return "missing_credentials";
  return auth.status === "missing_credentials" ? "checking" : auth.status;
}

function presentationOf(account: AccountView): AutomationPresentation {
  const { platform, enabled, auth, farming } = account;
  return automationPresentation({
    platform,
    enabled,
    pending: false,
    authHealth: { ...auth, status: signInStatus(account) },
    session: farming?.session,
    manualClosePaused: farming?.manualClosePaused,
  });
}

function farmingStatus(account: AccountView): AccountStatus {
  const session = account.farming?.session;
  switch (presentationOf(account).state) {
    case "paused":
    case "paused_tab_closed":
    case "paused_scheduled":
    case "stopping":
      return { labelKey: "pausedStatus", tone: "muted" };
    case "starting":
      return { labelKey: "automationStarting", tone: "muted" };
    case "checking":
      return { labelKey: "automationChecking", tone: "muted" };
    case "needs_sign_in":
      return signInStatus(account) === "invalid_credentials"
        ? { labelKey: "accountSignInAgain", tone: "warning" }
        : { labelKey: "appAccountSignedOut", tone: "muted" };
    case "blocked":
    case "unavailable":
      return { labelKey: "appAccountUnavailable", tone: "warning" };
    case "running":
      if (session?.status === "watching") return { labelKey: "accountFarming", tone: "ok" };
      // The platform answered with errors, which says nothing of its drops.
      return session?.status === "error"
        ? { labelKey: "appAccountUnavailable", tone: "warning" }
        : { labelKey: "accountNothingToFarm", tone: "muted" };
  }
}

/** What the account is doing, in a sentence: what it watches and for what, or
 * else why it does not, in the words of the status strip. */
export function accountActivity(
  account: AccountView,
  t: (key: string, substitutions?: string | string[]) => string,
): string {
  const { state, badgeKey, detailKey, detailArgs } = presentationOf(account);
  if (state !== "running") return t(detailKey ?? badgeKey, detailArgs);
  const { session, watching } = account.farming ?? {};
  if (!watching)
    return t(
      session?.status === "error" ? "authPlatformTemporarilyUnavailable" : "waitingEligibleStream",
    );
  const extension = twitchExtensionProviderEntry(watching.title);
  const title = extension ? t(extension.navKey) : (watching.title ?? t("watchlistTab"));
  return `${t("watchingLabel")} ${watching.channel} · ${title}`;
}

// By number, so `twitch-10` comes after `twitch-2`.
const byId = new Intl.Collator("en", { numeric: true });

/** The accounts as every list of them shows them: by platform, and in the order
 * they were added. */
export function accountsByPlatform<Account extends { id: string; platform: Platform }>(
  accounts: readonly Account[],
): { platform: Platform; accounts: Account[] }[] {
  return PLATFORMS.map((platform) => ({
    platform,
    accounts: accounts
      .filter((account) => account.platform === platform)
      .sort((a, b) => byId.compare(a.id, b.id)),
  }));
}
