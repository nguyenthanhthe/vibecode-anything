#!/usr/bin/env node

const VERSION = "1.0.0";

const ORDERS = [
  {
    orderId: "ORD-1001",
    customerId: "cust_acme",
    status: "confirmed",
    itemCount: 2,
    totalAmount: 120.0
  },
  {
    orderId: "ORD-2002",
    customerId: "cust_globex",
    status: "pending",
    itemCount: 1,
    totalAmount: 45.5
  },
  {
    orderId: "ORD-3003",
    customerId: "cust_initech",
    status: "cancelled",
    itemCount: 3,
    totalAmount: 210.0
  }
];

const VALID_STATUSES = new Set(["pending", "confirmed", "cancelled"]);
const ORDER_ID_RE = /^ORD-[0-9]{4}$/;

function printRootHelp() {
  process.stdout.write(
    [
      "Usage: orders-cli <command> [options]",
      "",
      "Deterministic local order catalog & inspection CLI for examples/18-proto-ci-export.",
      "",
      "Commands:",
      "  catalog  List deterministic orders filtered by status",
      "  inspect  Inspect a single order with optional percentage discount",
      "",
      "Options:",
      "  --status <state>  Filter catalog orders (pending, confirmed, cancelled)",
      "  --order <id>      Order identifier to inspect (e.g. ORD-1001)",
      "  --discount <n>    Integer discount percentage 0-50 (default: 0)",
      "  --json            Emit machine-readable JSON output",
      "  --version         Print CLI version",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function printCatalogHelp() {
  process.stdout.write(
    [
      "Usage: orders-cli catalog [--status <pending|confirmed|cancelled>] [--json]",
      "",
      "Options:",
      "  --status <state>  Order status filter (default: confirmed)",
      "  --json            Emit JSON payload",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function printInspectHelp() {
  process.stdout.write(
    [
      "Usage: orders-cli inspect --order <ORD-0000> [--discount <0-50>] [--json]",
      "",
      "Options:",
      "  --order <id>      Order identifier (e.g. ORD-1001)",
      "  --discount <n>    Integer discount percentage 0-50 (default: 0)",
      "  --json            Emit JSON payload",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function fail(message, code = 2) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(code);
}

function runCatalog(rest) {
  let status = "confirmed";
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
    if (token === "--status") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --status");
      status = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--status=")) {
      const value = token.slice("--status=".length);
      if (!value) fail("Missing value for --status");
      status = value;
      continue;
    }
    fail(`Unknown flag for catalog: ${token}`);
  }

  if (!VALID_STATUSES.has(status)) {
    fail(`Invalid status "${status}"; expected pending, confirmed, or cancelled`);
  }

  const items = ORDERS.filter((item) => item.status === status);
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok: true, command: "catalog", status, count: items.length, items }) + "\n"
    );
    return;
  }

  for (const item of items) {
    process.stdout.write(
      `${item.orderId}  ${item.customerId}  ${item.status}  items=${item.itemCount}  total=${item.totalAmount.toFixed(2)}\n`
    );
  }
}

function runInspect(rest) {
  let orderId = "";
  let discount = 0;
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printInspectHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--order") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --order");
      orderId = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--order=")) {
      const value = token.slice("--order=".length);
      if (!value) fail("Missing value for --order");
      orderId = value;
      continue;
    }
    if (token === "--discount") {
      const next = rest[i + 1];
      if (!next || !/^\d+$/.test(next)) fail("Invalid integer for --discount");
      discount = Number.parseInt(next, 10);
      i += 1;
      continue;
    }
    if (token.startsWith("--discount=")) {
      const value = token.slice("--discount=".length);
      if (!value || !/^\d+$/.test(value)) fail("Invalid integer for --discount");
      discount = Number.parseInt(value, 10);
      continue;
    }
    if (token.startsWith("-")) {
      fail(`Unknown flag for inspect: ${token}`);
    }
    orderId = token;
  }

  if (!orderId) fail("Missing required --order <ORD-0000>");
  if (discount < 0 || discount > 50) fail("Discount must be between 0 and 50", 2);
  if (!ORDER_ID_RE.test(orderId)) fail(`Invalid order "${orderId}"; expected format ORD-0000`, 1);

  const record = ORDERS.find((item) => item.orderId === orderId);
  if (!record) fail(`Unknown order "${orderId}"`, 1);

  const netAmount = Number((record.totalAmount * (1 - discount / 100)).toFixed(2));
  if (asJson) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        command: "inspect",
        orderId: record.orderId,
        customerId: record.customerId,
        status: record.status,
        itemCount: record.itemCount,
        discount,
        netAmount
      }) + "\n"
    );
    return;
  }

  process.stdout.write(
    `${record.orderId}  ${record.customerId}  ${record.status}  discount=${discount}%  net=${netAmount.toFixed(2)}\n`
  );
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (argv[0] === "--version") {
  process.stdout.write(`orders-cli ${VERSION}\n`);
  process.exit(0);
}

const [subcommand, ...rest] = argv;
if (subcommand === "catalog") {
  runCatalog(rest);
} else if (subcommand === "inspect") {
  runInspect(rest);
} else if (subcommand.startsWith("-")) {
  fail(`Unknown flag: ${subcommand}`);
} else {
  fail(`Unknown subcommand: ${subcommand}`);
}
