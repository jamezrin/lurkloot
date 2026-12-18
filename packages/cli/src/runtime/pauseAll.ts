import { withTimeout } from "@lurkloot/core/abort";
import type { PauseAllAnswer } from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import { type Account, isAccountId } from "../accountRegistry";
import type { Logger } from "../logger";
import type { DocumentStore } from "../runtimeStorage";
import { createQueue } from "../settingsStore";
import type { AccountEngine } from "./accountEngine";
import { AccountUnavailableError, type Supervisor } from "./supervisor";

// Pause all and Resume all, and the memory of which accounts the first one
// paused. Requests run one at a time, and so do the accounts in each.
//
// One rule decides what is forgotten: an account leaves the memory when it is
// seen on and no pause sent to it can still be saved. Whoever sees one on says so
// through `accountResumed`, which also puts right what a crash or a failed save
// left behind. How long a request waited for an account says nothing here.
export interface PauseAll {
  // Pauses every account that is on, or that an earlier Resume all may still
  // switch on, and adds those to the memory. Rejects, with nothing paused, when
  // the memory cannot be written.
  pause(): Promise<PauseAllAnswer>;
  // Resumes the accounts in the memory, or every signed-in one when it names no
  // account that still exists. A manually exhausted selection is consumed once
  // without resuming anyone. One that fails stays in the memory, and so does
  // one that repeats another, which cannot be resumed now.
  resume(): Promise<PauseAllAnswer>;
  // Takes an account that is on off the memory, whoever switched it on, unless a
  // pause sent to it can still be saved. For the settings hub, each time it sees
  // the account on.
  accountResumed(id: string): void;
  // A timed-out switch may still save after its caller received a failure.
  switchPending(id: string): boolean;
  // Resolves once nothing is running or being written. The storage may close
  // then, if no request can come any more.
  settled(): Promise<void>;
}

interface PauseAllOptions {
  supervisor: Pick<Supervisor, "accounts" | "send">;
  isEnabled(account: Account): Promise<boolean>;
  // What it wrote has to survive a power cut, as the settings do.
  document: DocumentStore;
  logger: Logger;
}

const VERSION = 1;
// How long one account may take, from when its message is sent. Other messages
// that save settings go first, and an engine that hangs keeps its turn for
// SETTINGS_TURN_MS.
export const SWITCH_WAIT_MS = 30_000;

// `unsure` failed too, but the change may still be saved.
type Outcome = "changed" | "failed" | "unsure";

// A switch that was sent to an engine and may still be saved.
interface Working {
  id: string;
  enabled: boolean;
  engine: AccountEngine;
}

export async function createPauseAll(options: PauseAllOptions): Promise<PauseAll> {
  const { supervisor, isEnabled, document, logger } = options;
  const inTurn = createQueue();
  const inWriteOrder = createQueue();
  const memory = await readMemory(document, logger);
  const remembered = new Set(memory.accounts);
  // Distinguish the last manual resume from no prior Pause all. Keeping its id
  // lets removal invalidate the selection just like a nonempty one.
  let exhaustedBy = memory.exhaustedBy;
  // Accounts Pause all is about to pause, or is waiting for.
  const pausing = new Set<string>();
  const working = new Set<Working>();
  // Whether the stored memory is behind, and whether the log says so.
  let unsaved = false;
  let warned = false;

  const write = () => {
    unsaved = false;
    return inWriteOrder(async () => {
      try {
        await document.write({
          version: VERSION,
          accounts: [...remembered].sort(),
          ...(exhaustedBy === undefined ? {} : { exhaustedBy }),
        });
        unsaved = false;
        warned = false;
      } catch (error) {
        unsaved = true;
        throw error;
      }
    });
  };
  // For a change that only takes accounts off. Nothing waits for it, and a
  // failed one is written again with the next report and before the end.
  const tidy = () =>
    write().catch((error: unknown) => {
      if (!warned)
        logger.warn(
          `Could not save which accounts Pause all paused: ${errorMessage(error)}`,
          "storage",
        );
      warned = true;
    });

  const engineOf = (id: string) =>
    supervisor.accounts().find(({ account }) => account.id === id)?.engine;

  // Whether a message sent earlier may still switch the account. Ask before
  // reading the settings: one that ends during the read may have saved after it.
  function mayStill(enabled: boolean, id: string): boolean {
    const own = [...working].filter((message) => message.id === id);
    if (own.length === 0) return false;
    // An engine gets a successor only once it has stopped, and then saves nothing.
    const current = engineOf(id);
    for (const message of own)
      if (current !== undefined && current !== message.engine) working.delete(message);
    return own.some((message) => message.enabled === enabled && working.has(message));
  }

  // Keeps the message in `working` until it can save nothing any more, however
  // long anybody waits for its answer.
  function follow(message: Working, sent: Promise<unknown>): void {
    working.add(message);
    const ended = () => void working.delete(message);
    sent.then(ended, (error: unknown) => {
      // Only the wait ended, because the engine goes. `mayStill` sees it gone.
      if (!(error instanceof AccountUnavailableError)) ended();
    });
  }

  // The same message as the switch in the header. Never rejects.
  async function switchTo(account: Account, enabled: boolean): Promise<Outcome> {
    const { id, platform } = account;
    let reason = `no answer within ${SWITCH_WAIT_MS / 1_000} s`;
    const engine = engineOf(id);
    const sent = supervisor.send(id, { type: "setPlatformEnabled", platform, enabled });
    // Without an engine it was refused.
    if (engine) follow({ id, enabled, engine }, sent);
    try {
      if (
        await withTimeout(
          sent.then(() => true),
          SWITCH_WAIT_MS,
        )
      )
        return "changed";
    } catch (error) {
      reason = errorMessage(error);
    }
    // It may have failed only after the save.
    const unsettled = mayStill(enabled, id);
    const undoing = mayStill(!enabled, id);
    const now = await isEnabled(account).catch(() => undefined);
    if (now === enabled && !undoing) return "changed";
    logger.warn(`Could not ${enabled ? "resume" : "pause"} the account: ${reason}`, id);
    return unsettled || undoing || now === undefined ? "unsure" : "failed";
  }

  // In the order of the account list, one at a time: their saves take turns
  // anyway, and so each has its time to itself.
  async function switchAll(
    accounts: readonly Account[],
    enabled: boolean,
    done: (id: string, outcome: Outcome) => void = () => {},
  ): Promise<PauseAllAnswer> {
    const answer: PauseAllAnswer = { changed: [], failed: [] };
    for (const account of accounts) {
      const outcome = await switchTo(account, enabled);
      done(account.id, outcome);
      (outcome === "changed" ? answer.changed : answer.failed).push(account.id);
    }
    return answer;
  }

  // Every account but the placeholders, and whether it is on. One whose settings
  // cannot be read counts as being where `wanted` says, so that it is tried.
  // `soon` is for one that an earlier message may still switch there.
  function readSwitches(wanted: boolean) {
    return Promise.all(
      supervisor
        .accounts()
        .filter(({ account }) => !account.placeholder)
        .map(async ({ account, repeats }) => {
          const soon = mayStill(wanted, account.id);
          const on = await isEnabled(account).catch(() => wanted);
          return { account, repeated: repeats !== undefined, on, soon };
        }),
    );
  }

  async function pause(): Promise<PauseAllAnswer> {
    const accounts = (await readSwitches(true)).flatMap(({ account, repeated, on, soon }) =>
      !repeated && (on || soon) ? [account] : [],
    );
    if (accounts.length === 0) return { changed: [], failed: [] };
    const previous = exhaustedBy;
    exhaustedBy = undefined;
    const added = accounts.map(({ id }) => id).filter((id) => !remembered.has(id));
    for (const { id } of accounts) {
      pausing.add(id);
      remembered.add(id);
    }
    try {
      // First, so that a crash on the way leaves no paused account forgotten.
      await write();
    } catch (error) {
      for (const { id } of accounts) pausing.delete(id);
      for (const id of added) remembered.delete(id);
      exhaustedBy = previous;
      throw error;
    }
    const answer = await switchAll(accounts, false, (id, outcome) => {
      pausing.delete(id);
      // It is on, and nothing can pause it any more.
      if (outcome === "failed") remembered.delete(id);
    });
    if (answer.failed.length > 0) await tidy();
    return answer;
  }

  async function resume(): Promise<PauseAllAnswer> {
    const listed = supervisor.accounts().map(({ account }) => account);
    // An id is never used again once its account is removed.
    for (const id of remembered)
      if (!listed.some((account) => account.id === id)) remembered.delete(id);
    const switches = await readSwitches(false);
    for (const { account, on, soon } of switches) if (on && !soon) remembered.delete(account.id);
    const empty = !switches.some(
      ({ account }) => remembered.has(account.id) || account.id === exhaustedBy,
    );
    const accounts = switches.flatMap(({ account, repeated, on, soon }) => {
      if (repeated || (on && !soon)) return [];
      return (empty ? !account.signedOut : remembered.has(account.id)) ? [account] : [];
    });
    // Each takes itself off the memory once it is on.
    const answer = await switchAll(accounts, true);
    exhaustedBy = undefined;
    await tidy();
    return answer;
  }

  return {
    pause: () => inTurn(pause),
    resume: () => inTurn(resume),
    switchPending: (id) => mayStill(true, id) || mayStill(false, id),
    accountResumed(id) {
      if (pausing.has(id) || mayStill(false, id)) return;
      const removed = remembered.delete(id);
      if (removed && remembered.size === 0) exhaustedBy = id;
      if (removed || unsaved) void tidy();
    },
    settled: async () => {
      await inTurn(async () => {});
      await inWriteOrder(async () => {});
      if (unsaved) await tidy();
    },
  };
}

async function readMemory(
  document: DocumentStore,
  logger: Logger,
): Promise<{ accounts: string[]; exhaustedBy?: string }> {
  let reason = "the document is damaged or from a newer version";
  try {
    const stored = await document.read();
    if (!stored) return { accounts: [] };
    const { value } = stored;
    if (
      isRecord(value)
      && value.version === VERSION
      && Array.isArray(value.accounts)
      && value.accounts.every((id) => typeof id === "string" && isAccountId(id))
    )
      return {
        accounts: value.accounts as string[],
        exhaustedBy:
          typeof value.exhaustedBy === "string" && isAccountId(value.exhaustedBy)
            ? value.exhaustedBy
            : undefined,
      };
  } catch (error) {
    // A syntax error quotes the document.
    if (!(error instanceof SyntaxError)) reason = errorMessage(error);
  }
  logger.warn(
    `Could not read which accounts Pause all paused, so it starts with none: ${reason}`,
    "storage",
  );
  return { accounts: [] };
}
