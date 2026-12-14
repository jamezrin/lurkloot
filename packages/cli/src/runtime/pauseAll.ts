import { withTimeout } from "@lurkloot/core/abort";
import type { PauseAllAnswer } from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import { type Account, isAccountId } from "../accountRegistry";
import type { Logger } from "../logger";
import type { DocumentStore } from "../runtimeStorage";
import { createQueue } from "../settingsStore";
import { AccountUnavailableError, type SupervisedAccount, type Supervisor } from "./supervisor";

// Pause all and Resume all, and the memory of which accounts the first one
// paused. Requests run one at a time.
//
// An account that is on is not in the memory, except while it is being paused.
// Whoever sees one on says so through `accountResumed`, which also puts right
// what a crash or a failed save left behind.
export interface PauseAll {
  // Pauses every account that is on, and adds those to the memory. Rejects,
  // with nothing paused, when the memory cannot be written.
  pause(): Promise<PauseAllAnswer>;
  // Resumes the accounts in the memory, or every signed-in one when there are
  // none to resume. One that fails stays in the memory.
  resume(): Promise<PauseAllAnswer>;
  // Every account that was switched on takes itself off the memory, whoever did
  // it. For the settings hub, each time it sees the account on.
  accountResumed(id: string): void;
  // Resolves once nothing is running or being written. The storage may close
  // then, if no request can come any more.
  settled(): Promise<void>;
}

interface PauseAllOptions {
  supervisor: Pick<Supervisor, "accounts" | "send">;
  isEnabled(account: Account): Promise<boolean>;
  document: DocumentStore;
  logger: Logger;
}

const VERSION = 1;
// How long one account may take. Messages that save settings take turns, and an
// engine that hangs keeps its turn for SETTINGS_TURN_MS.
export const SWITCH_WAIT_MS = 30_000;

// `unsure` failed too, but the change may still be saved.
type Outcome = "changed" | "failed" | "unsure";

export async function createPauseAll(options: PauseAllOptions): Promise<PauseAll> {
  const { supervisor, isEnabled, document, logger } = options;
  const inTurn = createQueue();
  const inWriteOrder = createQueue();
  const remembered = new Set(await readMemory(document, logger));
  const pausing = new Set<string>();

  const write = () =>
    inWriteOrder(() => document.write({ version: VERSION, accounts: [...remembered].sort() }));
  // For a change that only takes accounts off. Nothing depends on it.
  const tidy = () =>
    write().catch((error: unknown) =>
      logger.warn(
        `Could not save which accounts Pause all paused: ${errorMessage(error)}`,
        "storage",
      ),
    );

  // The same message as the switch in the header. Never rejects.
  async function switchTo(
    { account, engine }: SupervisedAccount,
    enabled: boolean,
  ): Promise<Outcome> {
    const { id, platform } = account;
    let reason = `no answer within ${SWITCH_WAIT_MS / 1_000} s`;
    // An engine that hangs or stops may still save it.
    let unsettled = true;
    try {
      const sent = supervisor.send(id, { type: "setPlatformEnabled", platform, enabled });
      if (
        await withTimeout(
          sent.then(() => true),
          SWITCH_WAIT_MS,
        )
      )
        return "changed";
    } catch (error) {
      reason = errorMessage(error);
      unsettled = engine !== undefined && error instanceof AccountUnavailableError;
    }
    // It may have failed only after the save.
    const now = await isEnabled(account).catch(() => undefined);
    if (now === enabled) return "changed";
    logger.warn(`Could not ${enabled ? "resume" : "pause"} the account: ${reason}`, id);
    return unsettled || now === undefined ? "unsure" : "failed";
  }

  // In the order of the account list.
  async function switchAll(
    entries: readonly SupervisedAccount[],
    enabled: boolean,
    done: (id: string, outcome: Outcome) => void,
  ): Promise<PauseAllAnswer> {
    const outcomes = await Promise.all(
      entries.map(async (entry) => {
        const outcome = await switchTo(entry, enabled);
        done(entry.account.id, outcome);
        return { id: entry.account.id, changed: outcome === "changed" };
      }),
    );
    return {
      changed: outcomes.flatMap(({ id, changed }) => (changed ? [id] : [])),
      failed: outcomes.flatMap(({ id, changed }) => (changed ? [] : [id])),
    };
  }

  // The accounts that farm or could, and whether each is on. One whose settings
  // cannot be read counts as being where `assumed` says, so that it is tried.
  function readSwitches(assumed: boolean) {
    const entries = supervisor
      .accounts()
      .filter(({ account, repeats }) => !account.placeholder && repeats === undefined);
    return Promise.all(
      entries.map(async (entry) => ({
        entry,
        on: await isEnabled(entry.account).catch(() => assumed),
      })),
    );
  }

  async function pause(): Promise<PauseAllAnswer> {
    const entries = (await readSwitches(true)).flatMap(({ entry, on }) => (on ? [entry] : []));
    if (entries.length === 0) return { changed: [], failed: [] };
    const ids = entries.map(({ account }) => account.id);
    const forget = (id: string) => {
      pausing.delete(id);
      remembered.delete(id);
    };
    for (const id of ids) {
      pausing.add(id);
      remembered.add(id);
    }
    try {
      // First, so that a crash on the way leaves no paused account forgotten.
      await write();
    } catch (error) {
      ids.forEach(forget);
      throw error;
    }
    const answer = await switchAll(entries, false, (id, outcome) => {
      if (outcome === "failed") forget(id);
      else pausing.delete(id);
    });
    if (answer.failed.length > 0) await tidy();
    return answer;
  }

  async function resume(): Promise<PauseAllAnswer> {
    const listed = new Set(supervisor.accounts().map(({ account }) => account.id));
    // An id is never used again once its account is removed.
    for (const id of remembered) if (!listed.has(id)) remembered.delete(id);
    const paused: SupervisedAccount[] = [];
    for (const { entry, on } of await readSwitches(false)) {
      if (on) remembered.delete(entry.account.id);
      else paused.push(entry);
    }
    const ours = paused.filter(({ account }) => remembered.has(account.id));
    const entries = ours.length > 0 ? ours : paused.filter(({ account }) => !account.signedOut);
    const answer = await switchAll(entries, true, (id, outcome) => {
      if (outcome === "changed") remembered.delete(id);
    });
    await tidy();
    return answer;
  }

  return {
    pause: () => inTurn(pause),
    resume: () => inTurn(resume),
    accountResumed(id) {
      if (!pausing.has(id) && remembered.delete(id)) void tidy();
    },
    settled: async () => {
      await inTurn(async () => {});
      await inWriteOrder(async () => {});
    },
  };
}

async function readMemory(document: DocumentStore, logger: Logger): Promise<string[]> {
  let reason = "the document is damaged or from a newer version";
  try {
    const stored = await document.read();
    if (!stored) return [];
    const { value } = stored;
    if (
      isRecord(value)
      && value.version === VERSION
      && Array.isArray(value.accounts)
      && value.accounts.every((id) => typeof id === "string" && isAccountId(id))
    )
      return value.accounts as string[];
  } catch (error) {
    // A syntax error quotes the document.
    if (!(error instanceof SyntaxError)) reason = errorMessage(error);
  }
  logger.warn(
    `Could not read which accounts Pause all paused, so it starts with none: ${reason}`,
    "storage",
  );
  return [];
}
