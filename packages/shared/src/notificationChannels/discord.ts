import type { NotificationChannelSpec } from "../notificationChannels";
import { isRecord } from "../records";

// The Discord notification channel (#1214): the webhook the command-line hosts
// send their alerts to. The URL is the webhook's only credential: anyone
// holding it can post to the channel. So it is validated strictly before it is
// stored, and what is stored is a canonical form rebuilt from the parts that
// were checked, never the text as typed. Everything here is pure, so the
// engine, the popup and the CLI all accept and reject the same values.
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

// Fixed messages, never the value: the URL is a credential, and a config error
// is printed and logged.
const DISCORD_WEBHOOK_ISSUES: Record<Exclude<DiscordWebhookUrlIssue, "empty">, string> = {
  malformed: "must be an https:// URL with no spaces, fragment or backslashes",
  host: "must be on discord.com (or discordapp.com, canary.discord.com, ptb.discord.com)",
  path: "must be a webhook URL such as https://discord.com/api/webhooks/<id>/<token>",
  thread: "has a thread_id that is not a Discord id",
};

export function discordWebhookUrlProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return "must be a string";
  const parsed = parseDiscordWebhookUrl(value);
  if (parsed.ok || parsed.issue === "empty") return undefined;
  return DISCORD_WEBHOOK_ISSUES[parsed.issue];
}

export interface DiscordChannelConfig {
  // The canonical webhook URL, or "" for off.
  webhookUrl: string;
}

export const discordChannelSpec: NotificationChannelSpec<DiscordChannelConfig> = {
  id: "discord",
  label: "Discord",
  defaults: { webhookUrl: "" },
  fields: [
    {
      key: "webhookUrl",
      kind: "secret",
      maxLength: DISCORD_WEBHOOK_URL_MAX_LENGTH,
      placeholder: "https://discord.com/api/webhooks/…",
      env: "LURKLOOT_DISCORD_WEBHOOK_URL",
      invalidKey: "notificationChannelDiscordWebhookUrlInvalid",
    },
  ],
  titleKey: "notificationChannelDiscordTitle",
  descriptionKey: "notificationChannelDiscordDescription",
  unauthorizedKey: "notificationChannelDiscordUnauthorized",
  parse(raw) {
    if (!isRecord(raw))
      return { ok: false, issues: [{ field: "", message: "must be a JSON object" }] };
    const issues: { field: string; message: string }[] = [];
    for (const key of Object.keys(raw)) {
      if (key !== "webhookUrl") issues.push({ field: key, message: "is not a Discord setting" });
    }
    const problem =
      raw.webhookUrl === undefined ? undefined : discordWebhookUrlProblem(raw.webhookUrl);
    if (problem) issues.push({ field: "webhookUrl", message: problem });
    if (issues.length > 0) return { ok: false, issues };
    return { ok: true, config: { webhookUrl: normalizeDiscordWebhookUrl(raw.webhookUrl) } };
  },
  isConfigured: (config) => config.webhookUrl !== "",
  // A webhook's id and token, with or without its host.
  secretPattern: /\/webhooks\/\d+\/[\w-]+/i,
};
