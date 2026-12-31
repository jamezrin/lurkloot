import { join } from "node:path";
import { vi } from "vitest";
import { resolveCompatibility } from "@lurkloot/core";
import type { PlatformAdapter } from "@lurkloot/core/adapter";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { ActivityHistoryRepository } from "@lurkloot/shared/activityHistory";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type {
  ChannelCandidate,
  ChannelCheck,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { type Account, accountCredentialHealth } from "../../src/accountRegistry";
import type { AccountEngine, AccountEngineOptions } from "../../src/runtime/accountEngine";
import type { RunOptions } from "../../src/runtime/run";
import {
  AccountUnavailableError,
  UnknownAccountError,
  type Supervisor,
} from "../../src/runtime/supervisor";
import type { AccountDocuments, DocumentStore, RuntimeStorage } from "../../src/runtimeStorage";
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

// What one engine stores. Tests opt into disk only for the documents whose
// persistence they exercise.
export function testStorage(
  overrides: Partial<AccountEngineOptions["storage"]> = {},
): AccountEngineOptions["storage"] {
  const discard = { read: async () => undefined, write: async () => {} };
  return {
    state: memoryStateStore(),
    activityHistory: discardingActivityHistory(),
    diagnostics: discard,
    lane: discard,
    ...overrides,
  };
}

// A loop's whole store, in memory except for the given documents of one account.
export function loopStorage(
  overrides: Partial<AccountDocuments> = {},
  id = "twitch",
): RuntimeStorage {
  const storage = memoryRuntimeStorage();
  const own = { ...storage.account(id), ...overrides };
  return { ...storage, account: (asked) => (asked === id ? own : storage.account(asked)) };
}

// Where the JSON backend keeps a document of an account.
export function accountFile(statePath: string, id: string, name: string): string {
  return join(`${statePath}.accounts`, id, `${name}.json`);
}

export function testAccount(id: string, extra: Partial<Account> = {}): Account {
  return { id, platform: id.split("-")[0] as Platform, recorded: true, ...extra };
}

// The accounts part of a loop's options. Every account gets the same transport,
// and disposes of it.
export function accountsOn(
  transport: TransportHandle,
  ids: readonly string[] = ["twitch"],
): Pick<RunOptions, "readAccounts" | "removedAt" | "recordIdentity" | "createTransport"> {
  return {
    readAccounts: () => ({ accounts: ids.map((id) => testAccount(id)), lookupFailed: false }),
    removedAt: () => undefined,
    recordIdentity: () => {},
    createTransport: async () => transport,
  };
}

interface FakeAccount extends Partial<Omit<Account, "id">> {
  id: string;
  // Absent: running, unless `failed`.
  running?: boolean;
  failed?: boolean;
  handleMessage?: (message: never) => Promise<unknown>;
  activityHistory?: ActivityHistoryRepository;
}

// A supervisor for control plane tests. Its engines answer with `handleMessage`.
export function fakeSupervisor(
  handleMessage: (message: never) => Promise<unknown>,
  fakes: readonly FakeAccount[] = [{ id: "twitch" }, { id: "kick" }],
) {
  const accounts = fakes.map(
    ({ id, failed = false, running = !failed, handleMessage: own, activityHistory, ...extra }) => ({
      account: testAccount(id, extra),
      failed,
      engine: running
        ? ({
            controller: { handleMessage: own ?? handleMessage },
            activityHistory: activityHistory ?? discardingActivityHistory(),
            recentDiagnostics: () => [],
          } as unknown as AccountEngine)
        : undefined,
    }),
  );
  return {
    accounts: () => accounts,
    reconcile: vi.fn(async () => undefined),
    remove: vi.fn(async (_id: string) => undefined),
    send: vi.fn(async (id: string, message: RuntimeMessage): Promise<unknown> => {
      const found = accounts.find(({ account }) => account.id === id);
      if (!found) throw new UnknownAccountError(id);
      if (!found.engine) throw new AccountUnavailableError(id);
      return found.engine.controller.handleMessage(message as never);
    }),
  };
}

// What serve reads of an account in an auth folder that does not exist.
export const noCredentials = ({ id }: Pick<Account, "id">) =>
  accountCredentialHealth("/nonexistent-lurkloot-auth", id, {});

export function controllerOf(
  supervisor: Pick<Supervisor, "accounts"> | undefined,
  id = "twitch",
): AccountEngine["controller"] | undefined {
  return supervisor?.accounts().find(({ account }) => account.id === id)?.engine?.controller;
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
    pausedAccounts: document("paused-accounts"),
    updateCheck: document("update-check"),
    lane: document("twitch-extension-lane"),
    account: (id) => ({
      state: schedulerStore(document(`account/${id}/state`)),
      activity: document(`account/${id}/activity`),
      diagnostics: document(`account/${id}/diagnostics`),
      lane: document(`account/${id}/lane`),
      seeded: document(`account/${id}/seeded`),
      flush: async () => undefined,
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
