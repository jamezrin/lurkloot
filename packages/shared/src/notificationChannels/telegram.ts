import type { NotificationChannelSpec } from "../notificationChannels";
import { type FieldRead, parseChannelBlock, readText } from "./fields";

// The Telegram notification channel (#1450): a bot the user made with
// @BotFather, and the chat it writes to. The token is the bot's only
// credential. The chat ID opens nothing without it, so it is shown as typed.

export interface TelegramChannelConfig {
  botToken: string;
  // A number, negative for a group or a channel, or the @name of a public one.
  chatId: string;
}

// The token goes into the request's path, so nothing that could leave its
// segment is accepted.
const BOT_TOKEN = /^\d{5,20}:[-_A-Za-z0-9]{30,64}$/;
const CHAT_ID = /^(?:-?[1-9]\d{0,19}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

function readChatId(value: unknown): FieldRead {
  // A config file may well have it as a number.
  return readText(
    Number.isSafeInteger(value) ? String(value) : value,
    CHAT_ID,
    "must be a chat ID such as 123456789 or -1001234567890, or the @name of a public channel or group",
  );
}

export const telegramChannelSpec: NotificationChannelSpec<TelegramChannelConfig> = {
  id: "telegram",
  label: "Telegram",
  defaults: { botToken: "", chatId: "" },
  fields: [
    {
      key: "botToken",
      kind: "secret",
      maxLength: 128,
      placeholder: "123456789:AbC…",
      env: "LURKLOOT_TELEGRAM_BOT_TOKEN",
      labelKey: "notificationChannelTelegramBotToken",
      invalidKey: "notificationChannelTelegramBotTokenInvalid",
    },
    {
      key: "chatId",
      kind: "plain",
      maxLength: 64,
      placeholder: "123456789",
      env: "LURKLOOT_TELEGRAM_CHAT_ID",
      labelKey: "notificationChannelTelegramChatId",
      invalidKey: "notificationChannelTelegramChatIdInvalid",
    },
  ],
  titleKey: "notificationChannelTelegramTitle",
  descriptionKey: "notificationChannelTelegramDescription",
  unauthorizedKey: "notificationChannelTelegramUnauthorized",
  destinationKey: "notificationChannelTelegramChatRefused",
  parse: (raw) =>
    parseChannelBlock<TelegramChannelConfig>("Telegram", raw, {
      botToken: (value) =>
        readText(
          value,
          BOT_TOKEN,
          "must be a bot token as @BotFather gives it: digits, a colon and a long code",
        ),
      chatId: readChatId,
    }),
  isConfigured: (config) => config.botToken !== "" && config.chatId !== "",
  // A bot token, also right after the "bot" of a request's path. Never the id
  // of anything on the platforms: a UUID after the colon is one character longer.
  secretPattern: /(?:\bbot|(?<![-\w]))\d{5,20}:[-\w]{35}(?![-\w])/,
};
