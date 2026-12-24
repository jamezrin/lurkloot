import { telegramChannelSpec } from "@lurkloot/shared/notificationChannels/telegram";
import { isRecord } from "@lurkloot/shared/records";
import { notificationContent, plainTextAlert } from "../content";
import { postNotification } from "../request";
import type {
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
} from "../types";

// The Telegram adapter (#1450): one sendMessage call per alert
// (https://core.telegram.org/bots/api#sendmessage). The bot's token is part of
// the request's URL, so the URL never leaves this file except to `fetch`.

export interface TelegramMessage {
  chat_id: string;
  text: string;
  link_preview_options: { is_disabled: true };
}

// No parse_mode: Telegram then reads no markup, so nothing in a name can
// format the text or hide a link. It still looks for mentions, which would
// notify a member of a group, so an invisible word joiner splits each one.
function withoutMentions(text: string): string {
  return text.replace(/@(?=\w)/g, "@\u2060");
}

export function buildTelegramMessage(
  chatId: string,
  notification: EngineNotification,
): TelegramMessage {
  const { title, text } = plainTextAlert(notificationContent(notification));
  return {
    chat_id: chatId,
    text: withoutMentions(`${title}\n${text}`),
    link_preview_options: { is_disabled: true },
  };
}

// Telegram's own refusals are JSON with `ok: false`. Without it the answer
// comes from something on the way, which says nothing about the setup.
async function readAnswer(
  status: number,
  json: () => Promise<unknown>,
): Promise<NotificationDeliveryOutcome> {
  if (status >= 200 && status < 300) return { kind: "delivered", status };
  if (status >= 500) return { kind: "unavailable", status };
  const answer = await json();
  if (!isRecord(answer) || answer.ok !== false) return { kind: "unavailable", status };
  // A revoked token, and one with no bot behind it.
  if (status === 401 || status === 404) return { kind: "unauthorized", status };
  // The bot was blocked or removed, or the user never wrote to it.
  if (status === 403) return { kind: "unauthorized", status, problem: "destination" };
  // The only 400 about the setup: the chat is unknown, closed to the bot, or
  // moved to another id. Telegram tells it apart only in its description.
  if (
    status === 400
    && typeof answer.description === "string"
    && /\bchat\b/i.test(answer.description)
  )
    return { kind: "unauthorized", status, problem: "destination" };
  return { kind: "rejected", status };
}

function retryAfterSeconds(answer: unknown): unknown {
  return isRecord(answer) && isRecord(answer.parameters)
    ? answer.parameters.retry_after
    : undefined;
}

export const telegramAdapter = {
  id: "telegram",
  label: "Telegram",
  configure(settings) {
    const parsed = telegramChannelSpec.parse(settings.telegram);
    if (!parsed.ok) return { ok: false, reason: "invalid_config" };
    if (!telegramChannelSpec.isConfigured(parsed.config))
      return { ok: false, reason: "not_configured" };
    const { botToken, chatId } = parsed.config;
    return {
      ok: true,
      channel: {
        identity: `${botToken} ${chatId}`,
        notify: (notification, { fetch, signal }) =>
          postNotification(
            fetch,
            {
              url: `https://api.telegram.org/bot${botToken}/sendMessage`,
              body: buildTelegramMessage(chatId, notification),
              read: readAnswer,
              retryAfterSeconds,
            },
            signal,
          ),
      },
    };
  },
} as const satisfies NotificationAdapter<"telegram">;
