import { isDeepStrictEqual } from "node:util";
import {
  accountEntry,
  type AccountRef,
  type AccountsSettingsStore,
  type CliAccountSettings,
  withAccountEntry,
} from "./settingsDocument";

interface Preparation {
  // The entry the file had, if any, and what the account's settings were by it.
  entry?: CliAccountSettings;
  before: CliAccountSettings;
  after: CliAccountSettings;
}

// The `prepare` and `discard` of saveSignIn: a new account starts on, with the
// settings the file already has for its id, or with a copy of those of
// `copyFrom`, an account of the same platform.
//
// Once another sign-in owns an id, its settings are no longer ours to undo.
// Otherwise, restore only fields that still hold the values we wrote.
//
// `switchedOn` says whether `prepare` switched the account on, which an engine
// that runs for the id already has to be told.
export function newAccountSettings(
  update: NonNullable<AccountsSettingsStore["update"]>,
  { platform, copyFrom }: { platform: AccountRef["platform"]; copyFrom?: string },
  isKnown: (id: string) => boolean,
): {
  prepare(id: string): Promise<void>;
  discard(id: string): Promise<void>;
  switchedOn(id: string): boolean;
} {
  const prepared = new Map<string, Preparation>();
  return {
    async prepare(id) {
      const account = { id, platform };
      let made: Preparation | undefined;
      await update((document) => {
        // A removal deletes the settings last, so they are still those of the
        // account here. Without one they would read as the defaults.
        if (copyFrom !== undefined && !isKnown(copyFrom))
          throw new Error(`The account ${copyFrom}, whose settings were to be copied, is gone`);
        const before = accountEntry(document, account);
        const source =
          copyFrom === undefined ? before : accountEntry(document, { id: copyFrom, platform });
        const after = { ...structuredClone(source), enabled: true };
        made = { entry: document.accounts[id], before, after };
        return withAccountEntry(document, account, after);
      });
      if (made) prepared.set(id, made);
    },
    async discard(id) {
      const made = prepared.get(id);
      if (!made || isDeepStrictEqual(made.before, made.after)) return;
      const before = made.before as unknown as Record<string, unknown>;
      const changed = Object.entries(made.after).filter(
        ([key, value]) => !isDeepStrictEqual(value, before[key]),
      );
      await update((document) => {
        if (isKnown(id)) return document;
        const current = document.accounts[id] as unknown as Record<string, unknown> | undefined;
        if (!current) return document;
        const restored = { ...current };
        for (const [key, value] of changed)
          if (isDeepStrictEqual(current[key], value)) restored[key] = before[key];
        const entry = restored as unknown as CliAccountSettings;
        if (made.entry !== undefined || !isDeepStrictEqual(entry, made.before))
          return withAccountEntry(document, { id, platform }, entry);
        const { [id]: _added, ...accounts } = document.accounts;
        return { ...document, accounts };
      });
      prepared.delete(id);
    },
    switchedOn: (id) => prepared.get(id)?.before.enabled === false,
  };
}
