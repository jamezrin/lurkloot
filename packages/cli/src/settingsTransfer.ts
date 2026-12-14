import { isDeepStrictEqual } from "node:util";
import { errorMessage } from "@lurkloot/shared/errors";
import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import { isRecord } from "@lurkloot/shared/records";
import {
  ACCOUNT_SETTING_KEYS,
  accountHasSetting,
  type AccountSettingKey,
} from "@lurkloot/shared/settingScopes";
import {
  SETTINGS_EXPORT_KIND,
  settingsWithEnvelopeVersion,
  withoutUnexportedSettings,
  type ExportedSettings,
  type SettingsExportEnvelope,
} from "@lurkloot/shared/settingsExport";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  SETTINGS_SCHEMA_VERSION_KEY,
} from "@lurkloot/shared/settingsSchema";
import { unknownAccountMessage } from "./accountRegistry";
import type { CliSettings, CliSettingsDiagnostic } from "./settings";
import {
  accountEntry,
  composeAccountSettings,
  parseSettingsDocument,
  PLATFORM_LABELS,
  withAccountEntry,
  type AccountRef,
  type CliAccountSettings,
  type CliSettingsDocument,
} from "./settingsDocument";

// What `config export` writes and `config import` reads. A full file is the
// format the extension shares, with one set of settings per platform. The other
// kind holds one account's own settings, and the extension refuses it. Neither
// carries a notification channel.

export const ACCOUNT_SETTINGS_EXPORT_KIND = "lurkloot-account-settings";

export interface AccountSettingsExport {
  kind: typeof ACCOUNT_SETTINGS_EXPORT_KIND;
  schemaVersion: number;
  exportedAt: string;
  platform: Platform;
  settings: CliAccountSettings;
}

// A platform with no account has a placeholder. Settings can be written before
// the first sign-in, so an export or import that names no account covers it. It
// is never listed, and cannot be named.
type KnownAccount = AccountRef & { placeholder?: true };

// Its message is for the user.
export class SettingsTransferError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SettingsTransferError";
  }
}

// Without an id, a full file: possible while there is one account per platform
// and they agree on what the file holds once.
export function exportSettings(
  document: CliSettingsDocument,
  accounts: readonly KnownAccount[],
  accountId?: string,
): SettingsExportEnvelope<ExportedSettings<CliSettings>> | AccountSettingsExport {
  const header = {
    schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
  };
  if (accountId !== undefined) {
    const account = findAccount(accounts, accountId);
    return {
      kind: ACCOUNT_SETTINGS_EXPORT_KIND,
      ...header,
      platform: account.platform,
      settings: structuredClone(accountEntry(document, account)),
    };
  }
  const { twitch, kick } = onePerPlatform(accounts, "A full export");
  const [twitchSettings, kickSettings] = [twitch, kick].map((account) =>
    composeAccountSettings(document, account),
  );
  const differing = ACCOUNT_SETTING_KEYS.filter(
    (key: AccountSettingKey) =>
      PLATFORMS.every((platform) => accountHasSetting(platform, key))
      && !isDeepStrictEqual(twitchSettings[key], kickSettings[key]),
  );
  if (differing.length > 0) {
    throw new SettingsTransferError(
      `A full export holds one value of ${differing.join(", ")}, and the accounts differ there. ${
        accounts.some(isAccount)
          ? `Name one with --account. The accounts are: ${listed(accounts)}`
          : "There are no accounts yet. Sign in first, then name one with --account"
      }`,
    );
  }
  return {
    kind: SETTINGS_EXPORT_KIND,
    ...header,
    settings: withoutUnexportedSettings({
      // `twitchExtensions` is a setting of Twitch accounts.
      ...twitchSettings,
      platform: { twitch: twitchSettings.platform.twitch, kick: kickSettings.platform.kick },
    }),
  };
}

// The document with the file's settings in it. Diagnostics name a setting by
// its path in the file.
export function importSettings(
  document: CliSettingsDocument,
  accounts: readonly KnownAccount[],
  raw: unknown,
  accountId?: string,
): { document: CliSettingsDocument; diagnostics: CliSettingsDiagnostic[] } {
  const envelope = readEnvelope(raw);
  return envelope.kind === ACCOUNT_SETTINGS_EXPORT_KIND
    ? importAccountFile(document, accounts, envelope, accountId)
    : importFullFile(document, accounts, envelope, accountId);
}

function importFullFile(
  document: CliSettingsDocument,
  accounts: readonly KnownAccount[],
  envelope: Record<string, unknown>,
  accountId: string | undefined,
): ReturnType<typeof importSettings> {
  const named = accountId === undefined ? undefined : findAccount(accounts, accountId);
  const targets = named ? [named] : Object.values(onePerPlatform(accounts, "A full import"));
  // It has the shape of the old layout, whose entries are each platform's half.
  const { document: file, diagnostics } = parsed(() =>
    parseSettingsDocument({ settings: settingsWithEnvelopeVersion(envelope) }),
  );
  const { notifications } = document.shared;
  const imported = targets.reduce(
    (result, account) => withAccountEntry(result, account, file.accounts[account.platform]),
    named ? document : { ...document, shared: { ...file.shared, notifications } },
  );
  return { document: imported, diagnostics };
}

function importAccountFile(
  document: CliSettingsDocument,
  accounts: readonly KnownAccount[],
  envelope: Record<string, unknown>,
  accountId: string | undefined,
): ReturnType<typeof importSettings> {
  const platform = PLATFORMS.find((name) => name === envelope.platform);
  if (!platform) {
    throw new SettingsTransferError(
      `Not a lurkloot settings file: "platform" must be one of: ${PLATFORMS.join(", ")}`,
    );
  }
  const account = accountForFile(accounts, platform, accountId);
  const { [SETTINGS_SCHEMA_VERSION_KEY]: version, ...entry } =
    settingsWithEnvelopeVersion(envelope);
  const root = `accounts.${platform}`;
  const { document: file, diagnostics } = parsed(
    () =>
      parseSettingsDocument({
        settings: version === undefined ? {} : { [SETTINGS_SCHEMA_VERSION_KEY]: version },
        accounts: { [platform]: entry },
      }),
    // Like those of a full file, errors leave the file's "settings" out. A
    // shared setting has no other place in this kind of file.
    (message) =>
      message
        .replaceAll(
          /; it belongs in "settings", as "settings\.[^"]*"/g,
          ", so this file cannot hold it",
        )
        .replaceAll(`${root}.`, "")
        .replaceAll(root, "settings"),
  );
  return {
    document: withAccountEntry(document, account, file.accounts[platform]),
    diagnostics: diagnostics.map((diagnostic) => renamed(diagnostic, root)),
  };
}

// The same diagnostic with the settings in `settings` instead of `root`.
function renamed(diagnostic: CliSettingsDiagnostic, root: string): CliSettingsDiagnostic {
  const inFile = (text: string) => text.replaceAll(root, "settings");
  const path = inFile(diagnostic.path);
  const message = inFile(diagnostic.message);
  if (diagnostic.code === "limit_exceeded") return { ...diagnostic, path, message };
  const { replacement, replacements } = diagnostic;
  return {
    ...diagnostic,
    path,
    message,
    ...(replacement && { replacement: inFile(replacement) }),
    ...(replacements && { replacements: replacements.map(inFile) }),
  };
}

function readEnvelope(raw: unknown): Record<string, unknown> {
  const refuse = (reason: string) =>
    new SettingsTransferError(`Not a lurkloot settings file: ${reason}`);
  if (!isRecord(raw)) throw refuse("expected a JSON object");
  if (raw.kind !== SETTINGS_EXPORT_KIND && raw.kind !== ACCOUNT_SETTINGS_EXPORT_KIND)
    throw refuse('unrecognized "kind"');
  if (!isRecord(raw.settings)) throw refuse('missing "settings"');
  // A file's own channels are ignored, valid or not.
  return { ...raw, settings: withoutUnexportedSettings(raw.settings as unknown as CliSettings) };
}

function parsed<T>(read: () => T, describe = (message: string) => message): T {
  try {
    return read();
  } catch (error) {
    throw new SettingsTransferError(describe(errorMessage(error)), { cause: error });
  }
}

function findAccount(accounts: readonly KnownAccount[], id: string): AccountRef {
  const known = accounts.filter(isAccount);
  const account = known.find((candidate) => candidate.id === id);
  if (account) return account;
  throw new SettingsTransferError(unknownAccountMessage(id, known));
}

function accountForFile(
  accounts: readonly KnownAccount[],
  platform: Platform,
  accountId: string | undefined,
): AccountRef {
  const label = PLATFORM_LABELS[platform];
  const candidates = accounts.filter((account) => account.platform === platform);
  const choice = candidates.some(isAccount)
    ? `The ${label} accounts are: ${listed(candidates)}`
    : `There is no ${label} account`;
  if (accountId !== undefined) {
    const account = findAccount(accounts, accountId);
    if (account.platform === platform) return account;
    throw new SettingsTransferError(
      `The file has the settings of a ${label} account, which ${accountId} is not. ${choice}`,
    );
  }
  if (candidates.length === 1) return candidates[0];
  throw new SettingsTransferError(
    `The file has the settings of one ${label} account. Name the account to change with --account. ${choice}`,
  );
}

function onePerPlatform(
  accounts: readonly KnownAccount[],
  subject: string,
): Record<Platform, AccountRef> {
  const onlyOne = (platform: Platform): AccountRef => {
    const found = accounts.filter((account) => account.platform === platform);
    if (found.length > 1) {
      throw new SettingsTransferError(
        `${subject} needs one account per platform, and there are several ${PLATFORM_LABELS[platform]} accounts. Name one with --account. The accounts are: ${listed(accounts)}`,
      );
    }
    return found[0] ?? { id: platform, platform };
  };
  return { twitch: onlyOne("twitch"), kick: onlyOne("kick") };
}

function listed(accounts: readonly KnownAccount[]): string {
  return accounts
    .filter(isAccount)
    .map(({ id }) => id)
    .join(", ");
}

function isAccount({ placeholder }: KnownAccount): boolean {
  return !placeholder;
}

// One warning per entry whose id no account has. The old layout has no entries.
export function unknownAccountWarnings(
  document: CliSettingsDocument,
  accounts: readonly KnownAccount[],
): string[] {
  if (document.layout === "old") return [];
  return Object.keys(document.accounts)
    .filter((id) => !accounts.some((account) => account.id === id))
    .map(
      (id) =>
        `accounts.${id} is not used, because there is no account ${id}. "lurkloot auth status" lists the accounts`,
    );
}
