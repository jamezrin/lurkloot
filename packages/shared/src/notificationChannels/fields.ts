import type { NotificationChannelParse } from "../notificationChannels";
import { isRecord } from "../records";

// What the notification channels' settings are read with (#1450). A problem is
// a fixed message that never quotes the value: it may be a credential, and a
// config error is printed and logged.

export type FieldRead = { value: string } | { problem: string };

// A channel's block, one reader per field, strictly: a field with no reader is
// an issue. A field left out is blank.
export function parseChannelBlock<C extends { [K in keyof C]: string }>(
  name: string,
  raw: unknown,
  readers: { [K in keyof C]: (value: unknown) => FieldRead },
): NotificationChannelParse<C> {
  if (!isRecord(raw))
    return { ok: false, issues: [{ field: "", message: "must be a JSON object" }] };
  const issues: { field: string; message: string }[] = [];
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(readers, key))
      issues.push({ field: key, message: `is not a setting of ${name}` });
  }
  const config: Record<string, string> = {};
  for (const [key, read] of Object.entries<(value: unknown) => FieldRead>(readers)) {
    const result = raw[key] === undefined ? { value: "" } : read(raw[key]);
    if ("problem" in result) issues.push({ field: key, message: result.problem });
    else config[key] = result.value;
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, config: config as C };
}

// Text that has to look like `pattern` once trimmed. Blank is valid: it is off.
export function readText(value: unknown, pattern: RegExp, problem: string): FieldRead {
  if (typeof value !== "string") return { problem: "must be a string" };
  const text = value.trim();
  return text === "" || pattern.test(text) ? { value: text } : { problem };
}

// The longest address a user can enter, in the form it is saved.
export const CHANNEL_URL_MAX_LENGTH = 2048;

// The address of a server the user picks, as fetch reads it, or undefined.
// Any http or https host is fine, one on the user's own network included.
// Refused is what fetch would refuse (a user name or password), drop without
// saying so (a fragment) or read differently from how it looks (spaces,
// control characters, backslashes).
export function parseServerUrl(text: string): URL | undefined {
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s\p{Cc}\\#]/u.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.href.length > CHANNEL_URL_MAX_LENGTH) return undefined;
  return url;
}
