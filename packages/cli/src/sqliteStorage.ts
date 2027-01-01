import { LANE_BYTES } from "./runtime/twitchExtensionMemory";
import { setTimeout as delay } from "node:timers/promises";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { needsStateSnapshot, OversizedDocumentError } from "./storage";
import { snapshotDocument, type TextStore } from "./snapshotDocument";
import type { DocumentStore, RuntimeDocuments } from "./runtimeStorage";

// DatabaseSync's busy timeout would stall the farming loop and HTTP server.
// Retry only SQLITE_BUSY and SQLITE_LOCKED, yielding between attempts.
async function retryBusy<T>(operation: () => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if ((code !== 5 && code !== 6) || attempt >= 5) throw error;
      await delay(20 * 2 ** attempt);
    }
  }
}

// One connection per runtime. A document replacement is one atomic statement.
// Load the builtin only on selection, including in the standalone Node executable.
export async function openSqliteStorage(
  statePath: string,
  _configPath: string,
  readOnly: boolean,
): Promise<RuntimeDocuments> {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("SQLite storage requires Node.js with node:sqlite support");
  const path = `${statePath}.sqlite`;
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    if (!readOnly) {
      mkdirSync(dirname(path), { recursive: true });
      closeSync(openSync(path, "a", 0o600));
    }
    const missing = readOnly && !statSync(path, { throwIfNoEntry: false });
    const connection = missing ? undefined : new sqlite.DatabaseSync(path, { readOnly });
    db = connection;
    if (connection) {
      const version = await retryBusy(
        () => connection.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (version !== 0 && version !== 1)
        throw new Error(
          `Unsupported SQLite schema version ${version}. Open it with a compatible release`,
        );
      if (version === 0 && !readOnly) {
        await retryBusy(() => {
          connection.exec("BEGIN IMMEDIATE");
          try {
            connection.exec(`CREATE TABLE IF NOT EXISTS documents (
              name TEXT PRIMARY KEY, body TEXT NOT NULL, saved_at TEXT NOT NULL
            );
            PRAGMA user_version = 1;
            COMMIT`);
          } catch (error) {
            connection.exec("ROLLBACK");
            throw error;
          }
        });
      }
    }
    const get = await retryBusy(() =>
      connection?.prepare(
        "SELECT CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body, saved_at FROM documents WHERE name = ?",
      ),
    );
    const put = readOnly
      ? undefined
      : await retryBusy(() =>
          connection?.prepare(`INSERT INTO documents(name, body, saved_at) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET body=excluded.body, saved_at=excluded.saved_at`),
        );
    function row(name: string, limit = Number.MAX_SAFE_INTEGER): TextStore {
      return {
        location: path,
        async read() {
          const found = await retryBusy(() => get?.get(limit, name));
          if (!found) return undefined;
          if (found.body === null)
            throw new OversizedDocumentError("Document exceeds its size limit");
          return { text: String(found.body), savedAt: String(found.saved_at) };
        },
        async write(value) {
          if (!put) throw new Error("Read-only SQLite storage");
          const body = JSON.stringify(value);
          if (Buffer.byteLength(body) > limit) throw new Error("Document exceeds its size limit");
          await retryBusy(() => put.run(name, body, new Date().toISOString()));
        },
      };
    }
    function document(name: string, limit?: number): DocumentStore {
      const { read, ...stored } = row(name, limit);
      return {
        ...stored,
        async read() {
          const found = await read();
          return found && { value: JSON.parse(found.text) as unknown, savedAt: found.savedAt };
        },
      };
    }
    // Like a file's, in two rows (snapshotDocument.ts).
    const inTwoRows = (name: string, needsSnapshot?: typeof needsStateSnapshot) =>
      snapshotDocument(
        `${resolve(path)}/${name}`,
        row(name),
        row(`${name}-changes`),
        needsSnapshot,
      );
    const stateDocument = (name: string) => inTwoRows(name, needsStateSnapshot);
    return {
      diagnosticSource: "saved database",
      state: stateDocument("scheduler"),
      activity: document("activity"),
      diagnostics: document("diagnostics"),
      preferences: document("preferences"),
      // On the disk once written, like every document here (see `flush` below).
      pausedAccounts: document("paused-accounts"),
      updateCheck: document("update-check"),
      lane: document("twitch-extension-lane", LANE_BYTES),
      account: (id) => ({
        state: stateDocument(`account/${id}/state`),
        activity: document(`account/${id}/activity`),
        diagnostics: inTwoRows(`account/${id}/diagnostics`),
        lane: document(`account/${id}/lane`, LANE_BYTES),
        seeded: document(`account/${id}/seeded`),
        // SQLite syncs the database before a commit returns (its defaults,
        // synchronous=FULL with a rollback journal), and each write is a commit.
        async flush() {},
      }),
      async removeAccount(id) {
        if (readOnly) throw new Error("Read-only SQLite storage");
        await retryBusy(() =>
          connection?.prepare("DELETE FROM documents WHERE name GLOB ?").run(`account/${id}/*`),
        );
      },
      async accountIds() {
        const rows = await retryBusy(() =>
          connection?.prepare("SELECT name FROM documents WHERE name GLOB 'account/*/*'").all(),
        );
        return [...new Set(rows?.map(({ name }) => String(name).split("/")[1]!))];
      },
      close: () => connection?.close(),
    };
  } catch (error) {
    db?.close();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not open SQLite database ${path}. ${reason}. Check permissions and locks. If damaged, preserve the file and restore a backup.`,
      { cause: error },
    );
  }
}
