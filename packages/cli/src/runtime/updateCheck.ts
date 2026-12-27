import { withAbortSignal } from "@lurkloot/core/abort";
import type { AvailableUpdate } from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import { asRecord } from "@lurkloot/shared/records";
import { readSwitch } from "../environment";
import type { Logger } from "../logger";
import type { DocumentStore } from "../runtimeStorage";
import { isNewerRelease, isReleaseVersion, releaseOfTag } from "../version";

// Whether GitHub has a newer stable release of Lurkloot (#1452), once per
// process whatever the number of accounts. It only tells: the log gets a line
// and the web app a notice. The request names no version, account or install,
// and nothing waits for it: farming, start-up and shutdown go on as if it were
// not there. The desktop and Android apps have updaters of their own and switch
// it off with UPDATE_CHECK_ENV.

export const UPDATE_CHECK_ENV = "LURKLOOT_UPDATE_CHECK";

const REPOSITORY = "jamezrin/lurkloot";
// Leaves out drafts and pre-releases.
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;

export const FIRST_CHECK_DELAY_MS = 60_000;
// Counted from the last request of any process with this storage, so a
// container that restarts in a loop does not ask each time.
export const CHECK_INTERVAL_MS = 8 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** Whether to check at all. The variable and the setting can each turn it off,
 * and neither turns it back on. Throws for a variable that is not a switch. */
export function updateCheckEnabled(
  config: { updateCheck?: boolean },
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const allowed = readSwitch(UPDATE_CHECK_ENV, env[UPDATE_CHECK_ENV]) !== false;
  return allowed && config.updateCheck !== false;
}

export interface UpdateCheckOptions {
  // The version that runs. A build without a real one is never checked.
  version: string;
  fetch?: typeof fetch;
}

export interface UpdateCheck {
  // The release that is newer than this version, as of the last answer.
  available(): AvailableUpdate | undefined;
  // Gives up on a request under way. Resolves once nothing is being written.
  close(): Promise<void>;
}

// What is kept between runs: when GitHub was last asked, what it said, and the
// last version the log named. That one is apart from the answer, which can be
// the version that ran then, before the user went back to an older one.
interface CheckRecord {
  checkedAt?: string;
  latest?: string;
  announced?: string;
}

export function startUpdateCheck({
  version,
  document,
  logger,
  fetch: fetchImpl = fetch,
}: UpdateCheckOptions & { document: DocumentStore; logger: Logger }): UpdateCheck {
  if (!isReleaseVersion(version)) return { available: () => undefined, close: async () => {} };
  const stopped = new AbortController();
  let latest: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const available = () =>
    latest !== undefined && isNewerRelease(latest, version)
      ? {
          version: latest,
          notesUrl: `https://github.com/${REPOSITORY}/releases/tag/v${latest}`,
        }
      : undefined;

  // Runs a step and then waits for the next check, whatever became of the step.
  const run = async (step: () => Promise<number>): Promise<void> => {
    let wait = CHECK_INTERVAL_MS;
    try {
      wait = await step();
    } catch (error) {
      if (!stopped.signal.aborted)
        logger.debug(`Could not check for a new version: ${errorMessage(error)}`, "update");
    }
    if (stopped.signal.aborted) return;
    timer = setTimeout(() => {
      working = run(check);
    }, wait);
    timer.unref();
  };

  const recall = async (): Promise<number> => {
    // A record that cannot be read is read again before the first request.
    latest = (await readRecord(document).catch((): CheckRecord => ({}))).latest;
    return FIRST_CHECK_DELAY_MS;
  };

  const check = async (): Promise<number> => {
    const record = await readRecord(document);
    latest ??= record.latest;
    let { checkedAt } = record;
    let wait = timeLeft(checkedAt);
    if (wait === 0) {
      wait = CHECK_INTERVAL_MS;
      checkedAt = new Date().toISOString();
      // Before the request, so one that kills the process counts too. If this
      // cannot be saved, no request is sent: nothing would hold back the next one.
      await document.write({ ...record, checkedAt });
      latest = await readLatestRelease(fetchImpl, stopped.signal);
    }
    const update = available();
    const announced = update?.version ?? record.announced;
    if (latest === record.latest && announced === record.announced) return wait;
    // Before the line, or it would come again each time this cannot be saved.
    await document.write({ checkedAt, latest, announced });
    if (update && announced !== record.announced)
      logger.info(
        `Lurkloot ${update.version} is out, and this is ${version}. What changed: ${update.notesUrl}`,
        "update",
      );
    return wait;
  };

  let working = run(recall);
  return {
    available,
    close: async () => {
      stopped.abort();
      clearTimeout(timer);
      await working;
    },
  };
}

// Only what this module wrote counts. Damaged JSON is overwritten by the next
// check; a failed read is the caller's to handle.
async function readRecord(document: DocumentStore): Promise<CheckRecord> {
  let stored: unknown;
  try {
    stored = (await document.read())?.value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const { checkedAt, latest, announced } = asRecord(stored) ?? {};
  return {
    ...(typeof checkedAt === "string" ? { checkedAt } : {}),
    latest: releaseOfTag(`v${latest}`),
    announced: releaseOfTag(`v${announced}`),
  };
}

// How long until the next check is due. A time that is missing, not one, or
// still to come (the clock was set back) does not hold it up.
function timeLeft(checkedAt = ""): number {
  const passed = Date.now() - Date.parse(checkedAt);
  return passed >= 0 && passed < CHECK_INTERVAL_MS ? CHECK_INTERVAL_MS - passed : 0;
}

// Errors here name what went wrong and never quote the answer.
async function readLatestRelease(fetchImpl: typeof fetch, stopped: AbortSignal): Promise<string> {
  stopped.throwIfAborted();
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error("GitHub did not answer in time")),
    REQUEST_TIMEOUT_MS,
  );
  timer.unref();
  const signal = AbortSignal.any([stopped, deadline.signal]);
  const ask = async () => {
    const response = await fetchImpl(LATEST_RELEASE_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": "lurkloot" },
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub answered ${response.status}`);
    }
    const answer: unknown = await response.json().catch((error: unknown) => {
      throw error instanceof SyntaxError ? new Error("GitHub's answer is not JSON") : error;
    });
    const { tag_name, draft, prerelease } = asRecord(answer) ?? {};
    const release = draft === true || prerelease === true ? undefined : releaseOfTag(tag_name);
    if (release === undefined) throw new Error("GitHub's answer names no stable release");
    return release;
  };
  try {
    return await withAbortSignal(ask(), signal);
  } finally {
    clearTimeout(timer);
  }
}
