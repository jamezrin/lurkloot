import { LANE_BYTES } from "./runtime/twitchExtensionMemory";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  cachedStateDocument,
  readJsonSidecar,
  stateSidecarPath,
  writeJsonAtomically,
} from "./storage";
import type { DocumentStore, RuntimeDocuments } from "./runtimeStorage";

export function jsonDocument(path: string, limit?: number): DocumentStore {
  return {
    location: path,
    async read() {
      try {
        return await readJsonSidecar(path, limit);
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

export function openJsonStorage(path: string, configPath: string): RuntimeDocuments {
  const accounts = `${path}.accounts`;
  return {
    diagnosticSource: "saved sidecar",
    state: cachedStateDocument(path),
    activity: jsonDocument(stateSidecarPath(path, "activity")),
    diagnostics: jsonDocument(stateSidecarPath(path, "diagnostics")),
    preferences: jsonDocument(`${configPath}.preferences.json`),
    lane: laneDocument(path),
    account(id) {
      const file = (name: string) => join(accounts, id, `${name}.json`);
      return {
        state: cachedStateDocument(file("state")),
        activity: jsonDocument(file("activity")),
        diagnostics: jsonDocument(file("diagnostics")),
        lane: jsonDocument(file("lane"), LANE_BYTES),
        seeded: jsonDocument(file("seeded")),
      };
    },
    removeAccount: (id) => rm(join(accounts, id), { recursive: true, force: true }),
    async accountIds() {
      const ids: string[] = [];
      for (const id of await namesIn(accounts)) {
        // A write that was cut off leaves only a temporary file, ending in .tmp.
        const names = await namesIn(join(accounts, id));
        if (names.some((name) => name.endsWith(".json"))) ids.push(id);
      }
      return ids;
    },
    close() {},
  };
}
