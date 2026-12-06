import { parseDiscordWebhookUrl } from "@lurkloot/shared/notificationChannels/discord";
import type { Platform } from "@lurkloot/shared/models";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import { withAbortSignal } from "./abort";

// The pure half of Discord webhook delivery (#1214): the message an alert
// becomes, the request URL, and one POST read into a typed outcome. The owner
// module (background/discordWebhook.ts) decides when to send and what to do
// with an outcome. Nothing here logs, and nothing here reads an error's
// message, so no outcome can carry the webhook's URL or token.

export type EngineNotificationKind =
  | "reward_earned"
  | "reward_claimed"
  | "challenge_reward"
  | "no_drops_left"
  | "test";

// One alert, as the engine emits it to every destination. `title` and
// `message` are the already-localized OS notification copy; the rest is what
// a richer destination such as Discord can show beside it.
export interface EngineNotification {
  kind: EngineNotificationKind;
  title: string;
  message: string;
  // Identifies the event across ticks, for deduplication.
  key?: string;
  platform?: Platform;
  gameName?: string;
  // The drop the alert is about, named beside the game in the image's alt text.
  rewardName?: string;
  imageUrl?: string;
  // When the campaign ends, and the localized label to show it with: "$1"
  // in `label` is replaced with a Discord relative timestamp.
  ends?: { at: string; label: string };
}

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

const TITLE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const GAME_LIMIT = 100;
const REWARD_LIMIT = 200;
const LABEL_LIMIT = 100;
const URL_LIMIT = 512;

export const DISCORD_REQUEST_TIMEOUT_MS = 8_000;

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

// Names come from the platforms, so they are untrusted: whitespace is
// collapsed, the text is clamped by code point, and every ASCII punctuation
// character is backslash-escaped so no name can format text, mention anyone,
// or make a link.
function clampText(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  const points = Array.from(collapsed);
  return points.length > limit ? `${points.slice(0, limit - 1).join("")}…` : collapsed;
}

function escapeMarkdown(value: string): string {
  return value.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

function plainText(value: string, limit: number): string {
  return escapeMarkdown(clampText(value, limit));
}

// "Ends $1" with the timestamp in place of $1, the label escaped around it.
// Without a readable date or a $1 there is nothing to show.
function endsText(ends: EngineNotification["ends"]): string | undefined {
  if (!ends) return undefined;
  const at = Date.parse(ends.at);
  const [before, after, ...rest] = clampText(ends.label, LABEL_LIMIT).split("$1");
  if (Number.isNaN(at) || after === undefined || rest.length > 0) return undefined;
  return `${escapeMarkdown(before ?? "")}<t:${Math.floor(at / 1000)}:R>${escapeMarkdown(after)}`;
}

// An image is kept only as a short absolute https URL.
function safeUrl(value: string | undefined): string | undefined {
  const url = safeHttpsUrl(value);
  if (!url || url.length > URL_LIMIT || /[\s()<>]/.test(url)) return undefined;
  return url;
}

function platformName(platform: Platform): string {
  return platform === "twitch" ? "Twitch" : "Kick";
}

// One container in the platform's color: the platform and title as a heading,
// the text, and a small line with the game and when the campaign ends. A
// reward's image sits beside them as a thumbnail; a section needs one, so
// without an image the text displays stand in the container alone.
export function buildDiscordWebhookMessage(
  notification: EngineNotification,
): DiscordWebhookMessage {
  const title = plainText(notification.title, TITLE_LIMIT);
  const gameName = notification.gameName ? clampText(notification.gameName, GAME_LIMIT) : "";
  const ends = endsText(notification.ends);
  const details = [...(gameName ? [plainText(gameName, GAME_LIMIT)] : []), ...(ends ? [ends] : [])];
  const texts: TextDisplay[] = [
    {
      type: TEXT_DISPLAY,
      content: `### ${notification.platform ? `${platformName(notification.platform)} ` : ""}${title}`,
    },
    { type: TEXT_DISPLAY, content: plainText(notification.message, MESSAGE_LIMIT) },
    ...(details.length > 0
      ? [{ type: TEXT_DISPLAY, content: `-# ${details.join(" · ")}` } satisfies TextDisplay]
      : []),
  ];
  const imageUrl = safeUrl(notification.imageUrl);
  // Alt text is not markdown, so it is clamped but not escaped.
  const altText = [
    ...(notification.rewardName ? [clampText(notification.rewardName, REWARD_LIMIT)] : []),
    ...(gameName ? [gameName] : []),
  ]
    .filter(Boolean)
    .join(" · ");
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

export type DiscordDeliveryOutcome =
  | { kind: "delivered"; status: number }
  // 401, 403, 404: the webhook is gone or its token is wrong.
  | { kind: "forbidden"; status: number }
  | { kind: "rate_limited"; status: 429; retryAfterMs: number }
  // Any other 4xx.
  | { kind: "rejected"; status: number }
  // A 5xx, or a status outside 2xx-5xx.
  | { kind: "unavailable"; status: number }
  | { kind: "network" }
  | { kind: "timeout" }
  // The owner's signal aborted: shutdown, nothing to report.
  | { kind: "aborted" }
  // The saved value did not parse; nothing was sent.
  | { kind: "invalid_webhook" };

export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

// Discord sends the wait in a Retry-After header (seconds) and as retry_after
// in the JSON body. Unknown means a minute.
async function retryAfterMs(response: Response): Promise<number> {
  const header = response.headers.get("retry-after")?.trim();
  const seconds = header ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  try {
    const body = (await response.json()) as { retry_after?: unknown };
    if (typeof body.retry_after === "number" && body.retry_after >= 0)
      return Math.ceil(body.retry_after * 1000);
  } catch {
    // An unreadable body is the same as no hint.
  }
  return 60_000;
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

// One POST of one message. Never throws.
export async function postDiscordWebhook(
  fetch: WebhookFetch,
  savedUrl: string,
  body: DiscordWebhookMessage,
  signal: AbortSignal,
  timeoutMs = DISCORD_REQUEST_TIMEOUT_MS,
): Promise<DiscordDeliveryOutcome> {
  const url = discordWebhookRequestUrl(savedUrl);
  if (!url) return { kind: "invalid_webhook" };
  if (signal.aborted) return { kind: "aborted" };
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new DOMException("Discord webhook request timed out", "TimeoutError")),
    timeoutMs,
  );
  try {
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    // Raced as well as passed, so the timeout and an abort end the wait even
    // where a host's fetch does not honour its signal.
    const response = await withAbortSignal(
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: requestSignal,
      }),
      requestSignal,
    );
    const { status } = response;
    if (status === 429)
      return { kind: "rate_limited", status, retryAfterMs: await retryAfterMs(response) };
    discardBody(response);
    if (status >= 200 && status < 300) return { kind: "delivered", status };
    if (status === 401 || status === 403 || status === 404) return { kind: "forbidden", status };
    if (status >= 400 && status < 500) return { kind: "rejected", status };
    return { kind: "unavailable", status };
  } catch (error) {
    if (signal.aborted) return { kind: "aborted" };
    if (timeout.signal.aborted) return { kind: "timeout" };
    // Classified by name only: a fetch error's message can quote the URL.
    const name = error instanceof Error || error instanceof DOMException ? error.name : "";
    return name === "TimeoutError" ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
  }
}
