import { describe, expect, it } from "vitest";
import { parse } from "jsonc-parser";
import { editJsoncObject, setJsoncValue } from "../src/jsoncEdit";

const FILE = `{
  // About the file.

  // About a.
  "a": 1, // Beside a.
  // About b,
  // on two lines.
  "b": { "x": 1 }, // Beside b.

  /* About c. */
  "c": [1, 2] // Beside c.
  // At the end.
}
`;

describe("removing a property", () => {
  it.each([
    [
      "a",
      `{
  // About the file.

  // About b,
  // on two lines.
  "b": { "x": 1 }, // Beside b.

  /* About c. */
  "c": [1, 2] // Beside c.
  // At the end.
}
`,
    ],
    [
      "b",
      `{
  // About the file.

  // About a.
  "a": 1, // Beside a.

  /* About c. */
  "c": [1, 2] // Beside c.
  // At the end.
}
`,
    ],
    [
      "c",
      `{
  // About the file.

  // About a.
  "a": 1, // Beside a.
  // About b,
  // on two lines.
  "b": { "x": 1 } // Beside b.

  // At the end.
}
`,
    ],
  ])("takes only its own comments along: %s", (key, expected) => {
    expect(setJsoncValue(FILE, [key], undefined)).toBe(expected);
    expect(setJsoncValue(FILE.replaceAll("\n", "\r\n"), [key], undefined)).toBe(
      expected.replaceAll("\n", "\r\n"),
    );
  });

  it.each([
    ['{ "a": 1, "b": 2 }', "a", '{ "b": 2 }'],
    ['{ "a": 1, "b": 2 }', "b", '{ "a": 1 }'],
    ['{ "a": 1, /* b */ "b": 2 }', "a", '{ /* b */ "b": 2 }'],
    ['{ "a": 1, /* b */ "b": 2 }', "b", '{ "a": 1 }'],
    ['{ "a": 1 }', "a", "{ }"],
    ['{\n  "a": 1,\n  "b": 2,\n}', "b", '{\n  "a": 1,\n}'],
    ['{\n  "a": 1\n  , "b": 2\n}', "a", '{\n   "b": 2\n}'],
  ])("works on %j without %s", (text, key, expected) => {
    expect(setJsoncValue(text, [key], undefined)).toBe(expected);
  });

  it("leaves a text without the property alone", () => {
    expect(setJsoncValue(FILE, ["d", "e"], undefined)).toBe(FILE);
  });
});

describe("setting a property", () => {
  it.each([
    [
      '{ "a": { "b": 1 }, "c": { "d": 1 } }',
      ["a", "x"],
      2,
      '{ "a": { "b": 1, "x": 2 }, "c": { "d": 1 } }',
    ],
    ['{\n  "a": 1, // a\n  // end\n}', ["b"], 2, '{\n  "a": 1, // a\n  "b": 2,\n  // end\n}'],
    ['{\n  "a": 1 // a\n}', ["b", "c"], [], '{\n  "a": 1, // a\n  "b": {\n    "c": []\n  }\n}'],
    ["{}", ["a"], 1, '{\n  "a": 1\n}'],
    ["{\n  // Empty.\n}", ["a"], 1, '{\n  // Empty.\n  "a": 1\n}'],
    ['{ "a": 1 }', ["b"], { c: 1 }, '{ "a": 1,\n  "b": {\n    "c": 1\n  }\n}'],
    ['{\n\t"a": 1 }', ["b"], 2, '{\n\t"a": 1,\n\t"b": 2\n}'],
    ['{ "a": [1], "b": 2 }', ["a"], 3, '{ "a": 3, "b": 2 }'],
  ])("edits %j at %j", (text, path, value, expected) => {
    const edited = setJsoncValue(text, path, value);
    expect(edited).toBe(expected);
    expect(parse(edited, [], { allowTrailingComma: true })).toBeDefined();
  });

  it("refuses a path through something that is not an object", () => {
    expect(() => setJsoncValue('{ "a": 1 }', ["a", "b"], 1)).toThrow(/not an object/);
  });
});

// The parser uses the last of two properties with one name.
describe("a key written twice", () => {
  it.each([
    ['{ "a": 1, "b": 2, "a": 3 }', ["a"], 4, '{ "a": 1, "b": 2, "a": 4 }'],
    ['{ "a": { "x": 1 }, "a": { "x": 2 } }', ["a", "x"], 3, '{ "a": { "x": 1 }, "a": { "x": 3 } }'],
    ['{ "a": { "x": 1 }, "a": {} }', ["a", "x"], 3, '{ "a": { "x": 1 }, "a": {\n  "x": 3\n} }'],
    ['{ "a": 1, "b": 2, "a": 3 }', ["a"], undefined, '{ "b": 2 }'],
    ['{ "a": 1, "a": 2 }', ["a"], undefined, "{ }"],
    ['{\n  "a": 1,\n  "b": 2,\n  "a": 3\n}', ["a"], undefined, '{\n  "b": 2\n}'],
  ])("edits the last in %j, or removes them all", (text, path, value, expected) => {
    const edited = setJsoncValue(text, path, value);
    expect(edited).toBe(expected);
    expect(path.reduce((found, key) => found?.[key], parse(edited))).toEqual(value);
  });
});

it("edits only the values that differ", () => {
  const from = parse(FILE);
  expect(editJsoncObject(FILE, from, structuredClone(from))).toBe(FILE);
  expect(editJsoncObject(FILE, from, { ...from, b: { x: 2 } })).toBe(
    FILE.replace('"x": 1', '"x": 2'),
  );
});
