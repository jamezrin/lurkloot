import type { SchedulerState } from "@lurkloot/shared/models";
import { schedulerStore } from "./storage";
import { openJsonStorage } from "./jsonStorage";
import { openSqliteStorage } from "./sqliteStorage";

// A missing document is distinct from a failed read. Owners validate the
// untrusted value, handle schema changes and decide how to recover.
export interface DocumentStore {
  write(value: unknown): Promise<void>;
  read(): Promise<{ value: unknown; savedAt: string } | undefined>;
}

export interface StateStore {
  load(): Promise<SchedulerState>;
  save(state: SchedulerState): Promise<void>;
}

export interface RuntimeDocuments {
  readonly diagnosticSource: "saved sidecar" | "saved database";
  state: DocumentStore;
  activity: DocumentStore;
  diagnostics: DocumentStore;
  preferences: DocumentStore;
  lane: DocumentStore;
  close(): void | Promise<void>;
}

export type RuntimeStorage = Omit<RuntimeDocuments, "state"> & { state: StateStore };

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

// Export must work on a read-only mount and must never initialize a store.
export async function openRuntimeReader(
  backend: StorageBackend,
  path: string,
  configPath: string,
): Promise<
  Pick<RuntimeStorage, "close" | "diagnosticSource"> & {
    state: Pick<StateStore, "load">;
    diagnostics: Pick<DocumentStore, "read">;
  }
> {
  return openStorage(backend, path, configPath, true);
}

async function openStorage(
  backend: StorageBackend,
  path: string,
  configPath: string,
  readOnly: boolean,
): Promise<RuntimeStorage> {
  const documents = await backends[backend](path, configPath, readOnly);
  return { ...documents, state: schedulerStore(documents.state) };
}
