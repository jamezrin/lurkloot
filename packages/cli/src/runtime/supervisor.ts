import { abortableDelay, withAbortSignal } from "@lurkloot/core/abort";
import { errorMessage } from "@lurkloot/shared/errors";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { Platform, PlatformAuthHealth } from "@lurkloot/shared/models";
import {
  type Account,
  type AccountsReading,
  type CheckedIdentity,
  describeRepeated,
  isOfSignIn,
  repeatedAccounts,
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
// How long a sign-in has to work until its next refusal counts at once again.
export const REFUSAL_MEMORY_MS = 60 * 60_000;

export interface SupervisedAccount {
  // As in the registry, with the user the engine's healthy check found.
  account: Account;
  // Absent while it is being created, after a failure, and while the account
  // repeats another.
  engine?: AccountEngine;
  failed: boolean;
  // The older account that signs in the same user and farms in its place.
  repeats?: string;
}

// Runs one engine per account and follows the account list: it creates, starts,
// retries, stops and replaces engines, and nothing else does. What an engine
// does, or fails at, never holds up another. Of several accounts with one user
// only the oldest has an engine, until its sign-in is gone or refused.
export interface Supervisor {
  // Deletes what removed accounts left, then creates an engine for every
  // account that farms. Rejects when the account list cannot be read. An engine
  // that fails is retried, and does not make this reject.
  open(): Promise<void>;
  // Resolves once every current engine has started or failed. From then on the
  // account list is followed.
  start(): Promise<void>;
  // A single tick per account that farms, with no recurring jobs. Resolves with
  // the ids of the accounts that could not run one.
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
  // For an account that was just taken off the list. Resolves once its engine
  // has stopped and its documents are deleted, and rejects when either failed.
  // It applies the list as it is now, like `reconcile`.
  remove(id: string): Promise<void>;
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
    accountName: () => string | undefined,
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

// One account of the list and its engine. The same entry gets the next engine,
// once the last one has stopped.
interface Entry {
  account: Account;
  failed: boolean;
  // See SupervisedAccount.
  repeats?: string;
  // Whether there is an engine, from the moment it is being created until it has
  // stopped. A `stuck` one could not stop. It may still hold its transport and
  // documents, so it gets no successor.
  phase: "down" | "up" | "stopping" | "stuck";
  engine?: AccountEngine;
  // Aborted when the current engine is to go. Ends its waits and unanswered
  // messages.
  gone: AbortController;
  // Neither rejects. `creating` settles once `engine` is there or never will
  // be, `ready` once it is open too, has failed or is to go.
  creating: Promise<void>;
  ready: Promise<void>;
  starting?: Promise<boolean>;
  // Aborting delivery ends the caller's wait, not the platform's manual claim.
  claims: Set<Promise<unknown>>;
  // Settles once the last engine taken down has stopped, or could not, and the
  // entry has its next one if it may have one. Never rejects.
  stopping: Promise<void>;
  unregister?: () => void;
  retry?: ReturnType<typeof setTimeout>;
  identity?: CheckedIdentity;
  // The user of the newest healthy check of this run. It stays while later checks
  // get no answer, or an outage would make an account look like nobody's.
  user?: CheckedIdentity;
  // A probe can give a name without an ID. It can label alerts but cannot
  // establish which accounts are the same user.
  alertName?: { login: string; checkedAt: string };
  // Only for the local log, never part of a diagnostic or persisted state.
  announcedUsers: Set<string>;
  // Set when the account is signed out or its sign-in is refused, until a check
  // is healthy again. Another account with the same user farms meanwhile.
  lost: boolean;
  // Refusals since the last healthy check, and how many make the sign-in lost.
  // That doubles each time one turns out to work after all, and is one again
  // once it has worked for REFUSAL_MEMORY_MS. So a platform that keeps changing
  // its answer does not keep starting and stopping the other account. One whose
  // checks pass while the work after them is refused stays with this account.
  // That is meant: the sign-in works, and its drops are farmed.
  refusals: number;
  refusalsNeeded: number;
  // The first healthy check after the last refusal, on the monotonic clock.
  workingSince?: number;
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
  // id gets no new engine before that. Each settles with why that failed, if it
  // did.
  const removing = new Map<string, Promise<unknown>>();
  // Retain the identity until stop succeeds, even when the id leaves the list.
  const draining = new Map<Entry, Promise<void>>();
  // Accounts that left the list, whose engine could not stop. It may still hold
  // its transport and documents, so an id that comes back gets this entry again
  // and no new engine.
  const stuck = new Map<string, Entry>();
  // The accounts as last read.
  let listed: readonly Account[] = [];
  const nextStart: Partial<Record<Platform, number>> = {};
  const halted = new AbortController();
  let opened = false;
  let farming = false;
  let warnedLookup = false;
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
    const user = userOf(account, entry.user);
    if (user !== undefined) {
      for (const [previous, stopped] of draining) {
        if (
          previous.account.platform !== platform
          || userOf(previous.account, previous.user) !== user
        )
          continue;
        await withAbortSignal(stopped, signal);
        await withAbortSignal(Promise.allSettled(previous.claims), signal);
      }
    }
    const removedAt = readRemoval(id);
    await discardRemoved(id, removedAt);
    if (signal.aborted) return;
    await seedAccount(storage, account, { removedAt, logger });
    if (signal.aborted) return;
    const view = settings.view(id, platform);
    const engine = await options.createEngine(
      account,
      {
        ...view,
        // An engine that cannot stop must not write back the settings that were
        // deleted with the account.
        save: async (next) => {
          if (entries.get(id) !== entry) throw new UnknownAccountError(id);
          await view.save(next);
        },
      },
      storage.account(id),
      () => {
        if (signal.aborted || entry.account.signedOut) return undefined;
        return alertName(entry);
      },
    );
    entry.engine = engine;
    // Whoever aborted waits for this and stops the engine.
    if (signal.aborted) return;
    if (halted.signal.aborted) engine.stopJobs();
    engine.controller.onCommit((change) => {
      if (change.kind !== "state" || signal.aborted) return;
      const health = change.state.authHealth[platform];
      noteIdentity(entry, health);
      // A user an earlier run found does not count: an SA_* variable may sign in
      // somebody else by now. A refusal does, since a paused account checks
      // nothing that could repeat it.
      const isNew = health.checkedAt !== change.previous.authHealth[platform].checkedAt;
      const isRefused = health.status === "invalid_credentials" && entry.refusals === 0;
      if (isNew || isRefused) noteCheck(entry, health);
    });
    entry.unregister = settings.register(id, async (settingsPatch, tick) => {
      await engine.controller.handleMessage({
        type: "saveSettings",
        settingsPatch,
        ...(tick ? { tickAfterSave: true } : {}),
      });
    });
  }

  // Gives the entry its next engine, unless it has one, waits to try again or
  // may have none. Returns whether it did.
  function bringUp(entry: Entry): boolean {
    if (
      entry.phase !== "down"
      || entry.retry !== undefined
      || entry.repeats !== undefined
      || halted.signal.aborted
      || entries.get(entry.account.id) !== entry
    )
      return false;
    entry.phase = "up";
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
    if (farming) void startEngine(entry);
    return true;
  }

  function fail(entry: Entry, gone: AbortSignal, error: unknown): void {
    // A failure while the engine goes anyway says nothing.
    if (gone.aborted) return;
    entry.failed = true;
    logger.error(`Could not start the account: ${errorMessage(error)}`, entry.account.id);
    takeDown(entry);
  }

  // Stops the entry's engine. What comes next depends on where the entry stands
  // once it has stopped, not on why it was stopped.
  function takeDown(entry: Entry): void {
    if (entry.phase !== "up") return;
    entry.phase = "stopping";
    entry.stopping = replaceEngine(entry);
  }

  async function replaceEngine(entry: Entry): Promise<void> {
    const { id } = entry.account;
    try {
      await close(entry);
    } catch (error) {
      entry.phase = "stuck";
      entry.failed = true;
      logger.error(
        `Could not stop the account, so it stays off until Lurkloot restarts: ${errorMessage(error)}`,
        id,
      );
      return;
    }
    entry.phase = "down";
    entry.engine = undefined;
    if (!entry.failed) {
      bringUp(entry);
      return;
    }
    if (halted.signal.aborted || entries.get(id) !== entry) return;
    entry.retry = setTimeout(() => {
      entry.retry = undefined;
      bringUp(entry);
    }, ENGINE_RETRY_MS);
    logger.info(`Trying again in ${ENGINE_RETRY_MS / 1_000} s`, id);
  }

  // Leaves the farming to `older`, which has the same user.
  function setAside(entry: Entry, older: string): void {
    if (entry.repeats !== older) logger.warn(describeRepeated(entry.account.id, older), "run");
    entry.repeats = older;
    clearTimeout(entry.retry);
    entry.retry = undefined;
    if (entry.phase !== "stuck") entry.failed = false;
    takeDown(entry);
  }

  async function startEngine(entry: Entry): Promise<void> {
    const started = launch(entry, (engine) => engine.start());
    entry.starting = started;
    await started;
    if (entry.starting === started) entry.starting = undefined;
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

  // Never rejects. Resolves with the error that kept the engine or the data.
  async function remove(entry: Entry): Promise<unknown> {
    const { id } = entry.account;
    const stopped = close(entry);
    draining.set(entry, stopped);
    try {
      await stopped;
      // A claim can outlive stop. Only its replacement needs to wait for it.
      void Promise.allSettled(entry.claims).then(() => draining.delete(entry));
    } catch (error) {
      entry.phase = "stuck";
      entry.failed = true;
      stuck.set(id, entry);
      logger.error(
        `Could not stop the removed account, so its data is kept and it stays off until Lurkloot restarts: ${errorMessage(error)}`,
        id,
      );
      return error;
    }
    try {
      // No time is no removal: the account may only have left the list.
      await discardRemoved(id, options.removedAt(id));
    } catch (error) {
      logger.error(
        `The account was removed, but its data could not be deleted: ${errorMessage(error)}`,
        id,
      );
      return error;
    }
    return undefined;
  }

  async function removeNow(id: string): Promise<void> {
    // The storage closes after a stop.
    if (!opened || stopping) throw new Error("Lurkloot is not running");
    const reading = options.readAccounts();
    if (reading.lookupFailed) throw new Error(describeFailure(reading));
    apply(reading.accounts);
    if (entries.has(id)) throw new Error(`The account ${id} is still listed`);
    const removal = removing.get(id);
    if (removal) {
      const failure = await removal;
      if (failure !== undefined) throw failure;
      return;
    }
    if (stuck.has(id)) throw new Error("Its engine could not stop");
    // It left the list earlier, or was never on it while this ran.
    await discardRemoved(id, options.removedAt(id));
  }

  // Makes the entries match the list and what the checks found, and returns those
  // it gave an engine. It runs without a break, so two passes never overlap, and
  // what it sets off runs per account, so an engine that is slow to come or go
  // delays no later pass.
  function apply(accounts: readonly Account[]): Entry[] {
    listed = accounts;
    for (const [id, entry] of entries) {
      if (accounts.some((account) => account.id === id)) continue;
      entries.delete(id);
      removing.set(
        id,
        remove(entry).finally(() => removing.delete(id)),
      );
    }
    for (const account of accounts) {
      const known = entries.get(account.id);
      if (known) {
        // Refusals of an earlier sign-in say nothing about this one.
        if (known.account.signedInAt !== account.signedInAt) {
          known.refusals = 0;
          known.refusalsNeeded = 1;
          known.workingSince = undefined;
        }
        known.account = account;
        if (account.signedOut) known.lost = true;
        continue;
      }
      // A later pass creates it.
      if (removing.has(account.id)) continue;
      const left = stuck.get(account.id);
      if (left) {
        Object.assign(left, {
          account,
          identity: undefined,
          alertName: undefined,
          user: undefined,
          repeats: undefined,
          ...unchecked(account),
        } satisfies Partial<Entry>);
        entries.set(account.id, left);
        stuck.delete(account.id);
        continue;
      }
      entries.set(account.id, {
        account,
        failed: false,
        phase: "down",
        gone: new AbortController(),
        creating: Promise.resolve(),
        ready: Promise.resolve(),
        claims: new Set(),
        stopping: Promise.resolve(),
        warnedIdentity: false,
        announcedUsers: new Set(),
        ...unchecked(account),
      });
    }
    const repeated = findRepeated();
    const given: Entry[] = [];
    for (const { id } of accounts) {
      const entry = entries.get(id);
      if (!entry) continue;
      const older = repeated.get(id);
      if (older !== undefined) {
        setAside(entry, older);
        continue;
      }
      const before = entry.repeats;
      entry.repeats = undefined;
      if (bringUp(entry)) given.push(entry);
      if (before !== undefined && entry.phase !== "stuck")
        logger.info(
          `The account ${id} is farmed now, because ${before} no longer farms the same user`,
          "run",
        );
    }
    return given;
  }

  // By the user each account's own check found, or else the one in the list.
  function findRepeated(): Map<string, string> {
    const lost = [...entries].flatMap(([id, entry]) => (entry.lost ? [id] : []));
    return repeatedAccounts(
      listed.map((account) => {
        const user = entries.get(account.id)?.user;
        return { ...account, userId: userOf(account, user) };
      }),
      new Set(lost),
    );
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

  // Follows what a check says about who the account is and whether its sign-in
  // works. One that got no answer says neither, so it changes nothing.
  function noteCheck(entry: Entry, health: PlatformAuthHealth): void {
    const { account } = entry;
    const { status, accountId, checkedAt } = health;
    if (checkedAt === undefined || !isOfSignIn(account, { checkedAt })) return;
    const userId = userOf(account, entry.user);
    const { lost } = entry;
    if (status === "healthy") {
      if (entry.refusals >= entry.refusalsNeeded) entry.refusalsNeeded *= 2;
      entry.refusals = 0;
      entry.lost = false;
      entry.workingSince ??= performance.now();
      if (accountId !== undefined) {
        if (userId !== accountId) entry.alertName = undefined;
        entry.user = { userId: accountId, checkedAt };
      }
      if (health.login) entry.alertName = { login: health.login, checkedAt };
      const login = alertName(entry);
      if (login) {
        const nameKey = `login:${login}`;
        const idKey = accountId === undefined ? undefined : `id:${accountId}`;
        if (!entry.announcedUsers.has(nameKey) && !(idKey && entry.announcedUsers.has(idKey)))
          logger.info(`${account.id} is signed in as ${login}`, "run");
        entry.announcedUsers.add(nameKey);
        if (idKey) entry.announcedUsers.add(idKey);
      }
    } else if (status === "invalid_credentials") {
      const { workingSince } = entry;
      if (workingSince !== undefined && performance.now() - workingSince >= REFUSAL_MEMORY_MS)
        entry.refusalsNeeded = 1;
      entry.workingSince = undefined;
      entry.refusals += 1;
      if (entry.refusals >= entry.refusalsNeeded) entry.lost = true;
    }
    if (entry.lost === lost && userOf(account, entry.user) === userId) return;
    if (opened && !halted.signal.aborted) apply(listed);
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
      discarding = discardLeftovers(reading.accounts);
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
        await Promise.all([...entries.values()].map(startEngine));
      })()),
    async runOnce() {
      // Those that ran or failed. One that was set aside did neither.
      const done = new Set<Entry>();
      const failed: string[] = [];
      // Again for an account that may farm now, as the one it repeats was refused.
      for (;;) {
        const next = [...entries.values()].filter(
          (entry) => entry.repeats === undefined && !done.has(entry),
        );
        if (next.length === 0 || halted.signal.aborted) return failed;
        await Promise.all(
          next.map(async (entry) => {
            // It gets its next engine only then.
            await entry.stopping;
            const { signal } = entry.gone;
            const ran = await launch(entry, (engine) => engine.runOnce());
            if (!ran && signal.aborted && !entry.failed) return;
            done.add(entry);
            if (!ran) failed.push(entry.account.id);
          }),
        );
      }
    },
    accounts: () =>
      listed.flatMap(({ id }) => {
        const entry = entries.get(id);
        if (!entry) return [];
        const { account, identity, failed, phase, repeats } = entry;
        return {
          account: identity ? withIdentity(account, identity) : account,
          // One that is being stopped is nobody's to use.
          engine: phase === "up" ? entry.engine : undefined,
          failed,
          ...(repeats === undefined ? {} : { repeats }),
        };
      }),
    async send(id, message) {
      const entry = entries.get(id);
      if (!entry) throw new UnknownAccountError(id);
      const { engine, gone } = entry;
      if (!engine || gone.signal.aborted) throw new AccountUnavailableError(id);
      const deliver = async (): Promise<unknown> => {
        // A newly signed-in account already gets a tick in its scheduled slot.
        if (message.type === "tickNow" && entry.starting) {
          await entry.starting;
          gone.signal.throwIfAborted();
          return engine.controller.handleMessage({ type: "getSnapshot" });
        }
        // It can go while the message waits for its turn in the hub.
        gone.signal.throwIfAborted();
        // The controller ignores a message that is not its own.
        const sent = engine.controller.handleMessage(
          message as Parameters<FarmingController["handleMessage"]>[0],
        );
        if (message.type !== "claimReward") return sent;
        entry.claims.add(sent);
        try {
          return await sent;
        } finally {
          entry.claims.delete(sent);
        }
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
    remove: removeNow,
    stopJobs,
    stop: () => (stopping ??= stopAll()),
  };
}

function describeFailure(reading: AccountsReading): string {
  return reading.failure ?? "The list of accounts could not be read";
}

// The user id of the account's current sign-in, as far as it is known.
function userOf(account: Account, found: CheckedIdentity | undefined): string | undefined {
  return found && isOfSignIn(account, found) ? found.userId : account.userId;
}

// Where an account stands before any check. Its sign-in counts as working.
function unchecked(
  account: Account,
): Pick<Entry, "lost" | "refusals" | "refusalsNeeded" | "workingSince"> {
  return {
    lost: account.signedOut === true,
    refusals: 0,
    refusalsNeeded: 1,
    workingSince: undefined,
  };
}

function alertName({ account, alertName, user }: Entry): string | undefined {
  if (alertName && isOfSignIn(account, alertName)) return alertName.login;
  return user ? withIdentity(account, user).login : account.login;
}

// As recordIdentity would leave the account.
function withIdentity(account: Account, identity: CheckedIdentity): Account {
  if (!isOfSignIn(account, identity)) return account;
  const { userId, login } = identity;
  const sameUser = account.userId === undefined || account.userId === userId;
  return { ...account, userId, login: login ?? (sameUser ? account.login : undefined) };
}
