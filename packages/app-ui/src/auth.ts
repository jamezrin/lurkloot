import type {
  AccountsAnswer,
  AccountView,
  AddAccountOptions,
  BrowserLoginLink,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
  MessageAnswer,
  PauseAllAnswer,
  RemoveAccountAnswer,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { isRecord } from "@lurkloot/shared/records";
import type { ControlPlaneClient } from "./api";

// The account list and the sign-in routes of `lurkloot serve` (#978), typed by
// the contract serve answers with. The answers carry no token, cookie or
// platform user id; nothing here stores one either.

export function isDeviceLoginFinished(login: DeviceLoginView | null | undefined): boolean {
  return !login || (login.status !== "starting" && login.status !== "pending");
}

/** What a sign-in is for: an account, or without one to add it. */
export interface SignInTarget {
  platform: Platform;
  accountId?: string;
  // How the account starts that is added. An account takes none.
  options?: AddAccountOptions;
}

const accountPath = (accountId: string) => `/v1/accounts/${encodeURIComponent(accountId)}`;

function signInPath({ platform, accountId }: SignInTarget, method: string): string {
  return accountId === undefined
    ? `/v1/accounts/sign-in/${platform}/${method}`
    : `${accountPath(accountId)}/sign-in/${method}`;
}

const optionsOf = ({ options }: SignInTarget) => (options ? { options } : {});

const targetKey = ({ platform, accountId }: SignInTarget) => accountId ?? `add:${platform}`;

/** The list with another device login for `key`. */
function withDeviceLogin(
  list: AccountsAnswer,
  key: string,
  login: DeviceLoginView | null,
): AccountsAnswer {
  const platform = key.startsWith("add:") ? (key.slice("add:".length) as Platform) : undefined;
  return platform
    ? { ...list, deviceLogins: { ...list.deviceLogins, [platform]: login } }
    : {
        ...list,
        accounts: list.accounts.map((account) =>
          account.id === key ? { ...account, deviceLogin: login } : account,
        ),
      };
}

/** The last Pause all or Resume all: under way, or what it could not do. */
export interface SwitchedAll {
  enabled: boolean;
  busy: boolean;
  // The ids of the accounts it could not change, as long as the list agrees.
  failed: readonly string[];
  // Why serve did not do it at all.
  error?: unknown;
}

const NO_ACCOUNTS: readonly AccountView[] = [];
const NO_DEVICE_LOGINS: AccountsAnswer["deviceLogins"] = { twitch: null, kick: null };

export function createAuthApi(client: ControlPlaneClient) {
  // The newest list read, by whoever asked. An answer overtaken by that of a
  // later request does not count.
  let known: AccountsAnswer | undefined;
  let requested = 0;
  let newest = 0;
  // Device logins started or cancelled here. `asOf` is the last list asked for
  // before that was answered: it, and any older one, may still say otherwise.
  // `sent` orders them, as a start may be answered after the cancel that followed.
  const deviceLogins = new Map<
    string,
    { login: DeviceLoginView | null; asOf: number; sent: number }
  >();
  let changesSent = 0;
  let changesOpen = 0;
  // The starts that were not answered yet, each with its place in that order.
  const starting = new Map<string, number>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  // Both outlive the page that asked, which may be closed by the time of the
  // answer.
  let switched: SwitchedAll | undefined;
  let switching: Promise<void> | undefined;
  let leftovers = NO_ACCOUNTS;

  const accounts = async (): Promise<AccountsAnswer> => {
    const request = ++requested;
    let answer = await client.request<AccountsAnswer>("GET", "/v1/accounts");
    for (const [key, { login, asOf }] of deviceLogins)
      if (request <= asOf) answer = withDeviceLogin(answer, key, login);
    if (request > newest) {
      newest = request;
      known = answer;
      // No older list counts from here on, and no older change is to come.
      if (changesOpen === 0)
        for (const [key, { asOf }] of deviceLogins) if (asOf < request) deviceLogins.delete(key);
      dropSwitched(answer.accounts);
      notify();
    }
    // For one that was overtaken, the newer list.
    return known ?? answer;
  };

  // Leaves only the accounts that are still not as they were to be. The list says
  // so whoever changed them, and in whatever order the answers came.
  const dropSwitched = (listed: readonly AccountView[]): void => {
    if (!switched || switched.busy || switched.failed.length === 0) return;
    const { enabled } = switched;
    const failed = switched.failed.filter((id) =>
      listed.some((account) => account.id === id && account.enabled !== enabled),
    );
    if (failed.length < switched.failed.length)
      switched = failed.length > 0 ? { ...switched, failed } : undefined;
  };

  const changedDeviceLogin = async <Answer extends DeviceLoginAnswer>(
    target: SignInTarget,
    answering: Promise<Answer>,
  ): Promise<Answer> => {
    const sent = ++changesSent;
    changesOpen += 1;
    const answer = await answering.finally(() => (changesOpen -= 1));
    const key = targetKey(target);
    if (sent < (deviceLogins.get(key)?.sent ?? 0)) return answer;
    keepDeviceLogin(key, { login: answer.deviceLogin, asOf: requested, sent });
    return answer;
  };

  const keepDeviceLogin = (
    key: string,
    change: { login: DeviceLoginView | null; asOf: number; sent: number },
  ): void => {
    deviceLogins.set(key, change);
    if (!known) return;
    known = withDeviceLogin(known, key, change.login);
    notify();
  };

  const cancelDeviceLogin = (target: SignInTarget) =>
    changedDeviceLogin(
      target,
      client.request<DeviceLoginAnswer>("DELETE", signInPath(target, "device-login")),
    );

  const runSwitchAll = async (enabled: boolean): Promise<void> => {
    let failed: readonly string[] = [];
    let problem: { error?: unknown } = {};
    try {
      ({ failed } = await client.request<PauseAllAnswer>(
        "POST",
        `/v1/accounts/${enabled ? "resume" : "pause"}-all`,
        {},
      ));
    } catch (error) {
      problem = { error };
    }
    // Before it counts as done, or what is on screen is still of before.
    const listed = await accounts().catch(() => undefined);
    switching = undefined;
    switched =
      failed.length > 0 || "error" in problem
        ? { enabled, busy: false, failed, ...problem }
        : undefined;
    if (listed) dropSwitched(listed.accounts);
    notify();
  };

  return {
    accounts,
    // The accounts of the newest list, which is read only when there is none
    // yet, or with `reread`.
    knownAccounts: async (reread = false): Promise<readonly AccountView[]> =>
      (reread || !known ? await accounts() : known).accounts,
    // The same list without asking for one: empty when none was read yet.
    latest: (): readonly AccountView[] => known?.accounts ?? NO_ACCOUNTS,
    // The sign-ins under way that add an account, as of the same list.
    latestDeviceLogins: () => known?.deviceLogins ?? NO_DEVICE_LOGINS,
    // Called after each newer list, and when any of what is below changes.
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    browserLoginLink: () =>
      client.request<BrowserLoginLink>("GET", "/v1/accounts/sign-in/twitch/browser-login"),
    completeBrowserLogin: (target: SignInTarget, address: string) =>
      client.request<SignInAnswer>("POST", signInPath(target, "browser-login"), {
        address,
        ...optionsOf(target),
      }),
    // `file` is the parsed content of the extension's credentials file. Only
    // this platform's sign-in is taken from it.
    importCredentials: (target: SignInTarget, file: unknown) =>
      client.request<SignInAnswer>(
        "POST",
        signInPath(target, "import"),
        // The options go in the file's own object.
        target.options && isRecord(file) ? { ...file, ...optionsOf(target) } : file,
      ),
    startDeviceLogin: async (target: SignInTarget) => {
      const answering = changedDeviceLogin(
        target,
        client.request<DeviceLoginAnswer<DeviceLoginView>>(
          "POST",
          signInPath(target, "device-login"),
          optionsOf(target),
        ),
      );
      const key = targetKey(target);
      const sent = changesSent;
      starting.set(key, sent);
      try {
        return await answering;
      } finally {
        if (starting.get(key) === sent) starting.delete(key);
      }
    },
    deviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer>("GET", signInPath(target, "device-login")),
    cancelDeviceLogin,
    // Cancels the device login that adds an account to this platform, if one waits
    // or is being started. It is off the list at once, as nobody looks at it any
    // more. Answers with the sign-in if it was approved before that.
    abandonDeviceLogin: async (platform: Platform): Promise<SignInAnswer | undefined> => {
      const key = targetKey({ platform });
      if (!starting.has(key) && isDeviceLoginFinished(known?.deviceLogins[platform]))
        return undefined;
      const answering = cancelDeviceLogin({ platform });
      const sent = changesSent;
      // No list counts until serve has answered.
      keepDeviceLogin(key, { login: null, asOf: Number.POSITIVE_INFINITY, sent });
      try {
        return (await answering).deviceLogin?.result;
      } finally {
        // It still has this one when serve did not do it: the next list says so.
        const kept = deviceLogins.get(key);
        if (kept?.sent === sent) kept.asOf = Math.min(kept.asOf, requested);
      }
    },
    logout: (accountId: string) =>
      client.request<LogoutAnswer>("POST", `${accountPath(accountId)}/logout`, {}),
    // With all that Lurkloot has of the account.
    remove: async (accountId: string): Promise<RemoveAccountAnswer> => {
      // The answer has no name, and the next list no account.
      const account = known?.accounts.find(({ id }) => id === accountId);
      const answer = await client.request<RemoveAccountAnswer>("DELETE", accountPath(accountId));
      if (answer.incomplete && account) {
        leftovers = [...leftovers, account];
        notify();
      }
      return answer;
    },
    // The removed accounts that serve could not delete everything of.
    leftovers: () => leftovers,
    dismissLeftovers: (): void => {
      leftovers = NO_ACCOUNTS;
      notify();
    },
    // Whether one account farms, whichever is on screen.
    setEnabled: async (
      { id, platform }: Pick<AccountView, "id" | "platform">,
      enabled: boolean,
    ): Promise<void> => {
      await client.request<MessageAnswer<unknown>>("POST", `${accountPath(id)}/messages`, {
        type: "setAutomation",
        platform,
        enabled,
      } satisfies RuntimeMessage);
    },
    // Pause all, or Resume all. serve switches the accounts one after another, so
    // this can take minutes. Until then a second call sends nothing. It never
    // fails: `switchedAll` says what went wrong.
    switchAll: (enabled: boolean): Promise<void> => {
      if (switching) return switching;
      switched = { enabled, busy: true, failed: [] };
      switching = runSwitchAll(enabled);
      notify();
      return switching;
    },
    // Undefined once everything was changed, or it was dismissed.
    switchedAll: (): SwitchedAll | undefined => switched,
    dismissSwitchedAll: (): void => {
      if (switched?.busy) return;
      switched = undefined;
      notify();
    },
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
