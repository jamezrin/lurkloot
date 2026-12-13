import type { Platform, PlatformAuthReasonCode, PlatformAuthStatus } from "./models";
import type { NotificationChannelId } from "./notificationChannels";

// What a client of `lurkloot serve` sees on the wire under /v1 (#975, #978):
// the answers the CLI serializes (controlPlane.ts, accountRoutes.ts and
// controlPlaneAuth.ts in packages/cli/src/runtime/) and the app UI reads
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
  };
}

/** The answer to `POST /v1/accounts/:id/messages`. */
export interface MessageAnswer<T> {
  result: T;
}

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

export interface AccountView {
  // Lurkloot's own id, such as `twitch` or `twitch-2`.
  id: string;
  platform: Platform;
  // The username, once known. It is never the platform's user id.
  login?: string;
  enabled: boolean;
  // False while its engine could not start, or is not there yet.
  running: boolean;
  auth: PlatformAuthHealthView;
}

/** The answer to `GET /v1/accounts`. */
export interface AccountsAnswer {
  version: string;
  serverPreferences?: boolean;
  // Per notification channel (#1214), the fields serve's environment sets, such
  // as LURKLOOT_DISCORD_WEBHOOK_URL: read-only in the app. Never a value.
  notificationChannels: Record<NotificationChannelId, { environmentFields: string[] }>;
  accounts: AccountView[];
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
  error?: { message: string };
}

/** The answer to the `/v1/accounts/sign-in/:platform/device-login` routes. Starting
 * one always answers with a login; reading or cancelling may find none. */
export interface DeviceLoginAnswer<Login extends DeviceLoginView | null = DeviceLoginView | null> {
  deviceLogin: Login;
}

/** The answer to `GET /v1/accounts/sign-in/twitch/browser-login`. */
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

/** The answer to `POST /v1/accounts/sign-in/twitch/browser-login`. */
export interface BrowserLoginAnswer extends CredentialChange {
  login?: string;
}

/** The answer to `POST /v1/accounts/sign-in/:platform/import`. */
export type CredentialsImportAnswer = CredentialChange;

/** The answer to `POST /v1/accounts/:id/logout`. */
export interface LogoutAnswer extends CredentialChange {
  forgotten: boolean;
}
