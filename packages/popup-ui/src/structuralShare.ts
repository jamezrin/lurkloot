/** Structural sharing for plain JSON-like data (objects, arrays, primitives).
 *
 * Returns `next`, except that every part of it that is structurally equal to
 * the same part of `previous` is replaced by the `previous` object. When
 * nothing changed at all, `previous` itself comes back, so a React state
 * update bails out without rendering; when one campaign changed, the other
 * campaigns, the other platform and the settings keep their identity, so
 * identity-keyed caches and memoised children skip them.
 *
 * Every snapshot the popup receives arrives over message passing as a brand
 * new object graph, even when the background state has not moved, so without
 * this every five-second poll re-rendered and re-derived the whole popup.
 *
 * Values that are not plain objects or arrays (dates, maps, class instances)
 * are compared by identity only and taken from `next`.
 */
export function structuralShare<T>(previous: T, next: T): T {
  return share(previous, next) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function share(previous: unknown, next: unknown): unknown {
  if (Object.is(previous, next)) return previous;

  if (Array.isArray(previous) && Array.isArray(next)) {
    let equal = previous.length === next.length;
    const result = next.map((item, index) => {
      const shared = index < previous.length ? share(previous[index], item) : item;
      if (shared !== previous[index]) equal = false;
      return shared;
    });
    return equal ? previous : result;
  }

  if (isPlainObject(previous) && isPlainObject(next)) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    let equal = previousKeys.length === nextKeys.length;
    const result: Record<string, unknown> = {};
    for (const key of nextKeys) {
      const existed = Object.hasOwn(previous, key);
      const shared = existed ? share(previous[key], next[key]) : next[key];
      if (!existed || shared !== previous[key]) equal = false;
      result[key] = shared;
    }
    return equal ? previous : result;
  }

  return next;
}

/** Structural sharing for a list of records keyed by `id`, such as activity
 * rows or session summaries, where a new record can arrive at the front.
 *
 * Index-wise sharing would compare every row with its neighbour after one
 * insertion and keep nothing. Here each record is shared with the previous
 * record of the same id, so only new or changed rows get new objects, and the
 * previous list itself comes back when every record and the order match.
 */
export function structuralShareById<T extends { id: string }>(
  previous: readonly T[],
  next: readonly T[],
): T[] {
  if (Object.is(previous, next)) return previous as T[];
  const byId = new Map(previous.map((item) => [item.id, item]));
  let equal = previous.length === next.length;
  const result = next.map((item, index) => {
    const before = byId.get(item.id);
    const shared = before === undefined ? item : structuralShare(before, item);
    if (shared !== previous[index]) equal = false;
    return shared;
  });
  return equal ? (previous as T[]) : result;
}
