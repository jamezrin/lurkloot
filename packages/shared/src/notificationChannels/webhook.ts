import type { NotificationChannelSpec } from "../notificationChannels";
import {
  CHANNEL_URL_MAX_LENGTH,
  type FieldRead,
  parseChannelBlock,
  parseServerUrl,
} from "./fields";

// The JSON webhook notification channel (#1450): any http or https address,
// for the user's own automation. Such an address often holds a token, in its
// path or its query, so it is a secret and is kept whole.

export interface WebhookChannelConfig {
  // As the URL parser writes it, or "" for off.
  url: string;
}

function readUrl(value: unknown): FieldRead {
  if (typeof value !== "string") return { problem: "must be a string" };
  const text = value.trim();
  if (text === "") return { value: "" };
  const url = parseServerUrl(text);
  return url
    ? { value: url.href }
    : {
        problem:
          "must be an http:// or https:// address, with no spaces, fragment, user name or password",
      };
}

export const webhookChannelSpec: NotificationChannelSpec<WebhookChannelConfig> = {
  id: "webhook",
  label: "JSON webhook",
  defaults: { url: "" },
  fields: [
    {
      key: "url",
      kind: "secret",
      maxLength: CHANNEL_URL_MAX_LENGTH,
      placeholder: "https://…",
      env: "LURKLOOT_WEBHOOK_URL",
      invalidKey: "notificationChannelWebhookUrlInvalid",
    },
  ],
  titleKey: "notificationChannelWebhookTitle",
  descriptionKey: "notificationChannelWebhookDescription",
  unauthorizedKey: "notificationChannelWebhookUnauthorized",
  destinationKey: "notificationChannelWebhookNotFound",
  ownServer: true,
  parse: (raw) => parseChannelBlock<WebhookChannelConfig>("the webhook", raw, { url: readUrl }),
  isConfigured: (config) => config.url !== "",
};
