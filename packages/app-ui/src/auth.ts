import type {
  BrowserLoginAnswer,
  BrowserLoginLink,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
  SessionAuthAnswer,
  SessionView,
} from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import type { ControlPlaneClient } from "./api";

// The sign-in routes of `lurkloot serve` (#978), typed by the contract serve
// answers with. The answers carry no token, cookie or account id; nothing here
// stores one either.

// An older serve leaves `notificationChannels` out, or lacks a newer channel.
type ServedSession = Omit<SessionView, "notificationChannels"> & {
  notificationChannels?: Partial<SessionView["notificationChannels"]>;
};

export function isDeviceLoginFinished(login: DeviceLoginView | null | undefined): boolean {
  return !login || (login.status !== "starting" && login.status !== "pending");
}

export function createAuthApi(client: ControlPlaneClient) {
  return {
    session: () => client.request<ServedSession>("GET", "/v1/session"),
    status: () => client.request<SessionAuthAnswer>("GET", "/v1/session/auth"),
    browserLoginLink: () =>
      client.request<BrowserLoginLink>("GET", "/v1/session/auth/twitch/browser-login"),
    completeBrowserLogin: (address: string) =>
      client.request<BrowserLoginAnswer>("POST", "/v1/session/auth/twitch/browser-login", {
        address,
      }),
    startDeviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer<DeviceLoginView>>(
        "POST",
        `/v1/session/auth/${platform}/device-login`,
        {},
      ),
    deviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer>("GET", `/v1/session/auth/${platform}/device-login`),
    cancelDeviceLogin: (platform: Platform) =>
      client.request<DeviceLoginAnswer>("DELETE", `/v1/session/auth/${platform}/device-login`),
    logout: (platform: Platform) =>
      client.request<LogoutAnswer>("POST", `/v1/session/auth/${platform}/logout`, {}),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
