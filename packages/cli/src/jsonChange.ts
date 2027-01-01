import { jsonEquivalent } from "@lurkloot/core/background/platformState";
import { isRecord } from "@lurkloot/shared/records";

// What turns one JSON value into another, as JSON:
// - [value]: this value instead.
// - { ahead, keep }: for a list, these items and then its first `keep`.
// - { in, without }: for a record or a list, changes by key or index, and the
//   keys a record loses.
export type JsonChange =
  | [value: unknown]
  | { ahead: unknown[]; keep: number }
  | { in: [key: string | number, change: JsonChange][]; without?: string[] };

// Whether a parsed JSON value is a change, whole: a damaged one must not pass.
export function isJsonChange(value: unknown): value is JsonChange {
  if (Array.isArray(value)) return value.length === 1;
  if (!isRecord(value)) return false;
  if ("ahead" in value)
    return (
      Array.isArray(value.ahead) && Number.isSafeInteger(value.keep) && Number(value.keep) >= 0
    );
  const { in: changes, without = [] } = value;
  return (
    Array.isArray(changes)
    && changes.every(
      (entry) =>
        Array.isArray(entry)
        && entry.length === 2
        && ["string", "number"].includes(typeof entry[0])
        && isJsonChange(entry[1]),
    )
    && Array.isArray(without)
    && without.every((key) => typeof key === "string")
  );
}

// The change from a parsed JSON value to one about to be stored, or undefined
// when the two are equivalent. As for jsonEquivalent, the order of a record's
// keys means nothing, and a key whose value is undefined is not there.
export function jsonChange(from: unknown, to: unknown): JsonChange | undefined {
  if (from === to) return undefined;
  if (Array.isArray(from) && Array.isArray(to)) return listChange(from, to);
  if (!isRecord(from) || !isRecord(to)) return [to];

  const changes: [string, JsonChange][] = [];
  for (const [key, value] of Object.entries(to)) {
    if (value === undefined) continue;
    const change = Object.hasOwn(from, key)
      ? jsonChange(from[key], value)
      : ([value] satisfies JsonChange);
    if (change) changes.push([key, change]);
  }
  const without = Object.keys(from).filter(
    (key) => !Object.hasOwn(to, key) || to[key] === undefined,
  );
  if (changes.length === 0 && without.length === 0) return undefined;
  return { in: changes, ...(without.length > 0 ? { without } : {}) };
}

function listChange(from: readonly unknown[], to: readonly unknown[]): JsonChange | undefined {
  // A list with the newest first gains items at the front, and may lose some at
  // the end.
  const ahead = from.length === 0 ? -1 : to.findIndex((item) => jsonEquivalent(from[0], item));
  const keep = to.length - ahead;
  if (
    ahead > 0
    && keep <= from.length
    && to.slice(ahead).every((item, index) => jsonEquivalent(from[index], item))
  )
    return { ahead: to.slice(0, ahead), keep };
  if (from.length !== to.length) return [to];
  const changes = to.flatMap((item, index): [number, JsonChange][] => {
    const change = jsonChange(from[index], item);
    return change ? [[index, change]] : [];
  });
  return changes.length > 0 ? { in: changes } : undefined;
}

// Shares the parts that did not change. Throws on a change that is not for this
// value, whole: a part of one must not pass either.
export function withJsonChange(value: unknown, change: JsonChange): unknown {
  if (Array.isArray(change)) return change[0];
  if (Array.isArray(value)) return changedList(value, change);
  if (!isRecord(value) || !("in" in change)) throw notFor();
  const entries = new Map(Object.entries(value));
  for (const key of change.without ?? []) if (!entries.delete(key)) throw notFor();
  for (const [key, own] of change.in) {
    if (typeof key !== "string") throw notFor();
    entries.set(key, withJsonChange(entries.get(key), own));
  }
  // Not by assignment, which would treat a key such as __proto__ as special.
  return Object.fromEntries(entries);
}

function changedList(list: readonly unknown[], change: Exclude<JsonChange, [unknown]>): unknown[] {
  if ("ahead" in change) {
    if (change.keep > list.length) throw notFor();
    return [...change.ahead, ...list.slice(0, change.keep)];
  }
  if (change.without) throw notFor();
  const changed = [...list];
  for (const [index, own] of change.in) {
    if (typeof index !== "number" || !Object.hasOwn(list, index)) throw notFor();
    changed[index] = withJsonChange(list[index], own);
  }
  return changed;
}

const notFor = () => new TypeError("The change is for another value");
