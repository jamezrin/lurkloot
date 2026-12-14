import { isDeepStrictEqual } from "node:util";
import { applyEdits, parseTree, type Edit, type Node } from "jsonc-parser";
import { isRecord } from "@lurkloot/shared/records";

// Text edits that leave every other property of a commented JSON file as it is.
// jsonc-parser's own `modify` is not enough for that: it takes the next
// property's comment away with a removed one, and reformats the whole line.

interface TextStyle {
  indent: string;
  eol: string;
}

function styleOf(text: string): TextStyle {
  return {
    indent: /\n([ \t]+)"/.exec(text)?.[1] ?? "  ",
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

// The value at `path`. Of two properties with one name the parser uses the last,
// where jsonc-parser's `findNodeAtLocation` finds the first.
function findValue(root: Node | undefined, path: readonly string[]): Node | undefined {
  let node = root;
  for (const key of path) {
    if (node?.type !== "object") return undefined;
    const named = node.children?.filter((property) => property.children?.[0]?.value === key);
    node = named?.at(-1)?.children?.[1];
  }
  return node;
}

// Sets the value at `path`, adding the objects on the way that are missing;
// `undefined` removes the property.
export function setJsoncValue(text: string, path: readonly string[], value: unknown): string {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const existing = findValue(root, path);
  if (value === undefined) {
    if (!existing?.parent) return text;
    // Another property with the same name would count next.
    return setJsoncValue(removeProperty(text, existing.parent), path, undefined);
  }
  if (existing) {
    const content = render(value, lineIndent(text, existing.offset), styleOf(text));
    return applyEdits(text, [{ offset: existing.offset, length: existing.length, content }]);
  }
  for (let depth = path.length - 1; depth >= 0; depth -= 1) {
    const parent = findValue(root, path.slice(0, depth));
    if (!parent) continue;
    if (parent.type !== "object") break;
    const nested = path
      .slice(depth + 1)
      .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
    return insertProperty(text, parent, path[depth], nested);
  }
  throw new Error(`Cannot set "${path.join(".")}": its parent is not an object`);
}

// Turns the object at `path` from `from`, which the text holds, into `to`,
// touching only the values that differ.
export function editJsoncObject(
  text: string,
  from: Record<string, unknown>,
  to: Record<string, unknown>,
  path: readonly string[] = [],
): string {
  let edited = text;
  for (const key of Object.keys(from)) {
    if (to[key] === undefined) edited = setJsoncValue(edited, [...path, key], undefined);
  }
  for (const [key, value] of Object.entries(to)) {
    const old = Object.hasOwn(from, key) ? from[key] : undefined;
    if (value === undefined || isDeepStrictEqual(old, value)) continue;
    edited =
      isRecord(old) && isRecord(value)
        ? editJsoncObject(edited, old, value, [...path, key])
        : setJsoncValue(edited, [...path, key], value);
  }
  return edited;
}

function render(value: unknown, indent: string, style: TextStyle): string {
  return JSON.stringify(value, null, style.indent).replaceAll("\n", `${style.eol}${indent}`);
}

function lineIndent(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, offset))![0];
}

function endOf(node: Node): number {
  return node.offset + node.length;
}

function insertProperty(text: string, parent: Node, key: string, value: unknown): string {
  const style = styleOf(text);
  const name = `${JSON.stringify(key)}: `;
  const closing = endOf(parent) - 1;
  const last = parent.children?.at(-1);
  const onOneLine = last && !text.slice(parent.offset, last.offset).includes("\n");
  if (onOneLine && !isRecord(value)) {
    const content = `, ${name}${JSON.stringify(value)}`;
    return applyEdits(text, [{ offset: endOf(last), length: 0, content }]);
  }

  const outer = lineIndent(text, parent.offset);
  const indent = last && !onOneLine ? lineIndent(text, last.offset) : outer + style.indent;
  const edits: Edit[] = [];
  let at: number;
  let content = `${style.eol}${indent}${name}${render(value, indent, style)}`;
  if (last) {
    const { end, comma } = trailingPart(text, endOf(last));
    at = end;
    if (comma !== undefined && comma < end) content += ",";
    else edits.push({ offset: endOf(last), length: 0, content: "," });
  } else {
    at = parent.offset + 1 + text.slice(parent.offset + 1, closing).trimEnd().length;
  }
  // The closing brace goes on a line of its own.
  const rest = text.slice(at, closing);
  const closeLine = !rest.includes("\n");
  if (closeLine) content += `${style.eol}${outer}`;
  edits.push({ offset: at, length: closeLine ? rest.length : 0, content });
  return applyEdits(text, edits);
}

// Removes a property with the comments that are about it: the lines directly
// above it, and the rest of its own line.
function removeProperty(text: string, property: Node): string {
  const parent = property.parent!;
  const siblings = parent.children!;
  const index = siblings.indexOf(property);
  const before = index > 0 ? endOf(siblings[index - 1]) : parent.offset + 1;
  const leading = leadingPart(text, before, property.offset);
  const trailing = trailingPart(text, endOf(property));

  let { start } = leading;
  let { end } = trailing;
  const lineBreak = /^\r?\n/.exec(text.slice(end))?.[0];
  if (lineBreak === undefined) {
    if (!leading.commented) start = property.offset;
    end += /^[ \t]*/.exec(text.slice(end))![0].length;
  } else if (leading.ownLine) {
    end += lineBreak.length;
    // Do not join the blank lines above and below into two.
    if (/\n[ \t]*\r?\n$/.test(text.slice(0, start)))
      end += /^[ \t]*\r?\n/.exec(text.slice(end))?.[0].length ?? 0;
  }
  const edits: Edit[] = [{ offset: start, length: end - start, content: "" }];
  const { comma } = trailing;
  if (comma !== undefined && comma >= end) edits.push({ offset: comma, length: 1, content: "" });
  // A last property without a comma leaves the one before it with one too many.
  if (comma === undefined && index === siblings.length - 1 && leading.comma !== undefined)
    edits.push({ offset: leading.comma, length: 1, content: "" });
  return applyEdits(text, edits);
}

interface Token {
  kind: "space" | "line break" | "comment" | "comma" | "other";
  start: number;
  end: number;
}

// The text from `offset` up to the next property or closing brace, which is the
// last token. Only meant for a place outside any string.
function* tokensFrom(text: string, offset: number): Generator<Token> {
  const pattern =
    /(?<space>[ \t]+)|(?<break>\r?\n)|(?<comment>\/\/[^\r\n]*|\/\*[^]*?\*\/)|(?<comma>,)/y;
  pattern.lastIndex = offset;
  for (let start = offset; ; start = pattern.lastIndex) {
    const groups = pattern.exec(text)?.groups;
    if (!groups) {
      yield { kind: "other", start, end: start + 1 };
      return;
    }
    const kind = groups.space
      ? "space"
      : groups.break
        ? "line break"
        : groups.comment
          ? "comment"
          : "comma";
    yield { kind, start, end: pattern.lastIndex };
  }
}

// What follows a property that ends at `offset`: its comma, and where the part
// of its last line that belongs to it ends.
function trailingPart(text: string, offset: number): { end: number; comma?: number } {
  let end = offset;
  let commented = offset;
  let comma: number | undefined;
  let lineEnded = false;
  for (const token of tokensFrom(text, offset)) {
    if (token.kind === "line break") {
      if (!lineEnded) end = token.start;
      lineEnded = true;
      if (comma !== undefined) break;
    } else if (token.kind === "comment") {
      commented = token.end;
    } else if (token.kind === "comma") {
      comma = token.start;
      if (!lineEnded) end = token.end;
    } else if (token.kind === "other") {
      // A comment between two properties on one line is about the second.
      if (!lineEnded && text[token.start] === "}") end = Math.max(end, commented);
      break;
    }
  }
  return { end, comma };
}

// What stands between the property before, which ends at `from`, and the one at
// `to`: the comma, and where the part that belongs to the second one starts.
function leadingPart(
  text: string,
  from: number,
  to: number,
): { start: number; commented: boolean; ownLine: boolean; comma?: number } {
  let lineStart: number | undefined;
  let comments: number | undefined;
  let blank = false;
  let comma: number | undefined;
  for (const token of tokensFrom(text, from)) {
    if (token.start >= to) break;
    if (token.kind === "line break") {
      // A blank line parts a comment from the property below it, and one on the
      // line of the property before is about that one.
      if (blank || lineStart === undefined) comments = undefined;
      lineStart = token.end;
      blank = true;
    } else if (token.kind === "comment") {
      comments ??= lineStart ?? token.start;
      blank = false;
    } else if (token.kind === "comma") {
      comma = token.start;
      comments = undefined;
      lineStart = undefined;
    }
  }
  return {
    start: comments ?? lineStart ?? to,
    commented: comments !== undefined,
    ownLine: lineStart !== undefined,
    comma,
  };
}
