import { LANE_BYTES } from "./runtime/twitchExtensionMemory";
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

export function openJsonStorage(path: string, configPath: string): RuntimeDocuments {
  return {
    diagnosticSource: "saved sidecar",
    state: cachedStateDocument(path),
    activity: jsonDocument(stateSidecarPath(path, "activity")),
    diagnostics: jsonDocument(stateSidecarPath(path, "diagnostics")),
    preferences: jsonDocument(`${configPath}.preferences.json`),
    lane: laneDocument(path),
    close() {},
  };
}
