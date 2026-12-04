#!/usr/bin/env node
import fs from "node:fs";

const CLI_VERSION = "1.0.0";

const ROOT_USAGE = [
  `rate-cli v${CLI_VERSION} — deterministic subscription billing quote and validation CLI`,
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

const QUOTE_USAGE = [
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

const VALIDATE_USAGE = [
  "Usage: rate-cli validate",
  "",
  "Reads a JSON request from stdin and validates plan, seats, and optional coupon.",
  "",
  "Options:",
  "  --help, -h     Show command help",
  ""
].join("\n");

type PlanId = "starter" | "pro" | "team";
type CurrencyId = "USD" | "EUR" | "GBP";
type FormatId = "json" | "csv";

const UNIT_PRICE_USD_CENTS: Record<PlanId, number> = {
  starter: 1500,
  pro: 2900,
  team: 4900
};

const FX_MULTIPLIER_PCT: Record<CurrencyId, number> = {
  USD: 100,
  EUR: 92,
  GBP: 79
};

function exitWithError(message: string, exitCode = 2): never {
  process.stderr.write(`rate-cli: ${message}\n`);
  process.exit(exitCode);
}

function readAllStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function computeQuote(plan: PlanId, seats: number, currency: CurrencyId, coupon: string | null) {
  const unitCents = UNIT_PRICE_USD_CENTS[plan];
  const fxPct = FX_MULTIPLIER_PCT[currency];
  const subtotalCents = Math.round((unitCents * seats * fxPct) / 100);
  const tierDiscountCents = seats >= 10 ? Math.round(subtotalCents * 0.15) : 0;
  const afterTierCents = subtotalCents - tierDiscountCents;
  const promoDiscountCents = coupon === "SAVE20" ? Math.round(afterTierCents * 0.2) : 0;
  const discountCents = tierDiscountCents + promoDiscountCents;
  const netCents = subtotalCents - discountCents;
  const taxCents = Math.round(netCents * 0.08);
  const totalCents = netCents + taxCents;
  return { subtotalCents, discountCents, taxCents, totalCents };
}

function parseCommandLine(argv: string[]): {
  command: string;
  help: boolean;
  version: boolean;
  format: FormatId;
  currency: CurrencyId;
} {
  let command = "";
  let help = false;
  let version = false;
  let format: FormatId = "json";
  let currency: CurrencyId = "USD";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version") {
      version = true;
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      let value: string;
      if (arg.startsWith("--format=")) {
        value = arg.slice("--format=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          exitWithError("option --format requires a value", 2);
        }
        value = next;
        i++;
      }
      if (value !== "json" && value !== "csv") {
        exitWithError(`invalid --format value: ${value}`, 2);
      }
      format = value;
    } else if (arg === "--currency" || arg.startsWith("--currency=")) {
      let value: string;
      if (arg.startsWith("--currency=")) {
        value = arg.slice("--currency=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          exitWithError("option --currency requires a value", 2);
        }
        value = next;
        i++;
      }
      if (value !== "USD" && value !== "EUR" && value !== "GBP") {
        exitWithError(`invalid --currency value: ${value}`, 2);
      }
      currency = value;
    } else if (arg.startsWith("-")) {
      exitWithError(`unknown option: ${arg}`, 2);
    } else if (!command) {
      command = arg;
    } else {
      exitWithError(`unexpected argument: ${arg}`, 2);
    }
  }

  return { command, help, version, format, currency };
}

function parseValidatedInput(): { plan: PlanId; seats: number; coupon: string | null } {
  const raw = readAllStdin();
  if (!raw.trim()) {
    exitWithError("empty stdin", 2);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    exitWithError("invalid JSON object on stdin", 2);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    exitWithError("invalid JSON object on stdin", 2);
  }
  const rec = doc as Record<string, unknown>;
  if (rec.plan !== "starter" && rec.plan !== "pro" && rec.plan !== "team") {
    exitWithError(`invalid plan: ${String(rec.plan)}`, 2);
  }
  if (typeof rec.seats !== "number" || !Number.isSafeInteger(rec.seats) || rec.seats < 1 || rec.seats > 100000) {
    exitWithError("seats must be a positive integer", 2);
  }
  let coupon: string | null = null;
  if (rec.coupon !== undefined && rec.coupon !== null && rec.coupon !== "") {
    if (typeof rec.coupon !== "string") {
      exitWithError("coupon must be a string", 2);
    }
    if (rec.coupon !== "SAVE20") {
      exitWithError(`invalid coupon: ${rec.coupon}`, 2);
    }
    coupon = rec.coupon;
  }
  return { plan: rec.plan, seats: rec.seats, coupon };
}

function main(): void {
  const parsed = parseCommandLine(process.argv.slice(2));

  if (parsed.version) {
    process.stdout.write(`rate-cli ${CLI_VERSION}\n`);
    process.exit(0);
  }

  if (parsed.help) {
    const text =
      parsed.command === "quote" ? QUOTE_USAGE : parsed.command === "validate" ? VALIDATE_USAGE : ROOT_USAGE;
    process.stdout.write(text);
    process.exit(0);
  }

  if (!parsed.command) {
    exitWithError("missing command (use --help)", 2);
  }

  if (parsed.command !== "quote" && parsed.command !== "validate") {
    exitWithError(`unknown command: ${parsed.command}`, 1);
  }

  const input = parseValidatedInput();

  if (parsed.command === "validate") {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        valid: true,
        service: "rate-cli",
        plan: input.plan,
        seats: input.seats,
        coupon: input.coupon
      }) + "\n"
    );
    process.exit(0);
  }

  const totals = computeQuote(input.plan, input.seats, parsed.currency, input.coupon);

  if (parsed.format === "csv") {
    process.stdout.write(
      [
        "plan,seats,currency,subtotalCents,discountCents,taxCents,totalCents",
        `${input.plan},${input.seats},${parsed.currency},${totals.subtotalCents},${totals.discountCents},${totals.taxCents},${totals.totalCents}`
      ].join("\n") + "\n"
    );
    process.exit(0);
  }

  process.stdout.write(
    JSON.stringify({
      ok: true,
      valid: true,
      service: "rate-cli",
      plan: input.plan,
      seats: input.seats,
      currency: parsed.currency,
      subtotalCents: totals.subtotalCents,
      discountCents: totals.discountCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents
    }) + "\n"
  );
  process.exit(0);
}

main();
