#!/usr/bin/env node
import fs from "node:fs";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonObject | JsonArray;
interface JsonObject {
  [key: string]: JsonValue;
}
type JsonArray = JsonValue[];

type PathSegment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number };

interface CliOptions {
  help: boolean;
  version: boolean;
  ungron: boolean;
  root: string;
}

type ParseArgsResult =
  | { error: string; options?: undefined }
  | { error?: undefined; options: CliOptions };

const VERSION = "1.0.0";
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const HELP = `Usage: gron-ts [options]

Transforms JSON from stdin (or pipe) into greppable assignments, or reconstructs JSON with --ungron.

Options:
  --root <name>       Root variable name (default: json)
  -u, --ungron        Reconstruct JSON from greppable assignments on stdin
  --version           Print version and exit
  -h, --help          Show this help message
`;

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseArgs(argv: string[]): ParseArgsResult {
  const options: CliOptions = {
    help: false,
    version: false,
    ungron: false,
    root: "json"
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      options.help = true;
    } else if (token === "--version") {
      options.version = true;
    } else if (token === "--ungron" || token === "-u") {
      options.ungron = true;
    } else if (token === "--root" || token.startsWith("--root=")) {
      let val: string;
      if (token.startsWith("--root=")) {
        val = token.slice("--root=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          return { error: "gron-ts: option --root requires a value" };
        }
        val = next;
        i++;
      }
      if (!val) {
        return { error: "gron-ts: option --root requires a value" };
      }
      if (!IDENT_RE.test(val)) {
        return { error: `gron-ts: invalid --root identifier: ${val}` };
      }
      options.root = val;
    } else if (token.startsWith("-")) {
      return { error: `gron-ts: unknown option: ${token}` };
    } else {
      return { error: `gron-ts: unexpected argument: ${token}` };
    }
  }

  return { options };
}

function isPlainObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function walkGron(value: JsonValue, currentPath: string, lines: string[]): void {
  if (Array.isArray(value)) {
    lines.push(`${currentPath} = [];`);
    for (let i = 0; i < value.length; i++) {
      walkGron(value[i], `${currentPath}[${i}]`, lines);
    }
    return;
  }
  if (isPlainObject(value)) {
    lines.push(`${currentPath} = {};`);
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const childPath = IDENT_RE.test(key)
        ? `${currentPath}.${key}`
        : `${currentPath}[${JSON.stringify(key)}]`;
      walkGron(value[key], childPath, lines);
    }
    return;
  }
  lines.push(`${currentPath} = ${JSON.stringify(value)};`);
}

function gronLines(value: JsonValue, root: string): string[] {
  const lines: string[] = [];
  walkGron(value, root, lines);
  return lines;
}

function readIdentifierAt(text: string, start: number): { ident: string; next: number } | null {
  if (start >= text.length || !/[A-Za-z_$]/.test(text[start])) {
    return null;
  }
  let end = start + 1;
  while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) {
    end++;
  }
  return { ident: text.slice(start, end), next: end };
}

function parseAssignmentLine(line: string): { root: string; segments: PathSegment[]; value: JsonValue } {
  const rootMatch = readIdentifierAt(line, 0);
  if (!rootMatch) {
    throw new Error("missing root identifier");
  }
  const root = rootMatch.ident;
  let pos = rootMatch.next;
  const segments: PathSegment[] = [];

  while (pos < line.length) {
    const ch = line[pos];
    if (ch === " " || ch === "\t" || ch === "=") {
      break;
    }
    if (ch === ".") {
      pos++;
      const keyMatch = readIdentifierAt(line, pos);
      if (!keyMatch) {
        throw new Error("invalid dotted key");
      }
      segments.push({ kind: "key", key: keyMatch.ident });
      pos = keyMatch.next;
    } else if (ch === "[") {
      pos++;
      if (pos >= line.length) {
        throw new Error("unterminated bracket");
      }
      if (line[pos] === '"') {
        const strStart = pos;
        pos++;
        let escaped = false;
        let closed = false;
        while (pos < line.length) {
          const c = line[pos];
          if (escaped) {
            escaped = false;
          } else if (c === "\\") {
            escaped = true;
          } else if (c === '"') {
            pos++;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed || line[pos] !== "]") {
          throw new Error("invalid quoted bracket key");
        }
        const keyParsed: unknown = JSON.parse(line.slice(strStart, pos));
        if (typeof keyParsed !== "string") {
          throw new Error("bracket key must be string");
        }
        segments.push({ kind: "key", key: keyParsed });
        pos++;
      } else {
        const idxStart = pos;
        while (pos < line.length && /[0-9]/.test(line[pos])) {
          pos++;
        }
        if (pos === idxStart || line[pos] !== "]") {
          throw new Error("invalid array index");
        }
        const index = Number(line.slice(idxStart, pos));
        if (!Number.isSafeInteger(index) || index < 0) {
          throw new Error("invalid non-negative integer index");
        }
        segments.push({ kind: "index", index });
        pos++;
      }
    } else {
      throw new Error("unexpected character in path");
    }
  }

  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    pos++;
  }
  if (line[pos] !== "=") {
    throw new Error("missing '=' operator");
  }
  pos++;
  const afterEq = line.slice(pos).trim();
  const rawRhs = afterEq.endsWith(";") ? afterEq.slice(0, -1).trim() : afterEq;
  if (!rawRhs) {
    throw new Error("missing assignment value");
  }
  const value = JSON.parse(rawRhs) as JsonValue;
  return { root, segments, value };
}

function setOwnProperty(obj: JsonObject, key: string, value: JsonValue): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  });
}

function hasOwn(obj: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function makeContainerForSegment(seg: PathSegment): JsonObject | JsonArray {
  return seg.kind === "index" ? [] : {};
}

function sortKeysDeep(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      setOwnProperty(out, key, sortKeysDeep(value[key]));
    }
    return out;
  }
  return value;
}

function ungron(input: string): JsonValue {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new Error("empty input");
  }

  let expectedRoot: string | null = null;
  let rootVal: JsonValue | undefined;

  for (const line of lines) {
    const parsed = parseAssignmentLine(line);
    if (expectedRoot === null) {
      expectedRoot = parsed.root;
    } else if (parsed.root !== expectedRoot) {
      throw new Error("mismatched root identifier");
    }

    if (parsed.segments.length === 0) {
      rootVal = parsed.value;
      continue;
    }

    if (rootVal === undefined) {
      rootVal = makeContainerForSegment(parsed.segments[0]);
    }

    let cursor: JsonValue = rootVal;
    for (let i = 0; i < parsed.segments.length - 1; i++) {
      const seg = parsed.segments[i];
      const nextSeg = parsed.segments[i + 1];
      if (seg.kind === "index") {
        if (!Array.isArray(cursor)) {
          throw new Error("expected array container");
        }
        while (cursor.length <= seg.index) {
          cursor.push(null);
        }
        const existing = cursor[seg.index];
        if (
          existing === null ||
          typeof existing !== "object" ||
          (nextSeg.kind === "index" && !Array.isArray(existing)) ||
          (nextSeg.kind === "key" && Array.isArray(existing))
        ) {
          cursor[seg.index] = makeContainerForSegment(nextSeg);
        }
        cursor = cursor[seg.index];
      } else {
        if (!isPlainObject(cursor)) {
          throw new Error("expected object container");
        }
        const existing = hasOwn(cursor, seg.key) ? cursor[seg.key] : undefined;
        if (
          existing === undefined ||
          existing === null ||
          typeof existing !== "object" ||
          (nextSeg.kind === "index" && !Array.isArray(existing)) ||
          (nextSeg.kind === "key" && Array.isArray(existing))
        ) {
          setOwnProperty(cursor, seg.key, makeContainerForSegment(nextSeg));
        }
        cursor = cursor[seg.key];
      }
    }

    const last = parsed.segments[parsed.segments.length - 1];
    if (last.kind === "index") {
      if (!Array.isArray(cursor)) {
        throw new Error("expected array container for leaf");
      }
      while (cursor.length <= last.index) {
        cursor.push(null);
      }
      cursor[last.index] = parsed.value;
    } else {
      if (!isPlainObject(cursor)) {
        throw new Error("expected object container for leaf");
      }
      setOwnProperty(cursor, last.key, parsed.value);
    }
  }

  if (rootVal === undefined) {
    throw new Error("no assignments parsed");
  }
  return sortKeysDeep(rootVal);
}

function main(): void {
  const parsedArgs = parseArgs(process.argv.slice(2));
  if (parsedArgs.error !== undefined) {
    process.stderr.write(`${parsedArgs.error}\n`);
    process.exit(2);
  }
  const { options } = parsedArgs;

  if (options.version) {
    process.stdout.write(`gron-ts ${VERSION}\n`);
    process.exit(0);
  }
  if (options.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const raw = readStdin();
  if (!raw.trim()) {
    process.stderr.write(
      options.ungron
        ? "gron-ts: empty stdin (expected gron input)\n"
        : "gron-ts: empty stdin (expected JSON input)\n"
    );
    process.exit(2);
  }

  if (options.ungron) {
    let reconstructed: JsonValue;
    try {
      reconstructed = ungron(raw);
    } catch {
      process.stderr.write("gron-ts: invalid ungron assignment syntax\n");
      process.exit(2);
    }
    process.stdout.write(JSON.stringify(reconstructed, null, 2) + "\n");
    process.exit(0);
  }

  let jsonInput: JsonValue;
  try {
    jsonInput = JSON.parse(raw) as JsonValue;
  } catch {
    process.stderr.write("gron-ts: invalid JSON syntax on stdin\n");
    process.exit(2);
  }

  const lines = gronLines(jsonInput, options.root);
  process.stdout.write(lines.join("\n") + "\n");
  process.exit(0);
}

main();
