import { describe, expect, it } from "vitest";
import { jsonChange, withJsonChange, type JsonChange } from "../src/jsonChange";

const parsed = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
// What a reader gets from the stored value and the stored change.
function restored(from: unknown, to: unknown): unknown {
  const change = jsonChange(parsed(from), to);
  return change ? withJsonChange(parsed(from), parsed(change) as JsonChange) : parsed(from);
}

describe("json changes", () => {
  it.each([
    ["a nested field", { a: { b: 1, c: [1, { d: 2 }] } }, { a: { b: 1, c: [1, { d: 3 }] } }],
    ["a new and a lost key", { a: 1, b: { x: 1 } }, { b: { x: 1 }, c: null }],
    ["an undefined value as a lost key", { a: 1, b: 2 }, { a: 1, b: undefined }],
    ["undefined and NaN in a list", [1, 2, 3], [1, undefined, Number.NaN]],
    ["keys that look like numbers", { b: 1, 7: 1 }, { b: 1, 7: 1, 3: 2 }],
    ["a list that became a record", { a: [1] }, { a: { 0: 1 } }],
    ["an emptied list", { a: [1, 2] }, { a: [] }],
    ["a shorter list", [1, 2, 3], [1, 2]],
    ["newer items ahead of a full list", [3, 2, 1], [5, 4, 3]],
    ["a repeated first item", [1, 1, 2], [1, 1, 1]],
    ["a value of null", { a: null }, { a: { b: null } }],
    ["a scalar", 1, "1"],
  ])("restores %s", (_, from, to) => {
    expect(restored(from, to)).toStrictEqual(parsed(to));
  });

  it("keeps a key named __proto__ as data", () => {
    const from = JSON.parse('{"__proto__":{"a":1},"b":1}');
    const to = JSON.parse('{"__proto__":{"a":2},"b":1}');
    expect(JSON.stringify(restored(from, to))).toBe(JSON.stringify(to));
  });

  // A tick and the lanes beside it write the same reward with its keys in
  // another order, which would be half of the state every minute.
  it("is nothing for an equivalent value", () => {
    const value = { a: [{ b: 1, d: 2 }], c: undefined };
    expect(jsonChange({ a: [{ d: 2, b: 1 }] }, value)).toBeUndefined();
  });

  it("holds only what differs", () => {
    const rows = Array.from({ length: 50 }, (_, id) => ({ id }));
    expect(jsonChange({ rows, a: 1 }, { rows, a: 2 })).toEqual({ in: [["a", [2]]] });
    expect(jsonChange(rows, [{ id: -1 }, ...rows.slice(0, 49)])).toEqual({
      ahead: [{ id: -1 }],
      keep: 49,
    });
  });

  it.each<[unknown, JsonChange]>([
    [[1, 2], { in: [["0", [3]]] }],
    [[1, 2], { in: [[2, [3]]] }],
    [[1, 2], { in: [[0, [3]]], without: ["1"] }],
    [[1, 2], { ahead: [0], keep: 3 }],
    [{ a: 1 }, { in: [[0, [3]]] }],
    [{ a: 1 }, { in: [], without: ["b"] }],
    [{ a: 1 }, { in: [["b", { in: [] }]] }],
    [{ a: 1 }, { ahead: [], keep: 0 }],
    ["text", { in: [] }],
  ])("is refused by a value it is not for: %j, %j", (value, change) => {
    expect(() => withJsonChange(value, change)).toThrow(TypeError);
  });

  it("restores any pair of values", () => {
    // A fixed sequence, so a failure repeats.
    let seed = 1;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const value = (depth: number): unknown => {
      const kind = random(depth > 0 ? 6 : 4);
      if (kind === 4) return Array.from({ length: random(4) }, () => value(depth - 1));
      if (kind === 5)
        return Object.fromEntries(
          Array.from({ length: random(5) }, () => ["abc12"[random(5)], value(depth - 1)]),
        );
      return [random(3), "x", null, undefined][kind];
    };
    const edited = (from: unknown, depth: number): unknown => {
      if (random(4) === 0) return value(depth);
      if (Array.isArray(from)) {
        const items = from.map((item) => (random(3) === 0 ? edited(item, depth - 1) : item));
        return random(3) === 0 ? [value(1), ...items].slice(0, from.length) : items;
      }
      if (typeof from !== "object" || from === null) return from;
      return Object.fromEntries(
        Object.entries(from)
          .filter(() => random(6) > 0)
          .map(([key, item]) => [key, random(3) === 0 ? edited(item, depth - 1) : item]),
      );
    };
    for (let round = 0; round < 5_000; round += 1) {
      const from = { root: value(4) };
      const to = { root: edited(from.root, 4) };
      expect(restored(from, to)).toStrictEqual(parsed(to));
    }
  });
});
