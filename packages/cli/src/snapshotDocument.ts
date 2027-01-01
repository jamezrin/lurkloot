import { createHash } from "node:crypto";
import { isRecord } from "@lurkloot/shared/records";
import { jsonChange, withJsonChange, type JsonChange } from "./jsonChange";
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
// a leftover, and is ignored. So it need not be removed either when a new
// snapshot replaces the one it was for.
//
// `needsSnapshot` is asked whether a change must not wait for the next snapshot.
export function snapshotDocument(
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

  // What the changes since a snapshot came to, in characters.
  let spent = { snapshot: "", size: 0 };
  function affordable(change: StoredChange, size: number): boolean {
    if (spent.snapshot !== change.snapshot) spent = { snapshot: change.snapshot, size: 0 };
    spent.size += JSON.stringify(change).length;
    return spent.size <= size;
  }

  async function readBoth() {
    let previous: string | undefined;
    for (;;) {
      const base = await snapshot.read();
      if (!base) return undefined;
      const written = await changes.read();
      if (!written) return { base };
      const found = parseChange(written.text);
      if (found?.snapshot === hashOf(base.text))
        return { base, latest: { change: found.change, savedAt: written.savedAt } };
      // A leftover, unless the snapshot was replaced between the two reads.
      if (base.text === previous) return { base };
      previous = base.text;
    }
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
    async write(value) {
      // A snapshot that cannot be read is replaced.
      const base = await snapshot.read().catch(() => undefined);
      const change = base && changeSince(base, value);
      if (!change || needsSnapshot(change)) return snapshot.write(value);
      const next: StoredChange = { snapshot: hashOf(base.text), change };
      await (affordable(next, base.text.length) ? changes.write(next) : snapshot.write(value));
    },
  };
}

// The change since a snapshot, or undefined when that one is too old or damaged.
function changeSince(
  base: { text: string; savedAt: string },
  value: unknown,
): JsonChange | undefined {
  // Also when the clock was set back.
  if (!(Math.abs(Date.now() - Date.parse(base.savedAt)) < SNAPSHOT_MAX_AGE_MS)) return undefined;
  try {
    return jsonChange(JSON.parse(base.text), value) ?? { in: [] };
  } catch {
    return undefined;
  }
}

// Undefined for a text that is not a stored change, which is ignored like one
// for another snapshot.
function parseChange(text: string): StoredChange | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) && typeof value.snapshot === "string"
      ? (value as unknown as StoredChange)
      : undefined;
  } catch {
    return undefined;
  }
}
