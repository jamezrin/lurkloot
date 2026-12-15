import { errorMessage } from "@lurkloot/shared/errors";
import {
  assertAccountsReadable,
  platformOf,
  readAccounts,
  removeAccount,
  retryWhileLocked,
  supplyingVariable,
  unknownAccountMessage,
} from "./accountRegistry";
import type { CliConfig } from "./config";
import { deleteAccountDocuments, oldDocumentFiles } from "./runtimeStorage";
import { oldLayoutHoldsAccount } from "./settingsDocument";
import { createAccountsConfigStore, describeConversion } from "./settingsStore";

// Removing an account: its sign-in, its stored data and its settings. The
// command and `serve` delete the last two in their own ways.

export interface RemovalNote {
  level: "info" | "warn";
  message: string;
}

export class AccountNotRemovableError extends Error {
  constructor(
    readonly reason: "unknown" | "supplied_by_environment",
    message: string,
  ) {
    super(message);
    this.name = "AccountNotRemovableError";
  }
}

// Throws only before the account is gone. What could not be deleted afterwards
// is a note.
export async function removeAccountEverywhere({
  authDir,
  id,
  deleteData,
  deleteSettings,
}: {
  authDir: string;
  id: string;
  deleteData: (id: string) => Promise<RemovalNote[]>;
  deleteSettings: (id: string) => Promise<RemovalNote[]>;
}): Promise<RemovalNote[]> {
  assertAccountsReadable(authDir);
  const { accounts } = readAccounts(authDir);
  if (!accounts.some((account) => account.id === id))
    throw new AccountNotRemovableError("unknown", unknownAccountMessage(id, accounts));
  const variable = supplyingVariable(id);
  if (variable)
    throw new AccountNotRemovableError(
      "supplied_by_environment",
      `${variable} supplies the account ${id}, so it cannot be removed. Unset the variable first`,
    );
  // First, so no failure below leaves the account signed in.
  await retryWhileLocked(() => removeAccount(authDir, id));
  // Either may also throw before it returns a promise.
  const attempt = async (what: string, deleting: typeof deleteData): Promise<RemovalNote[]> => {
    try {
      return await deleting(id);
    } catch (error) {
      return [
        { level: "warn", message: `Could not delete the ${what} of ${id}: ${errorMessage(error)}` },
      ];
    }
  };
  return [
    ...(await attempt("stored data", deleteData)),
    ...(await attempt("settings", deleteSettings)),
  ];
}

// For a command, which runs beside or without the farming loop.
export async function deleteStoredData(
  { configPath, storage: backend = "json" }: CliConfig,
  path: string,
  id: string,
): Promise<RemovalNote[]> {
  const notes = await deleteAccountDocuments(backend, path, configPath, id).then(
    (deleted): RemovalNote[] => [
      {
        level: "info",
        message: deleted
          ? `Removed the account ${id} and the data stored for it beside ${path}`
          : `Removed the account ${id}; there was no stored data for it beside ${path}`,
      },
    ],
    (error): RemovalNote[] => [
      { level: "info", message: `Removed the account ${id}` },
      {
        level: "warn",
        message: `Could not delete the stored data of ${id}: ${errorMessage(error)}. Lurkloot deletes it when it next runs with this state file`,
      },
    ],
  );
  const platform = platformOf(id);
  // Only the accounts `twitch` and `kick` were ever in them.
  const old =
    id === platform
      ? await oldDocumentFiles(backend, path, configPath, platform).catch(() => [])
      : [];
  if (old.length > 0)
    notes.push({
      level: "warn",
      message: `Not deleted: ${old.join(", ")}. Lurkloot leaves what an earlier version stored there as it is, and it may still have the history and user id of ${id}`,
    });
  return notes;
}

// Deletes what config.json has for the account. A failure names the entry, for
// the user to delete.
export async function deleteConfigSettings(
  { configPath, document: { layout } }: CliConfig,
  id: string,
): Promise<RemovalNote[]> {
  try {
    const { changed, backup } = await createAccountsConfigStore(configPath).update(
      (document, { settings }) => {
        const { [id]: entry, ...accounts } = document.accounts;
        const held =
          entry !== undefined
          && (document.layout === "accounts" || oldLayoutHoldsAccount(settings, platformOf(id)));
        return held ? { ...document, accounts } : document;
      },
    );
    return [
      ...(backup ? [{ level: "info" as const, message: describeConversion(backup) }] : []),
      {
        level: "info",
        message: changed
          ? `Deleted the settings of ${id} from ${configPath}`
          : `There were no settings for ${id} in ${configPath}`,
      },
    ];
  } catch (error) {
    const entry = layout === "old" ? `settings.platform.${id}` : `accounts.${id}`;
    return [
      {
        level: "warn",
        message: `Could not delete the settings of ${id}: ${errorMessage(error)}. If ${configPath} has "${entry}", delete it yourself`,
      },
    ];
  }
}
