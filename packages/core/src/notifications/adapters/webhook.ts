import type { Platform } from "@lurkloot/shared/models";
import { webhookChannelSpec } from "@lurkloot/shared/notificationChannels/webhook";
import { notificationContent } from "../content";
import { postNotification } from "../request";
import type {
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
} from "../types";

// The JSON webhook adapter (#1450): one POST per alert to an address of the
// user's, with a small body of our own.

// Public: people build automations on it, and the guide documents it
// (settings/notifications.md). A field can be added. Renaming or removing one,
// or changing what it means, needs a new version. It holds what the alert says
// and nothing more: no ids, and no setting or credential.
export interface WebhookBody {
  version: 1;
  // The engine's NotificationType, so a new type of alert needs nothing here.
  type: string;
  platform?: Platform;
  account?: string;
  title: string;
  text: string;
}

export function buildWebhookBody(notification: EngineNotification): WebhookBody {
  const { title, message, accountName } = notificationContent(notification);
  return {
    version: 1,
    type: notification.type,
    ...(notification.platform ? { platform: notification.platform } : {}),
    ...(accountName ? { account: accountName } : {}),
    title,
    text: message,
  };
}

// By status alone: what the address answers is its own business. A 401 and a
// 410 say this setup will not work. A 404 or a 403 may be a flow that is not
// running yet, or a proxy whose server is restarting, so it backs off and
// recovers, while a test still says what to check.
function readStatus(status: number): NotificationDeliveryOutcome {
  if (status < 300) return { kind: "delivered", status };
  if (status === 401) return { kind: "unauthorized", status };
  if (status === 410) return { kind: "unauthorized", status, problem: "destination" };
  if (status === 403) return { kind: "unavailable", status, problem: "access" };
  if (status === 404 || status === 405)
    return { kind: "unavailable", status, problem: "destination" };
  if (status < 500) return { kind: "rejected", status };
  return { kind: "unavailable", status };
}

export const webhookAdapter = {
  id: "webhook",
  label: "JSON webhook",
  configure(settings) {
    const parsed = webhookChannelSpec.parse(settings.webhook);
    if (!parsed.ok) return { ok: false, reason: "invalid_config" };
    if (!webhookChannelSpec.isConfigured(parsed.config))
      return { ok: false, reason: "not_configured" };
    const { url } = parsed.config;
    return {
      ok: true,
      channel: {
        identity: url,
        notify: (notification, { fetch, signal }) =>
          postNotification(
            fetch,
            { url, body: buildWebhookBody(notification), read: readStatus },
            signal,
          ),
      },
    };
  },
} as const satisfies NotificationAdapter<"webhook">;
