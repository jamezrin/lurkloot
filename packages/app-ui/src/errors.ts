import type { ControlPlaneErrorCode } from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { isControlPlaneError } from "./api";
import type { Translate } from "./i18n";
import { PLATFORM_LABEL } from "./platformLabel";

/** Whether a failure means serve could not be reached at all, rather than
 * that it refused one request: the app shows that as a connection warning,
 * not per request. A 5xx without serve's typed body (`http_502` from a proxy
 * in front of a stopped serve) counts; serve's own typed 5xx does not. */
export function isConnectionFailure(error: unknown): boolean {
  if (!isControlPlaneError(error)) return false;
  return (
    error.code === "network_error"
    || error.code === ("shutting_down" satisfies ControlPlaneErrorCode)
    || (error.status >= 500 && error.code.startsWith("http_"))
  );
}

/** Whether a request was for an account that is gone. */
export function isUnknownAccount(error: unknown): boolean {
  return isControlPlaneError(error) && error.code === "unknown_account";
}

/** What to tell the user when a popup message failed, or undefined when the
 * failure is not theirs to read: a missed snapshot poll is retried by the
 * next one, and a lost connection has its own warning. */
export function describeMessageError(
  error: unknown,
  message: RuntimeMessage,
  t: Translate,
): string | undefined {
  if (message.type === "getSnapshot" || isConnectionFailure(error)) return undefined;
  // The account has no engine, or is gone. The Activity page asks again every few
  // seconds, and the next snapshot shows what became of the account.
  if (
    (message.type === "getActivity" || message.type === "getActivitySessions")
    && isControlPlaneError(error)
    && (error.code === "unknown_account" || error.code === "account_unavailable")
  )
    return undefined;
  // The Send test action shows its own failure beside the button.
  if (message.type === "testNotificationChannel") return undefined;
  if (!isControlPlaneError(error)) return t("appErrorGeneric", "unknown");
  const paths = error.paths?.length ? error.paths.join(", ") : "";
  // A newer serve or a proxy may send another code; those fall to the default.
  switch (error.code as ControlPlaneErrorCode) {
    case "settings_unrepresentable":
      return t("appErrorSettingsUnrepresentable", paths);
    case "settings_invalid":
      return t("appErrorSettingsInvalid", paths);
    case "settings_unavailable":
    case "settings_not_saved":
    case "settings_read_only":
      return t("appErrorSettingsNotSaved");
    case "unsupported_message":
      return t("appErrorUnsupported");
    case "unauthorized":
      return t("appErrorUnauthorized");
    default:
      return t("appErrorGeneric", error.code);
  }
}

/** Describes a failed sign-in request by its typed code, never by echoing
 * anything the user pasted. `platform` is the one the request was for, so an
 * unreachable service is named rather than blaming both. */
export function describeAuthError(error: unknown, t: Translate, platform?: Platform): string {
  if (!isControlPlaneError(error)) return t("appErrorGeneric", "unknown");
  switch (error.code) {
    case "invalid_redirect":
    case "invalid_request":
      return t("appErrorInvalidRedirect");
    case "login_rejected":
      return platform === "kick"
        ? `${PLATFORM_LABEL[platform]}: ${t("authSignInRejected")}`
        : t("appErrorLoginRejected");
    case "other_user":
      return error.login ? t("accountOtherUser", error.login) : t("accountOtherUserUnnamed");
    case "unknown_user":
      return t("accountUnknownUser");
    case "account_supplied_by_environment":
      return t("appAccountEnvironmentNote");
    case "login_cancelled":
      return t("appDeviceLoginCancelled");
    case "invalid_credentials_file":
      return t("appErrorCredentialsFileInvalid");
    case "credentials_file_lacks_platform":
      return platform
        ? t("appErrorCredentialsFileLacksPlatform", PLATFORM_LABEL[platform])
        : t("appErrorCredentialsFileInvalid");
    case "credentials_file_incomplete":
      return t("appErrorCredentialsFileIncomplete");
    case "upstream_unavailable":
      return platform
        ? t("appErrorPlatformUnavailable", PLATFORM_LABEL[platform])
        : t("appErrorUpstreamUnavailable");
    case "network_error":
      return t("appErrorNetwork");
    case "unauthorized":
      return t("appErrorUnauthorized");
    default:
      return t("appErrorGeneric", error.code);
  }
}
