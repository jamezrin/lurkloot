import type { Platform, PlatformAuthReasonCode, PlatformAuthStatus } from "./models";
import type { NotificationChannelId } from "./notificationChannels";

// What a client of `lurkloot serve` sees on the wire under /v1 (#975, #978):
// the answers the CLI serializes (packages/cli/src/runtime/controlPlane.ts and
// controlPlaneAuth.ts) and the app UI reads (packages/app-ui/src/auth.ts).
// Types only. Request handling and the sign-in flows stay in the CLI; fetch and
// browser storage stay in the app UI. No answer carries a token, a cookie or an
// account id. `POST /v1/session/messages` takes a RuntimeMessage (messages.ts).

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

/** The answer to `POST /v1/session/messages`. */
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

export interface SessionPlatformView {
  enabled: boolean;
  auth: PlatformAuthHealthView;
}

/** The answer to `GET /v1/session`. */
export interface SessionView {
  serverPreferences?: boolean;
  id: string;
  version: string;
  platforms: Record<Platform, SessionPlatformView>;
  // Per notification channel (#1214), the fields serve's environment sets, such
  // as LURKLOOT_DISCORD_WEBHOOK_URL: read-only in the app. Never a value.
  notificationChannels: Record<NotificationChannelId, { environmentFields: string[] }>;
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

export interface PlatformAuthView {
  auth: PlatformAuthHealthView;
  deviceLogin: DeviceLoginView | null;
}

/** The answer to `GET /v1/session/auth`. */
export interface SessionAuthAnswer {
  platforms: Record<Platform, PlatformAuthView>;
}

/** The answer to the `/v1/session/auth/:platform/device-login` routes. Starting
 * one always answers with a login; reading or cancelling may find none. */
export interface DeviceLoginAnswer<Login extends DeviceLoginView | null = DeviceLoginView | null> {
  deviceLogin: Login;
}

/** The answer to `GET /v1/session/auth/twitch/browser-login`. */
export interface BrowserLoginLink {
  platform: "twitch";
  authorizeUrl: string;
  redirectUri: string;
}

interface CredentialChange {
  platform: Platform;
  // An SA_* environment variable still supplies this platform's credential,
  // so the engine keeps using it whatever the store holds.
  environmentOverride: boolean;
}

/** The answer to `POST /v1/session/auth/twitch/browser-login`. */
export interface BrowserLoginAnswer extends CredentialChange {
  login?: string;
}

/** The answer to `POST /v1/session/auth/:platform/logout`. */
export interface LogoutAnswer extends CredentialChange {
  forgotten: boolean;
}
