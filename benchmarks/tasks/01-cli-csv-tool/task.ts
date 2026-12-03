import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 01 — multi-subcommand CSV/JSON tool.
 * Reference behavior is a pure-Node CLI so every probe is offline + deterministic.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const quote = (value: string): string => `"${value}"`;

export const id = "01-cli-csv-tool";
export const title = "CLI: CSV filter / stats / JSON converter";
export const domain = "cli";

const CSV_FIXTURE = "id,status,amount\n1,done,5\n2,todo,10\n3,done,15\n";

export function ingestOptions({ dir = HERE }: { dir?: string } = {}) {
  const ref = path.join(dir, "reference.ts");
  return {
    domain: "cli",
    source: `${quote(process.execPath)} ${quote(ref)}`,
    name: id,
    probes: [
      {
        name: "filter",
        args: ["filter", "--column", "status", "--equals", "done"],
        stdin: CSV_FIXTURE
      },
      { name: "stats", args: ["stats", "--column", "amount"], stdin: CSV_FIXTURE },
      { name: "json", args: ["json"], stdin: CSV_FIXTURE },
      { name: "bad-column", args: ["stats", "--column", "missing"], stdin: CSV_FIXTURE },
      { name: "no-stdin", args: ["json"] }
    ]
  };
}

export function target({ dir = HERE }: { dir?: string } = {}): string {
  const ref = path.join(dir, "reference.ts");
  return `${quote(process.execPath)} ${quote(ref)}`;
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  // Nothing to generate: the reference is self-contained.
  if (!fs.existsSync(path.join(dir, "reference.ts"))) {
    throw new Error("01-cli-csv-tool is missing reference.ts");
  }
}
