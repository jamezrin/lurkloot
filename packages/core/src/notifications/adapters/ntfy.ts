import { ntfyChannelSpec, parseNtfyTopicUrl } from "@lurkloot/shared/notificationChannels/ntfy";
import { isRecord } from "@lurkloot/shared/records";
import { notificationContent, plainTextAlert } from "../content";
import { postNotification } from "../request";
import type {
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
} from "../types";

// The ntfy adapter (#1450): the message an alert becomes, posted as JSON to
// the root of the topic's server (https://docs.ntfy.sh/publish/#publish-as-json).

// A longer message arrives as a text file instead. ntfy counts UTF-8 bytes,
// and a server's owner can only raise the limit.
const MESSAGE_LIMIT_BYTES = 4096;

export interface NtfyMessage {
  topic: string;
  title: string;
  message: string;
  // Shown beside the message; the phone fetches it.
  icon?: string;
}

function clampBytes(text: string, limit: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= limit) return text;
  const ellipsis = "…";
  let left = limit - encoder.encode(ellipsis).length;
  let kept = "";
  for (const point of text) {
    left -= encoder.encode(point).length;
    if (left < 0) break;
    kept += point;
  }
  return `${kept}${ellipsis}`;
}

export function buildNtfyMessage(topic: string, notification: EngineNotification): NtfyMessage {
  const content = notificationContent(notification);
  const { title, text } = plainTextAlert(content);
  return {
    topic,
    title,
    message: clampBytes(text, MESSAGE_LIMIT_BYTES),
    ...(content.imageUrl ? { icon: content.imageUrl } : {}),
  };
}

// ntfy answers every request it handles with JSON of its own: the message it
// took, or an error with a code. Anything else comes from something in front of
// it, or from a server that is not ntfy, and says nothing about the token.
// Only ntfy's own refusal of the token or the topic turns the channel off
// until the setup changes; the rest backs off and recovers.
async function readAnswer(
  status: number,
  json: () => Promise<unknown>,
): Promise<NotificationDeliveryOutcome> {
  if (status >= 500) return { kind: "unavailable", status };
  if (status === 401) return { kind: "unauthorized", status };
  const answer = await json();
  const code = isRecord(answer) ? answer.code : undefined;
  if (status < 300) {
    return isRecord(answer) && answer.event === "message"
      ? { kind: "delivered", status }
      : { kind: "unavailable", status, problem: "destination" };
  }
  if (status === 403) {
    return typeof code === "number"
      ? { kind: "unauthorized", status }
      : { kind: "unavailable", status, problem: "access" };
  }
  // A name that is not a topic's, and one the server keeps for itself.
  if (code === 40009 || code === 40010)
    return { kind: "unauthorized", status, problem: "destination" };
  if (status === 404 || status === 405)
    return { kind: "unavailable", status, problem: "destination" };
  return { kind: "rejected", status };
}

export const ntfyAdapter = {
  id: "ntfy",
  label: "ntfy",
  configure(settings) {
    const parsed = ntfyChannelSpec.parse(settings.ntfy);
    if (!parsed.ok) return { ok: false, reason: "invalid_config" };
    if (!ntfyChannelSpec.isConfigured(parsed.config))
      return { ok: false, reason: "not_configured" };
    const { topicUrl, accessToken } = parsed.config;
    const target = parseNtfyTopicUrl(topicUrl);
    if (!target) return { ok: false, reason: "invalid_config" };
    return {
      ok: true,
      channel: {
        // Either one changing may be what makes the server accept it.
        identity: `${topicUrl} ${accessToken}`,
        notify: (notification, { fetch, signal }) =>
          postNotification(
            fetch,
            {
              url: `${target.origin}/`,
              ...(accessToken ? { headers: { authorization: `Bearer ${accessToken}` } } : {}),
              body: buildNtfyMessage(target.topic, notification),
              read: readAnswer,
            },
            signal,
          ),
      },
    };
  },
} as const satisfies NotificationAdapter<"ntfy">;
