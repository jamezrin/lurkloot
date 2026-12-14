import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import type {
  BrowserLoginLink,
  DeviceLoginAnswer,
  DeviceLoginView,
} from "@lurkloot/shared/controlPlane";
import { isRecord } from "@lurkloot/shared/records";
import {
  TWITCH_BROWSER_LOGIN_REDIRECT_URI,
  twitchAndroidAuthorizeUrl,
} from "../auth/twitchBrowserLogin";
import { requireAccount, unknownAccount } from "./accountRoutes";
import type { AuthFlows, FlowTarget } from "./authFlows";
import { RequestError, type ControlPlaneRoute } from "./controlPlane";
import type { Supervisor } from "./supervisor";

function parseObjectBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body))
    throw new RequestError(400, "invalid_request", "The body must be a JSON object");
  return body;
}

// What the body of a route that adds an account asks for besides the sign-in.
// The body of an import is the file itself, which may turn out to be anything.
function addTarget(platform: Platform, body: unknown): FlowTarget {
  const target: FlowTarget = { kind: "add", platform };
  const options = isRecord(body) ? body.options : undefined;
  if (options === undefined) return target;
  const copySettingsFrom = isRecord(options) ? options.copySettingsFrom : null;
  if (copySettingsFrom === undefined) return target;
  if (typeof copySettingsFrom !== "string")
    throw new RequestError(400, "invalid_request", "options takes { copySettingsFrom }, an id");
  return { ...target, copySettingsFrom };
}

// The sign-in routes, once to add an account and once for each account:
//   /v1/accounts/sign-in/:platform   goes to a new account, unless its user is
//                                    here already. POST bodies take `options`.
//   /v1/accounts/:id/sign-in         accepts only that account's user
// and below either:
//   GET    …/browser-login    the sign-in link to open (Twitch only)
//   POST   …/browser-login    { address } the page Twitch ended on
//   POST   …/import           the extension's credentials file
//   POST   …/device-login     start (replaces one in flight)
//   GET    …/device-login     its status
//   DELETE …/device-login     cancel it
// Also:
//   POST   /v1/accounts/:id/logout    forget the stored credential
//   DELETE /v1/accounts/:id           remove the account and all it has
// `sign-in` can never be an account id, but its routes go first, as `:id` takes
// anything.
export function createAuthRoutes(
  flows: AuthFlows,
  supervisor: Pick<Supervisor, "accounts">,
): ControlPlaneRoute[] {
  const deviceLoginAnswer = <Login extends DeviceLoginView | null>(deviceLogin: Login) => ({
    body: { deviceLogin } satisfies DeviceLoginAnswer<Login>,
  });
  const twitchOnly = (target: FlowTarget): FlowTarget => {
    if (target.platform !== "twitch")
      throw new RequestError(404, "not_found", "Kick has no browser sign-in");
    return target;
  };
  type TargetOf = (body: unknown, params: Readonly<Record<string, string>>) => FlowTarget;
  const browserLogin = (base: string, targetOf: TargetOf): ControlPlaneRoute[] => [
    {
      method: "GET",
      path: `${base}/browser-login`,
      handle: async (body, params) => {
        twitchOnly(targetOf(body, params));
        return {
          body: {
            platform: "twitch",
            authorizeUrl: twitchAndroidAuthorizeUrl(),
            redirectUri: TWITCH_BROWSER_LOGIN_REDIRECT_URI,
          } satisfies BrowserLoginLink,
        };
      },
    },
    {
      method: "POST",
      path: `${base}/browser-login`,
      handle: async (body, params) => {
        const address = parseObjectBody(body).address;
        const target = twitchOnly(targetOf(body, params));
        if (typeof address !== "string")
          throw new RequestError(
            400,
            "invalid_request",
            "Send { address }: the https://www.twitch.tv/#access_token=… address Twitch ended on",
          );
        return { body: await flows.completeTwitchBrowserLogin(target, address) };
      },
    },
  ];
  const otherSignIns = (base: string, targetOf: TargetOf): ControlPlaneRoute[] => [
    {
      method: "POST",
      path: `${base}/import`,
      handle: async (body, params) => ({
        body: await flows.importCredentials(targetOf(body, params), body),
      }),
    },
    {
      method: "POST",
      path: `${base}/device-login`,
      handle: async (body, params) =>
        deviceLoginAnswer(await flows.startDeviceLogin(targetOf(body, params))),
    },
    {
      method: "GET",
      path: `${base}/device-login`,
      handle: async (body, params) => deviceLoginAnswer(flows.deviceLogin(targetOf(body, params))),
    },
    {
      method: "DELETE",
      path: `${base}/device-login`,
      handle: async (body, params) =>
        deviceLoginAnswer(await flows.cancelDeviceLogin(targetOf(body, params))),
    },
  ];
  const toAccount: TargetOf = (_body, { id: asked }) => {
    const { id, platform, placeholder } = requireAccount(supervisor, asked).account;
    if (placeholder) throw unknownAccount();
    return { kind: "account", id, platform };
  };
  const adding = "/v1/accounts/sign-in";
  const existing = "/v1/accounts/:id/sign-in";
  return [
    ...browserLogin(`${adding}/twitch`, (body) => addTarget("twitch", body)),
    ...PLATFORMS.flatMap((platform) =>
      otherSignIns(`${adding}/${platform}`, (body) => addTarget(platform, body)),
    ),
    ...browserLogin(existing, toAccount),
    ...otherSignIns(existing, toAccount),
    {
      method: "POST",
      path: "/v1/accounts/:id/logout",
      handle: async (_body, { id }) => ({
        body: await flows.logout(requireAccount(supervisor, id).account),
      }),
    },
    {
      method: "DELETE",
      path: "/v1/accounts/:id",
      handle: async (_body, { id }) => ({
        body: await flows.remove(requireAccount(supervisor, id).account),
      }),
    },
  ];
}
