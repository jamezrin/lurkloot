import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { DiagnosticRecord, DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";
import { PLATFORMS } from "@lurkloot/shared/models";
import { documentOwner, readMarker } from "../accountSeed";
import {
  type Account,
  type AccountsReading,
  byPlatformAndNumber,
  platformOf,
  isOfSignIn,
  repeatedAccounts,
  unknownAccountMessage,
  withoutSuppliedUsers,
} from "../accountRegistry";
import { readOldState } from "../oldState";
import type { RuntimeReader } from "../runtimeStorage";
import { toEngineSettings } from "../settings";
import { type CliSettingsDocument, composeAccountSettings } from "../settingsDocument";
import { exportCliDiagnostics, knownNames, loadDiagnostics, parseDiagnostics } from "./diagnostics";

// `lurkloot diagnostics export`: one report per account, read from what is
// stored, without writing, creating or migrating anything.

export class UnknownDiagnosticsAccountError extends Error {
  constructor(
    message: string,
    readonly warnings: readonly string[],
  ) {
    super(message);
  }
}

interface AccountData {
  state: SchedulerState;
  events: DiagnosticRecord[];
  savedAt?: string;
}

// The previous version's documents, which hold both platforms. Present when
// anything is stored, even if it cannot be read.
interface OldDocuments {
  present: boolean;
  states?: Record<Platform, SchedulerState>;
  history?: { value: unknown; savedAt: string };
}

export async function exportAccountDiagnostics(options: {
  // The accounts the registry and the SA_* variables give.
  reading: AccountsReading;
  storage: RuntimeReader;
  // Throws when it cannot tell.
  removedAt(id: string): string | undefined;
  settings: CliSettingsDocument;
  secrets: DiagnosticSecrets;
  // Covers this account only.
  accountId?: string;
}): Promise<{ text: string; warnings: string[] }> {
  const { reading, storage, settings, secrets } = options;
  let { lookupFailed } = reading;
  // A report is needed most when something is broken, so a removal that cannot
  // be read becomes a warning.
  const removedAt = (id: string) => {
    try {
      return options.removedAt(id);
    } catch {
      lookupFailed = true;
      return undefined;
    }
  };
  const warnings = () =>
    lookupFailed
      ? [
          "The accounts could not be read, so the usernames of the accounts could not all be removed, and the report may include an account that was removed. Check the report before sharing it.",
        ]
      : [];
  const old = await readOldDocuments(storage);
  const accounts = await coveredAccounts({ reading, storage, removedAt }, old);
  if (options.accountId !== undefined && !accounts.some(({ id }) => id === options.accountId)) {
    throw new UnknownDiagnosticsAccountError(
      unknownAccountMessage(options.accountId, accounts),
      warnings(),
    );
  }
  if (accounts.length === 0) {
    return {
      text: "No accounts: nothing to report. Sign in with `lurkloot auth twitch` or `lurkloot auth kick` first.\n",
      warnings: warnings(),
    };
  }

  const data = new Map<string, AccountData>();
  for (const account of accounts)
    data.set(
      account.id,
      await readAccountData(storage, account, removedAt(account.id), old, secrets),
    );
  // Every name goes, not only those of the account the report is about: the
  // covered accounts', and both platforms' in the old documents, whatever
  // accounts they are given to.
  const names = knownNames(accounts, [
    ...accounts.map((account) => ({ account, state: data.get(account.id)!.state })),
    ...(old.states
      ? PLATFORMS.map((platform) => ({
          account: { id: platform, platform },
          state: old.states![platform],
        }))
      : []),
  ]);

  // An account whose sign-in was last refused has let the next one farm.
  const refused = accounts.filter((account) => {
    const health = data.get(account.id)!.state.authHealth[account.platform];
    return (
      health.status === "invalid_credentials"
      && health.checkedAt !== undefined
      && isOfSignIn(account, { checkedAt: health.checkedAt })
    );
  });
  const repeated = repeatedAccounts(
    withoutSuppliedUsers(reading.accounts),
    new Set(refused.map(({ id }) => id)),
  );
  const reports = accounts
    .filter(({ id }) => options.accountId === undefined || id === options.accountId)
    .map((account) => {
      const { state, events, savedAt } = data.get(account.id)!;
      const { report } = exportCliDiagnostics({
        snapshot: { state, settings: toEngineSettings(composeAccountSettings(settings, account)) },
        events,
        platform: account.platform,
        secrets,
        history: { source: storage.diagnosticSource, savedAt },
        names,
      });
      const older = repeated.get(account.id);
      return `Account: ${account.id}${older ? ` (repeats ${older})` : ""}\n${report}`;
    });
  return { text: reports.join("\n"), warnings: warnings() };
}

async function readOldDocuments(storage: RuntimeReader): Promise<OldDocuments> {
  let present = false;
  let states: OldDocuments["states"];
  try {
    const stored = await storage.storedState.read();
    present ||= stored !== undefined;
    if (stored)
      states = {
        twitch: readOldState(stored.value, "twitch").state,
        kick: readOldState(stored.value, "kick").state,
      };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    present = true;
  }
  // Like a seeded account's history, one that cannot be read is an empty one.
  let history: OldDocuments["history"];
  try {
    history = await storage.diagnostics.read();
    present ||= history !== undefined;
  } catch {
    present = true;
  }
  return { present, states, history };
}

// The accounts of the registry and the variables, and those with stored
// documents that were not removed. Documents that are, or may be, what a removed
// account left (see documentOwner) are never reported. A
// platform with no account `run` would seed (a signed-out stand-in, or any
// platform when the registry cannot be read) is covered while the old documents
// are there for it.
async function coveredAccounts(
  options: {
    reading: AccountsReading;
    storage: RuntimeReader;
    removedAt(id: string): string | undefined;
  },
  old: OldDocuments,
): Promise<Account[]> {
  const { storage, removedAt } = options;
  const accounts = [...options.reading.accounts];
  const survives = async (id: string) =>
    (await documentOwner(storage.account(id).seeded, removedAt(id))) === "current";
  for (const id of await storage.accountIds()) {
    if (accounts.some((account) => account.id === id) || !(await survives(id))) continue;
    accounts.push({ id, platform: platformOf(id), recorded: false });
  }
  if (old.present) {
    for (const platform of PLATFORMS) {
      if (accounts.some(({ id }) => id === platform) || removedAt(platform) !== undefined) continue;
      if ((await readMarker(storage.account(platform).seeded)) !== "missing") continue;
      accounts.push({ id: platform, platform, recorded: false });
    }
  }
  return accounts.sort(byPlatformAndNumber);
}

// The rules of seedAccount, without its writes: an account that was seeded has
// its own documents, and the old ones are not read again. Before that, `twitch`
// and `kick` show their platform's part of the old documents, and any other
// account, and one removed before, has nothing.
async function readAccountData(
  storage: RuntimeReader,
  { id, platform }: Account,
  removedAt: string | undefined,
  old: OldDocuments,
  secrets: DiagnosticSecrets,
): Promise<AccountData> {
  const own = storage.account(id);
  const empty: AccountData = { state: mergeSchedulerState(undefined), events: [] };
  if ((await readMarker(own.seeded)) !== "missing") {
    if ((await documentOwner(own.seeded, removedAt)) !== "current") return empty;
    return {
      state: await own.state.load().catch(syntaxErrorAs(empty.state)),
      ...(await loadDiagnostics(own.diagnostics, secrets)),
    };
  }
  if (id !== platform || removedAt !== undefined) return empty;
  return {
    state: old.states?.[platform] ?? empty.state,
    events: old.history ? readOld(old.history.value, platform, secrets) : [],
    savedAt: old.history?.savedAt,
  };
}

function readOld(
  value: unknown,
  platform: Account["platform"],
  secrets: DiagnosticSecrets,
): DiagnosticRecord[] {
  try {
    return parseDiagnostics(value, secrets, platform);
  } catch {
    return [];
  }
}

// A damaged document says what a missing one does. Any other failure stays one.
function syntaxErrorAs<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof SyntaxError) return fallback;
    throw error;
  };
}
