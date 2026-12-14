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

const NO_ACCOUNTS: readonly AccountView[] = [];
const NO_DEVICE_LOGINS: AccountsAnswer["deviceLogins"] = { twitch: null, kick: null };

export function createAuthApi(client: ControlPlaneClient) {
  // The newest list read, by whoever asked. An answer overtaken by that of a
  // later request does not count.
  let known: AccountsAnswer | undefined;
  let requested = 0;
  let newest = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  // The Pause all or Resume all that serve is working on.
  let switching: { enabled: boolean; answer: Promise<PauseAllAnswer> } | undefined;

  const accounts = async (): Promise<AccountsAnswer> => {
    const request = ++requested;
    const answer = await client.request<AccountsAnswer>("GET", "/v1/accounts");
    if (request > newest) {
      newest = request;
      known = answer;
      notify();
    }
    return answer;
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
    // Called after each newer list, and when `switchingAll` changes.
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
    startDeviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer<DeviceLoginView>>(
        "POST",
        signInPath(target, "device-login"),
        optionsOf(target),
      ),
    deviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer>("GET", signInPath(target, "device-login")),
    cancelDeviceLogin: (target: SignInTarget) =>
      client.request<DeviceLoginAnswer>("DELETE", signInPath(target, "device-login")),
    logout: (accountId: string) =>
      client.request<LogoutAnswer>("POST", `${accountPath(accountId)}/logout`, {}),
    // With all that Lurkloot has of the account.
    remove: (accountId: string) =>
      client.request<RemoveAccountAnswer>("DELETE", accountPath(accountId)),
    // Whether one account farms, whichever is on screen.
    setEnabled: ({ id, platform }: Pick<AccountView, "id" | "platform">, enabled: boolean) =>
      client.request<MessageAnswer<unknown>>("POST", `${accountPath(id)}/messages`, {
        type: "setAutomation",
        platform,
        enabled,
      } satisfies RuntimeMessage),
    // Pause all, or Resume all. serve switches the accounts one after another, so
    // the answer can take minutes. Until then a second call sends nothing, also
    // one from a page that was opened again meanwhile.
    switchAll: (enabled: boolean): Promise<PauseAllAnswer> => {
      if (switching) return switching.answer;
      const answer = client
        .request<PauseAllAnswer>("POST", `/v1/accounts/${enabled ? "resume" : "pause"}-all`, {})
        .finally(() => {
          switching = undefined;
          notify();
        });
      switching = { enabled, answer };
      notify();
      return answer;
    },
    // Which way they are being switched, or undefined when none is under way.
    switchingAll: (): boolean | undefined => switching?.enabled,
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
