#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ProjectDiscoveryReport } from "../../dist/discovery/discover.js";
import type { LockCheckResult, LockManifest } from "../../dist/discovery/lock.js";
import type { ContractV02, ParityReport } from "../../dist/core/types.js";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const DUMMY_SECRET = "secret_should_never_leak";
const BIN_REL = "bin/ledger.mjs";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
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
    timeout: 60000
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

function buildBaselineCliSource(): string {
  return `#!/usr/bin/env node
import fs from "node:fs";

const args = process.argv.slice(2);
const VERSION = "1.4.0";

function printHelp() {
  process.stdout.write([
    "Usage: acme-ledger <command> [options]",
    "",
    "Commands:",
    "  quote     Compute an invoice quote",
    "  validate  Validate invoice JSON from stdin",
    "",
    "Options:",
    "  --currency <code>  Three-letter ISO currency code",
    "  --tax <rate>       Tax rate as decimal (e.g. 0.08)",
    "  --version          Show version",
    "  --help             Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  process.stdout.write(
    JSON.stringify({ service: "acme-ledger", version: VERSION, currency: "USD", taxRate: 0.08, ready: true }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write(\`acme-ledger \${VERSION}\\n\`);
  process.exit(0);
}

if (args[0] === "quote") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: acme-ledger quote --currency <code> --tax <rate> <amount>\\n");
    process.exit(0);
  }
  const currencyIdx = args.indexOf("--currency");
  if (currencyIdx >= 0) {
    const code = args[currencyIdx + 1];
    if (!code || code.startsWith("-")) {
      process.stderr.write("Error: --currency requires a 3-letter currency code\\n");
      process.exit(2);
    }
  }
  const taxIdx = args.indexOf("--tax");
  if (taxIdx >= 0) {
    const rate = args[taxIdx + 1];
    if (!rate || Number.isNaN(Number(rate))) {
      process.stderr.write("Error: --tax requires a numeric rate\\n");
      process.exit(2);
    }
  }
  const amount = Number(args[args.length - 1] ?? "100");
  process.stdout.write(JSON.stringify({ currency: "USD", subtotal: amount, taxRate: 0.08, total: Number((amount * 1.08).toFixed(2)) }) + "\\n");
  process.exit(0);
}

if (args[0] === "validate") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: acme-ledger validate (reads invoice JSON from stdin)\\n");
    process.exit(0);
  }
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stderr.write("Error: empty stdin payload\\n");
    process.exit(2);
  }
  try {
    const parsed = JSON.parse(raw);
    process.stdout.write(JSON.stringify({ valid: true, keys: Object.keys(parsed).length }) + "\\n");
    process.exit(0);
  } catch {
    process.stderr.write("Error: invalid invoice JSON on stdin\\n");
    process.exit(2);
  }
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: unknown command \${args[0]}\\n\`);
process.exit(2);
`;
}

function buildBuggyRefactorCliSource(): string {
  // Subtle refactor regression:
  // 1) Default taxRate drifted from 0.08 -> 0.10 (still exits 0 with valid JSON)
  // 2) Missing --currency value silently falls back to "USD" instead of exiting 2 (caught by vault holdout)
  return buildBaselineCliSource()
    .replace("taxRate: 0.08", "taxRate: 0.1")
    .replace(
      'process.stderr.write("Error: --currency requires a 3-letter currency code\\n");\n      process.exit(2);',
      'process.stdout.write(JSON.stringify({ currency: "USD", fallback: true }) + "\\n");\n      process.exit(0);'
    );
}

function buildCleanRefactoredCliSource(): string {
  // Clean refactor: extracted helpers and normalized config object (different source bytes -> sourceChanged: true)
  // while preserving 100% of observable baseline behavior (taxRate: 0.08, strict validation, identical stdout/exit codes).
  return `#!/usr/bin/env node
import fs from "node:fs";

const CONFIG = Object.freeze({
  service: "acme-ledger",
  version: "1.4.0",
  currency: "USD",
  taxRate: 0.08
});

function formatHelp() {
  return [
    "Usage: acme-ledger <command> [options]",
    "",
    "Commands:",
    "  quote     Compute an invoice quote",
    "  validate  Validate invoice JSON from stdin",
    "",
    "Options:",
    "  --currency <code>  Three-letter ISO currency code",
    "  --tax <rate>       Tax rate as decimal (e.g. 0.08)",
    "  --version          Show version",
    "  --help             Show help"
  ].join("\\n") + "\\n";
}

function requireOptionValue(argv, flag, message) {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith("-")) {
    process.stderr.write(message + "\\n");
    process.exit(2);
  }
  return value;
}

const args = process.argv.slice(2);

if (args.length === 0) {
  process.stdout.write(
    JSON.stringify({
      service: CONFIG.service,
      version: CONFIG.version,
      currency: CONFIG.currency,
      taxRate: CONFIG.taxRate,
      ready: true
    }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  process.stdout.write(formatHelp());
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write(\`\${CONFIG.service} \${CONFIG.version}\\n\`);
  process.exit(0);
}

if (args[0] === "quote") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: acme-ledger quote --currency <code> --tax <rate> <amount>\\n");
    process.exit(0);
  }
  requireOptionValue(args, "--currency", "Error: --currency requires a 3-letter currency code");
  const rateRaw = requireOptionValue(args, "--tax", "Error: --tax requires a numeric rate");
  if (rateRaw !== undefined && Number.isNaN(Number(rateRaw))) {
    process.stderr.write("Error: --tax requires a numeric rate\\n");
    process.exit(2);
  }
  const amount = Number(args[args.length - 1] ?? "100");
  const total = Number((amount * (1 + CONFIG.taxRate)).toFixed(2));
  process.stdout.write(
    JSON.stringify({ currency: CONFIG.currency, subtotal: amount, taxRate: CONFIG.taxRate, total }) + "\\n"
  );
  process.exit(0);
}

if (args[0] === "validate") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: acme-ledger validate (reads invoice JSON from stdin)\\n");
    process.exit(0);
  }
  const payload = fs.readFileSync(0, "utf8").trim();
  if (!payload) {
    process.stderr.write("Error: empty stdin payload\\n");
    process.exit(2);
  }
  try {
    const parsed = JSON.parse(payload);
    process.stdout.write(JSON.stringify({ valid: true, keys: Object.keys(parsed).length }) + "\\n");
    process.exit(0);
  } catch {
    process.stderr.write("Error: invalid invoice JSON on stdin\\n");
    process.exit(2);
  }
}

if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}

process.stderr.write(\`Error: unknown command \${args[0]}\\n\`);
process.exit(2);
`;
}

function scaffoldMiniProject(projectDir: string): string {
  const binPath = path.join(projectDir, BIN_REL);
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });

  fs.writeFileSync(
    path.join(projectDir, "package.json"),
    JSON.stringify(
      {
        name: "acme-ledger",
        version: "1.4.0",
        type: "module",
        bin: {
          "acme-ledger": `./${BIN_REL}`
        },
        scripts: {
          start: "node src/routes.js"
        },
        dependencies: {
          express: "^4.19.2"
        }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  fs.writeFileSync(binPath, buildBaselineCliSource(), "utf8");

  fs.writeFileSync(
    path.join(projectDir, "src", "routes.js"),
    [
      'import express from "express";',
      "",
      "export function registerRoutes(app) {",
      '  app.get("/health", (_req, res) => res.json({ ok: true }));',
      '  app.get("/v1/invoices", (_req, res) => res.json({ items: [] }));',
      '  app.post("/v1/invoices", (_req, res) => res.status(201).json({ created: true }));',
      '  app.get("/v1/invoices/:id", (_req, res) => res.json({ id: "inv-1" }));',
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(projectDir, "openapi.yaml"),
    [
      "openapi: 3.1.0",
      "info:",
      "  title: Acme Ledger API",
      "  version: 1.4.0",
      "servers:",
      "  - url: http://127.0.0.1:4100",
      "paths:",
      "  /health:",
      "    get:",
      "      responses:",
      '        "200":',
      "          description: Health check",
      "  /v1/invoices:",
      "    get:",
      "      responses:",
      '        "200":',
      "          description: List invoices",
      ""
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(projectDir, ".env.example"),
    `PORT=4100\nAPI_KEY=${DUMMY_SECRET}\n`,
    "utf8"
  );

  return binPath;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex10-"));
const projectDir = path.join(tempRoot, "acme-ledger");
const vaultDir = path.join(tempRoot, "vault-isolated");
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  VIBECODE_VAULT_DIR: vaultDir
};

try {
  // 1. Scaffold realistic multi-tier mini project inside os.tmpdir()
  const binPath = scaffoldMiniProject(projectDir);
  console.log(
    `1. scaffold mini project -> ok (package.json bin=${BIN_REL}, Express routes, openapi.yaml, .env.example PORT=4100)`
  );

  // 2. Discover project (both --pretty and JSON) and assert zero secret leakage
  const discoverPretty = runVibecode(["discover", "--dir", projectDir, "--pretty"], tempRoot, env);
  assert.equal(discoverPretty.status, 0, `discover --pretty failed:\n${discoverPretty.stdout}\n${discoverPretty.stderr}`);
  assert.equal(
    discoverPretty.stdout.includes(ANSI_ESCAPE),
    false,
    "discover --pretty must emit zero ANSI codes when piped"
  );
  assert.match(discoverPretty.stdout, /vibecode-anything discover acme-ledger/);
  assert.match(discoverPretty.stdout, /4100/);
  assert.match(discoverPretty.stdout, /bin\/ledger\.mjs/);
  assert.match(discoverPretty.stdout, /openapi\.yaml/);
  assert.match(discoverPretty.stdout, /\/v1\/invoices/);

  const discoverJson = runVibecode<ProjectDiscoveryReport>(["discover", "--dir", projectDir], tempRoot, env);
  assert.equal(discoverJson.status, 0, `discover JSON failed:\n${discoverJson.stdout}\n${discoverJson.stderr}`);
  assert.ok(discoverJson.json, "expected valid JSON from discover");
  const report = discoverJson.json;
  assert.equal(report.ok, true);
  assert.equal(report.projectName, "acme-ledger");
  assert.ok(
    report.entrypoints.some((ep) => ep.kind === "cli" && ep.path === BIN_REL && ep.command === `node ${BIN_REL}`),
    `expected CLI bin entrypoint ${BIN_REL}, got ${JSON.stringify(report.entrypoints)}`
  );
  assert.ok(
    report.routes.some((r) => r.method === "GET" && r.path === "/health"),
    "expected GET /health route"
  );
  assert.ok(
    report.routes.some((r) => r.method === "POST" && r.path === "/v1/invoices"),
    "expected POST /v1/invoices route"
  );
  assert.ok(
    report.specs.some((s) => s.kind === "openapi" && s.path === "openapi.yaml"),
    "expected openapi.yaml spec"
  );
  assert.ok(report.ports.includes(4100), `expected inferred port 4100, got ${JSON.stringify(report.ports)}`);
  assert.ok(
    report.frameworks.some((f) => f.id === "express"),
    `expected express framework, got ${JSON.stringify(report.frameworks)}`
  );
  assertNoLeaks(
    [
      { label: "discover --pretty stdout", content: discoverPretty.stdout },
      { label: "discover JSON stdout", content: discoverJson.stdout }
    ],
    [DUMMY_SECRET, "vault-isolated"]
  );
  console.log(
    `2. discover (--pretty + JSON) -> ok (cli=${BIN_REL}, routes=${report.routes.length}, specs=${report.specs.length}, ports=${report.ports.join(",")}, zero secrets)`
  );

  // 3. Auto-discovered refactor lock with zero --source flag
  const locked = runVibecode(["lock", "--strict", "--pretty"], projectDir, env);
  assert.equal(locked.status, 0, `lock --strict --pretty failed:\n${locked.stdout}\n${locked.stderr}`);
  assert.equal(
    locked.stdout.includes(ANSI_ESCAPE),
    false,
    "lock --pretty must emit zero ANSI codes when piped"
  );
  assert.match(locked.stdout, /\[LOCKED\]/);
  assert.match(locked.stdout, /Domain: cli/);
  assert.match(locked.stdout, /Baseline: pass/);

  const contractPath = path.join(projectDir, ".vibecode", "contract.json");
  const specPath = path.join(projectDir, ".vibecode", "SPEC.md");
  const lockPath = path.join(projectDir, ".vibecode", "lock.json");
  assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
  assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");
  assert.equal(fs.existsSync(lockPath), true, "expected .vibecode/lock.json");

  const originalContractRaw = fs.readFileSync(contractPath, "utf8");
  const specRaw = fs.readFileSync(specPath, "utf8");
  const lockRaw = fs.readFileSync(lockPath, "utf8");
  assertNoLeaks(
    [
      { label: "lock --pretty stdout", content: locked.stdout },
      { label: ".vibecode/contract.json", content: originalContractRaw },
      { label: ".vibecode/SPEC.md", content: specRaw },
      { label: ".vibecode/lock.json", content: lockRaw }
    ],
    [DUMMY_SECRET, "vault-isolated", ".vibecode-vault"]
  );

  const manifest = JSON.parse(lockRaw) as LockManifest;
  assert.equal(manifest.domain, "cli");
  assert.equal(manifest.baselineVerified, true);
  assert.equal(manifest.baselineGate, "pass");
  assert.equal(manifest.baselineHardParity, 1);
  assert.ok(manifest.visibleInvariants >= 5, `expected >= 5 visible invariants, got ${manifest.visibleInvariants}`);
  assert.ok(manifest.holdoutInvariants >= 1, `expected >= 1 holdout invariant, got ${manifest.holdoutInvariants}`);
  assert.ok(
    manifest.fingerprintedFiles.includes(BIN_REL),
    `expected ${BIN_REL} in fingerprintedFiles: ${JSON.stringify(manifest.fingerprintedFiles)}`
  );
  assert.ok(
    manifest.verifyCommand.includes(BIN_REL) && manifest.verifyCommand.includes("--strict"),
    `expected verifyCommand to include ${BIN_REL} and --strict, got: ${manifest.verifyCommand}`
  );
  console.log(
    `3. lock --strict --pretty (no --source) -> exit 0 ([LOCKED], domain=${manifest.domain}, ${manifest.visibleInvariants} visible + ${manifest.holdoutInvariants} vault holdouts, parity=100%)`
  );

  // 4. Introduce subtle refactor bug -> verify catches regression (exit 1)
  fs.writeFileSync(binPath, buildBuggyRefactorCliSource(), "utf8");
  const targetCmd = `node ${BIN_REL}`;
  const brokenVerify = runVibecode<ParityReport>(["verify", "--target", targetCmd, "--strict"], projectDir, env);
  assert.equal(
    brokenVerify.status,
    1,
    `expected buggy refactor verify exit 1, got ${brokenVerify.status}\n${brokenVerify.stdout}\n${brokenVerify.stderr}`
  );
  assert.ok(brokenVerify.json, "expected JSON ParityReport from verify");
  assert.equal(brokenVerify.json.gate.passed, false);
  assert.equal(brokenVerify.json.gate.status, "fail");
  assert.ok(
    brokenVerify.json.hard.failed >= 2,
    `expected >= 2 failed hard invariants (visible + holdout), got ${brokenVerify.json.hard.failed}`
  );
  const failedVisible = brokenVerify.json.results
    .filter((r) => r.status === "fail" && r.metrics?.redacted !== true)
    .map((r) => r.id);
  const failedHoldouts = brokenVerify.json.results.filter((r) => r.status === "fail" && r.metrics?.redacted === true);
  assert.ok(failedVisible.includes("inv-cli-noargs"), `expected inv-cli-noargs failure, got ${failedVisible.join(", ")}`);
  assert.ok(failedHoldouts.length >= 1, "expected at least 1 redacted holdout failure");
  console.log(
    `4. verify buggy refactor --strict -> exit ${brokenVerify.status} (gate=${brokenVerify.json.gate.status}, hardFailed=${brokenVerify.json.hard.failed}, visible=${failedVisible.join(",")}, redactedHoldouts=${failedHoldouts.length})`
  );

  // 5. Sneaky AI agent weakens .vibecode/contract.json -> lock --check catches tampering (exit 1)
  const tamperedContract = JSON.parse(originalContractRaw) as ContractV02;
  tamperedContract.thresholds.hardBehavioralParity = 0.5;
  for (const inv of tamperedContract.invariants) {
    if (inv.id === "inv-cli-noargs") {
      delete inv.expected.goldenStdout;
    }
  }
  fs.writeFileSync(contractPath, JSON.stringify(tamperedContract, null, 2) + "\n", "utf8");

  const tamperCheck = runVibecode<LockCheckResult>(["lock", "--check"], projectDir, env);
  assert.equal(
    tamperCheck.status,
    1,
    `expected tampered lock --check exit 1, got ${tamperCheck.status}\n${tamperCheck.stdout}\n${tamperCheck.stderr}`
  );
  assert.ok(tamperCheck.json, "expected JSON from lock --check");
  assert.equal(tamperCheck.json.exists, true);
  assert.equal(tamperCheck.json.valid, false);
  assert.equal(tamperCheck.json.contractTampered, true);
  assert.notEqual(tamperCheck.json.currentContractSha256, tamperCheck.json.lockedContractSha256);

  const tamperPretty = runVibecode(["lock", "--check", "--pretty"], projectDir, env);
  assert.equal(tamperPretty.status, 1);
  assert.match(tamperPretty.stdout, /\[TAMPERED\]/);
  console.log(
    `5. lock --check (tampered contract) -> exit ${tamperCheck.status} (valid=${tamperCheck.json.valid}, contractTampered=${tamperCheck.json.contractTampered})`
  );

  // 6. Restore contract, apply clean refactor -> lock --check (exit 0, sourceChanged: true) + verify (exit 0, 100% parity)
  fs.writeFileSync(contractPath, originalContractRaw, "utf8");
  fs.writeFileSync(binPath, buildCleanRefactoredCliSource(), "utf8");

  const cleanCheck = runVibecode<LockCheckResult>(["lock", "--check"], projectDir, env);
  assert.equal(
    cleanCheck.status,
    0,
    `expected restored lock --check exit 0, got ${cleanCheck.status}\n${cleanCheck.stdout}\n${cleanCheck.stderr}`
  );
  assert.ok(cleanCheck.json, "expected JSON from restored lock --check");
  assert.equal(cleanCheck.json.exists, true);
  assert.equal(cleanCheck.json.valid, true);
  assert.equal(cleanCheck.json.contractTampered, false);
  assert.equal(cleanCheck.json.sourceChanged, true);
  assert.equal(cleanCheck.json.currentContractSha256, cleanCheck.json.lockedContractSha256);
  assert.notEqual(cleanCheck.json.currentSourceFingerprint, cleanCheck.json.lockedSourceFingerprint);

  const fixedVerify = runVibecode<ParityReport>(["verify", "--target", targetCmd, "--strict"], projectDir, env);
  assert.equal(
    fixedVerify.status,
    0,
    `expected clean refactor verify exit 0, got ${fixedVerify.status}\n${fixedVerify.stdout}\n${fixedVerify.stderr}`
  );
  assert.ok(fixedVerify.json, "expected JSON ParityReport from clean verify");
  assert.equal(fixedVerify.json.gate.passed, true);
  assert.equal(fixedVerify.json.gate.status, "pass");
  assert.equal(fixedVerify.json.hard.failed, 0);
  assert.equal(fixedVerify.json.hard.parity, 1);

  const postVerifyCheck = runVibecode<LockCheckResult>(["lock", "--check"], projectDir, env);
  assert.equal(postVerifyCheck.status, 0, "verify must not invalidate contract lock");
  assert.equal(postVerifyCheck.json?.contractTampered, false);
  assert.equal(postVerifyCheck.json?.sourceChanged, true);

  console.log(
    `6. restore + clean refactor -> lock --check exit ${cleanCheck.status} (sourceChanged=${cleanCheck.json.sourceChanged}, contractTampered=${cleanCheck.json.contractTampered}) & verify --strict exit ${fixedVerify.status} (hard=${fixedVerify.json.hard.passed}/${fixedVerify.json.hard.evaluated}, parity=100%)`
  );
} finally {
  removeDirSafe(tempRoot);
}
