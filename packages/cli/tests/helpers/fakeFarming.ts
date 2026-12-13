import type { LoopStorage } from "../../src/runtime/run";
import { vi } from "vitest";
import { resolveCompatibility } from "@lurkloot/core";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type {
  ChannelCandidate,
  ChannelCheck,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import type { DocumentStore, RuntimeStorage } from "../../src/runtimeStorage";
import { DEFAULT_CLI_SETTINGS } from "../../src/settings";
import { schedulerStore } from "../../src/storage";
import type { TransportHandle } from "../../src/transport";
import type { CliActivityHistory } from "../../src/activityStore";

// An offline adapter: healthy auth and empty data, so a loop ticks without
// touching the network.
export function idleAdapter(platform: Platform): PlatformAdapter {
  return {
    platform,
    checkAuthHealth: async () => ({ status: "healthy", message: { key: "authHealthy" } }),
    refreshCampaigns: async () => [],
    listCandidateChannels: async () => [],
    checkChannel: async (candidate: ChannelCandidate): Promise<ChannelCheck> => ({
      live: false,
      categoryMatches: false,
      candidate,
    }),
    claimReward: async () => false,
  };
}

export function idleTransport(): TransportHandle {
  const adapters = { twitch: idleAdapter("twitch"), kick: idleAdapter("kick") };
  const compatibility = () =>
    resolveCompatibility(DEFAULT_CLI_SETTINGS.compatibility, {
      host: "cli",
      twitchIdentity: "web",
    });
  return {
    adapters,
    createAdapter: (platform) => ({ adapter: adapters[platform], ...compatibility() }),
    createAdapters: () => ({ adapters, ...compatibility() }),
    dispose: vi.fn(async () => undefined),
  };
}

// An in-memory state store, so loop tests write no state file.
export function memoryStateStore(): {
  load(): Promise<SchedulerState>;
  save(state: SchedulerState): Promise<void>;
} {
  let state = structuredClone(DEFAULT_STATE);
  return {
    load: async () => state,
    save: async (next) => {
      state = next;
    },
  };
}

// An activity history that keeps nothing, for loop tests whose state path is
// not a directory they own.
function discardingActivityHistory(): CliActivityHistory {
  return {
    append: async () => undefined,
    load: async () => ({ events: [] }),
    loadSessions: async () => [],
    clear: async () => undefined,
    close: async () => undefined,
  };
}

// A loop gets one complete store. Tests opt into disk only for the documents
// whose persistence they exercise.
export function testStorage(overrides: Partial<LoopStorage> = {}): LoopStorage {
  const discard = { read: async () => undefined, write: async () => {} };
  return {
    state: memoryStateStore(),
    activityHistory: discardingActivityHistory(),
    diagnostics: discard,
    preferences: discard,
    lane: discard,
    close() {},
    ...overrides,
  };
}

// Runtime storage kept as text in memory, by the names SQLite gives its
// documents. A test can put text in `stored` that does not parse.
export function memoryRuntimeStorage(): RuntimeStorage & { stored: Map<string, string> } {
  const stored = new Map<string, string>();
  const document = (name: string): DocumentStore => ({
    async read() {
      const text = stored.get(name);
      if (text === undefined) return undefined;
      return { value: JSON.parse(text) as unknown, savedAt: "" };
    },
    async write(value) {
      stored.set(name, JSON.stringify(value));
    },
  });
  const state = document("scheduler");
  return {
    stored,
    diagnosticSource: "saved database",
    state: schedulerStore(state),
    storedState: state,
    activity: document("activity"),
    diagnostics: document("diagnostics"),
    preferences: document("preferences"),
    lane: document("twitch-extension-lane"),
    account: (id) => ({
      state: schedulerStore(document(`account/${id}/state`)),
      activity: document(`account/${id}/activity`),
      diagnostics: document(`account/${id}/diagnostics`),
      lane: document(`account/${id}/lane`),
      seeded: document(`account/${id}/seeded`),
    }),
    async removeAccount(id) {
      for (const name of stored.keys()) {
        if (name.startsWith(`account/${id}/`)) stored.delete(name);
      }
    },
    accountIds: async () => [
      ...new Set([...stored.keys()].flatMap((name) => /^account\/([^/]+)\//.exec(name)?.[1] ?? [])),
    ],
    close() {},
  };
}
