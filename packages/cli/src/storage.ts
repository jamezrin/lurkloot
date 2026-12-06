import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SchedulerState } from "@lurkloot/shared/models";
import { mergeSchedulerState } from "@lurkloot/core/defaults";

// File-backed scheduler state, the headless analogue of the extension's
// browser.storage layer. Reuses the engine's mergeSchedulerState so a new or
// older state file is normalized the same way the extension normalizes its
// stored state.
export async function loadState(path: string): Promise<SchedulerState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return mergeSchedulerState(undefined);
    }
    throw error;
  }
  return parseState(text);
}

function parseState(text: string): SchedulerState {
  return mergeSchedulerState(JSON.parse(text) as Partial<SchedulerState>);
}

// Identifies one version of a file: a rename gives it another inode, and an
// edit in place another size or modification time.
function fileVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

export interface StateFile {
  load(): Promise<SchedulerState>;
  save(state: SchedulerState): Promise<void>;
}

// The state file the run loop reads and writes, with the text of the version it
// last read or wrote kept in memory. One tick loads the state about a dozen
// times, and each load used to read the whole file. Now a load stats the file
// and reads it only when it is not the version held, so the file stays the
// source of truth: anything that replaces or edits it (a second process on the
// same --state, a hand edit) is read on the next load, exactly as before. A
// save keeps the text it wrote and the version that write produced, so the
// load after it does not read the file back.
//
// Every load still parses and normalizes the text, as loadState does. That
// costs no more than copying a parsed state would (structuredClone of a large
// state is slower than JSON.parse of it), gives each caller its own objects,
// and keeps the result identical to a fresh read, errors included.
export function createStateFile(path: string): StateFile {
  let cached: { version: string; text: string } | undefined;

  async function currentVersion(): Promise<string | undefined> {
    try {
      return fileVersion(await stat(path, { bigint: true }));
    } catch {
      return undefined;
    }
  }

  // The file's text, or undefined when there is no file.
  async function currentText(): Promise<string | undefined> {
    // Stat first, then read: a write landing between the two leaves a version
    // older than the text, so the next load reads again instead of keeping it.
    const version = await currentVersion();
    if (version !== undefined && cached?.version === version) return cached.text;
    cached = undefined;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (version !== undefined) cached = { version, text };
    return text;
  }

  return {
    async load() {
      const text = await currentText();
      return text === undefined ? mergeSchedulerState(undefined) : parseState(text);
    },
    async save(state) {
      // A load while the save is in flight sees the version it stats, as a
      // read would: the old file until the rename, the new one after it.
      let written: Awaited<ReturnType<typeof writeJsonAtomically>>;
      try {
        written = await writeJsonAtomically(path, state);
      } catch (error) {
        // The next load reads the file again.
        cached = undefined;
        throw error;
      }
      // Concurrent saves may record theirs out of rename order; the version
      // then does not match the file and the next load reads it.
      cached = { version: fileVersion(written.info), text: written.text };
    },
  };
}

// Append the sidecar suffix to the full state path for both histories.
export function stateSidecarPath(statePath: string, kind: "activity" | "diagnostics"): string {
  return `${statePath}.${kind}.json`;
}

// Room for JSON escaping and older, indented sidecar snapshots.
const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;

export async function readJsonSidecar(path: string): Promise<{ value: unknown; savedAt: string }> {
  // Inspect the same snapshot we read. A writer publishes changes by rename.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("The sidecar is not a regular file");
    if (stat.size > MAX_SIDECAR_BYTES) throw new Error("The sidecar exceeds 4 MiB");

    // Read at most the snapshot size plus a byte to detect concurrent growth.
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) {
        return {
          value: JSON.parse(buffer.toString("utf8", 0, offset)) as unknown,
          savedAt: stat.mtime.toISOString(),
        };
      }
      offset += bytesRead;
    }
    throw new Error("The sidecar grew while being read");
  } finally {
    await file.close();
  }
}

// Atomic: the text is written to a temporary file in the same directory and
// renamed over the target, so a crash or a full disk mid-write leaves the
// previous file intact instead of a truncated one. Each write uses its own
// temporary file, so concurrent writes never interleave; the last rename wins.
// Resolves with the text written and the written file's stats, taken before
// the rename, which keeps the inode, size and modification time.
export async function writeJsonAtomically(
  path: string,
  value: unknown,
  mode?: number,
  indent = 2,
): Promise<{ text: string; info: BigIntStats }> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const text = `${JSON.stringify(value, null, indent)}\n`;
    const file = await open(temporary, "wx", mode);
    let info: BigIntStats;
    try {
      await file.writeFile(text, "utf8");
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
  await writeJsonAtomically(path, state);
}
