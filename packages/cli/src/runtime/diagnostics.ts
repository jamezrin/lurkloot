import {
  buildDiagnosticsExport,
  selectDiagnosticRecords,
  toDiagnosticRecord,
  type DiagnosticRecord,
  type DiagnosticSecrets,
  type DiagnosticsExportInput,
} from "@lurkloot/shared/diagnostics";
import type { EngineEvent } from "@lurkloot/shared/events";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { EngineSettings, Platform, SchedulerState } from "@lurkloot/shared/models";
import type { Account, PlatformCredentials } from "../accountRegistry";
import type { Logger } from "../logger";
import type { DocumentStore } from "../runtimeStorage";
import { CLI_VERSION } from "../version";

export const DIAGNOSTICS_LIMIT = 500;
export const DIAGNOSTICS_WRITE_INTERVAL_MS = 5_000;
export function diagnosticCredentialValues(credentials: PlatformCredentials): DiagnosticSecrets {
  const kickToken = credentials.kick?.sessionToken;
  const values = [
    credentials.twitch?.authToken,
    credentials.twitch?.deviceId,
    credentials.twitch?.clientId,
    credentials.twitch?.kasadaSessionCookie,
    kickToken,
  ];
  if (kickToken) {
    try {
      const decoded = decodeURIComponent(kickToken);
      if (decoded !== kickToken) values.push(decoded);
    } catch {
      // Malformed encoding has no wire form. Keep the stored value redacted.
    }
  }
  return values;
}

// Appends update the live ring immediately. Snapshots coalesce within the
// write interval, even if no further batches arrive. Shutdown flushes any
// remaining rows.
export async function createDiagnosticsHistory(
  store: DocumentStore,
  logger: Logger,
  getSecrets?: () => DiagnosticSecrets,
) {
  let unread = false;
  const { events } = await readDiagnostics(store, getSecrets?.()).catch(() => {
    unread = true;
    return { events: [] };
  });
  const ring = events.reverse().map((event, index) => ({ ...event, id: String(index + 1) }));
  let sequence = ring.length;
  let dirty = false;
  let writing: Promise<void> | undefined;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  let nextWriteAt = 0;
  let warned = false;
  let closed = false;

  function recent(): DiagnosticRecord[] {
    return Array.from(
      { length: ring.length },
      (_, index) => ring[(sequence - index - 1) % DIAGNOSTICS_LIMIT],
    );
  }

  async function persist(): Promise<void> {
    dirty = false;
    nextWriteAt = performance.now() + DIAGNOSTICS_WRITE_INTERVAL_MS;
    try {
      if (unread) {
        const prior = await readDiagnostics(store, getSecrets?.());
        // Append is synchronous and may have added rows during the read.
        const combined = [...recent(), ...prior.events].slice(0, DIAGNOSTICS_LIMIT);
        ring.length = 0;
        sequence = 0;
        for (const event of combined.reverse()) ring.push({ ...event, id: String(++sequence) });
        unread = false;
      }
      await store.write(recent());
      warned = false;
    } catch {
      dirty = true;
      if (!warned) logger.warn("Could not save recent diagnostics", "diagnostics");
      warned = true;
    }
  }

  function scheduleWrite(): void {
    if (!dirty || closed || writing || writeTimer) return;
    const delay = nextWriteAt - performance.now();
    if (delay > 0) {
      writeTimer = setTimeout(() => {
        writeTimer = undefined;
        scheduleWrite();
      }, Math.ceil(delay)).unref();
      return;
    }
    writing = persist().finally(() => {
      writing = undefined;
      scheduleWrite();
    });
  }

  function append(events: readonly EngineEvent[]): void {
    if (closed) return;
    const secrets = getSecrets?.();
    for (const event of events) {
      if (event.category !== "diagnostic") continue;
      const record = toDiagnosticRecord(
        {
          category: event.category,
          level: event.level,
          platform: event.platform,
          message: event.message,
          id: String(sequence + 1),
          at: event.emittedAt ?? new Date().toISOString(),
        },
        secrets,
      );
      if (!record) continue;
      ring[sequence % DIAGNOSTICS_LIMIT] = record;
      sequence += 1;
      dirty = true;
    }
    scheduleWrite();
  }

  async function close(): Promise<void> {
    closed = true;
    clearTimeout(writeTimer);
    await writing;
    if (dirty) {
      writing = persist();
      await writing;
    }
  }

  return { append, recent, close };
}

export async function loadDiagnostics(
  store: Pick<DocumentStore, "read">,
  secrets?: DiagnosticSecrets,
): Promise<{ events: DiagnosticRecord[]; savedAt?: string }> {
  // An export is read-only and can still include the state without history.
  return readDiagnostics(store, secrets).catch(() => ({ events: [] }));
}

// Throws a SyntaxError for a value that is not a diagnostics history. Entries
// the CLI could not have written are dropped. With a platform, rows of the
// other one are too.
export function parseDiagnostics(
  value: unknown,
  secrets?: DiagnosticSecrets,
  platform?: Platform,
): DiagnosticRecord[] {
  if (!Array.isArray(value)) throw new SyntaxError("Invalid diagnostics history");
  return selectDiagnosticRecords(value.slice(0, DIAGNOSTICS_LIMIT), platform, secrets);
}

async function readDiagnostics(
  store: Pick<DocumentStore, "read">,
  secrets?: DiagnosticSecrets,
): Promise<{ events: DiagnosticRecord[]; savedAt?: string }> {
  try {
    const snapshot = await store.read();
    if (!snapshot) return { events: [] };
    return { events: parseDiagnostics(snapshot.value, secrets), savedAt: snapshot.savedAt };
  } catch (error) {
    if (error instanceof SyntaxError) return { events: [] };
    throw error;
  }
}

// The accounts' names, each with the id it goes by: those the registry has, and
// those each state recorded, the only places an SA_* account's name is kept: a
// healthy authHealth, and problemAlerts, which keeps it after a sign-out. Both exports take their names from here.
export function knownNames(
  accounts: readonly Account[],
  states: Iterable<{ account: Pick<Account, "id" | "platform">; state: SchedulerState }>,
): Account[] {
  const names = [...accounts];
  for (const { account, state } of states) {
    const { login, accountId } = state.authHealth[account.platform];
    const last = state.problemAlerts?.[account.platform]?.account;
    for (const [name, userId] of [
      [login, accountId],
      [last?.login, last?.id],
    ])
      if (name || userId) names.push({ ...account, login: name, userId, recorded: false });
  }
  return names;
}

const NAME_CHARACTER = "\\p{L}\\p{N}_";

// Replaces each account's login and platform user id with its id, so a report
// can be pasted into a public issue. A name counts as a whole word, with
// letters, digits and underscores as word characters. The longest name goes
// first, and one pass covers all of them, so no replacement is replaced again.
export function withoutUsernames(text: string, accounts: readonly Account[]): string {
  const owners = new Map<string, string>();
  for (const { id, login, userId } of accounts) {
    for (const name of [login, userId]) {
      const key = name?.trim().toLowerCase();
      if (key && !owners.has(key)) owners.set(key, id);
    }
  }
  if (owners.size === 0) return text;
  const alternatives = [...owners.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = new RegExp(
    `(?<![${NAME_CHARACTER}])(?:${alternatives})(?![${NAME_CHARACTER}])`,
    "giu",
  );
  return text.replace(pattern, (name) => owners.get(name.toLowerCase()) ?? name);
}

export function exportCliDiagnostics(input: {
  snapshot: RuntimeSnapshot<EngineSettings>;
  events: readonly DiagnosticRecord[];
  platform?: Platform;
  secrets?: DiagnosticSecrets;
  history: NonNullable<DiagnosticsExportInput["history"]>;
  // The names to take out of everything the report prints, see knownNames.
  names?: readonly Account[];
}): ReturnType<typeof buildDiagnosticsExport> {
  const { names, ...rest } = input;
  return buildDiagnosticsExport({
    ...rest,
    ...(names ? { redactText: (text: string) => withoutUsernames(text, names) } : {}),
    version: CLI_VERSION,
    environment: {
      label: "runtime",
      value: `Node.js ${process.version} (${process.platform} ${process.arch})`,
    },
    locale: "en",
    at: new Date().toISOString(),
    coverage: "recent",
  });
}
