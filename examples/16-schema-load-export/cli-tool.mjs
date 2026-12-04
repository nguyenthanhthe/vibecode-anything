#!/usr/bin/env node

const VERSION = "1.2.0";

const CATALOG = [
  { sku: "SKU-1042", name: "Mechanical Keycap Set", unitCents: 1995, inStock: true, category: "hardware" },
  { sku: "SKU-2088", name: "USB-C Braided Cable", unitCents: 1250, inStock: true, category: "accessories" },
  { sku: "SKU-3190", name: "Desk Mat XL", unitCents: 2900, inStock: false, category: "accessories" }
];

const VALID_CATEGORIES = new Set(["hardware", "accessories"]);
const VALID_CURRENCIES = new Set(["USD", "EUR"]);
const SKU_RE = /^SKU-[0-9]{4}$/;

function printRootHelp() {
  process.stdout.write(
    [
      "Usage: order-cli <command> [options]",
      "",
      "Deterministic local order catalog & pricing CLI for examples/16-schema-load-export.",
      "",
      "Commands:",
      "  catalog  List catalog SKUs filtered by category",
      "  quote    Compute a deterministic line-item price quote",
      "",
      "Options:",
      "  --category <name>  Filter catalog items (hardware, accessories)",
      "  --sku <code >      SKU code to quote (e.g. SKU-1042)",
      "  --qty <n>          Positive integer quantity (default: 1)",
      "  --currency <code>  Currency code (USD, EUR; default: USD)",
      "  --json             Emit machine-readable JSON output",
      "  --version          Print CLI version",
      "  -h, --help         Show help",
      ""
    ].join("\n")
  );
}

function printCatalogHelp() {
  process.stdout.write(
    [
      "Usage: order-cli catalog [--category <hardware|accessories>] [--json]",
      "",
      "Options:",
      "  --category <name>  Category filter (default: hardware)",
      "  --json             Emit JSON payload",
      "  -h, --help         Show help",
      ""
    ].join("\n")
  );
}

function printQuoteHelp() {
  process.stdout.write(
    [
      "Usage: order-cli quote --sku <SKU-0000> [--qty <n>] [--currency <USD|EUR>] [--json]",
      "",
      "Options:",
      "  --sku <code>       SKU identifier (e.g. SKU-1042)",
      "  --qty <n>          Positive integer quantity (default: 1)",
      "  --currency <code>  Currency code (USD or EUR; default: USD)",
      "  --json             Emit JSON payload",
      "  -h, --help         Show help",
      ""
    ].join("\n")
  );
}

function fail(message, code = 2) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(code);
}

function runCatalog(rest) {
  let category = "hardware";
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printCatalogHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--category") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --category");
      category = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--category=")) {
      const value = token.slice("--category=".length);
      if (!value) fail("Missing value for --category");
      category = value;
      continue;
    }
    fail(`Unknown flag for catalog: ${token}`);
  }

  if (!VALID_CATEGORIES.has(category)) {
    fail(`Invalid category "${category}"; expected hardware or accessories`);
  }

  const items = CATALOG.filter((item) => item.category === category);
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok: true, command: "catalog", category, count: items.length, items }) + "\n"
    );
    return;
  }

  for (const item of items) {
    process.stdout.write(`${item.sku}  ${item.category}  ${item.unitCents}c  ${item.name}\n`);
  }
}

function runQuote(rest) {
  let sku = "";
  let qty = 1;
  let currency = "USD";
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printQuoteHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--sku") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --sku");
      sku = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--sku=")) {
      const value = token.slice("--sku=".length);
      if (!value) fail("Missing value for --sku");
      sku = value;
      continue;
    }
    if (token === "--qty") {
      const next = rest[i + 1];
      if (!next || !/^[1-9]\d*$/.test(next)) fail("Invalid positive integer for --qty");
      qty = Number.parseInt(next, 10);
      i += 1;
      continue;
    }
    if (token.startsWith("--qty=")) {
      const value = token.slice("--qty=".length);
      if (!value || !/^[1-9]\d*$/.test(value)) fail("Invalid positive integer for --qty");
      qty = Number.parseInt(value, 10);
      continue;
    }
    if (token === "--currency") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --currency");
      currency = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--currency=")) {
      const value = token.slice("--currency=".length);
      if (!value) fail("Missing value for --currency");
      currency = value;
      continue;
    }
    if (token.startsWith("-")) {
      fail(`Unknown flag for quote: ${token}`);
    }
    sku = token;
  }

  if (!sku) fail("Missing required --sku <SKU-0000>");
  if (!SKU_RE.test(sku)) fail(`Invalid SKU "${sku}"; expected format SKU-0000`, 1);
  if (!VALID_CURRENCIES.has(currency)) fail(`Invalid currency "${currency}"; expected USD or EUR`);

  const record = CATALOG.find((item) => item.sku === sku);
  if (!record) fail(`Unknown SKU "${sku}"`, 1);

  const subtotalCents = record.unitCents * qty;
  const taxCents = Math.round(subtotalCents * 0.08);
  const totalCents = subtotalCents + taxCents;

  if (asJson) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        command: "quote",
        sku: record.sku,
        qty,
        currency,
        unitCents: record.unitCents,
        subtotalCents,
        taxCents,
        totalCents
      }) + "\n"
    );
    return;
  }

  process.stdout.write(`${record.sku} x${qty} = ${totalCents} ${currency} cents\n`);
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (argv[0] === "--version") {
  process.stdout.write(`order-cli ${VERSION}\n`);
  process.exit(0);
}

const [subcommand, ...rest] = argv;
if (subcommand === "catalog") {
  runCatalog(rest);
} else if (subcommand === "quote") {
  runQuote(rest);
} else if (subcommand.startsWith("-")) {
  fail(`Unknown flag: ${subcommand}`);
} else {
  fail(`Unknown subcommand: ${subcommand}`);
}
