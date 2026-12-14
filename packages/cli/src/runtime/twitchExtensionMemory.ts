import {
  parseTwitchExtensionLaneMemory,
  type TwitchExtensionLaneMemoryPort,
} from "@lurkloot/core/extensions/host";
import type { DocumentStore } from "../runtimeStorage";

export const LANE_BYTES = 8 * 1024;

export function createTwitchExtensionMemory(
  store: DocumentStore,
  now = Date.now,
): TwitchExtensionLaneMemoryPort {
  return {
    async load() {
      try {
        return parseTwitchExtensionLaneMemory((await store.read())?.value, now());
      } catch {
        // Core can rediscover deadlines after a missing or damaged document.
        return undefined;
      }
    },
    async save(memory) {
      const sanitized = parseTwitchExtensionLaneMemory(memory, now());
      if (sanitized) await store.write(sanitized);
    },
  };
}
