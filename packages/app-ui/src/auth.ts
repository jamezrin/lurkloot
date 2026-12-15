import type {
  AccountsAnswer,
  AccountView,
  BrowserLoginAnswer,
  BrowserLoginLink,
  CredentialsImportAnswer,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
} from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import type { ControlPlaneClient } from "./api";

// The account list and the sign-in routes of `lurkloot serve` (#978), typed by
// the contract serve answers with. The answers carry no token, cookie or
// platform user id; nothing here stores one either.

export function isDeviceLoginFinished(login: DeviceLoginView | null | undefined): boolean {
  return !login || (login.status !== "starting" && login.status !== "pending");
}

export function createAuthApi(client: ControlPlaneClient) {
  // The newest list read, by whoever asked. An answer overtaken by that of a
  // later request does not count.
  let known: readonly AccountView[] | undefined;
  let requested = 0;
  let newest = 0;

  const accounts = async (): Promise<AccountsAnswer> => {
    const request = ++requested;
    const answer = await client.request<AccountsAnswer>("GET", "/v1/accounts");
    if (request > newest) {
      newest = request;
      known = answer.accounts;
    }
    return answer;
  };

  const deviceLoginPath = (platform: Platform) => `/v1/accounts/sign-in/${platform}/device-login`;

  return {
    accounts,
    // The accounts of the newest list, which is read only when there is none
    // yet, or with `reread`.
    knownAccounts: async (reread = false): Promise<readonly AccountView[]> =>
      (!reread && known) || (await accounts()).accounts,
    browserLoginLink: () =>
      client.request<BrowserLoginLink>("GET", "/v1/accounts/sign-in/twitch/browser-login"),
    completeBrowserLogin: (address: string) =>
      client.request<BrowserLoginAnswer>("POST", "/v1/accounts/sign-in/twitch/browser-login", {
        address,
      }),
    // `file` is the parsed content of the extension's credentials file. Only
    // this platform's sign-in is taken from it.
    importCredentials: (platform: Platform, file: unknown) =>
      client.request<CredentialsImportAnswer>(
        "POST",
        `/v1/accounts/sign-in/${platform}/import`,
        file,
      ),
    startDeviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer<DeviceLoginView>>("POST", deviceLoginPath(platform), {}),
    deviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer>("GET", deviceLoginPath(platform)),
    cancelDeviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer>("DELETE", deviceLoginPath(platform)),
    logout: (accountId: string) =>
      client.request<LogoutAnswer>(
        "POST",
        `/v1/accounts/${encodeURIComponent(accountId)}/logout`,
        {},
      ),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
