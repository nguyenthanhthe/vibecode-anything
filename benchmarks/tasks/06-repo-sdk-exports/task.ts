import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 06 — mini ESM SDK repository export contract.
 * Reference is a zero-dependency package with explicit exports map and named/default symbols.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "06-repo-sdk-exports";
export const title = "Repo: ESM SDK entrypoint & subpath export contract";
export const domain = "repo";

export function ingestOptions({ dir = HERE }: { dir?: string } = {}) {
  return {
    domain: "repo",
    source: path.join(dir, "reference"),
    name: id
  };
}

export function target({ dir = HERE }: { dir?: string } = {}): string {
  return path.join(dir, "reference");
}

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  const pkg = path.join(dir, "reference", "package.json");
  const entry = path.join(dir, "reference", "src", "index.mjs");
  const helpers = path.join(dir, "reference", "src", "helpers.mjs");
  if (!fs.existsSync(pkg) || !fs.existsSync(entry) || !fs.existsSync(helpers)) {
    throw new Error("06-repo-sdk-exports is missing reference package files");
  }
}
