// A stand-in for `lurkloot serve`'s control plane, for `pnpm dev:fixture`:
// the app's look and flows without a CLI, Twitch or Kick. Campaigns and
// settings come from the popup's own demo data; sign-in is simulated and
// stores nothing. Answers follow serve's shapes and error codes
// (packages/cli/src/runtime/controlPlane.ts, accountRoutes.ts,
// controlPlaneAuth.ts, authFlows.ts, pauseAll.ts). Each account answers for its
// own platform, as its own engine does.
//
// It starts with two Twitch accounts, the second of which has to sign in again,
// and one Kick account. Set LURKLOOT_FIXTURE_ACCOUNTS=none to start with none.
// Set LURKLOOT_FIXTURE_TOKEN to make it require `Authorization: Bearer`, as a
// non-loopback serve does, to try the access token prompt. Set
// LURKLOOT_FIXTURE_STOPPED to an account's id to see it not running, and
// LURKLOOT_FIXTURE_UPDATE to a version to see the notice that it is out.
//
// Whoever signs in is the account's own user, or somebody new when adding one.
// The token in the pasted address (https://www.twitch.tv/#access_token=…) or in
// the imported file can say otherwise:
//   as_NAME    NAME signs in
//   late_NAME  NAME signs in, but the platform cannot say so yet. An account
//              added with it gets the name after it was listed once.
//   rejected   the platform refuses the token
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import type {
  AccountFarmingView,
  AccountsAnswer,
  AccountView,
  BrowserLoginLink,
  ControlPlaneErrorBody,
  ControlPlaneErrorCode,
  DeviceLoginAnswer,
  DeviceLoginView,
  LogoutAnswer,
  PauseAllAnswer,
  PlatformAuthHealthView,
  RemoveAccountAnswer,
  SignInAnswer,
  WebLoginStatus,
} from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import {
  type ChannelCandidate,
  type ChannelPointsBalances,
  type ExtensionSettings,
  type Platform,
  type PlatformAuthHealth,
  PLATFORMS,
  type SchedulerState,
  type WatchSession,
} from "@lurkloot/shared/models";
import {
  isNotificationChannelId,
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  type NotificationChannelSpec,
  storedNotificationSecrets,
  withoutMovedSecrets,
  withoutNotificationSecrets,
} from "@lurkloot/shared/notificationChannels";
import { isRecord } from "@lurkloot/shared/records";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { applySettingsPatch, DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { rewardCodeKey } from "@lurkloot/shared/rewardCodes";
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
  switchChannel: { platform: true },
  revealRewardCode: { platform: true },
  markRewardCodeRedeemed: { platform: true },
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

// What an account's snapshot has for the platform that is not its own.
const BOTH_OFF: ExtensionSettings["platform"] = {
  twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: false },
  kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false },
};
const DEMO_SETTINGS = (await demo.send<RuntimeSnapshot>({ type: "getSnapshot" })).settings;

// An account's own settings and its `platform` block.
interface OwnSettings {
  own: AccountOwnSettings;
  block: ExtensionSettings["platform"][Platform];
}

interface FixtureAccount extends OwnSettings {
  id: string;
  platform: Platform;
  // Names are unique on a platform here, so this is also who the user is.
  login?: string;
  // The user whose name the platform has yet to tell.
  lateLogin?: string;
  signedIn: boolean;
  // The platform refuses its sign-in.
  rejected: boolean;
  // Just added: the platform was not asked about its sign-in yet. It is once the
  // account was listed.
  unchecked?: boolean;
  // Nobody signed in to the platform yet.
  placeholder: boolean;
  // Its engine could not start.
  stopped: boolean;
  activityCleared: boolean;
  removedCampaignIds: string[];
  // The reward codes marked as redeemed, by campaign and reward.
  redeemedCodes: Set<string>;
}

interface FixtureDeviceLogin extends DeviceLoginView {
  polls: number;
  target: Target;
}

// What a sign-in is for: an account, or a new one.
type Target = { account: FixtureAccount } | { add: Platform; copySettingsFrom?: string };

/** `several`: what the top of this file says. `onePerPlatform`: one account
 * signed in to Twitch, and nobody to Kick. */
type FixtureStart = "several" | "onePerPlatform" | "none";

const LOGIN = "fixture_viewer";

// A new account starts on.
const defaultSettings = (platform: Platform): OwnSettings => ({
  own: accountOwnSettings(DEFAULT_SETTINGS),
  block: { ...DEFAULT_SETTINGS.platform[platform], enabled: true },
});
// Kick's differ, so a view that shows the wrong account's values can be seen.
const demoSettings = (platform: Platform): OwnSettings => ({
  own: {
    ...accountOwnSettings(DEFAULT_SETTINGS),
    ...(platform === "kick"
      ? { autoClaim: false, priorityMode: "lowest_availability" as const }
      : {}),
  },
  block: structuredClone(DEMO_SETTINGS.platform[platform]),
});

// The settings all accounts share. The per-account ones in it mean nothing.
let shared: ExtensionSettings = DEMO_SETTINGS;
let accounts: FixtureAccount[] = [];
// How many ids each platform has given out. None is given out twice.
let issued: Record<Platform, number> = { twitch: 0, kick: 0 };
// By account id, or `add:` and the platform.
const deviceLogins = new Map<string, FixtureDeviceLogin>();
// The accounts Pause all paused.
const pausedByAll = new Set<string>();
let deviceToken: string | undefined;

const nextId = (platform: Platform) =>
  issued[platform] === 0 ? platform : `${platform}-${issued[platform] + 1}`;

function createAccount(platform: Platform, settings: OwnSettings): FixtureAccount {
  const id = nextId(platform);
  const account: FixtureAccount = {
    id,
    platform,
    signedIn: false,
    rejected: false,
    placeholder: true,
    stopped: process.env.LURKLOOT_FIXTURE_STOPPED === id,
    activityCleared: false,
    removedCampaignIds: [],
    redeemedCodes: new Set(),
    ...settings,
  };
  accounts.push(account);
  return account;
}

// The placeholder is no account, so its id counts as given out only now.
function record(account: FixtureAccount, signIn: Partial<FixtureAccount>): void {
  Object.assign(account, { placeholder: false, signedIn: true, ...signIn });
  issued[account.platform] += 1;
}

/** Back to the starting state. */
export function resetFixture(
  start: FixtureStart = process.env.LURKLOOT_FIXTURE_ACCOUNTS === "none" ? "none" : "several",
): void {
  shared = DEMO_SETTINGS;
  accounts = [];
  issued = { twitch: 0, kick: 0 };
  deviceLogins.clear();
  pausedByAll.clear();
  deviceToken = undefined;
  const twitch = createAccount("twitch", demoSettings("twitch"));
  if (start !== "none") record(twitch, { login: LOGIN });
  if (start === "several") {
    const second = createAccount("twitch", demoSettings("twitch"));
    second.own.priorityMode = "lowest_availability";
    record(second, { login: "fixture_alt", rejected: true });
  }
  const kick = createAccount("kick", demoSettings("kick"));
  if (start === "several") record(kick, { login: LOGIN });
}
resetFixture();

/** As after `auth remove`: the platform's accounts are gone, and it has a
 * signed-out stand-in with the default settings. */
export function replaceFixtureAccount(platform: Platform, id: string): void {
  accounts = accounts.filter((account) => account.platform !== platform);
  issued[platform] = Number(id.split("-")[1] ?? 1) - 1;
  createAccount(platform, defaultSettings(platform));
}

/** The account's engine could not start. */
export function stopFixtureAccount(id: string): void {
  accounts.find((account) => account.id === id)!.stopped = true;
}

/** Says who the next device logins are approved by, as a token in a pasted
 * address does. Without one they are approved by whoever is expected. */
export function setFixtureDeviceToken(token: string | undefined): void {
  deviceToken = token;
}

const find = (id: string) => accounts.find((account) => account.id === id);
const recorded = () => accounts.filter(({ placeholder }) => !placeholder);

// The accounts whose user an older one farms for. One whose sign-in does not
// work farms for nobody.
function repeatedAccounts(): Map<string, string> {
  const repeated = new Map<string, string>();
  const farming: FixtureAccount[] = [];
  for (const account of accounts) {
    if (!account.signedIn || account.login === undefined) continue;
    const older = farming.find(
      ({ platform, login }) => platform === account.platform && login === account.login,
    );
    if (older) repeated.set(account.id, older.id);
    else if (!account.rejected) farming.push(account);
  }
  return repeated;
}

// Whether it has an engine.
const isRunning = (account: FixtureAccount) =>
  !account.stopped && !repeatedAccounts().has(account.id);

function ok<T>(body: T): Answer {
  return { status: 200, body };
}

function error(
  status: number,
  code: ControlPlaneErrorCode,
  message: string,
  details: { paths?: string[]; login?: string } = {},
): Answer {
  const body: ControlPlaneErrorBody = { error: { code, message, ...details } };
  return { status, body };
}

const unknownAccount = () => error(404, "unknown_account", "There is no such account");

function authHealthOf({
  id,
  signedIn,
  rejected,
  unchecked,
  login,
}: FixtureAccount): PlatformAuthHealth {
  if (!signedIn) return { status: "missing_credentials", reasonCode: "credentials_missing" };
  if (unchecked) return { status: "checking" };
  const checkedAt = new Date().toISOString();
  return rejected
    ? { status: "invalid_credentials", checkedAt, reasonCode: "credentials_rejected" }
    : { status: "healthy", checkedAt, accountId: id, ...(login ? { login } : {}) };
}

// A platform's first account watches what the demo watches. Any other one
// watches a channel of its watchlist, so that they can be told apart.
function sessionOf(
  { id, platform, block, signedIn, rejected }: FixtureAccount,
  demoSession: WatchSession,
): WatchSession {
  const idle = { platform, offlineChecks: 0 } as const;
  if (!block.enabled) return { ...idle, status: "paused", reasonCode: "platform_disabled" };
  if (!signedIn || rejected)
    return { ...idle, status: "paused", reasonCode: "authentication_unhealthy" };
  if (id === platform) return demoSession;
  const username = block.watchlistChannels[0];
  if (username === undefined) return { ...idle, status: "idle", reasonCode: "no_eligible_channel" };
  const url = `${platform === "twitch" ? "https://www.twitch.tv" : "https://kick.com"}/${username}`;
  const channel: ChannelCandidate = { platform, username, url, live: true };
  return { ...idle, status: "watching", reasonCode: "watchlist_selected", channel };
}

// Changes one account's settings. Only the shared ones reach the others.
function change(account: FixtureAccount, patch: Parameters<typeof applySettingsPatch>[1]): void {
  const { platform } = account;
  const { account: own, all } = splitSettingsPatch(patch);
  shared = applySettingsPatch(shared, {
    ...all,
    ...(all.notifications
      ? { notifications: withoutMovedSecrets(shared.notifications, all.notifications) }
      : {}),
  });
  const changed = applySettingsPatch(settingsOf(account), { ...own, platform: patch.platform });
  account.own = accountOwnSettings(changed);
  account.block = changed.platform[platform];
  if (account.block.enabled) pausedByAll.delete(account.id);
}

function settingsOf({ platform, own, block }: FixtureAccount): ExtensionSettings {
  // The CLI's engine settings have no diagnostic logging setting, and the
  // Activity view offers a diagnostics stream only when it is on.
  const { diagnosticLogging: _diagnosticLogging, ...cliSettings } = shared;
  return {
    ...(cliSettings as ExtensionSettings),
    ...own,
    platform: { ...BOTH_OFF, [platform]: block },
  };
}

// So that a balance shown with its age can be seen.
function withFailedBalanceRead(
  balances: ChannelPointsBalances | undefined,
  login: string,
): ChannelPointsBalances | undefined {
  const entry = balances?.channels[login];
  if (!balances || !entry) return balances;
  const fetchedAt = new Date(Date.parse(entry.checkedAt) - 3 * 60 * 60_000).toISOString();
  return { ...balances, channels: { ...balances.channels, [login]: { ...entry, fetchedAt } } };
}

// Unlike serve's, an account that is paused or signed out keeps its campaigns,
// so there is something to look at.
async function stateOf(account: FixtureAccount): Promise<SchedulerState> {
  const { platform, removedCampaignIds } = account;
  const { state } = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  const codes = state.rewardCodes?.[platform];
  return pickPlatformState(
    {
      ...state,
      campaigns: {
        ...state.campaigns,
        [platform]: state.campaigns[platform].filter(({ id }) => !removedCampaignIds.includes(id)),
      },
      sessions: { ...state.sessions, [platform]: sessionOf(account, state.sessions[platform]) },
      ...(codes
        ? {
            rewardCodes: {
              [platform]: {
                ...codes,
                accountId: account.id,
                records: codes.records.map((record) =>
                  account.redeemedCodes.has(rewardCodeKey(record))
                    ? { ...record, redeemedAt: new Date().toISOString() }
                    : record,
                ),
              },
            },
          }
        : {}),
      channelPointsBalances: {
        ...state.channelPointsBalances,
        twitch: withFailedBalanceRead(state.channelPointsBalances?.twitch, "nightrunlive"),
      },
      lastTickAt: new Date(Date.now() - 42_000).toISOString(),
      authHealth: { ...state.authHealth, [platform]: authHealthOf(account) },
    },
    platform,
    DEFAULT_STATE,
  );
}

// Like serve, it sends no notification secret, only which ones are set.
const snapshot = async (account: FixtureAccount): Promise<RuntimeSnapshot> => {
  const settings = settingsOf(account);
  return {
    settings: { ...settings, notifications: withoutNotificationSecrets(settings.notifications) },
    state: await stateOf(account),
    storedNotificationSecrets: storedNotificationSecrets(settings.notifications),
  };
};

async function handleMessage(id: string, body: unknown): Promise<Answer> {
  const account = find(id);
  if (!account) return unknownAccount();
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
  if (!isRunning(account))
    return error(503, "account_unavailable", "The account is not running; the log says why");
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
          { paths: others },
        );
      const refused = EXTENSION_ONLY.filter((key) => key in message.settingsPatch);
      if (refused.length)
        return error(400, "settings_unrepresentable", "Settings the CLI config cannot hold", {
          paths: refused,
        });
      change(account, message.settingsPatch);
      return { status: 200, body: { result: await snapshot(account) } };
    }
    case "setTwitchExtensionEnabled":
      change(account, {
        twitchExtensions: { [message.provider]: { enabled: message.enabled } },
      });
      return { status: 200, body: { result: { enabled: message.enabled } } };
    case "setAutomation":
    case "setPlatformEnabled":
      change(account, {
        platform: { [message.platform]: { enabled: message.enabled } },
      });
      return { status: 200, body: { result: await snapshot(account) } };
    case "removeCompletedCampaigns":
      account.removedCampaignIds.push(...message.campaignIds);
      return { status: 200, body: { result: await snapshot(account) } };
    case "markRewardCodeRedeemed":
      // Like serve, only for the account whose list was shown.
      if (message.accountId === account.id) {
        if (message.redeemed) account.redeemedCodes.add(rewardCodeKey(message));
        else account.redeemedCodes.delete(rewardCodeKey(message));
      }
      return { status: 200, body: { result: await snapshot(account) } };
    case "revealRewardCode":
    case "searchCategories":
      return { status: 200, body: { result: await demo.send(message) } };
    case "selectRewardLane":
      return { status: 200, body: { result: { selected: true } } };
    // The fixture's channels never change.
    case "switchChannel":
      return { status: 200, body: { result: await demo.send(message) } };
    // Nothing is sent: the fixture answers as if the channel took the message.
    case "testNotificationChannel": {
      const configured =
        isNotificationChannelId(message.channel)
        && (
          NOTIFICATION_CHANNELS[message.channel] as NotificationChannelSpec<unknown>
        ).isConfigured(shared.notifications[message.channel]);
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
      return { status: 200, body: { result: await snapshot(account) } };
  }
}

function deviceView(login: FixtureDeviceLogin | undefined): DeviceLoginView | null {
  if (!login) return null;
  const { polls: _polls, target: _target, ...view } = login;
  return view;
}

async function accountView(
  account: FixtureAccount,
  repeats: string | undefined,
): Promise<AccountView> {
  const { id, platform, login, signedIn, placeholder, stopped, block } = account;
  const credential: PlatformAuthHealthView["credential"] = signedIn
    ? { present: true, source: "stored", status: "checking" }
    : { present: false, source: "none", status: "missing_credentials" };
  const common = {
    id,
    platform,
    ...(login ? { login } : {}),
    enabled: block.enabled,
    ...(placeholder ? { placeholder: true as const } : {}),
    ...(repeats ? { repeats } : {}),
    deviceLogin: deviceView(deviceLogins.get(id)),
  };
  if (!isRunning(account)) {
    const status = stopped && !repeats ? "unavailable" : "checking";
    return { ...common, running: false, auth: { status, credential } };
  }
  const { authHealth, sessions, campaigns } = await stateOf(account);
  const { status, reasonCode, checkedAt } = authHealth[platform];
  const session = sessions[platform];
  const campaign = campaigns[platform].find((each) => each.id === session.campaignId);
  const farming: AccountFarmingView = {
    session: {
      status: session.status,
      ...(session.reasonCode ? { reasonCode: session.reasonCode } : {}),
    },
    ...(session.status === "watching" && session.channel
      ? {
          watching: {
            channel: session.channel.displayName ?? session.channel.username,
            ...(campaign ? { title: campaign.name } : {}),
          },
        }
      : {}),
  };
  return {
    ...common,
    running: true,
    auth: {
      status,
      ...(reasonCode ? { reasonCode } : {}),
      ...(checkedAt ? { checkedAt } : {}),
      credential,
    },
    farming,
  };
}

async function listAccounts(): Promise<AccountsAnswer> {
  const repeated = repeatedAccounts();
  const listed = PLATFORMS.flatMap((name) => accounts.filter(({ platform }) => platform === name));
  const views = await Promise.all(
    listed.map((account) => accountView(account, repeated.get(account.id))),
  );
  for (const account of listed) {
    account.login ??= account.lateLogin;
    account.lateLogin = undefined;
    account.unchecked = false;
  }
  const update = process.env.LURKLOOT_FIXTURE_UPDATE;
  return {
    version: demo.version,
    ...(update
      ? {
          update: {
            version: update,
            notesUrl: `https://github.com/jamezrin/lurkloot/releases/tag/v${update}`,
          },
        }
      : {}),
    // The fixture has no environment: every field is the app's to change.
    notificationChannels: Object.fromEntries(
      NOTIFICATION_CHANNEL_IDS.map((id) => [id, { environmentFields: [] }]),
    ) as unknown as AccountsAnswer["notificationChannels"],
    accounts: views,
    deviceLogins: {
      twitch: deviceView(deviceLogins.get("add:twitch")),
      kick: deviceView(deviceLogins.get("add:kick")),
    },
  };
}

const keyOf = (target: Target) => ("add" in target ? `add:${target.add}` : target.account.id);
const platformOf = (target: Target) => ("add" in target ? target.add : target.account.platform);

function newLogin(platform: Platform): string {
  const taken = (login: string) =>
    accounts.some((account) => account.platform === platform && account.login === login);
  let login = LOGIN;
  for (let number = 2; taken(login); number += 1) login = `${LOGIN}_${number}`;
  return login;
}

// Ends a sign-in that came with `token`, as the top of this file says.
function signIn(target: Target, token: string | undefined): Answer {
  const platform = platformOf(target);
  if (token === "rejected")
    return error(422, "login_rejected", "The sign-in was rejected, so it was not saved");
  const [, kind, name] = /^(as|late)_(\w+)$/.exec(token ?? "") ?? [];
  const expected =
    "add" in target ? newLogin(platform) : (target.account.login ?? newLogin(platform));
  const login = kind === "late" ? undefined : (name ?? expected);
  let account: FixtureAccount | undefined;
  if ("add" in target) {
    account =
      login === undefined
        ? undefined
        : recorded().find((each) => each.platform === platform && each.login === login);
  } else {
    account = target.account;
    if (account.login !== undefined && login === undefined)
      return error(409, "unknown_user", "Nobody could say who signed in, so it was not saved");
    if (account.login !== undefined && account.login !== login)
      return error(
        409,
        "other_user",
        `${login} signed in, who is not the user of ${account.id}. The sign-in was not saved`,
        { login },
      );
  }
  const outcome = account ? "refreshed" : "added";
  const lateLogin = kind === "late" ? name : undefined;
  if (account) Object.assign(account, { login, lateLogin, signedIn: true, rejected: false });
  else {
    const copied = "add" in target && target.copySettingsFrom && find(target.copySettingsFrom);
    account =
      accounts.find((each) => each.platform === platform && each.placeholder)
      ?? createAccount(platform, defaultSettings(platform));
    if (copied) {
      account.own = structuredClone(copied.own);
      account.block = structuredClone(copied.block);
    }
    account.block = { ...account.block, enabled: true };
    record(account, { login, lateLogin, unchecked: true });
  }
  return ok<SignInAnswer>({
    platform,
    accountId: account.id,
    outcome,
    environmentOverride: false,
    ...(login ? { login } : {}),
  });
}

function cancelDeviceLogin(key: string): FixtureDeviceLogin | undefined {
  const login = deviceLogins.get(key);
  if (login?.status === "pending")
    Object.assign(login, { status: "cancelled", finishedAt: new Date().toISOString() });
  return login;
}

// A sign-in whose request carries all it needs. One that worked ends the
// target's device login.
function signInDirectly(target: Target, token: string | undefined): Answer {
  const answer = signIn(target, token);
  if (answer.status === 200) cancelDeviceLogin(keyOf(target));
  return answer;
}

function approveDeviceLogin(login: FixtureDeviceLogin): void {
  const { status, body } = signIn(login.target, deviceToken);
  const finishedAt = new Date().toISOString();
  if (status === 200) {
    Object.assign(login, { status: "approved", finishedAt, result: body as SignInAnswer });
    return;
  }
  const { code, message, login: who } = (body as ControlPlaneErrorBody).error;
  Object.assign(login, {
    status: "failed",
    finishedAt,
    error: { message, ...(who ? { login: who } : {}) },
    errorCode: code,
  });
}

// What `options` in the body adds to a target that adds an account, or why it
// cannot be used.
function withOptions(target: Target, body: unknown): Target | Answer {
  if (!("add" in target)) return target;
  const options = (body as { options?: unknown } | null | undefined)?.options;
  if (options === undefined) return target;
  const isObject = typeof options === "object" && options !== null && !Array.isArray(options);
  const from = isObject ? (options as Record<string, unknown>).copySettingsFrom : null;
  if (from === undefined) return target;
  if (typeof from !== "string")
    return error(400, "invalid_request", "options takes { copySettingsFrom }, an id");
  if (!recorded().some(({ id, platform }) => id === from && platform === target.add))
    return error(400, "invalid_request", `copySettingsFrom must be a ${target.add} account`);
  return { ...target, copySettingsFrom: from };
}

// As the CLI reads it (src/auth/twitchBrowserLogin.ts), but the made-up tokens
// of this file may have an underscore.
function redirectToken(address: string): string | undefined {
  const text = address.trim();
  const params = new URLSearchParams(text.slice(text.indexOf("#") + 1));
  const token = params.get("access_token");
  if (!token || params.get("error")) return undefined;
  return /^([a-z0-9]+|(as|late)_\w+)$/i.test(token) ? token : undefined;
}

// The platform's token in the file, or why serve would refuse it. By the rules
// of the CLI's src/auth/importCredentials.ts and authFlows.ts.
function importedToken(platform: Platform, body: unknown): string | Answer {
  const invalid = () => error(400, "invalid_credentials_file", "Not a credentials file");
  const credentials = isRecord(body) ? body.credentials : undefined;
  if (!isRecord(credentials)) return invalid();
  const { twitch, kick } = credentials as Partial<Record<Platform, Record<string, unknown>>>;
  if (!twitch?.authToken && !kick?.sessionToken) return invalid();
  const values = [...Object.values(twitch ?? {}), ...Object.values(kick ?? {})];
  if (values.some((value) => value != null && typeof value !== "string")) return invalid();
  const token = platform === "twitch" ? twitch?.authToken : kick?.sessionToken;
  if (!token) return error(422, "credentials_file_lacks_platform", "The file has no such sign-in");
  if (
    platform === "twitch"
    && !twitch?.clientId
    && !(twitch?.deviceId && twitch.kasadaSessionCookie)
  )
    return error(
      422,
      "credentials_file_incomplete",
      "This Twitch export lacks a device ID or Kasada session cookie",
    );
  return token as string;
}

function handleSignIn(method: string, way: string, asked: Target, body: unknown): Answer {
  const platform = platformOf(asked);
  const key = keyOf(asked);
  if (way === "browser-login" && platform !== "twitch")
    return error(404, "not_found", "Kick has no browser sign-in");
  if (way === "browser-login" && method === "GET")
    return ok<BrowserLoginLink>({
      platform: "twitch",
      // Not Twitch: the fixture never sends anyone to a real sign-in.
      authorizeUrl: "https://example.com/fixture-twitch-sign-in",
      redirectUri: "https://www.twitch.tv/",
    });
  if (way === "device-login" && method === "GET") {
    const login = deviceLogins.get(key);
    // Approved after a few polls, as if the code were confirmed elsewhere.
    if (login?.status === "pending" && ++login.polls >= 15) approveDeviceLogin(login);
    return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(login) });
  }
  if (way === "device-login" && method === "DELETE")
    return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(cancelDeviceLogin(key)) });
  if (method !== "POST") return error(405, "method_not_allowed", "Method not allowed");
  const target = withOptions(asked, body);
  if ("status" in target) return target;
  if (way === "browser-login") {
    const address = (body as { address?: unknown } | undefined)?.address;
    if (typeof address !== "string") return error(400, "invalid_request", "Send { address }");
    const token = redirectToken(address);
    if (!token) return error(400, "invalid_redirect", "The pasted address has no access_token");
    return signInDirectly(target, token);
  }
  if (way === "import") {
    const token = importedToken(platform, body);
    return typeof token === "string" ? signInDirectly(target, token) : token;
  }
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
    target,
  };
  deviceLogins.set(key, login);
  return ok<DeviceLoginAnswer>({ deviceLogin: deviceView(login) });
}

function removeAccount({ id, platform }: FixtureAccount): Answer {
  accounts = accounts.filter((account) => account.id !== id);
  if (!accounts.some((account) => account.platform === platform))
    createAccount(platform, defaultSettings(platform));
  deviceLogins.delete(id);
  // The login that added it has no more to say.
  const adding = `add:${platform}`;
  if (deviceLogins.get(adding)?.result?.accountId === id) deviceLogins.delete(adding);
  return ok<RemoveAccountAnswer>({ platform, accountId: id, incomplete: false });
}

function switchAll(chosen: readonly FixtureAccount[], enabled: boolean): Answer {
  const answer: PauseAllAnswer = { changed: [], failed: [] };
  for (const account of chosen) {
    if (isRunning(account)) {
      change(account, { platform: { [account.platform]: { enabled } } });
      if (!enabled) pausedByAll.add(account.id);
      answer.changed.push(account.id);
    } else {
      // One that failed to pause is on, so it is not remembered.
      if (!enabled) pausedByAll.delete(account.id);
      answer.failed.push(account.id);
    }
  }
  return ok<PauseAllAnswer>(answer);
}

function pauseAll(): Answer {
  const repeated = repeatedAccounts();
  return switchAll(
    recorded().filter(({ id, block }) => block.enabled && !repeated.has(id)),
    false,
  );
}

// The accounts Pause all paused, or every signed-in one when it remembers none.
function resumeAll(): Answer {
  const repeated = repeatedAccounts();
  const remembersNone = !recorded().some(({ id }) => pausedByAll.has(id));
  return switchAll(
    recorded().filter(
      ({ id, block, signedIn }) =>
        !block.enabled && !repeated.has(id) && (remembersNone ? signedIn : pausedByAll.has(id)),
    ),
    true,
  );
}

export async function handleFixtureRequest(
  method: string,
  url: string,
  body: unknown,
  authorization?: string,
): Promise<Answer> {
  // Read before the app is let in. The fixture has no password of the page's own.
  if (method === "GET" && url === "/v1/login")
    return ok<WebLoginStatus>({ available: false, method: null, signedIn: false });
  const token = process.env.LURKLOOT_FIXTURE_TOKEN;
  if (token && authorization !== `Bearer ${token}`)
    return error(401, "unauthorized", "A valid bearer token is required");
  const path = new URL(url, "http://fixture").pathname;
  const route = `${method} ${path}`;
  if (route === "GET /v1/health") return { status: 200, body: { status: "ok" } };
  if (route === "GET /v1/accounts") return ok<AccountsAnswer>(await listAccounts());
  const all = /^\/v1\/accounts\/(pause|resume)-all$/.exec(path);
  if (all) {
    if (method !== "POST") return error(405, "method_not_allowed", "This endpoint allows POST");
    return all[1] === "pause" ? pauseAll() : resumeAll();
  }
  const signInPath =
    /^\/v1\/accounts\/(?:sign-in\/(twitch|kick)|([^/]+)\/sign-in)\/(browser-login|import|device-login)$/.exec(
      path,
    );
  if (signInPath) {
    const added = signInPath[1] as Platform | undefined;
    const account = added ? undefined : find(decodeURIComponent(signInPath[2]!));
    if (!added && (!account || account.placeholder)) return unknownAccount();
    return handleSignIn(
      method,
      signInPath[3]!,
      added ? { add: added } : { account: account! },
      body,
    );
  }
  const byAccount = /^\/v1\/accounts\/([^/]+)(?:\/(messages|logout))?$/.exec(path);
  if (byAccount) {
    const [, id, action] = byAccount;
    const allowed = action ? "POST" : "DELETE";
    if (method !== allowed)
      return error(405, "method_not_allowed", `This endpoint allows ${allowed}`);
    if (action === "messages") return handleMessage(decodeURIComponent(id!), body);
    const account = find(decodeURIComponent(id!));
    if (!account || (!action && account.placeholder)) return unknownAccount();
    if (!action) return removeAccount(account);
    const { platform, signedIn: forgotten } = account;
    // The name stays, as serve keeps it.
    Object.assign(account, { signedIn: false, rejected: false });
    cancelDeviceLogin(account.id);
    return ok<LogoutAnswer>({ platform, forgotten, environmentOverride: false });
  }
  return error(404, "not_found", "No such endpoint");
}
