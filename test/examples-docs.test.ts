import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

const EXPECTED_COMMANDS = ["compare", "diagnose", "ingest", "lock", "mcp", "record", "run", "setup", "verify"];

test("cli surface: exposes exactly 9 core agent-first verbs and compact help", () => {
  const src = fs.readFileSync(CLI_PATH, "utf8");
  const commands = [...new Set([...src.matchAll(/\bcommand === "([a-z][a-z0-9-]+)"/g)].map((m) => m[1]))]
    .filter((c) => c !== "help")
    .sort();
  assert.deepEqual(commands, EXPECTED_COMMANDS);

  const help = spawnSync(process.execPath, [CLI_PATH, "--help"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.ok(Buffer.byteLength(help.stdout, "utf8") < 2048, `CLI --help too large: ${Buffer.byteLength(help.stdout)} B`);
  for (const cmd of EXPECTED_COMMANDS) {
    assert.ok(help.stdout.includes(cmd), `--help missing core verb ${cmd}`);
  }
  assert.equal(help.stdout.includes("export-"), false, "--help must not mention removed export-* commands");
  assert.equal(help.stdout.includes("report.html"), false, "--help must not mention removed report.html");

  const subHelp = spawnSync(process.execPath, [CLI_PATH, "record", "--help"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(subHelp.status, 0);
  assert.ok(Buffer.byteLength(subHelp.stdout, "utf8") < 512, "subcommand --help should print concise per-verb usage");
});

test("skill: SKILL.md is < 80 lines, version 0.6.0, and documents only valid CLI commands and flags", () => {
  const skillPath = path.join(ROOT, "skills", "vibecode-anything", "SKILL.md");
  const md = fs.readFileSync(skillPath, "utf8");
  const lines = md.split(/\r?\n/);
  assert.ok(lines.length < 80, `SKILL.md has ${lines.length} lines (must be < 80)`);
  assert.match(md, /^version:\s*0\.6\.0\s*$/m);

  const cliSrc = fs.readFileSync(CLI_PATH, "utf8");
  const valueBlock = cliSrc.match(/const VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\);/);
  const boolBlock = cliSrc.match(/const BOOL_FLAGS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(valueBlock && boolBlock);
  const extractQuoted = (t: string) => [...t.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const validFlags = new Set(
    [...extractQuoted(valueBlock[1]), ...extractQuoted(boolBlock[1])].map((f) => (f.length === 1 ? `-${f}` : `--${f}`))
  );
  const validCmds = new Set([...EXPECTED_COMMANDS, "help", "--version", "-v", "--help", "-h"]);

  for (const match of md.matchAll(/`vibecode-anything\s+([^\s`]+)/g)) {
    assert.ok(validCmds.has(match[1]), `SKILL.md references unknown command: ${match[1]}`);
  }
  for (const match of md.matchAll(/`vibecode-anything\s+[^`]+`/g)) {
    for (const fm of match[0].matchAll(/(?:[\s[\(])(--[a-z][a-z0-9-]*)/g)) {
      assert.ok(validFlags.has(fm[1]), `SKILL.md references unknown flag: ${fm[1]}`);
    }
  }
});

test("demos: 12 real OSS proof demos + index are present and scratch telemetry / marketing bloat are removed", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "marketing")), false, "marketing/ should be removed");
  assert.equal(fs.existsSync(path.join(ROOT, "demos", "README.md")), true, "Missing demos/README.md");
  for (const t of ["telemetry-cli.md", "telemetry-mcp.md", "telemetry-api.md", "telemetry-web.md"]) {
    assert.equal(fs.existsSync(path.join(ROOT, "demos", t)), false, `Scratch file demos/${t} should be removed`);
  }
  for (const slug of [
    "cli-python-tabulate", "cli-node-semver", "cli-hexyl",
    "mcp-sequentialthinking", "mcp-calculator", "mcp-math",
    "api-json-server", "api-sse-pubsub", "api-ws-echo",
    "web-2048", "web-calculator", "web-pmcalculator"
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, "demos", slug, "reproduce.mjs")), true, `Missing demos/${slug}/reproduce.mjs`);
  }
});
