#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ParityReport } from "../../dist/core/types.js";
import type { DiagnosisReport } from "../../dist/diagnostics/diagnose.js";
import type { FlakeAnalysisReport } from "../../dist/diagnostics/flake.js";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface IngestCliOutput {
  ok: boolean;
  command: string;
  domain: string;
  invariants: number;
  holdouts: number;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const VAULT_CANARY = "vault-diag-flake-9471";
const HOLDOUT_SENTINEL = "HOLDOUT_SENTINEL_DIAG_8842";
const SECRET_CANARY = "sk-live-diagFlakeSecret99887766";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function runVibecode<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): CliRunResult<T> {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 120000
  });
  if (res.error) throw res.error;
  let json: T | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as T) : null;
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function assertNoLeaks(
  entries: Array<{ label: string; content: string }>,
  forbidden: readonly string[]
): void {
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

function buildRefCliSource(): string {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const VERSION = "1.2.0";

function printHelp() {
  process.stdout.write([
    "Usage: quota-cli <command> [options]",
    "",
    "Commands:",
    "  count     Compute active quota count",
    "",
    "Options:",
    "  --limit <n>   Maximum quota items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  process.stdout.write(
    JSON.stringify({ service: "quota-cli", version: VERSION, count: 10, ok: true }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write(\`quota-cli \${VERSION}\\n\`);
  process.exit(0);
}

if (args[0] === "count") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: quota-cli count --limit <n>\\n");
    process.exit(0);
  }
  const limitIdx = args.indexOf("--limit");
  if (limitIdx >= 0) {
    const raw = args[limitIdx + 1];
    if (!raw || raw.startsWith("-") || Number.isNaN(Number(raw))) {
      process.stderr.write("Error: ${HOLDOUT_SENTINEL} (${SECRET_CANARY}) --limit requires a numeric value\\n");
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ command: "count", limit: Number(raw), count: 10 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ command: "count", limit: 10, count: 10 }) + "\\n");
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${HOLDOUT_SENTINEL} unknown command \${args[0]}\\n\`);
process.exit(2);
`;
}

function buildBuggyCliSource(): string {
  // Introduces 3 targeted defects caught by verify + classified by diagnose:
  // 1) Off-by-one: no-args JSON outputs count: 9 instead of 10 -> OFF_BY_ONE
  // 2) Missing flag: --version falls through to unknown option (exit 2) -> MISSING_FLAG
  // 3) Broken holdout validation: missing --limit value exits 0 instead of 2 -> redacted holdout failure
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const VERSION = "1.2.0";

function printHelp() {
  process.stdout.write([
    "Usage: quota-cli <command> [options]",
    "",
    "Commands:",
    "  count     Compute active quota count",
    "",
    "Options:",
    "  --limit <n>   Maximum quota items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  process.stdout.write(
    JSON.stringify({ service: "quota-cli", version: VERSION, count: 9, ok: true }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}

if (args[0] === "count") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: quota-cli count --limit <n>\\n");
    process.exit(0);
  }
  const limitIdx = args.indexOf("--limit");
  if (limitIdx >= 0) {
    const raw = args[limitIdx + 1];
    const limit = raw && !raw.startsWith("-") && !Number.isNaN(Number(raw)) ? Number(raw) : 10;
    process.stdout.write(JSON.stringify({ command: "count", limit, count: 10 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ command: "count", limit: 10, count: 10 }) + "\\n");
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${HOLDOUT_SENTINEL} unknown command \${args[0]}\\n\`);
process.exit(2);
`;
}

function buildFlakyCliSource(): string {
  // Deterministic cross-run flake reproducer (state stored outside workspace inside tempRoot):
  // 1) No-args JSON emits a fresh ISO timestamp + UUID on every run -> nondeterministic_output (timestamps, uuids_or_ids)
  // 2) --version alternates exit 0 / exit 1 across runs -> flaky_intermittent
  return `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const COUNTER_PATH = fileURLToPath(new URL("../flaky-counter.json", import.meta.url));
const args = process.argv.slice(2);
const VERSION = "1.2.0";

function nextCount(key) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(COUNTER_PATH, "utf8"));
  } catch {
    state = {};
  }
  const next = (typeof state[key] === "number" ? state[key] : 0) + 1;
  state[key] = next;
  fs.writeFileSync(COUNTER_PATH, JSON.stringify(state) + "\\n", "utf8");
  return next;
}

function printHelp() {
  process.stdout.write([
    "Usage: quota-cli <command> [options]",
    "",
    "Commands:",
    "  count     Compute active quota count",
    "",
    "Options:",
    "  --limit <n>   Maximum quota items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  const n = nextCount("noargs");
  const generatedAt = new Date(Date.UTC(2026, 11, 4, 12, 0, n, n * 17)).toISOString();
  const requestId = crypto.randomUUID();
  process.stdout.write(
    JSON.stringify({
      service: "quota-cli",
      version: VERSION,
      count: 10,
      ok: true,
      generatedAt,
      requestId
    }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}

if (args[0] === "--version") {
  const n = nextCount("version");
  process.stdout.write(\`quota-cli \${VERSION}\\n\`);
  if (n % 2 === 0) {
    process.stderr.write("Error: transient upstream jitter\\n");
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "count") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: quota-cli count --limit <n>\\n");
    process.exit(0);
  }
  const limitIdx = args.indexOf("--limit");
  if (limitIdx >= 0) {
    const raw = args[limitIdx + 1];
    if (!raw || raw.startsWith("-") || Number.isNaN(Number(raw))) {
      process.stderr.write("Error: ${HOLDOUT_SENTINEL} (${SECRET_CANARY}) --limit requires a numeric value\\n");
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ command: "count", limit: Number(raw), count: 10 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ command: "count", limit: 10, count: 10 }) + "\\n");
  process.exit(0);
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: ${HOLDOUT_SENTINEL} unknown command \${args[0]}\\n\`);
process.exit(2);
`;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-diag-flake-"));
const workDir = path.join(tempRoot, "workspace");
const vaultDir = path.join(tempRoot, VAULT_CANARY);
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  VIBECODE_VAULT_DIR: vaultDir
};

const forbiddenNeedles = [
  HOLDOUT_SENTINEL,
  SECRET_CANARY,
  VAULT_CANARY,
  ".vibecode-vault",
  "holdouts.json"
] as const;

try {
  // 1. Scaffold reference, buggy, and flaky CLIs inside temp workspace and ingest ref.mjs
  fs.writeFileSync(path.join(workDir, "ref.mjs"), buildRefCliSource(), "utf8");
  fs.writeFileSync(path.join(workDir, "buggy.mjs"), buildBuggyCliSource(), "utf8");
  fs.writeFileSync(path.join(workDir, "flaky.mjs"), buildFlakyCliSource(), "utf8");

  const ingested = runVibecode<IngestCliOutput>(
    ["ingest", "--domain", "cli", "--source", "node ref.mjs"],
    workDir,
    env
  );
  assert.equal(ingested.status, 0, `ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
  assert.ok(ingested.json, "expected JSON output from ingest");
  assert.equal(ingested.json.ok, true);
  assert.equal(ingested.json.domain, "cli");
  const visibleCount = ingested.json.invariants - ingested.json.holdouts;
  assert.ok(visibleCount >= 5, `expected >= 5 visible invariants, got ${visibleCount}`);
  assert.ok(ingested.json.holdouts >= 1, `expected >= 1 holdout invariant, got ${ingested.json.holdouts}`);

  const contractRaw = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
  const specRaw = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");
  assertNoLeaks(
    [
      { label: "ingest stdout", content: ingested.stdout },
      { label: "ingest stderr", content: ingested.stderr },
      { label: ".vibecode/contract.json", content: contractRaw },
      { label: ".vibecode/SPEC.md", content: specRaw }
    ],
    forbiddenNeedles
  );
  console.log(
    `1. ingest ref.mjs -> ok (domain=${ingested.json.domain}, ${visibleCount} visible + ${ingested.json.holdouts} vault holdouts)`
  );

  // 2. Verify against buggy.mjs (missing --version flag + off-by-one count + broken holdout)
  const buggyVerify = runVibecode<ParityReport>(
    ["verify", "--target", "node buggy.mjs"],
    workDir,
    env
  );
  assert.equal(
    buggyVerify.status,
    1,
    `expected buggy verify exit 1, got ${buggyVerify.status}\n${buggyVerify.stdout}\n${buggyVerify.stderr}`
  );
  assert.ok(buggyVerify.json, "expected JSON ParityReport from verify");
  assert.equal(buggyVerify.json.gate.passed, false);
  assert.equal(buggyVerify.json.gate.status, "fail");
  assert.ok(buggyVerify.json.hard.failed >= 3, `expected >= 3 failed hard invariants, got ${buggyVerify.json.hard.failed}`);
  const redactedHoldouts = buggyVerify.json.results.filter(
    (r) => r.status === "fail" && r.metrics?.redacted === true
  );
  assert.ok(redactedHoldouts.length >= 1, "expected at least 1 failing redacted holdout");
  assertNoLeaks(
    [
      { label: "verify buggy stdout", content: buggyVerify.stdout },
      { label: "verify buggy stderr", content: buggyVerify.stderr },
      { label: ".vibecode/last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") }
    ],
    forbiddenNeedles
  );
  console.log(
    `2. verify buggy.mjs -> exit ${buggyVerify.status} (gate=${buggyVerify.json.gate.status}, hardFailed=${buggyVerify.json.hard.failed}, redactedHoldouts=${redactedHoldouts.length})`
  );

  // 3. Run diagnose --pretty, diagnose --brief, and diagnose JSON
  const diagPretty = runVibecode(["diagnose", "--pretty"], workDir, env);
  assert.equal(diagPretty.status, 1, `expected diagnose --pretty exit 1, got ${diagPretty.status}\n${diagPretty.stderr}`);
  assert.equal(diagPretty.stdout.includes(ANSI_ESCAPE), false, "diagnose --pretty must emit zero ANSI escapes in pipe");
  assert.match(diagPretty.stdout, /\[DIAGNOSE\]/);
  assert.match(diagPretty.stdout, /\[OFF_BY_ONE\]/);
  assert.match(diagPretty.stdout, /\[MISSING_FLAG\]/);
  assert.match(diagPretty.stdout, /\[holdout redacted\]/);

  const diagBrief = runVibecode(["diagnose", "--brief"], workDir, env);
  assert.equal(diagBrief.status, 1, `expected diagnose --brief exit 1, got ${diagBrief.status}\n${diagBrief.stderr}`);
  assert.equal(diagBrief.stdout.includes(ANSI_ESCAPE), false, "diagnose --brief must emit zero ANSI escapes");
  assert.match(diagBrief.stdout, /^# Repair Brief/m);
  assert.match(diagBrief.stdout, /\[OFF_BY_ONE\]/);
  assert.match(diagBrief.stdout, /\[MISSING_FLAG\]/);
  assert.match(diagBrief.stdout, /holdout-redacted/);
  assert.ok(
    diagBrief.stdout.trim().length <= 2400,
    `expected compact repair brief <= 2400 chars, got ${diagBrief.stdout.trim().length}`
  );

  const diagJson = runVibecode<DiagnosisReport & { command?: string }>(["diagnose"], workDir, env);
  assert.equal(diagJson.status, 1, `expected diagnose JSON exit 1, got ${diagJson.status}\n${diagJson.stderr}`);
  assert.ok(diagJson.json, "expected JSON DiagnosisReport from diagnose");
  assert.equal(diagJson.json.ok, false);
  assert.ok(diagJson.json.totalDiagnosed >= 3, `expected >= 3 diagnosed items, got ${diagJson.json.totalDiagnosed}`);
  assert.ok((diagJson.json.categoryCounts.OFF_BY_ONE ?? 0) >= 1, "expected OFF_BY_ONE category count");
  assert.ok((diagJson.json.categoryCounts.MISSING_FLAG ?? 0) >= 1, "expected MISSING_FLAG category count");

  const offByOneItem = diagJson.json.items.find((i) => i.invariantId === "inv-cli-noargs");
  assert.ok(offByOneItem, "expected inv-cli-noargs diagnosis item");
  assert.equal(offByOneItem.category, "OFF_BY_ONE");
  assert.equal(offByOneItem.confidence, "high");

  const missingFlagItem = diagJson.json.items.find((i) => i.invariantId === "inv-cli-version");
  assert.ok(missingFlagItem, "expected inv-cli-version diagnosis item");
  assert.equal(missingFlagItem.category, "MISSING_FLAG");
  assert.match(missingFlagItem.headline, /--version/);

  const redactedDiagItems = diagJson.json.items.filter((i) => i.redacted === true);
  assert.ok(redactedDiagItems.length >= 1, "expected at least 1 redacted holdout diagnosis item");
  for (const item of redactedDiagItems) {
    assert.deepEqual(item.evidence, ["[REDACTED_HOLDOUT]"]);
    assert.equal(item.repro, undefined);
  }

  assertNoLeaks(
    [
      { label: "diagnose --pretty stdout", content: diagPretty.stdout },
      { label: "diagnose --pretty stderr", content: diagPretty.stderr },
      { label: "diagnose --brief stdout", content: diagBrief.stdout },
      { label: "diagnose --brief stderr", content: diagBrief.stderr },
      { label: "diagnose JSON stdout", content: diagJson.stdout },
      { label: "diagnose JSON stderr", content: diagJson.stderr }
    ],
    forbiddenNeedles
  );
  const categoriesSorted = Object.keys(diagJson.json.categoryCounts).sort().join(",");
  console.log(
    `3. diagnose (--pretty + --brief + JSON) -> exit ${diagJson.status} (categories=${categoriesSorted}, brief=${diagBrief.stdout.trim().length} chars, zero holdout/vault leaks)`
  );

  // 4. Run flake --target "node flaky.mjs" --runs 3 (--pretty AND JSON)
  const flakePretty = runVibecode(
    ["flake", "--target", "node flaky.mjs", "--runs", "3", "--pretty"],
    workDir,
    env
  );
  assert.equal(
    flakePretty.status,
    1,
    `expected flaky flake --pretty exit 1, got ${flakePretty.status}\n${flakePretty.stdout}\n${flakePretty.stderr}`
  );
  assert.equal(flakePretty.stdout.includes(ANSI_ESCAPE), false, "flake --pretty must emit zero ANSI escapes in pipe");
  assert.match(flakePretty.stdout, /\[FLAKY\]/);
  assert.match(flakePretty.stdout, /\[NONDET\] inv-cli-noargs/);
  assert.match(flakePretty.stdout, /\[FLAKY\] inv-cli-version/);
  assert.match(flakePretty.stdout, /Normalize Modes:.*timestamps/);
  assert.match(flakePretty.stdout, /\[holdout redacted\]/);

  const flakeJson = runVibecode<FlakeAnalysisReport & { command?: string }>(
    ["flake", "--target", "node flaky.mjs", "--runs", "3"],
    workDir,
    env
  );
  assert.equal(
    flakeJson.status,
    1,
    `expected flaky flake JSON exit 1, got ${flakeJson.status}\n${flakeJson.stdout}\n${flakeJson.stderr}`
  );
  assert.ok(flakeJson.json, "expected JSON FlakeAnalysisReport from flake");
  assert.equal(flakeJson.json.ok, false);
  assert.equal(flakeJson.json.hasFlakes, true);
  assert.equal(flakeJson.json.runs, 3);
  assert.ok(flakeJson.json.flakyIntermittent >= 1, `expected flakyIntermittent >= 1, got ${flakeJson.json.flakyIntermittent}`);
  assert.ok(
    flakeJson.json.nondeterministicOutput >= 1,
    `expected nondeterministicOutput >= 1, got ${flakeJson.json.nondeterministicOutput}`
  );
  assert.ok(
    flakeJson.json.suggestedNormalizeModes.includes("timestamps"),
    `expected suggestedNormalizeModes to include "timestamps", got ${JSON.stringify(flakeJson.json.suggestedNormalizeModes)}`
  );

  const flakyVersion = flakeJson.json.invariants.find((i) => i.id === "inv-cli-version");
  assert.ok(flakyVersion, "expected inv-cli-version in flake report");
  assert.equal(flakyVersion.classification, "flaky_intermittent");
  assert.ok(flakyVersion.passCount > 0 && flakyVersion.failCount > 0, "expected mixed pass/fail counts for inv-cli-version");

  const nondetNoargs = flakeJson.json.invariants.find((i) => i.id === "inv-cli-noargs");
  assert.ok(nondetNoargs, "expected inv-cli-noargs in flake report");
  assert.equal(nondetNoargs.classification, "nondeterministic_output");
  assert.equal(nondetNoargs.distinctOutputHashes, 3);
  assert.ok(
    nondetNoargs.nondeterminismKinds.includes("timestamps"),
    `expected timestamps kind, got ${JSON.stringify(nondetNoargs.nondeterminismKinds)}`
  );
  assert.ok(
    nondetNoargs.nondeterminismKinds.includes("uuids_or_ids"),
    `expected uuids_or_ids kind, got ${JSON.stringify(nondetNoargs.nondeterminismKinds)}`
  );

  const flakeHoldouts = flakeJson.json.invariants.filter((i) => i.redacted === true);
  assert.ok(flakeHoldouts.length >= 1, "expected redacted holdout entries in flake report");
  for (const h of flakeHoldouts) {
    assert.equal(h.distinctOutputHashes, 0);
    assert.equal(h.distinctFailureSignatures, 0);
    assert.deepEqual(h.nondeterminismKinds, []);
    assert.deepEqual(h.suggestedRules, []);
    assert.deepEqual(h.sampleFailures, []);
  }

  assertNoLeaks(
    [
      { label: "flake flaky --pretty stdout", content: flakePretty.stdout },
      { label: "flake flaky --pretty stderr", content: flakePretty.stderr },
      { label: "flake flaky JSON stdout", content: flakeJson.stdout },
      { label: "flake flaky JSON stderr", content: flakeJson.stderr }
    ],
    forbiddenNeedles
  );
  console.log(
    `4. flake flaky.mjs --runs 3 (--pretty + JSON) -> exit ${flakeJson.status} (flaky=${flakeJson.json.flakyIntermittent}, nondet=${flakeJson.json.nondeterministicOutput}, kinds=${nondetNoargs.nondeterminismKinds.join(",")}, suggestedNormalize=${flakeJson.json.suggestedNormalizeModes.join(",")})`
  );

  // 5. Run flake --target "node ref.mjs" --runs 3 against fixed deterministic CLI
  const stableFlake = runVibecode<FlakeAnalysisReport & { command?: string }>(
    ["flake", "--target", "node ref.mjs", "--runs", "3"],
    workDir,
    env
  );
  assert.equal(
    stableFlake.status,
    0,
    `expected deterministic flake exit 0, got ${stableFlake.status}\n${stableFlake.stdout}\n${stableFlake.stderr}`
  );
  assert.ok(stableFlake.json, "expected JSON FlakeAnalysisReport for ref.mjs");
  assert.equal(stableFlake.json.ok, true);
  assert.equal(stableFlake.json.hasFlakes, false);
  assert.equal(stableFlake.json.flakyIntermittent, 0);
  assert.equal(stableFlake.json.nondeterministicOutput, 0);
  assert.equal(stableFlake.json.deterministicFail, 0);
  assert.equal(stableFlake.json.deterministicPass, stableFlake.json.evaluated);
  assert.deepEqual(stableFlake.json.suggestedNormalizeModes, []);

  const stablePretty = runVibecode(
    ["flake", "--target", "node ref.mjs", "--runs", "2", "--pretty"],
    workDir,
    env
  );
  assert.equal(
    stablePretty.status,
    0,
    `expected stable flake --pretty exit 0, got ${stablePretty.status}\n${stablePretty.stdout}\n${stablePretty.stderr}`
  );
  assert.equal(stablePretty.stdout.includes(ANSI_ESCAPE), false, "stable flake --pretty must emit zero ANSI escapes");
  assert.match(stablePretty.stdout, /\[STABLE\]/);
  assertNoLeaks(
    [
      { label: "flake ref JSON stdout", content: stableFlake.stdout },
      { label: "flake ref --pretty stdout", content: stablePretty.stdout }
    ],
    forbiddenNeedles
  );
  console.log(
    `5. flake ref.mjs --runs 3 (fixed deterministic CLI) -> exit ${stableFlake.status} (ok=${stableFlake.json.ok}, hasFlakes=${stableFlake.json.hasFlakes}, pass=${stableFlake.json.deterministicPass}/${stableFlake.json.evaluated})`
  );
} finally {
  removeDirSafe(tempRoot);
}
