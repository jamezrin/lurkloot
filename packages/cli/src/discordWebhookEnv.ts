import { normalizeDiscordWebhookUrl } from "@lurkloot/shared/discordWebhook";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import type { SettingsStore } from "./runtime/run";
import { discordWebhookUrlProblem } from "./settings";
import { CliSettingsStoreError } from "./settingsStore";

// LURKLOOT_DISCORD_WEBHOOK_URL (#1214): the Discord webhook from the
// environment, for a Docker or service setup that keeps secrets out of
// config.json. It takes precedence over settings.discordWebhookUrl while set,
// is never written to the config file, and cannot be changed from the app.
export const DISCORD_WEBHOOK_ENV = "LURKLOOT_DISCORD_WEBHOOK_URL";

export class DiscordWebhookEnvError extends Error {
  constructor(problem: string) {
    // Names the variable, never its value.
    super(`${DISCORD_WEBHOOK_ENV} ${problem}`);
    this.name = "DiscordWebhookEnvError";
  }
}

// The canonical URL, or undefined when the variable is unset or empty. Throws
// DiscordWebhookEnvError for a value that is not a webhook URL, so a typo
// stops the process instead of silently sending nothing.
export function resolveDiscordWebhookEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const value = env[DISCORD_WEBHOOK_ENV]?.trim();
  if (!value) return undefined;
  const problem = discordWebhookUrlProblem(value);
  if (problem) throw new DiscordWebhookEnvError(problem);
  return normalizeDiscordWebhookUrl(value);
}

// The settings store with the environment's webhook laid over it: loads report
// it, saves keep whatever the config file holds, and a patch that would change
// it is refused (the control plane answers 400 settings_unrepresentable).
export function withDiscordWebhookOverride(store: SettingsStore, url: string): SettingsStore {
  const refuse = () =>
    new CliSettingsStoreError(
      "unrepresentable",
      `discordWebhookUrl is set by ${DISCORD_WEBHOOK_ENV} and cannot be changed here`,
      ["discordWebhookUrl"],
    );
  return {
    load: async () => ({ ...(await store.load()), discordWebhookUrl: url }),
    save: async (settings) => {
      const { discordWebhookUrl } = await store.load();
      await store.save({ ...settings, discordWebhookUrl });
    },
    ...(store.applyPatch
      ? {
          applyPatch: (current, patch: SettingsPatch) => {
            if (
              patch.discordWebhookUrl !== undefined
              && normalizeDiscordWebhookUrl(patch.discordWebhookUrl) !== url
            )
              throw refuse();
            return { ...store.applyPatch!(current, patch), discordWebhookUrl: url };
          },
        }
      : {}),
  };
}
