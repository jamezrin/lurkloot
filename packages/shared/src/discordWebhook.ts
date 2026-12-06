// The optional Discord webhook the command-line hosts send their alerts to
// (#1214). The URL is the webhook's only credential: anyone holding it can post
// to the channel. So it is validated strictly before it is stored, and what is
// stored is a canonical form rebuilt from the parts that were checked, never
// the text as typed. Everything here is pure, so the engine, the popup and the
// CLI all accept and reject the same values.
//
// Accepted: https://discord.com/api/webhooks/<id>/<token>, also on
// discordapp.com, canary.discord.com and ptb.discord.com, with an optional
// /v<N> API version and an optional ?thread_id=<id> to post into a thread.
// Any other query parameter is dropped. User info, ports, fragments, and the
// /slack and /github compatibility paths are rejected.

export type DiscordWebhookUrlIssue = "empty" | "malformed" | "host" | "path" | "thread";

export type DiscordWebhookUrlParse =
  | { ok: true; url: string }
  | { ok: false; issue: DiscordWebhookUrlIssue };

export const DISCORD_WEBHOOK_URL_MAX_LENGTH = 512;

const HOSTS: ReadonlySet<string> = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
]);

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const STRUCTURE = /^https:\/\/([^/?]+)(\/[^?]*)(?:\?(.*))?$/i;
const SNOWFLAKE = /^\d{17,20}$/;
const PATH = /^\/api\/(?:v\d{1,2}\/)?webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{16,256})$/;

export function parseDiscordWebhookUrl(value: unknown): DiscordWebhookUrlParse {
  if (typeof value !== "string") return { ok: false, issue: "malformed" };
  const text = value.trim();
  if (text === "") return { ok: false, issue: "empty" };
  if (
    text.length > DISCORD_WEBHOOK_URL_MAX_LENGTH
    || !PRINTABLE_ASCII.test(text)
    || text.includes("#")
    || text.includes("\\")
  ) {
    return { ok: false, issue: "malformed" };
  }
  const structure = STRUCTURE.exec(text);
  if (!structure) return { ok: false, issue: "malformed" };
  const [, host, path, query] = structure;
  if (!HOSTS.has(host!.toLowerCase())) return { ok: false, issue: "host" };
  const route = PATH.exec(path!);
  if (!route) return { ok: false, issue: "path" };

  let threadId: string | undefined;
  for (const pair of query ? query.split("&") : []) {
    const [key, ...rest] = pair.split("=");
    if (key !== "thread_id") continue;
    const id = rest.join("=");
    if (threadId !== undefined || !SNOWFLAKE.test(id)) return { ok: false, issue: "thread" };
    threadId = id;
  }

  const [, id, token] = route;
  return {
    ok: true,
    url: `https://discord.com/api/webhooks/${id}/${token}${
      threadId ? `?thread_id=${threadId}` : ""
    }`,
  };
}

// The stored form: the canonical URL, or "" (off) for anything that does not
// parse. Every host's settings normalization goes through this, so a value
// written by hand into a settings document can never reach a request.
export function normalizeDiscordWebhookUrl(value: unknown): string {
  const parsed = parseDiscordWebhookUrl(value);
  return parsed.ok ? parsed.url : "";
}
