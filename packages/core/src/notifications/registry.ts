import type { NotificationChannelId } from "@lurkloot/shared/notificationChannels";
import { discordAdapter } from "./adapters/discord";
import { ntfyAdapter } from "./adapters/ntfy";
import { telegramAdapter } from "./adapters/telegram";
import { webhookAdapter } from "./adapters/webhook";
import type { NotificationAdapter } from "./types";

// One adapter per notification channel (#1214). Keyed by channel id, so a
// channel added to @lurkloot/shared/notificationChannels does not typecheck
// until it has an adapter here.
const ADAPTERS: { [Id in NotificationChannelId]: NotificationAdapter<Id> } = {
  discord: discordAdapter,
  ntfy: ntfyAdapter,
  telegram: telegramAdapter,
  webhook: webhookAdapter,
};

export const NOTIFICATION_ADAPTERS: readonly NotificationAdapter[] = Object.values(ADAPTERS);
