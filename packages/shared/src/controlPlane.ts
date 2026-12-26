import type { Platform, PlatformAuthReasonCode, PlatformAuthStatus, WatchSession } from "./models";
import type { NotificationChannelId } from "./notificationChannels";

// What a client of `lurkloot serve` sees on the wire under /v1 (#975, #978):
// the answers the CLI serializes (controlPlane.ts, accountRoutes.ts,
// controlPlaneAuth.ts and authFlows.ts in packages/cli/src/runtime/) and the app UI reads
// (packages/app-ui/src/auth.ts and accountRouting.ts).
// Types only. Request handling and the sign-in flows stay in the CLI; fetch and
// browser storage stay in the app UI. No answer carries a token or a cookie, nor
// the platform's id of the signed-in user, except for what a getSnapshot result
// holds. `POST /v1/accounts/:id/messages` takes a RuntimeMessage (messages.ts).

export type ControlPlaneErrorCode =
  | "forbidden_client"
  | "forbidden_host"
  | "forbidden_origin"
  | "unauthorized"
  | "not_found"
  | "method_not_allowed"
  | "unsupported_media_type"
  | "payload_too_large"
  | "invalid_json"
  | "invalid_message"
  | "unsupported_message"
  | "unknown_account"
  // The account exists, but its engine could not start or is not there yet.
  | "account_unavailable"
  | "settings_read_only"
  | "settings_unrepresentable"
  | "settings_invalid"
  | "settings_unavailable"
  | "settings_not_saved"
  | "shutting_down"
  | "internal_error"
  // Sign-in routes.
  | "invalid_request"
  | "invalid_redirect"
  | "login_rejected"
  | "login_cancelled"
  // Somebody else signed in than the account's user, or nobody could tell who.
  | "other_user"
  | "unknown_user"
  // An SA_* variable signs the account in, so it cannot be removed.
  | "account_supplied_by_environment"
  // Importing the extension's credentials file: not such a file, no sign-in of
  // the platform in it, or a Twitch one that lacks what the CLI needs.
  | "invalid_credentials_file"
  | "credentials_file_lacks_platform"
  | "credentials_file_incomplete"
  | "upstream_unavailable"
  // The app's own sign-in (password and session cookie).
  | "wrong_password"
  | "too_many_attempts"
  | "password_not_set"
  | "password_already_set"
  | "invalid_password";

/** How the app's page lets a browser in: a password it signs in with once,
 * or the access token pasted into each tab. */
export type WebLoginMethod = "password" | "token";

/** `GET /v1/login`: whether the app has its own sign-in, the method chosen
 * (null before anyone chose), and whether this request is already let in. */
export interface WebLoginStatus {
  available: boolean;
  method: WebLoginMethod | null;
  signedIn: boolean;
}

/** The body of every refused request. */
export interface ControlPlaneErrorBody {
  error: {
    code: ControlPlaneErrorCode;
    message: string;
    // The settings paths a rejected change is about.
    paths?: string[];
    // Who signed in, for "other_user" only.
    login?: string;
  };
}

/** The answer to `POST /v1/accounts/:id/messages`. */
export interface MessageAnswer<T> {
  result: T;
}

/** The header with the tag of a `getSnapshot` answer: a hash of the exact JSON.
 * serve puts it on every such answer. A client that sends it back with its next
 * `getSnapshot` to that account gets an empty 204 instead of the same JSON. It
 * is not `ETag` and `If-None-Match`, which mean nothing on a POST. */
export type SnapshotTagHeader = "x-lurkloot-snapshot-tag";

// Where a platform's effective credential comes from: "environment" means an
// SA_* override won, "stored" means the on-disk credentials.json supplied it,
// "none" means neither did.
export type CredentialSource = "environment" | "stored" | "none";

// What the local credential store alone can tell, before any live probe.
export type LocalCredentialStatus = Extract<
  PlatformAuthStatus,
  "checking" | "missing_credentials" | "unavailable"
>;

export interface PlatformAuthHealthView {
  // The engine's last live probe.
  status: PlatformAuthStatus;
  reasonCode?: PlatformAuthReasonCode;
  checkedAt?: string;
  // What the local credential store holds: presence and origin only.
  credential: {
    present: boolean;
    source: CredentialSource;
    status: LocalCredentialStatus;
  };
}

/** What an account's engine is doing. With `enabled` and `auth` it is all that
 * automationPresentation in @lurkloot/ui needs to choose a state, so the list and
 * the status strip cannot disagree. */
export interface AccountFarmingView {
  session: Pick<WatchSession, "status" | "reasonCode">;
  manualClosePaused?: true;
  // Its critical health is flagged, and the check for that is on.
  failing?: true;
  // `title` is the campaign's, or the id of the Twitch Extension it is for. A
  // channel of the watchlist has none.
  watching?: {
    channel: string;
    title?: string;
    reward?: { name: string; watchedMinutes: number; requiredMinutes: number };
  };
}

export interface AccountView {
  // Lurkloot's own id, such as `twitch` or `twitch-2`.
  id: string;
  platform: Platform;
  // The username, once known. It is never the platform's user id.
  login?: string;
  enabled: boolean;
  // A Pause all or Resume all write could still change the saved flag.
  switchPending?: true;
  // False while its engine could not start, or is not there yet.
  running: boolean;
  auth: PlatformAuthHealthView;
  // Absent without an engine, or when its engine did not answer in time.
  farming?: AccountFarmingView;
  // The signed-out stand-in of a platform with no account. It has the id a
  // sign-in would get, and the routes of an account to sign in to or remove
  // refuse it.
  placeholder?: true;
  // The account with the same user that farms in this one's place.
  repeats?: string;
  // The device login that signs this account in again.
  deviceLogin: DeviceLoginView | null;
}

/** A stable release newer than the version serve runs. Both fields are made from
 * a checked version number, never copied from what GitHub answered. */
export interface AvailableUpdate {
  version: string;
  notesUrl: string;
}

/** The answer to `GET /v1/accounts`. */
export interface AccountsAnswer {
  version: string;
  // Absent when there is none, and where serve does not check.
  update?: AvailableUpdate;
  serverPreferences?: boolean;
  // Per notification channel (#1214), the fields serve's environment sets, such
  // as LURKLOOT_DISCORD_WEBHOOK_URL: read-only in the app. Never a value.
  notificationChannels: Record<NotificationChannelId, { environmentFields: string[] }>;
  accounts: AccountView[];
  // The ones that add an account.
  deviceLogins: Record<Platform, DeviceLoginView | null>;
}

export type DeviceLoginStatus =
  | "starting"
  | "pending"
  | "approved"
  | "expired"
  | "failed"
  | "cancelled";

export interface DeviceLoginView {
  platform: Platform;
  status: DeviceLoginStatus;
  startedAt: string;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: string;
  finishedAt?: string;
  // `login` is who signed in, for "other_user" only.
  error?: { message: string; login?: string };
  // Once it failed.
  errorCode?: ControlPlaneErrorCode;
  // Once it was approved.
  result?: SignInAnswer;
}

/** `options` in the body of the routes that add an account. */
export interface AddAccountOptions {
  // The account of the same platform whose own settings the new one starts with.
  copySettingsFrom?: string;
}

/** The answer to the `device-login` routes, which add an account
 * (`/v1/accounts/sign-in/:platform`) or sign in to one
 * (`/v1/accounts/:id/sign-in`). Starting one always answers with a login; reading or cancelling may find none. */
export interface DeviceLoginAnswer<Login extends DeviceLoginView | null = DeviceLoginView | null> {
  deviceLogin: Login;
}

/** The answer to `POST /v1/accounts/pause-all` and `/v1/accounts/resume-all`. */
export interface PauseAllAnswer {
  // The ids of the accounts it switched.
  changed: string[];
  // Those it could not switch. serve's log says why.
  failed: string[];
}

/** The answer to `GET` on the `browser-login` routes. */
export interface BrowserLoginLink {
  platform: "twitch";
  authorizeUrl: string;
  redirectUri: string;
}

interface CredentialChange {
  platform: Platform;
  // An SA_* environment variable still supplies this account's credential,
  // so the engine keeps using it whatever the store holds.
  environmentOverride: boolean;
}

/** The answer to `POST` on the `browser-login` and `import` routes. */
export interface SignInAnswer extends CredentialChange {
  accountId: string;
  // "refreshed" also when an account was to be added whose user is here already.
  outcome: "added" | "refreshed";
  login?: string;
}

/** The answer to `POST /v1/accounts/:id/logout`. */
export interface LogoutAnswer extends CredentialChange {
  forgotten: boolean;
}

/** The answer to `DELETE /v1/accounts/:id`, once everything is done. */
export interface RemoveAccountAnswer {
  platform: Platform;
  accountId: string;
  // Its sign-in is gone, but not all of its data or settings. serve's log says
  // what is left.
  incomplete: boolean;
}
