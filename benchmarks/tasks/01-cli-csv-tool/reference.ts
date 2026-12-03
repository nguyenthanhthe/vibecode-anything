#!/usr/bin/env node
import fs from "node:fs";

const VERSION = "1.4.0";
const HELP = `Usage: csv-tool <command> [options]

Commands:
  filter   Keep rows where a column equals a value
  stats    Summarize a numeric or text column
  json     Convert CSV (stdin) to a JSON array

Options:
  --column <name>   Column to read
  --equals <value>  Value to match (filter)
  --version         Show version
`;

type CsvRow = Record<string, string>;

function parseCsv(text: string): { header: string[]; rows: CsvRow[] } {
  const lines = String(text)
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (lines.length === 0) return { header: [], rows: [] };
  const header = lines[0].split(",").map((h) => h.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(",");
    const row: CsvRow = {};
    header.forEach((name, i) => {
      row[name] = (cells[i] ?? "").trim();
    });
    return row;
  });
  return { header, rows };
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function unknownColumn(command: string, column: string, header: string[]): never {
  process.stderr.write(`${command}: unknown column "${column}" (have: ${header.join(", ")})\n`);
  process.exit(2);
}

function csvCell(value: string | undefined): string {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const [command, ...args] = process.argv.slice(2);

if (!command || command === "--help" || command === "-h") {
  process.stdout.write(HELP);
  process.exit(command ? 0 : 1);
}
if (command === "--version") {
  process.stdout.write(`csv-tool ${VERSION}\n`);
  process.exit(0);
}

const stdin = readStdin();

if (command === "filter") {
  const column = flag(args, "--column");
  const equals = flag(args, "--equals");
  if (!column || equals === undefined) {
    process.stderr.write("filter: --column and --equals are required\n");
    process.exit(2);
  }
  const { header, rows } = parseCsv(stdin);
  if (!header.includes(column)) unknownColumn("filter", column, header);
  const kept = rows.filter((row) => row[column] === equals);
  process.stdout.write(header.map(csvCell).join(",") + "\n");
  for (const row of kept) process.stdout.write(header.map((h) => csvCell(row[h])).join(",") + "\n");
  process.exit(0);
}

if (command === "stats") {
  const column = flag(args, "--column");
  if (!column) {
    process.stderr.write("stats: --column is required\n");
    process.exit(2);
  }
  const { header, rows } = parseCsv(stdin);
  if (!header.includes(column)) unknownColumn("stats", column, header);
  const values = rows.map((row) => row[column]);
  const numbers = values.map(Number).filter((n) => Number.isFinite(n));
  if (values.length > 0 && numbers.length === values.length) {
    const sum = numbers.reduce((a, b) => a + b, 0);
    process.stdout.write(
      JSON.stringify({
        column,
        count: numbers.length,
        min: Math.min(...numbers),
        max: Math.max(...numbers),
        mean: Number((sum / numbers.length).toFixed(4))
      }) + "\n"
    );
  } else {
    process.stdout.write(JSON.stringify({ column, count: values.length, distinct: new Set(values).size }) + "\n");
  }
  process.exit(0);
}

if (command === "json") {
  if (!stdin.trim()) {
    process.stderr.write("json: expected CSV on stdin\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(parseCsv(stdin).rows, null, 2) + "\n");
  process.exit(0);
}

process.stderr.write(`csv-tool: unknown command "${command}"\n`);
process.exit(1);
