import type { StateStore, DocumentStore } from "./runtimeStorage";
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { SchedulerState } from "@lurkloot/shared/models";
import { schedulerStateHome } from "@lurkloot/core/background/platformState";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { JsonChange } from "./jsonChange";
import { snapshotDocument, type TextStore } from "./snapshotDocument";
import { createLogger } from "./logger";

// All backends hand their untrusted scheduler document to the same owner.
export function schedulerStore(document: DocumentStore): StateStore {
  return {
    async load() {
      const data = await document.read();
      return mergeSchedulerState(data?.value as Partial<SchedulerState> | undefined);
    },
    save: (state) => document.write(state),
  };
}

// An older version reads the snapshot and not what changed since. So what is
// lost for good when it is missing is always current there. The rest (sessions,
// account checks, the progress of the campaigns) farming gets again by itself.
export function needsStateSnapshot(change: JsonChange): boolean {
  return (
    !("in" in change)
    || [...change.in.map(([field]) => String(field)), ...(change.without ?? [])].some(
      (field) => field !== "campaigns" && schedulerStateHome(field) !== "live",
    )
  );
}

export function loadState(path: string): Promise<SchedulerState> {
  return createStateFile(path).load();
}

export function createStateFile(path: string): StateStore {
  return schedulerStore(cachedStateDocument(path));
}

// Identifies one version of a file: a rename gives it another inode, and an
// edit in place another size or modification time.
function fileVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

// The last queued task for each state file, shared by every handle in this
// process. Saves and damaged-file recovery take turns, so recovery never moves
// aside a file that a save has just replaced.
const queues = new Map<string, Promise<unknown>>();

function exclusive<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(path);
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail: Promise<unknown> = run
    .catch(() => undefined)
    .then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
  queues.set(key, tail);
  return run;
}

// A JSON file, with the text of the version last read or written kept in
// memory. One tick loads the state about a dozen times, and each load used to
// read the whole file. Now a load stats the file and reads it only when it is
// not the version held, so the file stays the source of truth: anything that
// replaces or edits it (a second process on the same --state, a hand edit) is
// read on the next load, exactly as before. A write keeps the text it wrote and
// the version that write produced, so the load after it does not read the file
// back.
function cachedTextFile(path: string, indent: number): TextStore {
  let cached: { version: string; text: string } | undefined;
  return {
    location: path,
    async read() {
      // Stat first so a racing rename forces a fresh read on the next tick.
      try {
        const info = await stat(path, { bigint: true });
        const version = fileVersion(info);
        if (cached?.version !== version) cached = { version, text: await readFile(path, "utf8") };
        return { text: cached.text, savedAt: info.mtime.toISOString() };
      } catch (error) {
        cached = undefined;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async write(value) {
      // A load while the save is in flight sees the version it stats, as a
      // read would: the old file until the rename, the new one after it.
      let written: Awaited<ReturnType<typeof writeJsonAtomically>>;
      try {
        written = await writeJsonAtomically(path, value, undefined, indent);
      } catch (error) {
        // The next load reads the file again.
        cached = undefined;
        throw error;
      }
      cached = { version: fileVersion(written.info), text: written.text };
    },
  };
}

// The state file the run loop reads and writes, and beside it the file with
// what changed since (snapshotDocument.ts).
//
// Every load still parses and normalizes the text, as loadState does. That
// costs no more than copying a parsed state would (structuredClone of a large
// state is slower than JSON.parse of it), gives each caller its own objects,
// and keeps the result identical to a fresh read, errors included.
//
// With `recover`, a file that is not JSON (empty or cut off) is renamed aside
// and reads as missing, so the account starts from the default state instead of
// failing on every load. A reader that must not change the store leaves it off.
export function cachedStateDocument(path: string, recover = false): DocumentStore {
  const document = snapshotDocument(
    withFolderSync(path, cachedTextFile(path, 2)),
    cachedTextFile(changesPath(path), 0),
    needsStateSnapshot,
  );

  return {
    location: path,
    async read() {
      try {
        return await document.read();
      } catch (error) {
        if (!recover || !(error instanceof SyntaxError)) throw error;
      }
      // The text read may be out of date by now. Read again while no save can
      // run, and move the file only if it is still damaged.
      return exclusive(path, async () => {
        try {
          return await document.read();
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          await setAside(path, error);
          return undefined;
        }
      });
    },
    write: (state) => exclusive(path, () => document.write(state)),
  };
}

// Keeps a damaged file under another name, for the user to inspect or repair.
async function setAside(path: string, cause: Error): Promise<void> {
  const kept = `${path}.damaged-${Date.now()}`;
  try {
    await rename(path, kept);
  } catch (error) {
    // Another process moved or removed it first.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  createLogger().error(
    `${path} is damaged (${cause.message}). It is kept as ${kept}; starting from the default state.`,
  );
}

export async function syncFile(path: string, flags: string): Promise<void> {
  const file = await open(path, flags);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

// Puts the names in a folder on the disk. Not every platform can do that.
export async function syncFolder(folder: string): Promise<void> {
  await syncFile(folder, "r").catch(() => undefined);
}

// A file whose name is on the disk too once a write resolves. A snapshot needs
// it before any change to it is saved: after a power cut, a change without its
// snapshot would be ignored.
export function withFolderSync(path: string, file: TextStore): TextStore {
  return {
    ...file,
    async write(value) {
      await file.write(value);
      await syncFolder(dirname(path));
    },
  };
}

// Append the sidecar suffix to the full state path for both histories.
export function stateSidecarPath(
  statePath: string,
  kind: "activity" | "diagnostics" | "paused-accounts" | "update-check",
): string {
  return `${statePath}.${kind}.json`;
}

// The file with what changed since the one at `path`: state.changes.json beside
// state.json.
export function changesPath(path: string): string {
  return `${path.replace(/\.json$/, "")}.changes.json`;
}

// A document over its limit. A SyntaxError, because like malformed JSON a retry
// cannot fix it, so it is not a read failure.
export class OversizedDocumentError extends SyntaxError {}

// Room for JSON escaping and older, indented sidecar snapshots.
const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;

export async function readSidecar(
  path: string,
  maxBytes = MAX_SIDECAR_BYTES,
): Promise<{ text: string; savedAt: string }> {
  // Inspect the same snapshot we read. A writer publishes changes by rename.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("The sidecar is not a regular file");
    if (stat.size > maxBytes)
      throw new OversizedDocumentError("The sidecar exceeds its size limit");

    // Read at most the snapshot size plus a byte to detect concurrent growth.
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) {
        return {
          text: buffer.toString("utf8", 0, offset),
          savedAt: stat.mtime.toISOString(),
        };
      }
      offset += bytesRead;
    }
    throw Object.assign(new Error("The sidecar grew while being read"), { code: "EAGAIN" });
  } finally {
    await file.close();
  }
}

// Atomic: the text is written to a temporary file in the same directory and
// renamed over the target, so a crash or a full disk mid-write leaves the
// previous file intact instead of a truncated one. Each write uses its own
// temporary file, so concurrent writes never interleave; the last rename wins.
// Resolves with the text written and the written file's stats, taken before
// the rename, which keeps the inode, size and modification time. The text is
// synced before the rename, so a power cut cannot leave the name with an empty
// file. The folder is the caller's to sync.
export async function writeJsonAtomically(
  path: string,
  value: unknown,
  mode?: number,
  indent = 2,
  maxBytes?: number,
): Promise<{ text: string; info: BigIntStats }> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const text = `${JSON.stringify(value, null, indent)}\n`;
    if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes)
      throw new Error("Document exceeds its size limit");
    const file = await open(temporary, "wx", mode);
    let info: BigIntStats;
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
      info = await file.stat({ bigint: true });
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    return { text, info };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function saveState(path: string, state: SchedulerState): Promise<void> {
  await cachedStateDocument(path).write(state);
}
