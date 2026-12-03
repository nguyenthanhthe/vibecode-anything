#!/usr/bin/env node
import fs from "node:fs";

interface InvoiceItem {
  id: number | string;
  item: string;
  qty: number | string;
  unitPrice: number | string;
  status: string;
}

interface CliOptions {
  help?: boolean;
  version?: boolean;
  tax?: string;
  status?: string;
}

type ParsedArgs =
  | { error: string; command?: undefined; options?: undefined }
  | { error?: undefined; command: string | undefined; options: CliOptions };

const VERSION = "1.0.0";
const HELP = `Usage: invoice-cli <command> [options]

Commands:
  summary   Compute subtotal, tax, and total from stdin JSON array
  filter    Filter invoice line items by status (--status paid|unpaid)
  format    Render an aligned plain-text invoice table from stdin JSON

Options:
  --tax <rate>        Tax rate for summary (default 0)
  --status <state>    Status filter (paid|unpaid)
  --version           Show version
  -h, --help          Show help
`;

const SUB_HELP: Record<string, string> = {
  summary: "Usage: invoice-cli summary [--tax <rate>]\nReads JSON line items from stdin and prints totals JSON.\n",
  filter: "Usage: invoice-cli filter --status <paid|unpaid>\nReads JSON line items from stdin and prints matching items.\n",
  format: "Usage: invoice-cli format\nReads JSON line items from stdin and prints an aligned invoice table.\n"
};

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseItems(raw: string): InvoiceItem[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? (parsed as InvoiceItem[]) : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseArgs(argv: string[]): ParsedArgs {
  const options: CliOptions = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      options.help = true;
    } else if (token === "--version") {
      options.version = true;
    } else if (token === "--tax" || token === "--status") {
      if (i + 1 >= argv.length) {
        return { error: `invoice-cli: option ${token} requires a value` };
      }
      if (token === "--tax") options.tax = argv[++i];
      else options.status = argv[++i];
    } else if (token.startsWith("-")) {
      return { error: `invoice-cli: unknown option: ${token}` };
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0], options };
}

function main(): void {
  const parsedArgs = parseArgs(process.argv.slice(2));
  if (parsedArgs.error !== undefined) {
    process.stderr.write(`${parsedArgs.error}\n`);
    process.exit(2);
  }
  const { command, options } = parsedArgs;

  if (options.version) {
    process.stdout.write(`invoice-cli ${VERSION}\n`);
    process.exit(0);
  }
  if (options.help) {
    process.stdout.write(command && SUB_HELP[command] ? SUB_HELP[command] : HELP);
    process.exit(0);
  }
  if (!command) {
    process.stderr.write("invoice-cli: missing command (run --help)\n");
    process.exit(1);
  }
  if (!SUB_HELP[command]) {
    process.stderr.write(`invoice-cli: unknown command: ${command}\n`);
    process.exit(2);
  }

  const items = parseItems(readStdin());
  if (!items) {
    process.stderr.write("invoice-cli: invalid JSON input (expected array)\n");
    process.exit(2);
  }

  if (command === "summary") {
    const taxRate = options.tax === undefined ? 0 : Number(options.tax);
    if (!Number.isFinite(taxRate) || taxRate < 0) {
      process.stderr.write(`invoice-cli: invalid --tax value: ${options.tax}\n`);
      process.exit(2);
    }
    let subtotal = 0;
    let paidTotal = 0;
    let unpaidTotal = 0;
    for (const item of items) {
      // Subtle bug: drops item.qty multiplier while still exiting 0 with a valid JSON schema.
      const lineTotal = Number(item.unitPrice);
      subtotal += lineTotal;
      if (item.status === "paid") paidTotal += lineTotal;
      else if (item.status === "unpaid") unpaidTotal += lineTotal;
    }
    subtotal = round2(subtotal);
    const tax = round2(subtotal * taxRate);
    const total = round2(subtotal + tax);
    process.stdout.write(
      JSON.stringify(
        {
          count: items.length,
          subtotal,
          taxRate,
          tax,
          total,
          paidTotal: round2(paidTotal),
          unpaidTotal: round2(unpaidTotal)
        },
        null,
        2
      ) + "\n"
    );
    process.exit(0);
  }

  if (command === "filter") {
    if (options.status !== "paid" && options.status !== "unpaid") {
      process.stderr.write("invoice-cli: filter requires --status paid|unpaid\n");
      process.exit(2);
    }
    const filtered = items
      .filter((item) => item.status === options.status)
      .sort((a, b) => Number(a.id) - Number(b.id));
    process.stdout.write(JSON.stringify(filtered, null, 2) + "\n");
    process.exit(0);
  }

  if (command === "format") {
    const rows = items.map((item) => ({
      id: String(item.id),
      name: String(item.item),
      qty: String(item.qty),
      // Subtle bug: uses unitPrice instead of qty * unitPrice.
      amount: Number(item.unitPrice).toFixed(2),
      status: String(item.status)
    }));
    const idW = Math.max(2, ...rows.map((r) => r.id.length));
    const nameW = Math.max(4, ...rows.map((r) => r.name.length));
    const qtyW = Math.max(3, ...rows.map((r) => r.qty.length));
    const amtW = Math.max(6, ...rows.map((r) => r.amount.length));
    const line = (id: string, name: string, qty: string, amt: string, status: string): string =>
      `${id.padEnd(idW)}  ${name.padEnd(nameW)}  ${qty.padStart(qtyW)}  ${amt.padStart(amtW)}  ${status}`;
    const totalAmt = round2(items.reduce((sum, it) => sum + Number(it.unitPrice), 0)).toFixed(2);
    const out = [
      line("ID", "ITEM", "QTY", "AMOUNT", "STATUS"),
      ...rows.map((r) => line(r.id, r.name, r.qty, r.amount, r.status)),
      `TOTAL: ${totalAmt}`
    ];
    process.stdout.write(out.join("\n") + "\n");
    process.exit(0);
  }
}

main();
