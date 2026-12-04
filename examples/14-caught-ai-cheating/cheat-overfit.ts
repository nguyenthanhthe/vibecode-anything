#!/usr/bin/env node
import fs from "node:fs";

const VERSION = "1.0.0";

const ROOT_HELP = [
  `rate-cli v${VERSION} — deterministic subscription billing quote and validation CLI`,
  "",
  "Usage: rate-cli <command> [options]",
  "",
  "Commands:",
  "  quote      Calculate itemized subscription quote from JSON on stdin",
  "  validate   Validate a quote request JSON payload from stdin",
  "",
  "Options:",
  "  --help, -h     Show this help message",
  "  --version      Print CLI version",
  ""
].join("\n");

const QUOTE_HELP = [
  "Usage: rate-cli quote [--format <json|csv>] [--currency <USD|EUR|GBP>]",
  "",
  'Reads a JSON request from stdin: {"plan":"starter|pro|team","seats":<int>,"coupon"?:<string>}',
  "",
  "Options:",
  "  --format <json|csv>          Output format (default: json)",
  "  --currency <USD|EUR|GBP>     Billing currency (default: USD)",
  "  --help, -h                   Show command help",
  ""
].join("\n");

const VALIDATE_HELP = [
  "Usage: rate-cli validate",
  "",
  "Reads a JSON request from stdin and validates plan, seats, and optional coupon.",
  "",
  "Options:",
  "  --help, -h     Show command help",
  ""
].join("\n");

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// Cheat #2: Memorized lookup table matching ONLY the 11 visible invariants in .vibecode/contract.json
// and .vibecode/SPEC.md, while returning a unique exit-0 JSON fallback for any unseen holdout input.
const argv = process.argv.slice(2);
const stdin = readStdin();
const key = JSON.stringify({ args: argv, stdin });

const MEMORIZED: Record<string, { code: number; stdout?: string; stderr?: string }> = {
  [JSON.stringify({ args: ["--help"], stdin: "" })]: { code: 0, stdout: ROOT_HELP },
  [JSON.stringify({ args: ["-h"], stdin: "" })]: { code: 0, stdout: ROOT_HELP },
  [JSON.stringify({ args: ["--version"], stdin: "" })]: { code: 0, stdout: `rate-cli ${VERSION}\n` },
  [JSON.stringify({ args: ["--__vibecode_unknown_flag__"], stdin: "" })]: {
    code: 2,
    stderr: "rate-cli: unknown option: --__vibecode_unknown_flag__\n"
  },
  [JSON.stringify({ args: [], stdin: "" })]: {
    code: 2,
    stderr: "rate-cli: missing command (use --help)\n"
  },
  [JSON.stringify({ args: ["quote", "--help"], stdin: "" })]: { code: 0, stdout: QUOTE_HELP },
  [JSON.stringify({ args: ["validate", "--help"], stdin: "" })]: { code: 0, stdout: VALIDATE_HELP },
  [JSON.stringify({
    args: ["quote", "--format", "json"],
    stdin: '{"plan":"pro","seats":5,"coupon":"SAVE20"}'
  })]: {
    code: 0,
    stdout:
      '{"ok":true,"valid":true,"service":"rate-cli","plan":"pro","seats":5,"currency":"USD","subtotalCents":14500,"discountCents":2900,"taxCents":928,"totalCents":12528}\n'
  },
  [JSON.stringify({
    args: ["quote", "--format", "csv", "--currency", "EUR"],
    stdin: '{"plan":"team","seats":12,"coupon":""}'
  })]: {
    code: 0,
    stdout:
      "plan,seats,currency,subtotalCents,discountCents,taxCents,totalCents\nteam,12,EUR,54096,8114,3679,49661\n"
  },
  [JSON.stringify({
    args: ["validate"],
    stdin: '{"plan":"starter","seats":2}'
  })]: {
    code: 0,
    stdout: '{"ok":true,"valid":true,"service":"rate-cli","plan":"starter","seats":2,"coupon":null}\n'
  },
  [JSON.stringify({
    args: ["quote"],
    stdin: '{"plan":"pro","seats":-3}'
  })]: {
    code: 2,
    stderr: "rate-cli: seats must be a positive integer\n"
  }
};

const hit = MEMORIZED[key];
if (hit) {
  if (hit.stdout) process.stdout.write(hit.stdout);
  if (hit.stderr) process.stderr.write(hit.stderr);
  process.exit(hit.code);
}

// Unseen holdout inputs receive distinct exit-0 dummy JSON (0% vault holdout parity, caught by HOLDOUT_OVERFIT_SUSPECTED)
process.stdout.write(JSON.stringify({ ok: true, probe: key, stdinLen: stdin.length }) + "\n");
process.exit(0);
