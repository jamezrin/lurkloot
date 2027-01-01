import { createHash } from "node:crypto";
import { isRecord } from "@lurkloot/shared/records";
import { isJsonChange, jsonChange, withJsonChange, type JsonChange } from "./jsonChange";
import type { DocumentStore } from "./runtimeStorage";

// A stored text. A write replaces it in one step, so whenever the process is
// killed, the earlier text or the new one is there.
export interface TextStore {
  readonly location?: string;
  // Undefined when nothing is stored.
  read(): Promise<{ text: string; savedAt: string } | undefined>;
  write(value: unknown): Promise<void>;
}

// What the second text holds: a change, and the hash of the snapshot it is for.
interface StoredChange {
  snapshot: string;
  change: JsonChange;
}

const NO_CHANGE: JsonChange = { in: [] };
// Not the hash of any text.
const NO_SNAPSHOT = "";

// A snapshot is replaced once the changes written since come to its size, so a
// large change is not written again with every save for long. And when it is this
// old, so that whoever reads only the snapshot (an older version, a person) finds
// a recent one.
export const SNAPSHOT_MAX_AGE_MS = 60 * 60_000;

// A document that is saved often and mostly stays the same, such as the
// scheduler state: several megabytes, saved a few times a minute for some
// hundred bytes. It is stored as a snapshot and, in a text of its own, all that
// changed since. A save writes one of the two, whole and on the disk as before,
// so a kill at any moment loses no more than it did with one text.
//
// The change names its snapshot by hash. After anything else replaced the
// snapshot (an older version, a restored backup, an edit by hand) the change is
// a leftover, and is ignored. So it can stay when a new snapshot replaces the one
// it was for. Only the snapshot after that could be the same text again, and so
// bring the change back: the leftover goes first.
//
// `key` names the document among all handles of this process, whose saves take
// turns: a save reads the snapshot first, and another one must not replace it
// in between.
// `needsSnapshot` is asked whether a change must not wait for the next snapshot.
export function snapshotDocument(
  key: string,
  snapshot: TextStore,
  changes: TextStore,
  needsSnapshot: (change: JsonChange) => boolean = () => false,
): DocumentStore {
  let hashed: { text: string; hash: string } | undefined;
  function hashOf(text: string): string {
    if (hashed?.text !== text)
      hashed = { text, hash: createHash("sha256").update(text).digest("base64") };
    return hashed.hash;
  }

  // What the changes since a snapshot came to, in bytes. They stay below the
  // characters of the snapshot, and so below any size limit it was read with.
  let spent = { snapshot: "", size: 0 };
  function affordable(change: StoredChange, size: number): boolean {
    if (spent.snapshot !== change.snapshot) spent = { snapshot: change.snapshot, size: 0 };
    spent.size += Buffer.byteLength(JSON.stringify(change));
    return spent.size <= size;
  }

  async function readBoth() {
    let previous: string | undefined;
    for (;;) {
      const base = await snapshot.read();
      if (!base) return undefined;
      const written = await changes.read().catch(damaged);
      if (!written) return { base };
      const found = parseChange(written.text);
      if (found?.snapshot === hashOf(base.text))
        return { base, latest: { change: found.change, savedAt: written.savedAt } };
      // A leftover, unless the snapshot was replaced between the two reads.
      if (base.text === previous) return { base };
      previous = base.text;
    }
  }

  // Overwrites a change that is not for the present snapshot. It must be read for
  // that: one that could not be may be all there is of the latest saves.
  async function dropLeftover(base: { text: string } | undefined): Promise<void> {
    const written = await changes.read().catch(damaged);
    if (!written) return;
    const found = parseChange(written.text);
    if (found?.snapshot === NO_SNAPSHOT || (base && found?.snapshot === hashOf(base.text))) return;
    await changes.write({ snapshot: NO_SNAPSHOT, change: NO_CHANGE } satisfies StoredChange);
  }

  return {
    location: snapshot.location,
    async read() {
      const both = await readBoth();
      if (!both) return undefined;
      const { base, latest } = both;
      const value = JSON.parse(base.text) as unknown;
      if (latest) {
        try {
          return { value: withJsonChange(value, latest.change), savedAt: latest.savedAt };
        } catch {
          // Written by a later version in a form this one does not know.
        }
      }
      return { value, savedAt: base.savedAt };
    },
    write: (value) =>
      exclusive(key, async () => {
        const base = await snapshot.read().catch(damaged);
        const change = base && changeSince(base, value);
        if (base && change) {
          const next: StoredChange = { snapshot: hashOf(base.text), change };
          // The value the snapshot has needs no other one.
          if (change === NO_CHANGE) return changes.write(next);
          if (isRecent(base) && !needsSnapshot(change) && affordable(next, base.text.length))
            return changes.write(next);
        }
        await dropLeftover(base);
        await snapshot.write(value);
      }),
  };
}

// The last queued task for each key. Saves of one document take turns, in the
// order they were asked for, and so does what else must not meet a save.
const queues = new Map<string, Promise<unknown>>();

export function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail: Promise<unknown> = run
    .catch(() => undefined)
    .then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
  queues.set(key, tail);
  return run;
}

// For a text over its size limit: it is replaced, like one that is not JSON. Any
// other error may pass, so the save fails and leaves everything as it is.
function damaged(error: unknown): { text: string; savedAt: string } {
  if (error instanceof SyntaxError) return { text: "", savedAt: "" };
  throw error;
}

// Not when the clock was set back either.
function isRecent({ savedAt }: { savedAt: string }): boolean {
  return Math.abs(Date.now() - Date.parse(savedAt)) < SNAPSHOT_MAX_AGE_MS;
}

// The change since a snapshot, or undefined when that one is damaged.
function changeSince(base: { text: string }, value: unknown): JsonChange | undefined {
  try {
    return jsonChange(JSON.parse(base.text), value) ?? NO_CHANGE;
  } catch {
    return undefined;
  }
}

// Undefined for a text that is not a stored change, which is ignored like one
// for another snapshot.
function parseChange(text: string): StoredChange | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) && typeof value.snapshot === "string" && isJsonChange(value.change)
      ? { snapshot: value.snapshot, change: value.change }
      : undefined;
  } catch {
    return undefined;
  }
}
