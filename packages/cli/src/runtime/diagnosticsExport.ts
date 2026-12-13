import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { DiagnosticRecord, DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import type { EngineSettings, SchedulerState } from "@lurkloot/shared/models";
import { PLATFORMS } from "@lurkloot/shared/models";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { isRecord } from "@lurkloot/shared/records";
import { readMarker, readSeededAt } from "../accountSeed";
import { type Account, type AccountsReading, platformOf } from "../accountRegistry";
import type { DocumentStore, RuntimeReader } from "../runtimeStorage";
import { exportCliDiagnostics, knownNames, loadDiagnostics, parseDiagnostics } from "./diagnostics";

// `lurkloot diagnostics export`: one report per account, read from what is
// stored, without writing, creating or migrating anything.

export class UnknownDiagnosticsAccountError extends Error {}

interface AccountData {
  state: SchedulerState;
  events: DiagnosticRecord[];
  savedAt?: string;
}

export async function exportAccountDiagnostics(options: {
  // The accounts the registry and the SA_* variables give.
  reading: AccountsReading;
  storage: RuntimeReader;
  removedAt(id: string): string | undefined;
  settings: EngineSettings;
  secrets: DiagnosticSecrets;
  // Covers this account only.
  accountId?: string;
}): Promise<{ text: string; warnings: string[] }> {
  const { reading, storage, settings, secrets } = options;
  const warnings = reading.lookupFailed
    ? [
        "The accounts could not be read, so the usernames of the accounts could not all be removed. Check the report before sharing it.",
      ]
    : [];
  const accounts = await coveredAccounts(options);
  if (options.accountId !== undefined && !accounts.some(({ id }) => id === options.accountId)) {
    throw new UnknownDiagnosticsAccountError(
      accounts.length > 0
        ? `There is no account ${options.accountId}. The accounts are: ${accounts.map(({ id }) => id).join(", ")}`
        : `There is no account ${options.accountId}: there are no accounts`,
    );
  }
  if (accounts.length === 0) {
    return {
      text: "No accounts: nothing to report. Sign in with `lurkloot auth twitch` or `lurkloot auth kick` first.\n",
      warnings,
    };
  }

  const data = new Map<string, AccountData>();
  for (const account of accounts)
    data.set(
      account.id,
      await readAccountData(storage, account, options.removedAt(account.id), secrets),
    );
  // Every account's names go, not only the one the report is about.
  const names = knownNames(
    accounts,
    accounts.map((account) => ({ account, state: data.get(account.id)!.state })),
  );

  const reports = accounts
    .filter(({ id }) => options.accountId === undefined || id === options.accountId)
    .map((account) => {
      const { state, events, savedAt } = data.get(account.id)!;
      const { report } = exportCliDiagnostics({
        snapshot: { state, settings },
        events,
        platform: account.platform,
        secrets,
        history: { source: storage.diagnosticSource, savedAt },
        names,
      });
      return `Account: ${account.id}\n${report}`;
    });
  return { text: reports.join("\n"), warnings };
}

// The accounts of the registry and the variables, and those with stored
// documents that were not removed. A removed account's documents are only kept
// if a new sign-in began them after the removal (see discardRemoved).
async function coveredAccounts(options: {
  reading: AccountsReading;
  storage: RuntimeReader;
  removedAt(id: string): string | undefined;
}): Promise<Account[]> {
  const accounts = [...options.reading.accounts];
  for (const id of await options.storage.accountIds()) {
    if (accounts.some((account) => account.id === id)) continue;
    const removedAt = options.removedAt(id);
    if (removedAt !== undefined && !(await isNewerThan(options.storage, id, removedAt))) continue;
    accounts.push({ id, platform: platformOf(id), recorded: false });
  }
  return accounts.sort(
    (a, b) => order(a) - order(b) || a.id.localeCompare(b.id, "en", { numeric: true }),
  );
}

const order = ({ platform }: Account) => PLATFORMS.indexOf(platform);

async function isNewerThan(
  storage: RuntimeReader,
  id: string,
  removedAt: string,
): Promise<boolean> {
  const seededAt = await readSeededAt(storage.account(id).seeded);
  return seededAt !== undefined && seededAt >= Date.parse(removedAt);
}

// The rules of seedAccount, without its writes: an account that was seeded has
// its own documents, and the old ones are not read again. Before that, `twitch`
// and `kick` show their platform's part of the old documents, and any other
// account, and one removed before, has nothing.
async function readAccountData(
  storage: RuntimeReader,
  { id, platform }: Account,
  removedAt: string | undefined,
  secrets: DiagnosticSecrets,
): Promise<AccountData> {
  const own = storage.account(id);
  const empty: AccountData = { state: mergeSchedulerState(undefined), events: [] };
  if ((await readMarker(own.seeded)) !== "missing") {
    if (removedAt !== undefined && !(await isNewerThan(storage, id, removedAt))) return empty;
    return {
      state: await own.state.load().catch(syntaxErrorAs(empty.state)),
      ...(await loadDiagnostics(own.diagnostics, secrets)),
    };
  }
  if (id !== platform || removedAt !== undefined) return empty;
  const oldState = await storage.storedState.read().catch(syntaxErrorAs(undefined));
  const oldHistory = await storage.diagnostics.read().catch(syntaxErrorAs(undefined));
  return {
    state: isRecord(oldState?.value)
      ? pickPlatformState(mergeSchedulerState(oldState.value), platform, empty.state)
      : empty.state,
    events: readOld(oldHistory, platform, secrets),
    savedAt: oldHistory?.savedAt,
  };
}

function readOld(
  stored: Awaited<ReturnType<DocumentStore["read"]>>,
  platform: Account["platform"],
  secrets: DiagnosticSecrets,
): DiagnosticRecord[] {
  if (!stored) return [];
  try {
    return parseDiagnostics(stored.value, secrets, platform);
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

// A damaged document says what a missing one does. Any other failure stays one.
function syntaxErrorAs<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof SyntaxError) return fallback;
    throw error;
  };
}
