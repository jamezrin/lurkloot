import type { SchedulerState } from "@lurkloot/shared/models";
import type { Platform } from "@lurkloot/shared/models";
import { isAccountId } from "./accountRegistry";
import { schedulerStore } from "./storage";
import { openJsonStorage } from "./jsonStorage";
import { openSqliteStorage } from "./sqliteStorage";

// A missing document is distinct from a failed read. Owners validate the
// untrusted value, handle schema changes and decide how to recover.
export interface DocumentStore {
  // The file it is in, for messages.
  readonly location?: string;
  write(value: unknown): Promise<void>;
  read(): Promise<{ value: unknown; savedAt: string } | undefined>;
}

export interface StateStore {
  load(): Promise<SchedulerState>;
  save(state: SchedulerState): Promise<void>;
}

// What is stored for one account, apart from every other account.
export interface AccountDocuments {
  state: StateStore;
  activity: DocumentStore;
  diagnostics: DocumentStore;
  lane: DocumentStore;
  // Written once the account's first documents are in place (accountSeed.ts).
  seeded: DocumentStore;
  // Resolves once what was written is on the disk and survives a power cut.
  // Writes alone do not promise that, and most need not.
  flush(): Promise<void>;
}

type RawAccountDocuments = Omit<AccountDocuments, "state"> & { state: DocumentStore };

// A backend is only ever given valid account ids, and may list names that are
// not: openStorage checks both.
export interface RuntimeDocuments {
  readonly diagnosticSource: "saved sidecar" | "saved database";
  state: DocumentStore;
  activity: DocumentStore;
  diagnostics: DocumentStore;
  preferences: DocumentStore;
  // The accounts Pause all paused (runtime/pauseAll.ts). A write of these
  // survives a power cut once it resolves.
  pausedAccounts: DocumentStore;
  // When GitHub was last asked for a newer version (runtime/updateCheck.ts).
  updateCheck: DocumentStore;
  lane: DocumentStore;
  account(id: string): RawAccountDocuments;
  // Also fine when nothing is stored.
  removeAccount(id: string): Promise<void>;
  // The ids that have any stored document.
  accountIds(): Promise<string[]>;
  close(): void | Promise<void>;
}

export type RuntimeStorage = Omit<RuntimeDocuments, "state" | "account"> & {
  state: StateStore;
  // The document behind `state` as it is stored. `state` reads a missing one as
  // the default state, which a copy has to tell apart.
  storedState: Pick<DocumentStore, "read" | "location">;
  account(id: string): AccountDocuments;
};

const backends = { json: openJsonStorage, sqlite: openSqliteStorage } satisfies Record<
  string,
  (
    path: string,
    configPath: string,
    readOnly: boolean,
  ) => RuntimeDocuments | Promise<RuntimeDocuments>
>;
export type StorageBackend = keyof typeof backends;

export function parseStorageBackend(value: unknown): StorageBackend {
  if (typeof value === "string" && Object.hasOwn(backends, value)) return value as StorageBackend;
  throw new Error(`Unknown storage backend; expected one of: ${Object.keys(backends).join(", ")}`);
}

export async function openRuntimeStorage(
  backend: StorageBackend,
  path: string,
  configPath: string,
): Promise<RuntimeStorage> {
  return openStorage(backend, path, configPath, false);
}

// What a report reads. It must work on a read-only mount and never initialize a
// store, so it can only read.
export type RuntimeReader = Pick<
  RuntimeStorage,
  "close" | "diagnosticSource" | "state" | "storedState" | "diagnostics" | "accountIds" | "account"
>;

export async function openRuntimeReader(
  backend: StorageBackend,
  path: string,
  configPath: string,
): Promise<RuntimeReader> {
  return openStorage(backend, path, configPath, true);
}

// Deletes what is stored for an account, for a command that runs beside or
// without the farming loop. Resolves with whether there was anything. It never
// initializes a store.
export async function deleteAccountDocuments(
  backend: StorageBackend,
  path: string,
  configPath: string,
  id: string,
): Promise<boolean> {
  const reader = await openStorage(backend, path, configPath, true);
  const stored = await reader.accountIds().finally(() => reader.close());
  if (!stored.includes(id)) return false;
  const storage = await openRuntimeStorage(backend, path, configPath);
  await storage.removeAccount(id).finally(() => storage.close());
  return true;
}

// The files that have documents of both platforms, from before accounts had
// their own. Nothing here deletes those. One that cannot be read counts.
export async function oldDocumentFiles(
  backend: StorageBackend,
  path: string,
  configPath: string,
  platform: Platform,
): Promise<string[]> {
  const reader = await openStorage(backend, path, configPath, true);
  try {
    const { storedState, activity, diagnostics, lane } = reader;
    const files = new Set<string>();
    for (const document of [
      storedState,
      activity,
      diagnostics,
      ...(platform === "twitch" ? [lane] : []),
    ]) {
      const exists = await document.read().then(Boolean, () => true);
      if (exists && document.location) files.add(document.location);
    }
    return [...files];
  } finally {
    await reader.close();
  }
}

async function openStorage(
  backend: StorageBackend,
  path: string,
  configPath: string,
  readOnly: boolean,
): Promise<RuntimeStorage> {
  const documents = await backends[backend](path, configPath, readOnly);
  return {
    ...documents,
    state: schedulerStore(documents.state),
    storedState: documents.state,
    account(id) {
      assertAccountId(id);
      const account = documents.account(id);
      return { ...account, state: schedulerStore(account.state) };
    },
    async removeAccount(id) {
      assertAccountId(id);
      await documents.removeAccount(id);
    },
    accountIds: async () => (await documents.accountIds()).filter(isAccountId).sort(),
  };
}

// An id becomes part of a path or a document name.
function assertAccountId(id: string): void {
  if (!isAccountId(id)) throw new Error(`"${id}" is not an account id`);
}
