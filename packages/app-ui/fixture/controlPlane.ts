// A stand-in for `lurkloot serve`'s control plane, for `pnpm dev:fixture`:
// the app's look and flows without a CLI, Twitch or Kick. Campaigns and
// settings come from the popup's own demo data; sign-in is simulated and
// stores nothing. Answers follow serve's shapes and error codes
// (packages/cli/src/runtime/controlPlane.ts, accountRoutes.ts,
// controlPlaneAuth.ts). Each account answers for its own platform, as its own
// engine does.
//
// Set LURKLOOT_FIXTURE_TOKEN to make it require `Authorization: Bearer`, as a
// non-loopback serve does, to try the access token prompt. Set
// LURKLOOT_FIXTURE_STOPPED=twitch or kick to see that account not running.
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import type {
  AccountsAnswer,
  AccountView,
  BrowserLoginLink,
  ControlPlaneErrorBody,
  ControlPlaneErrorCode,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
  PlatformAuthHealthView,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { type ExtensionSettings, type Platform, PLATFORMS } from "@lurkloot/shared/models";
import {
  isNotificationChannelId,
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
} from "@lurkloot/shared/notificationChannels";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { applySettingsPatch, DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  accountHasSetting,
  accountOwnSettings,
  type AccountOwnSettings,
  ACCOUNT_SETTING_KEYS,
  splitSettingsPatch,
} from "@lurkloot/shared/settingScopes";

type Answer = { status: number; body: unknown };

const demo = createDemoPopupAdapter({ version: "2.0.0-fixture" });
// The tour's activity and sessions, so the Activity view has rows to show.
const activityDemo = createDemoPopupAdapter({ version: "2.0.0-fixture", scenario: "tour" });
// The messages serve takes, and whether each has to name a platform.
const SUPPORTED: Partial<Record<RuntimeMessage["type"], { platform: boolean }>> = {
  getSnapshot: { platform: false },
  setPlatformEnabled: { platform: true },
  setAutomation: { platform: true },
  saveSettings: { platform: false },
  updateIdleWatchlist: { platform: true },
  claimReward: { platform: true },
  removeCompletedCampaigns: { platform: true },
  selectRewardLane: { platform: true },
  searchCategories: { platform: true },
  tickNow: { platform: false },
  dismissCriticalFailure: { platform: true },
  setTwitchExtensionEnabled: { platform: false },
  getActivity: { platform: false },
  getActivitySessions: { platform: true },
  clearActivity: { platform: false },
  testNotificationChannel: { platform: false },
};
// A few of the settings the CLI config cannot hold, so a refusal can be seen.
const EXTENSION_ONLY = ["languageOverride", "muteFarmingTabs", "diagnosticLogging"];

// The shared settings and the `platform` blocks. What else an account has its
// own value of is in `ownSettings`.
let settings: ExtensionSettings | undefined;

// The two accounts differ, so a view that shows the wrong one's values can be
// seen.
const startingOwnSettings = (): Record<Platform, AccountOwnSettings> => ({
  twitch: accountOwnSettings(DEFAULT_SETTINGS),
  kick: {
    ...accountOwnSettings(DEFAULT_SETTINGS),
    autoClaim: false,
    priorityMode: "lowest_availability",
  },
});

let ownSettings = startingOwnSettings();
let removedCampaignIds: string[] = [];

interface FixtureAccount {
  id: string;
  platform: Platform;
  login?: string;
  signedIn: boolean;
  // Nobody signed in to the platform yet.
  placeholder?: boolean;
  running: boolean;
  activityCleared: boolean;
}

const LOGIN = "fixture_viewer";

function startingAccounts(): Record<Platform, FixtureAccount> {
  const account = (platform: Platform, signedIn: boolean): FixtureAccount => ({
    id: platform,
    platform,
    ...(signedIn ? { login: LOGIN } : {}),
    signedIn,
    placeholder: !signedIn,
    running: process.env.LURKLOOT_FIXTURE_STOPPED !== platform,
    activityCleared: false,
  });
  return { twitch: account("twitch", true), kick: account("kick", false) };
}

let accounts = startingAccounts();
interface FixtureDeviceLogin extends DeviceLoginView {
  polls: number;
}
// By account id, or `add:` and the platform.
const deviceLogins = new Map<string, FixtureDeviceLogin>();

/** Back to the starting state: Twitch signed in, Kick not, demo settings. */
export function resetFixture(): void {
  settings = undefined;
  ownSettings = startingOwnSettings();
  removedCampaignIds = [];
  accounts = startingAccounts();
  deviceLogins.clear();
}

/** As after `auth remove`: the old id is gone, and the platform has a
 * signed-out stand-in with the default settings. */
export function replaceFixtureAccount(platform: Platform, id: string): void {
  accounts[platform] = {
    id,
    platform,
    signedIn: false,
    placeholder: true,
    running: true,
    activityCleared: false,
  };
  ownSettings[platform] = accountOwnSettings(DEFAULT_SETTINGS);
  if (settings)
    settings = applySettingsPatch(settings, {
      platform: { [platform]: { ...DEFAULT_SETTINGS.platform[platform], enabled: true } },
    });
}

/** The account's engine could not start. */
export function stopFixtureAccount(platform: Platform): void {
  accounts[platform].running = false;
}

function ok<T>(body: T): Answer {
  return { status: 200, body };
}

function error(
  status: number,
  code: ControlPlaneErrorCode,
  message: string,
  paths?: string[],
): Answer {
  const body: ControlPlaneErrorBody = { error: { code, message, ...(paths ? { paths } : {}) } };
  return { status, body };
}

// Both platforms' data. No account answers with all of it.
async function everything(): Promise<RuntimeSnapshot> {
  const base = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  settings ??= base.settings;
  // The CLI's engine settings have no diagnostic logging setting, and the
  // Activity view offers a diagnostics stream only when it is on.
  const { diagnosticLogging: _diagnosticLogging, ...cliSettings } = settings;
  return {
    settings: cliSettings as ExtensionSettings,
    state: {
      ...base.state,
      campaigns: {
        twitch: base.state.campaigns.twitch.filter(({ id }) => !removedCampaignIds.includes(id)),
        kick: base.state.campaigns.kick.filter(({ id }) => !removedCampaignIds.includes(id)),
      },
      lastTickAt: new Date(Date.now() - 42_000).toISOString(),
      authHealth: {
        twitch: accounts.twitch.signedIn
          ? { ...base.state.authHealth.twitch, login: accounts.twitch.login }
          : { status: "missing_credentials", reasonCode: "credentials_missing" },
        kick: accounts.kick.signedIn
          ? { ...base.state.authHealth.kick, login: accounts.kick.login }
          : { status: "missing_credentials", reasonCode: "credentials_missing" },
      },
    },
  };
}

// Changes one account's settings. Only the shared ones reach the other account.
function change(
  platform: Platform,
  current: ExtensionSettings,
  patch: Parameters<typeof applySettingsPatch>[1],
): void {
  const { account, platform: blocks, all } = splitSettingsPatch(patch);
  settings = applySettingsPatch(current, { ...all, platform: blocks });
  ownSettings[platform] = accountOwnSettings(
    applySettingsPatch({ ...current, ...ownSettings[platform] }, account),
  );
}

async function snapshot(platform: Platform): Promise<RuntimeSnapshot> {
  const all = await everything();
  const other = PLATFORMS.find((candidate) => candidate !== platform)!;
  return {
    settings: applySettingsPatch(
      { ...all.settings, ...ownSettings[platform] },
      { platform: { [other]: { ...DEFAULT_SETTINGS.platform[other], enabled: false } } },
    ),
    state: pickPlatformState(all.state, platform, DEFAULT_STATE),
  };
}

async function handleMessage(id: string, body: unknown): Promise<Answer> {
  const account = PLATFORMS.map((name) => accounts[name]).find((entry) => entry.id === id);
  if (!account) return error(404, "unknown_account", "There is no such account");
  const { platform } = account;
  const type = (body as { type?: unknown } | null | undefined)?.type;
  if (typeof type !== "string")
    return error(400, "invalid_message", "The message needs a string type");
  const supported = SUPPORTED[type as RuntimeMessage["type"]];
  if (!supported)
    return error(
      422,
      "unsupported_message",
      `Message type "${type}" is not supported by the CLI host`,
    );
  const message = body as RuntimeMessage;
  const named = "platform" in message ? message.platform : undefined;
  if (named === undefined ? supported.platform : !PLATFORMS.includes(named))
    return error(400, "invalid_message", `${type} needs platform twitch or kick`);
  const about = [
    ...(named ? [named] : []),
    ...(message.type === "saveSettings" ? (message.tickAfterSavePlatforms ?? []) : []),
    ...(message.type === "setTwitchExtensionEnabled" ? ["twitch"] : []),
  ];
  if (about.some((name) => name !== platform))
    return error(
      400,
      "invalid_message",
      `${type} is not about ${platform}, the platform of this account`,
    );
  if (!account.running)
    return error(503, "account_unavailable", "The account is not running; the log says why");
  const current = await everything();
  switch (message.type) {
    case "saveSettings": {
      const others = [
        ...PLATFORMS.filter(
          (name) => name !== platform && message.settingsPatch.platform?.[name] !== undefined,
        ).map((name) => `platform.${name}`),
        ...ACCOUNT_SETTING_KEYS.filter(
          (key) => !accountHasSetting(platform, key) && message.settingsPatch[key] !== undefined,
        ),
      ];
      if (others.length)
        return error(
          400,
          "settings_unrepresentable",
          `${others.join(", ")} cannot be changed through account ${id}`,
          others,
        );
      const refused = EXTENSION_ONLY.filter((key) => key in message.settingsPatch);
      if (refused.length)
        return error(
          400,
          "settings_unrepresentable",
          "Settings the CLI config cannot hold",
          refused,
        );
      change(platform, current.settings, message.settingsPatch);
      return { status: 200, body: { result: await snapshot(platform) } };
    }
    case "setTwitchExtensionEnabled":
      change(platform, current.settings, {
        twitchExtensions: { [message.provider]: { enabled: message.enabled } },
      });
      return { status: 200, body: { result: { enabled: message.enabled } } };
    case "setAutomation":
    case "setPlatformEnabled":
      change(platform, current.settings, {
        platform: { [message.platform]: { enabled: message.enabled } },
      });
      return { status: 200, body: { result: await snapshot(platform) } };
    case "removeCompletedCampaigns":
      removedCampaignIds = [...removedCampaignIds, ...message.campaignIds];
      return { status: 200, body: { result: await snapshot(platform) } };
    case "searchCategories":
      return { status: 200, body: { result: await demo.send(message) } };
    case "selectRewardLane":
      return { status: 200, body: { result: { selected: true } } };
    // Nothing is sent: the fixture answers as if the channel took the message.
    case "testNotificationChannel": {
      const configured =
        isNotificationChannelId(message.channel)
        && NOTIFICATION_CHANNELS[message.channel].isConfigured(
          current.settings.notifications[message.channel],
        );
      return {
        status: 200,
        body: { result: configured ? { ok: true } : { ok: false, reason: "not_configured" } },
      };
    }
    // The CLI keeps activity only: there is no diagnostic history to page.
    case "getActivity":
      return {
        status: 200,
        body: {
          result:
            account.activityCleared || message.category !== "activity"
              ? { events: [] }
              : await activityDemo.send(message),
        },
      };
    case "getActivitySessions":
      return {
        status: 200,
        body: {
          result: account.activityCleared ? { sessions: [] } : await activityDemo.send(message),
        },
      };
    case "clearActivity":
      account.activityCleared = true;
      return { status: 200, body: { result: null } };
    default:
      return { status: 200, body: { result: await snapshot(platform) } };
  }
}

function deviceView(login: FixtureDeviceLogin | undefined): DeviceLoginView | null {
  if (!login) return null;
  const { polls: _polls, ...view } = login;
  return view;
}

function accountView(account: FixtureAccount, current: RuntimeSnapshot): AccountView {
  const { id, platform, login, signedIn, placeholder, running } = account;
  const credential: PlatformAuthHealthView["credential"] = signedIn
    ? { present: true, source: "stored", status: "checking" }
    : { present: false, source: "none", status: "missing_credentials" };
  const { status, reasonCode, checkedAt } = current.state.authHealth[platform];
  return {
    id,
    platform,
    ...(login ? { login } : {}),
    enabled: current.settings.platform[platform].enabled,
    running,
    auth: running
      ? {
          status,
          ...(reasonCode ? { reasonCode } : {}),
          ...(checkedAt ? { checkedAt } : {}),
          credential,
        }
      : { status: "unavailable", credential },
    ...(placeholder ? { placeholder: true as const } : {}),
    deviceLogin: deviceView(deviceLogins.get(id)),
  };
}

// Every sign-in is by the same viewer, so one to add an account goes to the
// platform's only account. `key` is the one in `deviceLogins`.
function handleSignIn(
  method: string,
  way: string,
  account: FixtureAccount,
  key: string,
  body: unknown,
): Answer {
  const { id: accountId, platform } = account;
  const complete = (login?: string): SignInAnswer => {
    const outcome = account.placeholder ? "added" : "refreshed";
    Object.assign(account, { signedIn: true, placeholder: false, login });
    return {
      platform,
      accountId,
      outcome,
      environmentOverride: false,
      ...(login ? { login } : {}),
    };
  };
  if (way === "browser-login" && platform === "twitch") {
    if (method === "GET")
      return ok<BrowserLoginLink>({
        platform: "twitch",
        // Not Twitch: the fixture never sends anyone to a real sign-in.
        authorizeUrl: "https://example.com/fixture-twitch-sign-in",
        redirectUri: "https://www.twitch.tv/",
      });
    if (method !== "POST") return error(405, "method_not_allowed", "Method not allowed");
    const address = (body as { address?: unknown } | undefined)?.address;
    if (typeof address !== "string" || !/#access_token=\w+/.test(address))
      return error(400, "invalid_redirect", "The pasted address has no access_token");
    return ok<SignInAnswer>(complete(LOGIN));
  }
  if (way === "import" && method === "POST") {
    const file = body as { credentials?: Partial<Record<Platform, unknown>> } | undefined;
    if (!file?.credentials) return error(400, "invalid_credentials_file", "Not a credentials file");
    if (!file.credentials[platform])
      return error(422, "credentials_file_lacks_platform", "The file has no such sign-in");
    deviceLogins.delete(key);
    return ok<SignInAnswer>(complete());
  }
  if (way === "browser-login") return error(404, "not_found", "No such endpoint");
  if (way === "import") return error(405, "method_not_allowed", "Method not allowed");
  if (method === "POST") {
    const login: FixtureDeviceLogin = {
      platform,
      status: "pending",
      startedAt: new Date().toISOString(),
      verificationUrl:
        platform === "kick"
          ? "https://example.com/fixture-kick-tv"
          : "https://example.com/fixture-activate",
      userCode: platform === "kick" ? "482913" : "WDJB-MJHT",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      polls: 0,
    };
    deviceLogins.set(key, login);
    return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(login) });
  }
  const login = deviceLogins.get(key);
  if (method === "DELETE") {
    if (login?.status === "pending") login.status = "cancelled";
    return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(login) });
  }
  if (method !== "GET") return error(405, "method_not_allowed", "Method not allowed");
  // Approved after a few polls, as if the code were confirmed elsewhere.
  if (login?.status === "pending" && ++login.polls >= 15)
    Object.assign(login, { status: "approved", result: complete(LOGIN) });
  return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(login) });
}

export async function handleFixtureRequest(
  method: string,
  url: string,
  body: unknown,
  authorization?: string,
): Promise<Answer> {
  const token = process.env.LURKLOOT_FIXTURE_TOKEN;
  if (token && authorization !== `Bearer ${token}`)
    return error(401, "unauthorized", "A valid bearer token is required");
  const path = new URL(url, "http://fixture").pathname;
  const route = `${method} ${path}`;
  if (route === "GET /v1/health") return { status: 200, body: { status: "ok" } };
  if (route === "GET /v1/accounts") {
    const current = await everything();
    return ok<AccountsAnswer>({
      version: demo.version,
      // The fixture has no environment: every field is the app's to change.
      notificationChannels: Object.fromEntries(
        NOTIFICATION_CHANNEL_IDS.map((id) => [id, { environmentFields: [] }]),
      ) as unknown as AccountsAnswer["notificationChannels"],
      accounts: PLATFORMS.map((platform) => accountView(accounts[platform], current)),
      deviceLogins: {
        twitch: deviceView(deviceLogins.get("add:twitch")),
        kick: deviceView(deviceLogins.get("add:kick")),
      },
    });
  }
  const signIn =
    /^\/v1\/accounts\/(?:sign-in\/(twitch|kick)|([^/]+)\/sign-in)\/(browser-login|import|device-login)$/.exec(
      path,
    );
  if (signIn) {
    const added = signIn[1] as Platform | undefined;
    const account = added
      ? accounts[added]
      : PLATFORMS.map((name) => accounts[name]).find(
          ({ id, placeholder }) => id === signIn[2] && !placeholder,
        );
    if (!account) return error(404, "unknown_account", "There is no such account");
    return handleSignIn(method, signIn[3]!, account, added ? `add:${added}` : account.id, body);
  }
  const byAccount = /^\/v1\/accounts\/([^/]+)\/(messages|logout)$/.exec(path);
  if (byAccount) {
    if (method !== "POST") return error(405, "method_not_allowed", "This endpoint allows POST");
    const id = decodeURIComponent(byAccount[1]!);
    if (byAccount[2] === "messages") return handleMessage(id, body);
    const account = PLATFORMS.map((name) => accounts[name]).find((entry) => entry.id === id);
    if (!account) return error(404, "unknown_account", "There is no such account");
    const { platform, signedIn: forgotten } = account;
    // The name stays, as serve keeps it.
    account.signedIn = false;
    deviceLogins.delete(id);
    return ok<LogoutAnswer>({ platform, forgotten, environmentOverride: false });
  }
  return error(404, "not_found", "No such endpoint");
}
