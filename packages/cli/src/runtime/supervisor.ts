import { abortableDelay, withAbortSignal } from "@lurkloot/core/abort";
import { errorMessage } from "@lurkloot/shared/errors";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { Platform, PlatformAuthHealth } from "@lurkloot/shared/models";
import {
  type Account,
  type AccountsReading,
  type CheckedIdentity,
  describeIdle,
} from "../accountRegistry";
import { documentOwner, seedAccount } from "../accountSeed";
import type { Logger } from "../logger";
import type { AccountDocuments, RuntimeStorage } from "../runtimeStorage";
import type { AccountEngine, FarmingController } from "./accountEngine";
import type { SettingsStore } from "./run";
import type { SettingsHub } from "./settingsHub";

// How far apart engines of one platform start. It spreads the load only.
export const ENGINE_START_OFFSET_MS = 5_000;
// How often the account list is read again, for changes made by other commands.
export const REGISTRY_CHECK_MS = 5_000;
// How long after a failure an engine is created again.
export const ENGINE_RETRY_MS = 60_000;

export interface SupervisedAccount {
  // As in the registry, with the user the engine's healthy check found.
  account: Account;
  // Absent while it is being created, and after a failure.
  engine?: AccountEngine;
  failed: boolean;
}

// Runs one engine per account and follows the account list: it creates, starts,
// retries, stops and replaces engines, and nothing else does. What an engine
// does, or fails at, never holds up another.
export interface Supervisor {
  // Deletes what removed accounts left, then creates an engine for every
  // account. Rejects when the account list cannot be read. An engine that
  // fails is retried, and does not make this reject.
  open(): Promise<void>;
  // Resolves once every current engine has started or failed. From then on the
  // account list is followed.
  start(): Promise<void>;
  // A single tick per account, with no recurring jobs. Resolves with the ids of
  // the accounts that could not run one.
  runOnce(): Promise<string[]>;
  // In the registry's order.
  accounts(): SupervisedAccount[];
  // For the messages an engine answers. Activity and diagnostics are the
  // host's to answer, from the engine in `accounts`.
  send(id: string, message: RuntimeMessage): Promise<unknown>;
  // Applies changes of the account list now. Resolves once every engine it
  // created answers messages or failed, without waiting for it to start, nor
  // for the engines of removed accounts to stop.
  reconcile(): Promise<void>;
  // Starts no job and no engine from now on, while messages are still answered.
  // For a caller that closes its host between this and `stop`.
  stopJobs(): void;
  // Safe at any point, and any number of times. Rejects, once all are done,
  // when an engine could not stop.
  stop(): Promise<void>;
}

interface SupervisorOptions {
  readAccounts(): AccountsReading;
  // Undefined for an id that was never removed. Throws when it cannot tell.
  removedAt(id: string): string | undefined;
  recordIdentity(id: string, identity: CheckedIdentity): void;
  storage: RuntimeStorage;
  settings: SettingsHub;
  // Called once the account's documents are in place. Whatever the engine needs
  // besides them, its activity history and transport included, is built here
  // and belongs to the engine. The save of its Twitch Extension lane has to go
  // through `settings.write` (AccountEngineOptions.saveExtensionSettings).
  createEngine(
    account: Account,
    settings: SettingsStore,
    documents: AccountDocuments,
  ): Promise<AccountEngine>;
  logger: Logger;
}

export class UnknownAccountError extends Error {
  constructor(id: string) {
    super(`There is no account ${id}`);
    this.name = "UnknownAccountError";
  }
}

export class AccountUnavailableError extends Error {
  constructor(id: string) {
    super(`The account ${id} is not running`);
    this.name = "AccountUnavailableError";
  }
}

// The messages that may save settings. `setTwitchExtensionEnabled` is not one
// of them: its save goes through the hub from inside the engine, and would wait
// for itself.
const SETTINGS_MESSAGES: ReadonlySet<RuntimeMessage["type"]> = new Set([
  "saveSettings",
  "setPlatformEnabled",
  "setAutomation",
  "updateIdleWatchlist",
]);

// One account of the list and its engine. After a failure the same entry gets
// the next engine, once the last one has stopped.
interface Entry {
  account: Account;
  failed: boolean;
  engine?: AccountEngine;
  // Aborted when the current engine is to go. Ends its waits and unanswered
  // messages.
  gone: AbortController;
  // Neither rejects. `creating` settles once `engine` is there or never will
  // be, `ready` once it is open too, has failed or is to go.
  creating: Promise<void>;
  ready: Promise<void>;
  unregister?: () => void;
  retry?: ReturnType<typeof setTimeout>;
  identity?: CheckedIdentity;
  // What recordIdentity last accepted, the check it last failed to save, and
  // whether a failure since it last accepted one was logged.
  recorded?: string;
  unsavedCheck?: string;
  warnedIdentity: boolean;
}

export function createSupervisor(options: SupervisorOptions): Supervisor {
  const { storage, settings, logger } = options;
  const entries = new Map<string, Entry>();
  // Accounts that left the list, until their engine and documents are gone. The
  // id gets no new engine before that.
  const removing = new Map<string, Promise<void>>();
  // Accounts that left the list, whose engine could not stop. It may still hold
  // its transport and documents, so an id that comes back gets this entry again
  // and no new engine.
  const stuck = new Map<string, Entry>();
  let order: string[] = [];
  const nextStart: Partial<Record<Platform, number>> = {};
  const halted = new AbortController();
  let opened = false;
  let farming = false;
  let warnedLookup = false;
  const warnedIdle = new Set<string>();
  let poll: ReturnType<typeof setInterval> | undefined;
  let discarding: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  // Deletes the documents an id had before it was removed. `removedAt` alone
  // does not mean that there are any: it stays set after a new sign-in or an
  // SA_* variable brought the id back. Only for an id with no engine.
  async function discardRemoved(id: string, removedAt: string | undefined): Promise<void> {
    const owner = await documentOwner(storage.account(id).seeded, removedAt);
    if (owner === "removed") await storage.removeAccount(id);
  }

  // When the id was removed, if ever. An account may be removed at any moment.
  // Reading the list again afterwards shows that any removal of this account is
  // still to come, so the marker written next does not name it.
  function readRemoval(id: string): string | undefined {
    const removedAt = options.removedAt(id);
    const { accounts, lookupFailed } = options.readAccounts();
    if (lookupFailed || !accounts.some((account) => account.id === id))
      throw new Error("The account list could not be read again, or no longer has the account");
    return removedAt;
  }

  // Nothing is created or written for an account before seedAccount succeeded.
  async function create(entry: Entry): Promise<void> {
    const { account, gone } = entry;
    const { id, platform } = account;
    const { signal } = gone;
    const removedAt = readRemoval(id);
    await discardRemoved(id, removedAt);
    if (signal.aborted) return;
    await seedAccount(storage, account, { removedAt, logger });
    if (signal.aborted) return;
    const engine = await options.createEngine(
      account,
      settings.view(id, platform),
      storage.account(id),
    );
    entry.engine = engine;
    // Whoever aborted waits for this and stops the engine.
    if (signal.aborted) return;
    if (halted.signal.aborted) engine.stopJobs();
    engine.controller.onCommit((change) => {
      if (change.kind !== "state" || signal.aborted) return;
      noteIdentity(entry, change.state.authHealth[platform]);
    });
    entry.unregister = settings.register(id, async (settingsPatch, tick) => {
      await engine.controller.handleMessage({
        type: "saveSettings",
        settingsPatch,
        ...(tick ? { tickAfterSave: true } : {}),
      });
    });
  }

  function bringUp(entry: Entry): void {
    entry.gone = new AbortController();
    entry.failed = false;
    const { signal } = entry.gone;
    const creating = create(entry);
    entry.creating = creating.catch(() => undefined);
    const opening = creating.then(() => (signal.aborted ? undefined : entry.engine?.open()));
    // An engine that goes may never answer, and nobody waits for it then.
    entry.ready = withAbortSignal(opening, signal).catch((error: unknown) =>
      fail(entry, signal, error),
    );
  }

  function fail(entry: Entry, gone: AbortSignal, error: unknown): void {
    // A failure while the engine goes anyway says nothing.
    if (gone.aborted) return;
    entry.failed = true;
    logger.error(`Could not start the account: ${errorMessage(error)}`, entry.account.id);
    void recover(entry);
  }

  async function recover(entry: Entry): Promise<void> {
    const { id } = entry.account;
    try {
      await close(entry);
    } catch (error) {
      // It may still hold its transport and documents, so it gets no successor.
      logger.error(
        `Could not stop the account, so it stays off until Lurkloot restarts: ${errorMessage(error)}`,
        id,
      );
      return;
    }
    entry.engine = undefined;
    if (halted.signal.aborted || entries.get(id) !== entry) return;
    entry.retry = setTimeout(() => {
      bringUp(entry);
      if (farming) void launch(entry, (engine) => engine.start());
    }, ENGINE_RETRY_MS);
    logger.info(`Trying again in ${ENGINE_RETRY_MS / 1_000} s`, id);
  }

  // Runs `action` on the entry's engine at its turn. Resolves with whether it
  // ran to its end, and never rejects.
  async function launch(
    entry: Entry,
    action: (engine: AccountEngine) => Promise<void>,
  ): Promise<boolean> {
    const { signal } = entry.gone;
    await entry.ready;
    const { platform } = entry.account;
    if (!entry.engine || entry.failed || signal.aborted || halted.signal.aborted) return false;
    const now = performance.now();
    const turn = Math.max(now, nextStart[platform] ?? 0);
    nextStart[platform] = turn + ENGINE_START_OFFSET_MS;
    if (turn > now) await abortableDelay(turn - now, AbortSignal.any([signal, halted.signal]));
    if (signal.aborted || halted.signal.aborted) return false;
    try {
      await withAbortSignal(action(entry.engine), signal);
      return true;
    } catch (error) {
      fail(entry, signal, error);
      return false;
    }
  }

  // Ends the entry's engine, at whatever point it is. Rejects when it could not
  // stop.
  async function close(entry: Entry): Promise<void> {
    entry.gone.abort(new AccountUnavailableError(entry.account.id));
    clearTimeout(entry.retry);
    // First, so the settings of the others never wait for an engine that goes.
    entry.unregister?.();
    entry.unregister = undefined;
    await entry.creating;
    await entry.engine?.stop();
  }

  async function remove(entry: Entry): Promise<void> {
    const { id } = entry.account;
    try {
      await close(entry);
    } catch (error) {
      entry.failed = true;
      stuck.set(id, entry);
      logger.error(
        `Could not stop the removed account, so its data is kept and it stays off until Lurkloot restarts: ${errorMessage(error)}`,
        id,
      );
      return;
    }
    try {
      // No time is no removal: the account may only have left the list.
      await discardRemoved(id, options.removedAt(id));
    } catch (error) {
      logger.error(
        `The account was removed, but its data could not be deleted: ${errorMessage(error)}`,
        id,
      );
    }
  }

  // Makes the entries match the list, and returns those it added. It runs
  // without a break, so two passes never overlap, and what it sets off runs per
  // account, so an engine that is slow to come or go delays no later pass.
  function apply(accounts: readonly Account[]): Entry[] {
    const added: Entry[] = [];
    order = accounts.map(({ id }) => id);
    for (const [id, entry] of entries) {
      if (order.includes(id)) continue;
      entries.delete(id);
      removing.set(
        id,
        remove(entry).finally(() => removing.delete(id)),
      );
    }
    for (const account of accounts) {
      const known = entries.get(account.id);
      if (known) {
        known.account = account;
        continue;
      }
      // A later pass creates it.
      if (removing.has(account.id)) continue;
      const left = stuck.get(account.id);
      if (left) {
        left.account = account;
        left.identity = undefined;
        entries.set(account.id, left);
        stuck.delete(account.id);
        continue;
      }
      const entry: Entry = {
        account,
        failed: false,
        gone: new AbortController(),
        creating: Promise.resolve(),
        ready: Promise.resolve(),
        warnedIdentity: false,
      };
      entries.set(account.id, entry);
      added.push(entry);
      bringUp(entry);
      if (farming) void launch(entry, (engine) => engine.start());
    }
    return added;
  }

  function warnIdle({ accounts, idle = [] }: AccountsReading): void {
    for (const account of idle) {
      if (warnedIdle.has(account.id)) continue;
      warnedIdle.add(account.id);
      logger.warn(describeIdle(account, accounts), "run");
    }
  }

  async function reconcile(): Promise<void> {
    if (!opened || halted.signal.aborted) return;
    const reading = options.readAccounts();
    if (reading.lookupFailed) {
      // It does not say that any account is gone, so nothing changes.
      if (!warnedLookup) {
        logger.warn(
          `${describeFailure(reading)}. The running accounts go on until it can be read again`,
          "run",
        );
      }
      warnedLookup = true;
      return;
    }
    warnedLookup = false;
    warnIdle(reading);
    await Promise.all(apply(reading.accounts).map((entry) => entry.ready));
  }

  // Ids with documents but no account. None of them has an engine.
  async function discardLeftovers(accounts: readonly Account[]): Promise<void> {
    for (const id of await storage.accountIds()) {
      if (halted.signal.aborted) return;
      if (accounts.some((account) => account.id === id)) continue;
      let removedAt: string | undefined;
      let unread = "";
      try {
        removedAt = options.removedAt(id);
      } catch (error) {
        unread = `: ${errorMessage(error)}`;
      }
      if (removedAt === undefined) {
        logger.warn(
          `Kept the stored data of ${id}, which is not a known account${unread}`,
          "storage",
        );
        continue;
      }
      try {
        await discardRemoved(id, removedAt);
      } catch (error) {
        logger.warn(
          `Could not delete the data of the removed account ${id}: ${errorMessage(error)}`,
          "storage",
        );
      }
    }
  }

  // Keeps the user a healthy check found, and has it recorded once per change.
  function noteIdentity(entry: Entry, health: PlatformAuthHealth): void {
    const { status, accountId, login, checkedAt } = health;
    if (status !== "healthy" || accountId === undefined || checkedAt === undefined) {
      entry.identity = undefined;
      return;
    }
    // Adapters stamp a healthy check when it begins, right after they were
    // given the credentials.
    const identity: CheckedIdentity = {
      userId: accountId,
      ...(login === undefined ? {} : { login }),
      checkedAt,
    };
    entry.identity = identity;
    const { account } = entry;
    if (!isOfSignIn(account, identity)) return;
    // A new sign-in clears the recorded user, so the same one counts again.
    const found = JSON.stringify([accountId, login, account.signedInAt]);
    // A check is committed many times. One that could not be saved is not tried
    // again before the next.
    if (found === entry.recorded || checkedAt === entry.unsavedCheck) return;
    try {
      options.recordIdentity(account.id, identity);
      entry.recorded = found;
      entry.warnedIdentity = false;
    } catch (error) {
      entry.unsavedCheck = checkedAt;
      if (!entry.warnedIdentity)
        logger.warn(`Could not save the account's username: ${errorMessage(error)}`, account.id);
      entry.warnedIdentity = true;
    }
  }

  function stopJobs(): void {
    halted.abort();
    clearInterval(poll);
    for (const entry of entries.values()) {
      clearTimeout(entry.retry);
      entry.engine?.stopJobs();
    }
  }

  async function stopAll(): Promise<void> {
    stopJobs();
    const results = await Promise.allSettled([
      ...[...entries.values()].map(close),
      // One of these may end up stuck.
      Promise.all(removing.values()).then(() => Promise.all([...stuck.values()].map(close))),
      // Its failure is for the caller of `open`.
      discarding?.catch(() => undefined),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Several accounts could not stop");
  }

  return {
    async open() {
      const reading = options.readAccounts();
      if (reading.lookupFailed) throw new Error(describeFailure(reading));
      warnIdle(reading);
      discarding = discardLeftovers([...reading.accounts, ...(reading.idle ?? [])]);
      await discarding;
      if (halted.signal.aborted) return;
      opened = true;
      await Promise.all(apply(reading.accounts).map((entry) => entry.ready));
    },
    start: () =>
      (starting ??= (async () => {
        if (halted.signal.aborted) return;
        farming = true;
        poll = setInterval(() => {
          reconcile().catch((error: unknown) => logger.error(errorMessage(error), "run"));
        }, REGISTRY_CHECK_MS);
        await Promise.all(
          [...entries.values()].map((entry) => launch(entry, (engine) => engine.start())),
        );
      })()),
    async runOnce() {
      const ran = await Promise.all(
        [...entries].map(async ([id, entry]) =>
          (await launch(entry, (engine) => engine.runOnce())) ? [] : [id],
        ),
      );
      return ran.flat();
    },
    accounts: () =>
      order.flatMap((id) => {
        const entry = entries.get(id);
        if (!entry) return [];
        const { account, identity, failed } = entry;
        return {
          account: identity ? withIdentity(account, identity) : account,
          engine: failed ? undefined : entry.engine,
          failed,
        };
      }),
    async send(id, message) {
      const entry = entries.get(id);
      if (!entry) throw new UnknownAccountError(id);
      const { engine, gone } = entry;
      if (!engine || gone.signal.aborted) throw new AccountUnavailableError(id);
      const deliver = async (): Promise<unknown> => {
        // It can go while the message waits for its turn in the hub.
        gone.signal.throwIfAborted();
        // The controller ignores a message that is not its own.
        return engine.controller.handleMessage(
          message as Parameters<FarmingController["handleMessage"]>[0],
        );
      };
      // A save that names no platform asks every account to tick.
      const tick =
        message.type === "saveSettings"
        && message.tickAfterSave === true
        && message.tickAfterSavePlatforms === undefined;
      return withAbortSignal(
        SETTINGS_MESSAGES.has(message.type) ? settings.write(id, deliver, { tick }) : deliver(),
        gone.signal,
      );
    },
    reconcile,
    stopJobs,
    stop: () => (stopping ??= stopAll()),
  };
}

function describeFailure(reading: AccountsReading): string {
  return reading.failure ?? "The list of accounts could not be read";
}

// Whether a check can be about the account's current sign-in.
function isOfSignIn({ signedInAt }: Account, { checkedAt }: CheckedIdentity): boolean {
  return !signedInAt || !(Date.parse(checkedAt) < Date.parse(signedInAt));
}

// As recordIdentity would leave the account.
function withIdentity(account: Account, identity: CheckedIdentity): Account {
  if (!isOfSignIn(account, identity)) return account;
  const { userId, login } = identity;
  const sameUser = account.userId === undefined || account.userId === userId;
  return { ...account, userId, login: login ?? (sameUser ? account.login : undefined) };
}
