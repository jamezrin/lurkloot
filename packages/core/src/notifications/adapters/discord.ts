import type { Platform } from "@lurkloot/shared/models";
import {
  discordChannelSpec,
  parseDiscordWebhookUrl,
} from "@lurkloot/shared/notificationChannels/discord";
import { isRecord } from "@lurkloot/shared/records";
import { notificationContent } from "../content";
import { postNotification } from "../request";
import type {
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
  NotificationFetch,
} from "../types";

// The Discord adapter (#1214): the message an alert becomes, the request URL,
// and one POST read into a typed outcome. The owner module
// (background/notifications.ts) decides when to send and what to do with an
// outcome. Nothing here logs, and nothing here reads an error's message, so no
// outcome can carry the webhook's URL or token.

// Discord's Components V2 message flag, and the component types used.
const IS_COMPONENTS_V2 = 1 << 15;
const CONTAINER = 17;
const SECTION = 9;
const TEXT_DISPLAY = 10;
const THUMBNAIL = 11;

// Each platform's brand color; Discord's own for an alert with no platform
// (the test message).
const PLATFORM_ACCENTS: Record<Platform, number> = { twitch: 0x9146ff, kick: 0x53fc18 };
const DEFAULT_ACCENT = 0x5865f2;

interface TextDisplay {
  type: typeof TEXT_DISPLAY;
  content: string;
}

type ContainerChild =
  | TextDisplay
  | {
      type: typeof SECTION;
      components: TextDisplay[];
      accessory: { type: typeof THUMBNAIL; media: { url: string }; description?: string };
    };

export interface DiscordWebhookMessage {
  flags: number;
  allowed_mentions: { parse: [] };
  components: [{ type: typeof CONTAINER; accent_color: number; components: ContainerChild[] }];
}

// Every ASCII punctuation character is backslash-escaped, so no name can
// format text, mention anyone, or make a link.
function escapeMarkdown(value: string): string {
  return value.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

// One container in the platform's color: the platform and title as a heading,
// the text, and a small line with the account, game and campaign end. A
// reward's image sits beside them as a thumbnail; a section needs one, so
// without an image the text displays stand in the container alone.
export function buildDiscordWebhookMessage(
  notification: EngineNotification,
): DiscordWebhookMessage {
  const { title, message, platformName, accountName, gameName, rewardName, imageUrl, ends } =
    notificationContent(notification);
  const details = [
    escapeMarkdown(accountName ?? ""),
    escapeMarkdown(gameName ?? ""),
    // Discord shows the time its own way, counting down to it.
    ends
      && `${escapeMarkdown(ends.before)}<t:${Math.floor(ends.at / 1000)}:R>${escapeMarkdown(ends.after)}`,
  ].filter(Boolean);
  const texts: TextDisplay[] = [
    {
      type: TEXT_DISPLAY,
      content: `### ${platformName ? `${platformName} ` : ""}${escapeMarkdown(title)}`,
    },
    { type: TEXT_DISPLAY, content: escapeMarkdown(message) },
    ...(details.length > 0
      ? [{ type: TEXT_DISPLAY, content: `-# ${details.join(" · ")}` } satisfies TextDisplay]
      : []),
  ];
  // Alt text is not markdown, so it is not escaped.
  const altText = [rewardName, gameName].filter(Boolean).join(" · ");
  return {
    flags: IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: CONTAINER,
        accent_color: notification.platform
          ? PLATFORM_ACCENTS[notification.platform]
          : DEFAULT_ACCENT,
        components: imageUrl
          ? [
              {
                type: SECTION,
                components: texts,
                accessory: {
                  type: THUMBNAIL,
                  media: { url: imageUrl },
                  ...(altText ? { description: altText } : {}),
                },
              },
            ]
          : texts,
      },
    ],
  };
}

// The URL a message is posted to, rebuilt from the saved value: the API version
// is pinned, and wait=true makes Discord answer with the outcome. Undefined for
// a value that does not parse, so nothing else can ever be requested.
export function discordWebhookRequestUrl(saved: string): string | undefined {
  const parsed = parseDiscordWebhookUrl(saved);
  if (!parsed.ok) return undefined;
  const url = new URL(parsed.url);
  const threadId = url.searchParams.get("thread_id");
  const query = new URLSearchParams({ wait: "true", with_components: "true" });
  if (threadId) query.set("thread_id", threadId);
  return `https://discord.com/api/v10${url.pathname.slice("/api".length)}?${query}`;
}

// Discord's 401 and 404 mean the webhook is gone or its token is wrong:
// unauthorized. A 403 is unavailable, like a 5xx: Discord's edge answers it for
// a temporary block of the host's address, which must back off and recover,
// not turn the channel off. Any other 4xx is rejected.
function readStatus(status: number): NotificationDeliveryOutcome {
  if (status >= 200 && status < 300) return { kind: "delivered", status };
  if (status === 401 || status === 404) return { kind: "unauthorized", status };
  if (status >= 400 && status < 500 && status !== 403) return { kind: "rejected", status };
  return { kind: "unavailable", status };
}

// One POST of one message to `url`, a request URL discordWebhookRequestUrl
// built.
export function postDiscordWebhook(
  fetch: NotificationFetch,
  url: string,
  body: DiscordWebhookMessage,
  signal: AbortSignal,
): Promise<NotificationDeliveryOutcome> {
  return postNotification(
    fetch,
    {
      url,
      body,
      read: readStatus,
      retryAfterSeconds: (answer) => (isRecord(answer) ? answer.retry_after : undefined),
    },
    signal,
  );
}

// The channel as the delivery owner sees it. Its identity is the saved URL, so
// a webhook Discord said is gone is not used again until the URL changes.
export const discordAdapter = {
  id: "discord",
  label: "Discord webhook",
  configure(settings) {
    const parsed = discordChannelSpec.parse(settings.discord);
    if (!parsed.ok) return { ok: false, reason: "invalid_config" };
    if (!discordChannelSpec.isConfigured(parsed.config))
      return { ok: false, reason: "not_configured" };
    const url = discordWebhookRequestUrl(parsed.config.webhookUrl);
    if (!url) return { ok: false, reason: "invalid_config" };
    return {
      ok: true,
      channel: {
        identity: parsed.config.webhookUrl,
        notify: (notification, { fetch, signal }) =>
          postDiscordWebhook(fetch, url, buildDiscordWebhookMessage(notification), signal),
      },
    };
  },
} as const satisfies NotificationAdapter<"discord">;
