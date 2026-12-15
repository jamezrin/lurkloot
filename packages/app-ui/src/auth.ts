import type {
  AccountsAnswer,
  AccountView,
  BrowserLoginLink,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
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
}

function signInPath({ platform, accountId }: SignInTarget, method: string): string {
  return accountId === undefined
    ? `/v1/accounts/sign-in/${platform}/${method}`
    : `/v1/accounts/${encodeURIComponent(accountId)}/sign-in/${method}`;
}

const NO_ACCOUNTS: readonly AccountView[] = [];

export function createAuthApi(client: ControlPlaneClient) {
  // The newest list read, by whoever asked. An answer overtaken by that of a
  // later request does not count.
  let known: readonly AccountView[] | undefined;
  let requested = 0;
  let newest = 0;
  const listeners = new Set<() => void>();

  const accounts = async (): Promise<AccountsAnswer> => {
    const request = ++requested;
    const answer = await client.request<AccountsAnswer>("GET", "/v1/accounts");
    if (request > newest) {
      newest = request;
      known = answer.accounts;
      for (const listener of [...listeners]) listener();
    }
    return answer;
  };

  return {
    accounts,
    // The accounts of the newest list, which is read only when there is none
    // yet, or with `reread`.
    knownAccounts: async (reread = false): Promise<readonly AccountView[]> =>
      (!reread && known) || (await accounts()).accounts,
    // The same list without asking for one: empty when none was read yet.
    latest: (): readonly AccountView[] => known ?? NO_ACCOUNTS,
    // Called after each newer list.
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    browserLoginLink: () =>
      client.request<BrowserLoginLink>("GET", "/v1/accounts/sign-in/twitch/browser-login"),
    completeBrowserLogin: (target: SignInTarget, address: string) =>
      client.request<SignInAnswer>("POST", signInPath(target, "browser-login"), { address }),
    // `file` is the parsed content of the extension's credentials file. Only
    // this platform's sign-in is taken from it.
    importCredentials: (target: SignInTarget, file: unknown) =>
      client.request<SignInAnswer>("POST", signInPath(target, "import"), file),
    startDeviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer<DeviceLoginView>>(
        "POST",
        signInPath(target, "device-login"),
        {},
      ),
    deviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer>("GET", signInPath(target, "device-login")),
    cancelDeviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer>("DELETE", signInPath(target, "device-login")),
    logout: (accountId: string) =>
      client.request<LogoutAnswer>(
        "POST",
        `/v1/accounts/${encodeURIComponent(accountId)}/logout`,
        {},
      ),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
