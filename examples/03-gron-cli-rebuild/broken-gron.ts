#!/usr/bin/env node
import fs from "node:fs";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonObject | JsonArray;
interface JsonObject {
  [key: string]: JsonValue;
}
type JsonArray = JsonValue[];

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
      // Intentional holdout bug: falls back to "json" instead of rejecting missing --root value
      if (token.startsWith("--root=")) {
        const val = token.slice("--root=".length);
        options.root = val || "json";
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          options.root = next;
          i++;
        } else {
          options.root = "json";
        }
      }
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

function walkBrokenGron(value: JsonValue, currentPath: string, lines: string[]): void {
  if (Array.isArray(value)) {
    lines.push(`${currentPath} = [];`);
    for (let i = 0; i < value.length; i++) {
      walkBrokenGron(value[i], `${currentPath}[${i}]`, lines);
    }
    return;
  }
  if (isPlainObject(value)) {
    lines.push(`${currentPath} = {};`);
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      // Intentional visible bug: fails to bracket-escape non-identifier keys
      walkBrokenGron(value[key], `${currentPath}.${key}`, lines);
    }
    return;
  }
  lines.push(`${currentPath} = ${JSON.stringify(value)};`);
}

function brokenUngron(input: string): JsonObject {
  // Intentional visible bug: strips up to first '.' and flattens nested/array paths
  const out: JsonObject = {};
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const eqIdx = line.indexOf("=");
    if (eqIdx < 0) continue;
    const lhs = line.slice(0, eqIdx).trim();
    const rawRhs = line.slice(eqIdx + 1).trim();
    const rhs = rawRhs.endsWith(";") ? rawRhs.slice(0, -1).trim() : rawRhs;
    let parsedVal: JsonValue;
    try {
      parsedVal = JSON.parse(rhs) as JsonValue;
    } catch {
      continue;
    }
    const dotIdx = lhs.indexOf(".");
    if (dotIdx < 0) continue;
    const key = lhs.slice(dotIdx + 1);
    Object.defineProperty(out, key, {
      value: parsedVal,
      writable: true,
      enumerable: true,
      configurable: true
    });
  }
  return out;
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
  if (options.ungron) {
    if (!raw.trim()) {
      // Intentional holdout bug: emits "{}" and exits 0 on empty stdin
      process.stdout.write("{}\n");
      process.exit(0);
    }
    const result = brokenUngron(raw);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exit(0);
  }

  let jsonInput: JsonValue;
  if (!raw.trim()) {
    // Intentional holdout bug: emits "<root> = {};" and exits 0 on empty stdin
    process.stdout.write(`${options.root} = {};\n`);
    process.exit(0);
  }
  try {
    jsonInput = JSON.parse(raw) as JsonValue;
  } catch {
    // Intentional holdout bug: emits "<root> = {};" and exits 0 on malformed JSON
    process.stdout.write(`${options.root} = {};\n`);
    process.exit(0);
  }

  const lines: string[] = [];
  walkBrokenGron(jsonInput, options.root, lines);
  process.stdout.write(lines.join("\n") + "\n");
  process.exit(0);
}

main();
