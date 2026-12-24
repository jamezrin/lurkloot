import { type DiscordChannelConfig, discordChannelSpec } from "./notificationChannels/discord";
import { isRecord } from "./records";

// Notification channels (#1214): the places besides the host's own OS
// notification that the engine can send its alerts to. Each one is described
// here by a spec, the config side of the channel: its settings, how they are
// validated, and how the settings UI shows them. The engine's adapter for the
// channel (packages/core/src/notifications/) does the sending. Adding a channel
// is a new spec registered below, its adapter, and its locale keys.
//
// Everything here is pure and shared, so every host accepts and rejects the
// same values.

export type NotificationChannelId = "discord";

// The settings block, one entry per channel.
export interface NotificationSettings {
  discord: DiscordChannelConfig;
}

// A settings patch for the block: per channel, only the fields it changes.
export type NotificationSettingsPatch = {
  [Id in NotificationChannelId]?: Partial<NotificationSettings[Id]>;
};

export interface NotificationChannelField {
  key: string;
  // A credential: masked in the UI and wherever a host prints settings, never
  // exported, and kept out of diagnostics.
  kind: "secret";
  maxLength: number;
  placeholder: string;
  // The environment variable a command-line host may take the value from
  // instead; it then wins, is never saved, and cannot be changed from the UI.
  env?: string;
  // The locale key shown when a typed value does not parse. A literal key, so
  // scripts/check-locales.mjs finds it.
  invalidKey: string;
  // The field's own label. A channel with one field leaves it out, and the
  // field is labelled with the channel's title.
  labelKey?: string;
}

export type NotificationChannelParse<C> =
  | { ok: true; config: C }
  | { ok: false; issues: { field: string; message: string }[] };

export interface NotificationChannelSpec<C> {
  id: NotificationChannelId;
  // The channel's name, in English: it is a brand, and the generic copy
  // substitutes it for $1.
  label: string;
  defaults: C;
  fields: readonly NotificationChannelField[];
  // Literal locale keys, never built from the id.
  titleKey: string;
  descriptionKey: string;
  // Shown when the service says the saved setup no longer works.
  unauthorizedKey: string;
  // Strict: an unknown field or a value that does not parse is an issue, and
  // the messages never quote the value. A blank value is valid and means off.
  // What it returns is canonical, so parsing its own output changes nothing.
  parse(raw: unknown): NotificationChannelParse<C>;
  isConfigured(config: C): boolean;
  // Matches the channel's secret in free text, so diagnostics redact it even
  // when the value itself is not known (diagnostics.ts).
  secretPattern?: RegExp;
}

type NotificationChannelSpecs = {
  [Id in NotificationChannelId]: NotificationChannelSpec<NotificationSettings[Id]>;
};

export const NOTIFICATION_CHANNELS: NotificationChannelSpecs = {
  discord: discordChannelSpec,
};

export const NOTIFICATION_CHANNEL_IDS = Object.keys(
  NOTIFICATION_CHANNELS,
) as readonly NotificationChannelId[];

export function isNotificationChannelId(value: unknown): value is NotificationChannelId {
  return typeof value === "string" && Object.hasOwn(NOTIFICATION_CHANNELS, value);
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = defaultNotificationSettings();

function defaultNotificationSettings(): NotificationSettings {
  return Object.fromEntries(
    NOTIFICATION_CHANNEL_IDS.map((id) => [id, { ...NOTIFICATION_CHANNELS[id].defaults }]),
  ) as unknown as NotificationSettings;
}

// One value the strict parse rejects. `path` is relative to the block:
// "discord.webhookUrl", "slack" for an unknown channel, "" for the block.
export interface NotificationSettingsIssue {
  path: string;
  message: string;
}

export type NotificationSettingsParse =
  | { ok: true; settings: NotificationSettings }
  | { ok: false; issues: NotificationSettingsIssue[] };

// Strict, for a host that rejects a bad config instead of correcting it (the
// CLI): an unknown channel, an unknown field and a value that does not parse
// are all issues. A channel left out takes its defaults.
export function parseNotificationSettings(raw: unknown): NotificationSettingsParse {
  if (raw === undefined) return { ok: true, settings: defaultNotificationSettings() };
  if (!isRecord(raw))
    return { ok: false, issues: [{ path: "", message: "must be a JSON object" }] };
  const issues: NotificationSettingsIssue[] = [];
  const settings = defaultNotificationSettings() as unknown as Record<string, unknown>;
  for (const [id, value] of Object.entries(raw)) {
    if (!isNotificationChannelId(id)) {
      issues.push({
        path: id,
        message: `is not a notification channel (expected one of: ${NOTIFICATION_CHANNEL_IDS.join(", ")})`,
      });
      continue;
    }
    if (value === undefined) continue;
    const parsed = NOTIFICATION_CHANNELS[id].parse(value);
    if (parsed.ok) settings[id] = parsed.config;
    else {
      for (const issue of parsed.issues) {
        issues.push({ path: issue.field ? `${id}.${issue.field}` : id, message: issue.message });
      }
    }
  }
  return issues.length > 0
    ? { ok: false, issues }
    : { ok: true, settings: settings as unknown as NotificationSettings };
}

// Lenient, for settings normalization: unknown channels and fields are
// dropped, and a field that does not parse falls back to its default, so a
// value written by hand into a settings document can never reach a request.
export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  const source = isRecord(raw) ? raw : {};
  const settings = defaultNotificationSettings() as unknown as Record<string, unknown>;
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    settings[id] = normalizeChannel(NOTIFICATION_CHANNELS[id], source[id]);
  }
  return settings as unknown as NotificationSettings;
}

function normalizeChannel<C>(spec: NotificationChannelSpec<C>, raw: unknown): C {
  if (!isRecord(raw)) return { ...spec.defaults };
  const known = Object.fromEntries(
    spec.fields
      .filter((field) => raw[field.key] !== undefined)
      .map((field) => [field.key, raw[field.key]]),
  );
  const first = spec.parse(known);
  if (first.ok) return first.config;
  // Without the fields that failed, which then take their defaults.
  const failed = new Set(first.issues.map((issue) => issue.field));
  const second = spec.parse(
    Object.fromEntries(Object.entries(known).filter(([key]) => !failed.has(key))),
  );
  return second.ok ? second.config : { ...spec.defaults };
}

// Layers a patch over the block one channel deep, without validating: the raw
// patch is spread first, so an unknown channel or field survives for the
// host's validation to reject rather than being dropped here.
export function overlayNotificationSettings(
  current: NotificationSettings,
  patch: unknown,
): NotificationSettings {
  if (patch === undefined) return current;
  if (!isRecord(patch)) return patch as NotificationSettings;
  const merged: Record<string, unknown> = { ...current, ...patch };
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const entry = patch[id];
    if (entry === undefined) merged[id] = current[id];
    else if (isRecord(entry)) merged[id] = { ...current[id], ...entry };
  }
  return merged as unknown as NotificationSettings;
}

// Every secret field's value that is set, for a host to keep out of what it
// prints and logs.
export function notificationSecrets(settings: NotificationSettings): string[] {
  const secrets: string[] = [];
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const config = settings[id] as unknown as Record<string, unknown>;
    for (const field of NOTIFICATION_CHANNELS[id].fields) {
      const value = config[field.key];
      if (field.kind === "secret" && typeof value === "string" && value) secrets.push(value);
    }
  }
  return secrets;
}

// The patterns that find any channel's secret in free text.
export const NOTIFICATION_SECRET_PATTERNS: readonly RegExp[] = NOTIFICATION_CHANNEL_IDS.flatMap(
  (id) => {
    const pattern = NOTIFICATION_CHANNELS[id].secretPattern;
    return pattern ? [pattern] : [];
  },
);

// Per channel, the secret fields that hold a value. A channel with none is
// left out.
export type StoredNotificationSecrets = Partial<Record<NotificationChannelId, string[]>>;

export function storedNotificationSecrets(
  settings: NotificationSettings,
): StoredNotificationSecrets {
  const stored: StoredNotificationSecrets = {};
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const config = settings[id] as unknown as Record<string, unknown>;
    for (const field of NOTIFICATION_CHANNELS[id].fields) {
      const value = config[field.key];
      if (field.kind === "secret" && typeof value === "string" && value)
        (stored[id] ??= []).push(field.key);
    }
  }
  return stored;
}

// The block with every secret field at its channel's default, for an answer
// that leaves the host (#1349): the control plane sends the settings without
// their secrets, and `storedNotificationSecrets` beside them.
export function withoutNotificationSecrets(settings: NotificationSettings): NotificationSettings {
  const next = structuredClone(settings) as unknown as Record<string, Record<string, unknown>>;
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const defaults = NOTIFICATION_CHANNELS[id].defaults as unknown as Record<string, unknown>;
    for (const field of NOTIFICATION_CHANNELS[id].fields) {
      if (field.kind === "secret" && next[id]) next[id][field.key] = defaults[field.key];
    }
  }
  return next as unknown as NotificationSettings;
}
