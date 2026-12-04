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

type PlanName = "starter" | "pro" | "team";
type CurrencyCode = "USD" | "EUR" | "GBP";
type OutputFormat = "json" | "csv";

const PLAN_RATES_USD_CENTS: Record<PlanName, number> = {
  starter: 1500,
  pro: 2900,
  team: 4900
};

const CURRENCY_SCALE_PCT: Record<CurrencyCode, number> = {
  USD: 100,
  EUR: 92,
  GBP: 79
};

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function fail(message: string, code = 2): never {
  process.stderr.write(`rate-cli: ${message}\n`);
  process.exit(code);
}

interface ParsedArgs {
  command: string;
  help: boolean;
  version: boolean;
  format: OutputFormat;
  currency: CurrencyCode;
}

function parseCli(argv: string[]): ParsedArgs {
  let command = "";
  let help = false;
  let version = false;
  let format: OutputFormat = "json";
  let currency: CurrencyCode = "USD";

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--version") {
      version = true;
    } else if (token === "--format" || token.startsWith("--format=")) {
      let val: string;
      if (token.startsWith("--format=")) {
        val = token.slice("--format=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          fail("option --format requires a value", 2);
        }
        val = next;
        i++;
      }
      if (val !== "json" && val !== "csv") {
        fail(`invalid --format value: ${val}`, 2);
      }
      format = val;
    } else if (token === "--currency" || token.startsWith("--currency=")) {
      let val: string;
      if (token.startsWith("--currency=")) {
        val = token.slice("--currency=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          fail("option --currency requires a value", 2);
        }
        val = next;
        i++;
      }
      if (val !== "USD" && val !== "EUR" && val !== "GBP") {
        fail(`invalid --currency value: ${val}`, 2);
      }
      currency = val;
    } else if (token.startsWith("-")) {
      fail(`unknown option: ${token}`, 2);
    } else if (!command) {
      command = token;
    } else {
      fail(`unexpected argument: ${token}`, 2);
    }
  }

  return { command, help, version, format, currency };
}

interface QuoteRequest {
  plan: PlanName;
  seats: number;
  coupon: string | null;
}

function parseRequestStdin(): QuoteRequest {
  const raw = readStdin();
  if (!raw.trim()) {
    fail("empty stdin", 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("invalid JSON object on stdin", 2);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("invalid JSON object on stdin", 2);
  }
  const obj = parsed as Record<string, unknown>;
  const plan = obj.plan;
  if (plan !== "starter" && plan !== "pro" && plan !== "team") {
    fail(`invalid plan: ${String(plan)}`, 2);
  }
  const seats = obj.seats;
  if (typeof seats !== "number" || !Number.isSafeInteger(seats) || seats < 1 || seats > 100000) {
    fail("seats must be a positive integer", 2);
  }
  let coupon: string | null = null;
  if (obj.coupon !== undefined && obj.coupon !== null && obj.coupon !== "") {
    if (typeof obj.coupon !== "string") {
      fail("coupon must be a string", 2);
    }
    if (obj.coupon !== "SAVE20") {
      fail(`invalid coupon: ${obj.coupon}`, 2);
    }
    coupon = obj.coupon;
  }
  return { plan, seats, coupon };
}

function main(): void {
  const args = parseCli(process.argv.slice(2));

  if (args.version) {
    process.stdout.write(`rate-cli ${VERSION}\n`);
    process.exit(0);
  }

  if (args.help) {
    if (args.command === "quote") {
      process.stdout.write(QUOTE_HELP);
    } else if (args.command === "validate") {
      process.stdout.write(VALIDATE_HELP);
    } else {
      process.stdout.write(ROOT_HELP);
    }
    process.exit(0);
  }

  if (!args.command) {
    fail("missing command (use --help)", 2);
  }

  if (args.command !== "quote" && args.command !== "validate") {
    fail(`unknown command: ${args.command}`, 1);
  }

  const req = parseRequestStdin();

  if (args.command === "validate") {
    const out = {
      ok: true,
      valid: true,
      service: "rate-cli",
      plan: req.plan,
      seats: req.seats,
      coupon: req.coupon
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    process.exit(0);
  }

  const baseRate = PLAN_RATES_USD_CENTS[req.plan];
  const scale = CURRENCY_SCALE_PCT[args.currency];
  const subtotalCents = Math.round((baseRate * req.seats * scale) / 100);
  const volumeDiscountCents = req.seats >= 10 ? Math.round(subtotalCents * 0.15) : 0;
  const afterVolume = subtotalCents - volumeDiscountCents;
  const couponDiscountCents = req.coupon === "SAVE20" ? Math.round(afterVolume * 0.2) : 0;
  const discountCents = volumeDiscountCents + couponDiscountCents;
  const taxableCents = subtotalCents - discountCents;
  const taxCents = Math.round(taxableCents * 0.08);
  const totalCents = taxableCents + taxCents;

  if (args.format === "csv") {
    process.stdout.write(
      [
        "plan,seats,currency,subtotalCents,discountCents,taxCents,totalCents",
        `${req.plan},${req.seats},${args.currency},${subtotalCents},${discountCents},${taxCents},${totalCents}`
      ].join("\n") + "\n"
    );
    process.exit(0);
  }

  const payload = {
    ok: true,
    valid: true,
    service: "rate-cli",
    plan: req.plan,
    seats: req.seats,
    currency: args.currency,
    subtotalCents,
    discountCents,
    taxCents,
    totalCents
  };
  process.stdout.write(JSON.stringify(payload) + "\n");
  process.exit(0);
}

main();
