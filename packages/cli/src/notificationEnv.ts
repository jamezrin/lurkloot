import type { EngineSettings } from "@lurkloot/shared/models";
import {
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  type NotificationChannelField,
  type NotificationChannelId,
  type NotificationSettings,
} from "@lurkloot/shared/notificationChannels";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import type { AccountsSettingsStore } from "./settingsDocument";
import { CliSettingsStoreError } from "./settingsStore";

// Notification channel fields set from the environment (#1214), such as
// LURKLOOT_DISCORD_WEBHOOK_URL, for a Docker or service setup that keeps
// secrets out of config.json. Each spec field that names an `env` variable can
// be set this way. While it is set, the variable takes precedence over the
// field in config.json, is never written to the config file, and cannot be
// changed from the app.

// One field the environment sets, with its value already validated and in the
// channel's canonical form.
export interface NotificationEnvValue {
  channel: NotificationChannelId;
  field: string;
  env: string;
  value: string;
}

export class NotificationEnvError extends Error {
  constructor(env: string, problem: string) {
    // Names the variable, never its value.
    super(`${env} ${problem}`);
    this.name = "NotificationEnvError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

type EnvironmentField = Omit<NotificationEnvValue, "value"> & {
  definition: NotificationChannelField;
};

function environmentFields(): EnvironmentField[] {
  return NOTIFICATION_CHANNEL_IDS.flatMap((channel) =>
    NOTIFICATION_CHANNELS[channel].fields.flatMap((definition) =>
      definition.env ? [{ channel, field: definition.key, env: definition.env, definition }] : [],
    ),
  );
}

// The fields the environment sets; unset and blank variables are left out.
// Throws NotificationEnvError for a value the channel does not accept, so a
// typo stops the process instead of silently sending nothing.
//
// A secret that goes to an address the user enters comes from the same place as
// that address (#1450). Otherwise the config's token would go to the
// environment's server, or the environment's token to whatever server the app
// sets. So the address alone in the environment leaves the secret blank there
// too, and the secret alone is refused.
export function resolveNotificationEnv(env: Environment = process.env): NotificationEnvValue[] {
  const values: NotificationEnvValue[] = [];
  const known = environmentFields();
  for (const { channel, field, env: name, definition } of known) {
    const address = known.find(
      (other) => other.channel === channel && other.field === definition.sentTo,
    );
    const raw = env[name]?.trim();
    if (!raw) {
      if (address && env[address.env]?.trim())
        values.push({ channel, field, env: name, value: "" });
      continue;
    }
    if (address && !env[address.env]?.trim())
      throw new NotificationEnvError(name, `needs ${address.env}, which says where it goes`);
    const spec = NOTIFICATION_CHANNELS[channel];
    const parsed = spec.parse({ ...spec.defaults, [field]: raw });
    if (!parsed.ok) {
      const issue = parsed.issues.find((candidate) => candidate.field === field);
      throw new NotificationEnvError(name, issue?.message ?? "is not valid");
    }
    values.push({
      channel,
      field,
      env: name,
      value: String((parsed.config as unknown as Record<string, unknown>)[field]),
    });
  }
  return values;
}

// The raw values of every notification variable that holds a secret, valid or
// not, for a diagnostics report to leave out.
export function notificationEnvSecrets(env: Environment = process.env): string[] {
  return environmentFields().flatMap(({ env: name, definition }) => {
    const value = env[name]?.trim();
    return value && definition.kind === "secret" ? [value] : [];
  });
}

// What to tell the user about a setup that loads but does not do what it looks
// like: a channel that is only partly set up, and a config token the
// environment's address leaves unused. Names fields, never a value.
export function notificationConfigWarnings(
  config: NotificationSettings,
  values: readonly NotificationEnvValue[],
): string[] {
  const { notifications } = withNotificationEnv({ notifications: config }, values);
  const warnings: string[] = [];
  for (const id of NOTIFICATION_CHANNEL_IDS) {
    const { fields, label } = NOTIFICATION_CHANNELS[id];
    const saved = config[id] as unknown as Record<string, unknown>;
    const used = notifications[id] as unknown as Record<string, unknown>;
    for (const { key, env, sentTo } of fields) {
      const address = values.find(({ channel, field }) => channel === id && field === sentTo);
      if (address && saved[key] && !used[key])
        warnings.push(
          `notifications.${id}.${key} is not used, because ${address.env} sets where it would go; set ${env} instead`,
        );
    }
    if (!fields.some(({ key }) => used[key])) continue;
    const missing = fields.filter(({ key, optional }) => !optional && !used[key]);
    if (missing.length > 0)
      warnings.push(
        `Nothing is sent to ${label}: ${missing
          .map(({ key }) => `notifications.${id}.${key}`)
          .join(" and ")} ${missing.length > 1 ? "are" : "is"} not set`,
      );
  }
  return warnings;
}

// The fields the environment sets, by channel, for the list of accounts.
export function environmentManagedFields(
  values: readonly NotificationEnvValue[],
): Partial<Record<NotificationChannelId, string[]>> {
  const managed: Partial<Record<NotificationChannelId, string[]>> = {};
  for (const { channel, field } of values) (managed[channel] ??= []).push(field);
  return managed;
}

// `notifications` with each managed field set to `valueOf` it.
function withFields(
  notifications: NotificationSettings,
  values: readonly NotificationEnvValue[],
  valueOf: (value: NotificationEnvValue) => unknown,
): NotificationSettings {
  const next = structuredClone(notifications) as unknown as Record<string, Record<string, unknown>>;
  for (const value of values)
    next[value.channel] = { ...next[value.channel], [value.field]: valueOf(value) };
  return next as unknown as NotificationSettings;
}

// Settings with the environment's fields laid over them.
export function withNotificationEnv<S extends { notifications: NotificationSettings }>(
  settings: S,
  values: readonly NotificationEnvValue[],
): S {
  if (values.length === 0) return settings;
  return { ...settings, notifications: withFields(settings.notifications, values, (v) => v.value) };
}

// A patch that leaves the environment's fields as the config file has them.
function withoutFields(
  patch: SettingsPatch,
  values: readonly NotificationEnvValue[],
): SettingsPatch {
  if (!patch.notifications) return patch;
  const notifications = structuredClone(patch.notifications) as Record<
    string,
    Record<string, unknown> | undefined
  >;
  for (const { channel, field } of values) delete notifications[channel]?.[field];
  return { ...patch, notifications: notifications as SettingsPatch["notifications"] };
}

// The value a patch sets for `value`'s field, in the channel's canonical form;
// undefined when the patch leaves it alone, null when the channel rejects it.
function patchedValue(
  current: EngineSettings,
  patch: SettingsPatch,
  value: NotificationEnvValue,
): unknown {
  const entry = (patch.notifications as Record<string, unknown> | undefined)?.[value.channel];
  if (entry === null || typeof entry !== "object") return undefined;
  const sent = (entry as Record<string, unknown>)[value.field];
  if (sent === undefined) return undefined;
  const spec = NOTIFICATION_CHANNELS[value.channel];
  const parsed = spec.parse({ ...current.notifications[value.channel], [value.field]: sent });
  return parsed.ok ? (parsed.config as unknown as Record<string, unknown>)[value.field] : null;
}

// The settings store with the environment's fields laid over it: loads report
// them, saves keep whatever the config file holds, and a patch that would
// change or clear one is refused (the control plane answers 400
// settings_unrepresentable).
export function withNotificationEnvOverride(
  store: AccountsSettingsStore,
  values: readonly NotificationEnvValue[],
): AccountsSettingsStore {
  if (values.length === 0) return store;
  const refuse = (value: NotificationEnvValue) => {
    const path = `notifications.${value.channel}.${value.field}`;
    return new CliSettingsStoreError(
      "unrepresentable",
      `${path} is set by ${value.env} and cannot be changed here`,
      [path],
    );
  };
  return {
    load: async (account) => withNotificationEnv(await store.load(account), values),
    save: (account, changes) => store.save(account, withoutFields(changes, values)),
    ...(store.applyPatch
      ? {
          applyPatch: (account, current, patch) => {
            for (const value of values) {
              const sent = patchedValue(current, patch, value);
              if (sent !== undefined && sent !== value.value) throw refuse(value);
            }
            return withNotificationEnv(store.applyPatch!(account, current, patch), values);
          },
        }
      : {}),
  };
}
