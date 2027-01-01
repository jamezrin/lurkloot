import { LANE_BYTES } from "./runtime/twitchExtensionMemory";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  cachedStateDocument,
  changesPath,
  readSidecar,
  stateSidecarPath,
  syncFile,
  syncFolder,
  withFolderSync,
  writeJsonAtomically,
} from "./storage";
import { snapshotDocument, type TextStore } from "./snapshotDocument";
import type { DocumentStore, RuntimeDocuments } from "./runtimeStorage";

function jsonFile(path: string, limit?: number): TextStore {
  return {
    location: path,
    async read() {
      try {
        return await readSidecar(path, limit);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async write(value) {
      await writeJsonAtomically(path, value, 0o600, 0, limit);
    },
  };
}

export function jsonDocument(path: string, limit?: number): DocumentStore {
  return parsedDocument(jsonFile(path, limit));
}

function parsedDocument({ read, ...file }: TextStore): DocumentStore {
  return {
    ...file,
    async read() {
      const found = await read();
      return found && { value: JSON.parse(found.text) as unknown, savedAt: found.savedAt };
    },
  };
}

export function laneDocument(path: string): DocumentStore {
  const name = basename(path);
  const lane = "twitch-extension-lane.json";
  return jsonDocument(
    join(dirname(path), name === "state.json" ? lane : `${name}.${lane}`),
    LANE_BYTES,
  );
}

// The names in a directory. None when it is missing or not a directory.
async function namesIn(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

// A document that survives a power cut once its write resolves.
function durableDocument(path: string): DocumentStore {
  return parsedDocument(withFolderSync(path, jsonFile(path)));
}

// Puts every document in an account's folder on the disk, then the folders that
// lead to them.
async function flushAccount(folder: string): Promise<void> {
  for (const name of await namesIn(folder)) {
    // Windows syncs only a file that is open for writing.
    if (name.endsWith(".json")) await syncFile(join(folder, name), "r+");
  }
  for (const directory of [folder, dirname(folder), dirname(dirname(folder))])
    await syncFolder(directory);
}

export function openJsonStorage(
  path: string,
  configPath: string,
  readOnly = false,
): RuntimeDocuments {
  const accounts = `${path}.accounts`;
  return {
    diagnosticSource: "saved sidecar",
    state: cachedStateDocument(path),
    activity: jsonDocument(stateSidecarPath(path, "activity")),
    diagnostics: jsonDocument(stateSidecarPath(path, "diagnostics")),
    preferences: jsonDocument(`${configPath}.preferences.json`),
    pausedAccounts: durableDocument(stateSidecarPath(path, "paused-accounts")),
    updateCheck: jsonDocument(stateSidecarPath(path, "update-check")),
    lane: laneDocument(path),
    account(id) {
      const file = (name: string) => join(accounts, id, `${name}.json`);
      return {
        state: cachedStateDocument(file("state"), !readOnly),
        activity: jsonDocument(file("activity")),
        diagnostics: snapshotDocument(
          resolve(file("diagnostics")),
          withFolderSync(file("diagnostics"), jsonFile(file("diagnostics"))),
          jsonFile(changesPath(file("diagnostics"))),
        ),
        lane: jsonDocument(file("lane"), LANE_BYTES),
        seeded: jsonDocument(file("seeded")),
        flush: () => flushAccount(join(accounts, id)),
      };
    },
    removeAccount: (id) => rm(join(accounts, id), { recursive: true, force: true }),
    async accountIds() {
      const ids: string[] = [];
      for (const id of await namesIn(accounts)) {
        // A write that was cut off leaves only a temporary file, ending in .tmp.
        // A folder that cannot be read counts, so that it fails for whoever
        // uses that account's documents and for no other account.
        const stored = await namesIn(join(accounts, id)).then(
          (names) => names.some((name) => name.endsWith(".json")),
          () => true,
        );
        if (stored) ids.push(id);
      }
      return ids;
    },
    close() {},
  };
}
