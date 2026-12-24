import type { NotificationChannelSpec } from "../notificationChannels";
import {
  CHANNEL_URL_MAX_LENGTH,
  type FieldRead,
  parseChannelBlock,
  parseServerUrl,
  readText,
} from "./fields";

// The ntfy notification channel (#1450): a topic on ntfy.sh or on a server of
// the user's own, and the access token a protected topic asks for. Whoever
// knows a topic's name on a public server can read it, so the whole URL is a
// secret, like the token.

export interface NtfyChannelConfig {
  // The canonical `<origin>/<topic>`, or "" for off.
  topicUrl: string;
  // "" for a topic anyone may post to.
  accessToken: string;
}

export interface NtfyTopic {
  origin: string;
  topic: string;
}

// ntfy's own rule for a topic's name. A server is always at the root of its
// host, so the topic is the whole path.
const TOPIC_PATH = /^\/([-_A-Za-z0-9]{1,64})\/?$/;
const TOPIC_PROBLEM =
  "must be a topic URL such as https://ntfy.sh/<topic>, where the topic is up to 64 letters, digits, - or _";

const ACCESS_TOKEN = /^tk_[-_A-Za-z0-9]{10,125}$/;

export function parseNtfyTopicUrl(text: string): NtfyTopic | undefined {
  const url = parseServerUrl(text);
  // The public server has https, so an http address of it is a slip. A server
  // of the user's own may have none, and that is theirs to decide.
  if (url && /^ntfy\.sh\.?$/.test(url.hostname)) {
    url.hostname = "ntfy.sh";
    url.protocol = "https:";
  }
  const topic = url && !url.search ? TOPIC_PATH.exec(url.pathname)?.[1] : undefined;
  return url && topic ? { origin: url.origin, topic } : undefined;
}

function readTopicUrl(value: unknown): FieldRead {
  if (typeof value !== "string") return { problem: "must be a string" };
  const text = value.trim();
  if (text === "") return { value: "" };
  const parsed = parseNtfyTopicUrl(text);
  return parsed ? { value: `${parsed.origin}/${parsed.topic}` } : { problem: TOPIC_PROBLEM };
}

export const ntfyChannelSpec: NotificationChannelSpec<NtfyChannelConfig> = {
  id: "ntfy",
  label: "ntfy",
  defaults: { topicUrl: "", accessToken: "" },
  fields: [
    {
      key: "topicUrl",
      kind: "secret",
      maxLength: CHANNEL_URL_MAX_LENGTH,
      placeholder: "https://ntfy.sh/…",
      env: "LURKLOOT_NTFY_TOPIC_URL",
      labelKey: "notificationChannelNtfyTopicUrl",
      invalidKey: "notificationChannelNtfyTopicUrlInvalid",
    },
    {
      key: "accessToken",
      kind: "secret",
      optional: true,
      sentTo: "topicUrl",
      maxLength: 128,
      placeholder: "tk_…",
      env: "LURKLOOT_NTFY_ACCESS_TOKEN",
      labelKey: "notificationChannelNtfyAccessToken",
      invalidKey: "notificationChannelNtfyAccessTokenInvalid",
    },
  ],
  titleKey: "notificationChannelNtfyTitle",
  descriptionKey: "notificationChannelNtfyDescription",
  unauthorizedKey: "notificationChannelNtfyUnauthorized",
  destinationKey: "notificationChannelNtfyTopicRefused",
  ownServer: true,
  parse: (raw) =>
    parseChannelBlock<NtfyChannelConfig>("ntfy", raw, {
      topicUrl: readTopicUrl,
      accessToken: (value) =>
        readText(value, ACCESS_TOKEN, "must be an ntfy access token, which starts with tk_"),
    }),
  isConfigured: (config) => config.topicUrl !== "",
  destination: (config) => parseNtfyTopicUrl(config.topicUrl)?.origin ?? "",
  // An access token, and a topic on the public server. A topic on another
  // server has no shape of its own.
  secretPattern: /\btk_[-\w]{20,}|\bntfy\.sh\/[-\w]+/i,
};
