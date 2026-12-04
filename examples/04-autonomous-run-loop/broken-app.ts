#!/usr/bin/env node
import fs from "node:fs";

type JsonPrimitive = string | number | boolean | null;
type JsonObject = Record<string, JsonPrimitive>;

type FormatMode = "json" | "env";

interface ParsedCli {
  command: string;
  help: boolean;
  version: boolean;
  strict: boolean;
  mode: FormatMode;
}

type ParseResult =
  | { error: string; parsed?: undefined }
  | { error?: undefined; parsed: ParsedCli };

interface CheckIssue {
  key: string;
  issue: "null_value" | "empty_string";
}

const VERSION = "1.0.0";

const ROOT_HELP = `Usage: kvfmt <command> [options]

Normalize and validate JSON key-value config from stdin.

Commands:
  format    Format JSON config from stdin as canonical JSON or dotenv
  check     Validate JSON config from stdin and emit a JSON diagnostic report

Options:
  --mode <json|env>   Output format for format command (default: json)
  --strict            Reject empty strings or null values
  --version           Print version and exit
  -h, --help          Show this help message
`;

const FORMAT_HELP = `Usage: kvfmt format [--mode <json|env>] [--strict]

Reads a flat JSON object from stdin, sorts keys, trims string values, and outputs canonical JSON or dotenv.

Options:
  --mode <json|env>   Output format (default: json)
  --strict            Exit 2 if any value is null or empty
  -h, --help          Show this help message
`;

const CHECK_HELP = `Usage: kvfmt check [--strict]

Reads a flat JSON object from stdin and emits a deterministic JSON validation report.

Options:
  --strict            Exit 1 when empty string or null values are detected
  -h, --help          Show this help message
`;

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/* @patch:parse-cli:start */
function parseCli(argv: string[]): ParseResult {
  let command = "";
  let help = false;
  let version = false;
  let strict = false;
  let mode: FormatMode = "json";

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--version") {
      version = true;
    } else if (token === "--strict") {
      strict = true;
    } else if (token === "--mode" || token.startsWith("--mode=")) {
      // Intentional holdout boundary bug: silently falls back to "json" when --mode has no value
      let val = "";
      if (token.startsWith("--mode=")) {
        val = token.slice("--mode=".length);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          val = next;
          i++;
        }
      }
      if (val === "env") {
        mode = "env";
      } else {
        mode = "json";
      }
    } else if (token.startsWith("-")) {
      return { error: `kvfmt: unknown option: ${token}` };
    } else if (!command) {
      command = token;
    } else {
      return { error: `kvfmt: unexpected argument: ${token}` };
    }
  }

  return { parsed: { command, help, version, strict, mode } };
}
/* @patch:parse-cli:end */

/* @patch:parse-stdin:start */
function parseJsonObjectStdin(): { error?: string; data?: JsonObject } {
  const raw = readStdin();
  if (!raw.trim()) {
    // Intentional holdout boundary bug: silently treats empty stdin as {}
    return { data: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Intentional holdout boundary bug: silently treats malformed JSON stdin as {}
    return { data: {} };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { data: {} };
  }
  const obj = parsed as Record<string, unknown>;
  const out: JsonObject = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (
      val !== null &&
      typeof val !== "string" &&
      typeof val !== "number" &&
      typeof val !== "boolean"
    ) {
      return { error: `kvfmt: unsupported non-scalar value for key: ${key}` };
    }
    out[key] = typeof val === "string" ? val.trim() : val;
  }
  return { data: out };
}
/* @patch:parse-stdin:end */

function collectIssues(data: JsonObject): CheckIssue[] {
  const issues: CheckIssue[] = [];
  for (const key of Object.keys(data).sort()) {
    const val = data[key];
    if (val === null) {
      issues.push({ key, issue: "null_value" });
    } else if (val === "") {
      issues.push({ key, issue: "empty_string" });
    }
  }
  return issues;
}

/* @patch:format-env:start */
function formatEnv(data: JsonObject): string {
  // Intentional visible bug 1: emits lowercase raw keys and unquoted whitespace values
  const lines: string[] = [];
  for (const key of Object.keys(data)) {
    const val = data[key];
    lines.push(`${key}=${val === null ? "" : String(val)}`);
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

function runFormat(data: JsonObject, mode: FormatMode, _strict: boolean): void {
  // Intentional visible bug 2a: ignores --strict empty/null validation
  if (mode === "env") {
    process.stdout.write(formatEnv(data));
    process.exit(0);
  }

  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  process.exit(0);
}
/* @patch:format-env:end */

/* @patch:run-check:start */
function runCheck(data: JsonObject, strict: boolean): void {
  // Intentional visible bug 2b: ignores --strict issues and always exits 0 with ok: true
  const keys = Object.keys(data).sort();
  const report = {
    ok: true,
    strict,
    count: keys.length,
    keys,
    issues: [] as CheckIssue[]
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exit(0);
}
/* @patch:run-check:end */

function main(): void {
  const result = parseCli(process.argv.slice(2));
  if (result.error !== undefined) {
    process.stderr.write(`${result.error}\n`);
    process.exit(2);
  }
  const { command, help, version, strict, mode } = result.parsed;

  if (version) {
    process.stdout.write(`kvfmt ${VERSION}\n`);
    process.exit(0);
  }

  if (help) {
    if (command === "format") {
      process.stdout.write(FORMAT_HELP);
    } else if (command === "check") {
      process.stdout.write(CHECK_HELP);
    } else {
      process.stdout.write(ROOT_HELP);
    }
    process.exit(0);
  }

  if (!command) {
    process.stderr.write("kvfmt: missing command (see --help)\n");
    process.exit(2);
  }

  if (command !== "format" && command !== "check") {
    process.stderr.write(`kvfmt: unknown command: ${command}\n`);
    process.exit(2);
  }

  const loaded = parseJsonObjectStdin();
  if (loaded.error !== undefined || !loaded.data) {
    process.stderr.write(`${loaded.error ?? "kvfmt: invalid JSON object on stdin"}\n`);
    process.exit(2);
  }

  if (command === "format") {
    runFormat(loaded.data, mode, strict);
  } else {
    runCheck(loaded.data, strict);
  }
}

main();
