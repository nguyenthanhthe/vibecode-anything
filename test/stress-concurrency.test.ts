import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  REPLAY_CACHE_FILENAME,
  REPLAY_CACHE_SCHEMA_VERSION,
  type ReplayCacheStore
} from "../dist/core/cache.js";
import {
  buildSpecMarkdown,
  formatPrettyDiff,
  formatPrettyReport,
  makeDefaultContract,
  parseYaml,
  readContractWithHoldouts,
  redactHoldoutResult,
  renderJunitXml,
  renderParityBadgeSvg,
  renderPrCommentMarkdown,
  renderSarifReport,
  resolveHoldoutVaultPath,
  resolveWorkspace,
  scoreReport,
  verifyContract,
  VibecodeError,
  writeContract,
  writeHtmlReport,
  writeSpecFile
} from "../dist/index.js";
import type {
  ContractV02,
  Invariant,
  InvariantResult,
  RunHistoryEntry
} from "../dist/index.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (value: string): string => `"${value}"`;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    throw err;
  }
}

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------------------------------------------------------- *
 * 1. Concurrent --cache verification stress
 * ---------------------------------------------------------------- */

test("Stress 1: 3 parallel verifyContract() calls with useCache=true share replay.json without corruption and warm run hits cache", { timeout: 60000 }, async () => {
  const tmpDir = makeTempDir("vibecode-stress-cache-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  await withVaultEnv(vaultDir, async () => {
    try {
      const cliScript = path.join(workDir, "calc-cli.mjs");
      fs.writeFileSync(
        cliScript,
        [
          "const [op, raw] = process.argv.slice(2);",
          "const n = Number(raw ?? '0');",
          "if (op === 'square') { process.stdout.write(JSON.stringify({ op, input: n, out: n * n }) + '\\n'); process.exit(0); }",
          "if (op === 'cube') { process.stdout.write(JSON.stringify({ op, input: n, out: n * n * n }) + '\\n'); process.exit(0); }",
          "if (op === 'double') { process.stdout.write(JSON.stringify({ op, input: n, out: n * 2 }) + '\\n'); process.exit(0); }",
          "if (op === 'inc') { process.stdout.write(JSON.stringify({ op, input: n, out: n + 1 }) + '\\n'); process.exit(0); }",
          "if (op === 'neg') { process.stdout.write(JSON.stringify({ op, input: n, out: -n }) + '\\n'); process.exit(0); }",
          "process.stderr.write('unknown op\\n');",
          "process.exit(2);"
        ].join("\n") + "\n",
        "utf8"
      );

      const target = `${quote(process.execPath)} ${quote(cliScript)}`;
      const cases: ReadonlyArray<{ id: string; op: string; arg: string; expectedOut: number }> = [
        { id: "inv-cache-square", op: "square", arg: "7", expectedOut: 49 },
        { id: "inv-cache-cube", op: "cube", arg: "4", expectedOut: 64 },
        { id: "inv-cache-double", op: "double", arg: "21", expectedOut: 42 },
        { id: "inv-cache-inc", op: "inc", arg: "99", expectedOut: 100 },
        { id: "inv-cache-neg", op: "neg", arg: "13", expectedOut: -13 }
      ];

      const contract: ContractV02 = makeDefaultContract({
        name: "concurrent-cache-cli",
        domain: "cli",
        source: target
      });
      contract.invariants = cases.map((c): Invariant => ({
        id: c.id,
        domain: "cli",
        type: "command",
        severity: "hard",
        description: `Verify ${c.op}(${c.arg}) === ${c.expectedOut}`,
        tags: ["cli", "cache-stress"],
        input: { args: [c.op, c.arg] },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.op", equals: c.op },
            { path: "$.out", equals: c.expectedOut }
          ]
        },
        tolerance: {}
      }));

      writeContract(contract, workDir, { force: true, replaceHoldouts: true });

      const [r1, r2, r3] = await Promise.all([
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false }),
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false }),
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false })
      ]);

      for (const [idx, rep] of [r1, r2, r3].entries()) {
        assert.equal(rep.gate.passed, true, `Parallel run #${idx + 1} should pass`);
        assert.equal(rep.hard.passed, 5);
        assert.equal(rep.hard.total, 5);
        assert.equal(rep.results.length, 5);
      }

      const { cacheDir } = resolveWorkspace(workDir);
      const replayPath = path.join(cacheDir, REPLAY_CACHE_FILENAME);
      assert.equal(fs.existsSync(replayPath), true, "Expected .vibecode/cache/replay.json to exist");
      assert.equal(fs.existsSync(`${replayPath}.tmp`), false, "No leftover .tmp file after atomic rename");

      const parsedCache = JSON.parse(fs.readFileSync(replayPath, "utf8")) as ReplayCacheStore;
      assert.equal(parsedCache.schemaVersion, REPLAY_CACHE_SCHEMA_VERSION);
      assert.equal(Object.keys(parsedCache.entries).length, 5);

      const warmReport = await verifyContract(contract, {
        target,
        cwd: workDir,
        contract,
        useCache: true,
        strict: false
      });
      assert.equal(warmReport.gate.passed, true);
      assert.equal(warmReport.results.length, 5);
      for (const item of warmReport.results) {
        assert.equal(item.status, "pass");
        assert.equal(item.metrics?.cached, true, `Expected warm invariant ${item.id} to be served from cache`);
        assert.equal(item.durationMs, 0);
      }
    } finally {
      cleanupDir(tmpDir);
    }
  });
});

/* ---------------------------------------------------------------- *
 * 2. 60-invariant multi-domain scale stress + zero holdout leaks
 * ---------------------------------------------------------------- */

test("Stress 2: 60-invariant multi-domain scale renders SPEC, HTML, SARIF, JUnit, PR Markdown, SVG badge, and pretty formats cleanly with zero holdout leaks", () => {
  const tmpDir = makeTempDir("vibecode-stress-scale-");
  const workDir = path.join(tmpDir, "workspace");
  const tmpVault = path.join(tmpDir, ".vibecode-vault-scale");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(tmpVault, { recursive: true });

  const SENTINEL = "SECRET_STRESS_SENTINEL";

  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = tmpVault;
  try {
    const invariants: Invariant[] = [];

    // 20 CLI visible invariants (18 hard, 2 soft)
    for (let i = 1; i <= 20; i++) {
      invariants.push({
        id: `inv-scale-cli-${String(i).padStart(2, "0")}`,
        domain: "cli",
        type: "command",
        severity: i <= 18 ? "hard" : "soft",
        description: `CLI command check #${i}`,
        tags: ["cli", "scale"],
        input: { args: ["cmd", String(i)] },
        expected: { exitCode: 0, stdoutContains: [`ok-${i}`] },
        tolerance: {}
      });
    }

    // 15 API visible invariants
    for (let i = 1; i <= 15; i++) {
      invariants.push({
        id: `inv-scale-api-${String(i).padStart(2, "0")}`,
        domain: "api",
        type: "http",
        severity: "hard",
        description: `API endpoint GET /items/${i}`,
        tags: ["api", "scale"],
        input: { method: "GET", path: `/items/${i}` },
        expected: {
          status: 200,
          jsonPaths: [{ path: "$.id", equals: i }]
        },
        tolerance: {}
      });
    }

    // 15 Repo visible invariants
    for (let i = 1; i <= 15; i++) {
      invariants.push({
        id: `inv-scale-repo-${String(i).padStart(2, "0")}`,
        domain: "repo",
        type: "repo_exports",
        severity: "hard",
        description: `Repo export module #${i}`,
        tags: ["repo", "scale"],
        input: { modulePath: `src/mod-${i}.ts`, language: "ts" },
        expected: {
          filesPresent: [`src/mod-${i}.ts`],
          exports: [{ name: `handler${i}`, kind: "function" }]
        },
        tolerance: {}
      });
    }

    // 10 vault holdout invariants embedding SECRET_STRESS_SENTINEL
    for (let i = 1; i <= 10; i++) {
      invariants.push({
        id: `inv-scale-holdout-${String(i).padStart(2, "0")}`,
        domain: "cli",
        type: "command",
        severity: "hard",
        holdout: true,
        holdoutHint: `Boundary check #${i} failed (redacted)`,
        description: `Secret holdout ${SENTINEL} case ${i}`,
        tags: ["cli", "holdout"],
        input: { args: ["--boundary", `${SENTINEL}_${i}`] },
        expected: {
          exitCode: 2,
          stderrContains: [`${SENTINEL}_ERR_${i}`]
        },
        tolerance: {}
      });
    }

    assert.equal(invariants.length, 60);

    const contract: ContractV02 = makeDefaultContract({
      name: "scale-stress-60",
      domain: "cli",
      source: "node candidate.mjs"
    });
    contract.target.domains = ["cli", "api", "repo"];
    contract.invariants = invariants;

    const contractPath = writeContract(contract, workDir, { force: true, replaceHoldouts: true });
    const vaultFilePath = resolveHoldoutVaultPath(workDir);
    assert.equal(fs.existsSync(contractPath), true);
    assert.equal(fs.existsSync(vaultFilePath), true);
    assert.ok(vaultFilePath.startsWith(path.resolve(tmpVault)));

    const hydrated = readContractWithHoldouts(workDir);
    assert.equal(hydrated.invariants.length, 60);

    const specRun1 = buildSpecMarkdown(hydrated, 10);
    const specRun2 = buildSpecMarkdown(hydrated, 10);
    assert.equal(specRun1, specRun2, "buildSpecMarkdown must be byte-for-byte deterministic across runs");
    assert.match(specRun1, /\| Visible Invariants \| 50 \|/);
    assert.match(specRun1, /10 unseen holdout invariants/);

    // Construct a 60-result report with passing, failing visible, warned soft, and redacted failing holdouts
    const results: InvariantResult[] = hydrated.invariants.map((inv, idx): InvariantResult => {
      if (inv.holdout === true) {
        const holdoutFailing = idx >= 56;
        const rawHoldoutOutcome: InvariantResult = holdoutFailing
          ? {
              id: inv.id,
              type: inv.type,
              severity: inv.severity,
              status: "fail",
              score: 0,
              failures: [`Expected ${SENTINEL} from ${vaultFilePath}`],
              diff: { goldenStdout: { unified: `-${SENTINEL}\n+actual\n` } },
              repro: `vibecode-anything verify --target "node candidate.mjs" --invariant ${inv.id} # ${SENTINEL}`,
              metrics: { exitCode: 0 },
              durationMs: 7
            }
          : {
              id: inv.id,
              type: inv.type,
              severity: inv.severity,
              status: "pass",
              score: 1,
              metrics: { exitCode: 2, redacted: true },
              durationMs: 5
            };
        return redactHoldoutResult(inv, rawHoldoutOutcome, false);
      }

      if (inv.id === "inv-scale-cli-01" || inv.id === "inv-scale-api-01") {
        return {
          id: inv.id,
          type: inv.type,
          severity: inv.severity,
          status: "fail",
          score: 0,
          failures: [`Visible mismatch in ${inv.id}`],
          diff: {
            unified: `--- expected\n+++ actual\n@@ -1 +1 @@\n-ok-1\n+broken-1\n`
          },
          repro: `vibecode-anything verify --target "node candidate.mjs" --invariant ${inv.id}`,
          durationMs: 12
        };
      }

      if (inv.severity === "soft") {
        return {
          id: inv.id,
          type: inv.type,
          severity: "soft",
          status: "warn",
          score: 0.78,
          failures: [`Soft warning on ${inv.id}`],
          durationMs: 9
        };
      }

      return {
        id: inv.id,
        type: inv.type,
        severity: inv.severity,
        status: "pass",
        score: 1,
        durationMs: 4
      };
    });

    const report = scoreReport(hydrated, results);
    assert.equal(report.total, 60);
    assert.equal(report.gate.status, "fail");

    const history: RunHistoryEntry[] = [
      {
        iteration: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        durationMs: 420,
        parity: 0.7,
        compositeScore: 0.72,
        hardPassed: 40,
        hardTotal: 58,
        gateStatus: "fail",
        failingInvariantIds: ["inv-scale-cli-01", "inv-scale-api-01"]
      },
      {
        iteration: 2,
        timestamp: "2026-01-01T00:01:00.000Z",
        durationMs: 390,
        parity: report.hard.parity,
        compositeScore: report.compositeScore,
        hardPassed: report.hard.passed,
        hardTotal: report.hard.total,
        gateStatus: report.gate.status,
        failingInvariantIds: ["inv-scale-cli-01", "inv-scale-api-01"]
      }
    ];

    const t0 = performance.now();
    const htmlPath = writeHtmlReport(workDir, {
      contract: hydrated,
      report,
      history,
      workspaceDir: workDir
    });
    const html = fs.readFileSync(htmlPath, "utf8");
    const sarif = renderSarifReport(report, {
      contractName: hydrated.target.name,
      target: "node candidate.mjs"
    });
    const junit = renderJunitXml(report, {
      suiteName: "scale-stress-60",
      target: "node candidate.mjs"
    });
    const prMarkdown = renderPrCommentMarkdown(report, {
      contractName: hydrated.target.name,
      target: "node candidate.mjs",
      holdoutCount: 10
    });
    const badgeSvg = renderParityBadgeSvg(report, { label: "scale parity" });
    const prettyReport = formatPrettyReport(report, {
      contractName: hydrated.target.name,
      target: "node candidate.mjs"
    });
    const prettyDiff = formatPrettyDiff(report);
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 5000, `Expected all 7 formatters to complete fast (<5000ms), took ${elapsedMs.toFixed(1)}ms`);

    // Validate structure of every output
    assert.match(html, /^<!DOCTYPE html>/i);
    assert.match(html, /Iteration Convergence/);
    assert.match(html, /Redacted Holdout Invariant/);

    const sarifDoc = JSON.parse(sarif) as {
      version: string;
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    assert.equal(sarifDoc.version, "2.1.0");
    assert.equal(sarifDoc.runs.length, 1);
    assert.ok(sarifDoc.runs[0].results.length >= 6);

    assert.match(junit, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(junit, /tests="60"/);
    assert.match(junit, /<\/testsuites>\s*$/);

    assert.match(prMarkdown, /## ❌ Vibecode Parity: FAIL — `scale-stress-60`/);
    assert.match(prMarkdown, /### Failing & Warned Invariants/);
    assert.match(prMarkdown, /### Holdout Failures/);

    assert.match(badgeSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(badgeSvg, />scale parity</);
    assert.match(badgeSvg, /<\/svg>\s*$/);

    assert.match(prettyReport, /\[FAIL\] scale-stress-60/);
    assert.match(prettyReport, /Hard Parity:/);
    assert.match(prettyDiff, /\[FAIL\] Parity Diff/);
    assert.match(prettyDiff, /\[holdout redacted\]/);

    // Verify ZERO leaks of SECRET_STRESS_SENTINEL or vault paths anywhere
    const visibleContractJson = fs.readFileSync(contractPath, "utf8");
    const vaultSlash = tmpVault.replace(/\\/g, "/");
    const vaultBaseName = path.basename(tmpVault);

    const outputs: ReadonlyArray<readonly [string, string]> = [
      ["contract.json", visibleContractJson],
      ["SPEC.md", specRun1],
      ["report.html", html],
      ["sarif", sarif],
      ["junit.xml", junit],
      ["pr-markdown", prMarkdown],
      ["badge.svg", badgeSvg],
      ["prettyReport", prettyReport],
      ["prettyDiff", prettyDiff]
    ];

    for (const [label, text] of outputs) {
      assert.equal(text.includes(SENTINEL), false, `${label} leaked ${SENTINEL}`);
      assert.equal(text.includes(tmpVault), false, `${label} leaked raw vault path`);
      assert.equal(text.includes(vaultSlash), false, `${label} leaked slash-normalized vault path`);
      assert.equal(text.includes(vaultBaseName), false, `${label} leaked vault directory name`);
      assert.equal(text.includes("holdouts.json"), false, `${label} leaked holdouts.json`);
    }
  } finally {
    if (prevVault === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prevVault;
    }
    cleanupDir(tmpDir);
  }
});

/* ---------------------------------------------------------------- *
 * 3. YAML depth & scale stress
 * ---------------------------------------------------------------- */

test("Stress 3: parseYaml handles 20-level nested mapping and 300-item sequence cleanly and rejects 36-level nesting bomb with CONTRACT_INVALID", () => {
  // 20-level deep block mapping
  const deep20Lines: string[] = [];
  for (let level = 0; level < 20; level++) {
    const indent = "  ".repeat(level);
    deep20Lines.push(level === 19 ? `${indent}level_${level}: "deep-leaf-ok"` : `${indent}level_${level}:`);
  }
  const parsed20 = parseYaml(deep20Lines.join("\n") + "\n") as Record<string, unknown>;
  let cursor: unknown = parsed20;
  for (let level = 0; level < 20; level++) {
    assert.ok(cursor !== null && typeof cursor === "object", `Expected object at level ${level}`);
    cursor = (cursor as Record<string, unknown>)[`level_${level}`];
  }
  assert.equal(cursor, "deep-leaf-ok");

  // 300-item YAML sequence
  const seqLines: string[] = [];
  for (let i = 0; i < 300; i++) {
    seqLines.push(`- id: item-${i}`);
    seqLines.push(`  index: ${i}`);
    seqLines.push(`  active: ${i % 2 === 0 ? "true" : "false"}`);
    seqLines.push(`  tags: [batch, "tag-${i}"]`);
  }
  const parsed300 = parseYaml(seqLines.join("\n") + "\n");
  assert.ok(Array.isArray(parsed300), "Expected 300-item YAML sequence to parse as an array");
  assert.equal(parsed300.length, 300);
  assert.deepEqual(parsed300[0], { id: "item-0", index: 0, active: true, tags: ["batch", "tag-0"] });
  assert.deepEqual(parsed300[149], { id: "item-149", index: 149, active: false, tags: ["batch", "tag-149"] });
  assert.deepEqual(parsed300[299], { id: "item-299", index: 299, active: false, tags: ["batch", "tag-299"] });

  // 36-level deep YAML bomb (> MAX_YAML_DEPTH = 32)
  const bomb36Lines: string[] = [];
  for (let level = 0; level < 36; level++) {
    const indent = "  ".repeat(level);
    bomb36Lines.push(level === 35 ? `${indent}n${level}: "boom"` : `${indent}n${level}:`);
  }
  assert.throws(
    () => parseYaml(bomb36Lines.join("\n") + "\n"),
    (err: unknown) => {
      assert.ok(err instanceof VibecodeError, "Expected VibecodeError for YAML nesting bomb");
      assert.equal(err.code, "CONTRACT_INVALID");
      assert.match(err.message, /Maximum YAML nesting depth/i);
      return true;
    }
  );
});

/* ---------------------------------------------------------------- *
 * 4. Unicode & whitespace workspace path stress
 * ---------------------------------------------------------------- */

test("Stress 4: Unicode and whitespace workspace paths work end-to-end across store, vault, SPEC, verifyContract, and HTML report", { timeout: 60000 }, async () => {
  const tmpDir = makeTempDir("vibecode-stress-unicode-");
  const workDir = path.join(tmpDir, "vibecode café 日本語 test");
  const vaultDir = path.join(tmpDir, "vault café isolated");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const holdoutSentinel = "UNICODE_HOLDOUT_SECRET_991";

  await withVaultEnv(vaultDir, async () => {
    try {
      const cliPath = path.join(workDir, "echo café tool.mjs");
      fs.writeFileSync(
        cliPath,
        [
          "const args = process.argv.slice(2);",
          "if (args[0] === 'greet') { process.stdout.write('Bonjour café: ' + (args[1] || 'world') + '\\n'); process.exit(0); }",
          "if (args[0] === 'info') { process.stdout.write(JSON.stringify({ ok: true, label: 'café-日本語' }) + '\\n'); process.exit(0); }",
          `if (args[0] === '--holdout') { process.stderr.write(${JSON.stringify(holdoutSentinel)} + '\\n'); process.exit(2); }`,
          "process.exit(1);"
        ].join("\n") + "\n",
        "utf8"
      );

      const target = `${quote(process.execPath)} ${quote(cliPath)}`;
      const contract: ContractV02 = makeDefaultContract({
        name: "unicode café cli",
        domain: "cli",
        source: target
      });
      contract.invariants = [
        {
          id: "inv-unicode-greet",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Greets with Unicode accents",
          tags: ["cli", "unicode"],
          input: { args: ["greet", "crème"] },
          expected: { exitCode: 0, stdoutExact: "Bonjour café: crème\n" },
          tolerance: {}
        },
        {
          id: "inv-unicode-info",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Returns JSON with Unicode label",
          tags: ["cli", "unicode"],
          input: { args: ["info"] },
          expected: {
            exitCode: 0,
            jsonPaths: [
              { path: "$.ok", equals: true },
              { path: "$.label", equals: "café-日本語" }
            ]
          },
          tolerance: {}
        },
        {
          id: "inv-unicode-holdout",
          domain: "cli",
          type: "command",
          severity: "hard",
          holdout: true,
          holdoutHint: "Unicode holdout boundary",
          description: `Hidden ${holdoutSentinel}`,
          tags: ["cli", "holdout"],
          input: { args: ["--holdout"] },
          expected: { exitCode: 2, stderrContains: [holdoutSentinel] },
          tolerance: {}
        }
      ];

      const writtenContractPath = writeContract(contract, workDir, { force: true, replaceHoldouts: true });
      assert.equal(fs.existsSync(writtenContractPath), true);

      const vaultPath = resolveHoldoutVaultPath(workDir);
      assert.equal(fs.existsSync(vaultPath), true, "Holdout vault file should exist for Unicode workspace");
      assert.ok(vaultPath.startsWith(path.resolve(vaultDir)));

      const hydrated = readContractWithHoldouts(workDir);
      assert.equal(hydrated.invariants.length, 3);

      const specPath = writeSpecFile(workDir, { contract: hydrated, holdoutCount: 1 });
      assert.equal(fs.existsSync(specPath), true);
      const specText = fs.readFileSync(specPath, "utf8");
      assert.match(specText, /inv-unicode-greet/);
      assert.match(specText, /inv-unicode-info/);
      assert.equal(specText.includes(holdoutSentinel), false, "SPEC.md must not leak holdout sentinel");

      const report = await verifyContract(hydrated, {
        target,
        cwd: workDir,
        contract: hydrated,
        strict: true
      });
      assert.equal(report.gate.passed, true, `Expected 100% pass in Unicode dir; reasons=${JSON.stringify(report.gate.reasons)}`);
      assert.equal(report.gate.status, "pass");
      assert.equal(report.hard.passed, 3);
      assert.equal(report.hard.total, 3);
      assert.equal(report.parity, 1);

      const htmlPath = writeHtmlReport(workDir, {
        contract: hydrated,
        report,
        workspaceDir: workDir
      });
      assert.equal(fs.existsSync(htmlPath), true);
      const html = fs.readFileSync(htmlPath, "utf8");
      assert.match(html, /^<!DOCTYPE html>/i);
      assert.match(html, /unicode café cli/);
      assert.match(html, /100\.0%/);
      assert.match(html, /PASS/);
      assert.equal(html.includes(holdoutSentinel), false, "HTML report must not leak holdout sentinel");
    } finally {
      cleanupDir(tmpDir);
    }
  });
});

/* ---------------------------------------------------------------- *
 * 5. Fragmented stdio MCP stress (7-byte chunks)
 * ---------------------------------------------------------------- */

test("Stress 5: MCP stdio server parses 8 fragmented 7-byte chunked JSON-RPC requests in exact order with zero stdout garbage", { timeout: 60000 }, async () => {
  const tmpDir = makeTempDir("vibecode-stress-mcp-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd: workDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      VIBECODE_VAULT_DIR: vaultDir,
      VIBECODE_MCP_DEBUG: ""
    }
  });

  let stdoutBuf = "";
  let stderrText = "";
  const parsedResponses: JsonRpcResponse[] = [];
  const garbageLines: string[] = [];
  let onResponseNotify: (() => void) | null = null;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let nl: number;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const rawLine = stdoutBuf.slice(0, nl).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (rawLine.length === 0) {
        garbageLines.push("(empty line)");
        continue;
      }
      try {
        const msg = JSON.parse(rawLine) as JsonRpcResponse;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
          garbageLines.push(rawLine);
          continue;
        }
        parsedResponses.push(msg);
        onResponseNotify?.();
      } catch {
        garbageLines.push(rawLine);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  async function waitForResponseCount(expectedCount: number, timeoutMs = 30000): Promise<void> {
    if (parsedResponses.length >= expectedCount) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onResponseNotify = null;
        reject(
          new Error(
            `Timed out waiting for ${expectedCount} MCP responses (got ${parsedResponses.length}); stderr=${stderrText}`
          )
        );
      }, timeoutMs);
      onResponseNotify = () => {
        if (parsedResponses.length >= expectedCount) {
          clearTimeout(timer);
          onResponseNotify = null;
          resolve();
        }
      };
    });
  }

  try {
    // 1. Initialize protocol cleanly
    const initPayload =
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "stress-mcp-client", version: "0.4.0" }
        }
      }) + "\n";
    child.stdin.write(initPayload);
    await waitForResponseCount(1);
    assert.equal(parsedResponses[0].id, 1);
    assert.ok(parsedResponses[0].result, "Expected initialize result");

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 2. Build 8-request stream and drip-feed in 7-byte chunks with brief delays
    const requests = [
      { jsonrpc: "2.0", id: 101, method: "ping" },
      { jsonrpc: "2.0", id: 102, method: "tools/list" },
      { jsonrpc: "2.0", id: 103, method: "resources/list" },
      { jsonrpc: "2.0", id: 104, method: "prompts/list" },
      { jsonrpc: "2.0", id: 105, method: "tools/call", params: { name: "vibecode_status", arguments: {} } },
      { jsonrpc: "2.0", id: 106, method: "tools/call", params: { name: "vibecode_doctor", arguments: {} } },
      { jsonrpc: "2.0", id: 107, method: "prompts/get", params: { name: "unknown_prompt_stress" } },
      { jsonrpc: "2.0", id: 108, method: "vibecode/nonexistent_method" }
    ];

    const streamBuffer = Buffer.from(requests.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const CHUNK_BYTES = 7;
    for (let offset = 0; offset < streamBuffer.length; offset += CHUNK_BYTES) {
      const slice = streamBuffer.subarray(offset, Math.min(offset + CHUNK_BYTES, streamBuffer.length));
      child.stdin.write(slice);
      await delay(2);
    }

    await waitForResponseCount(9, 45000);

    // Assert zero stdout garbage and zero stderr noise
    assert.deepEqual(garbageLines, [], `Expected zero stdout garbage lines, got: ${JSON.stringify(garbageLines)}`);
    assert.equal(stdoutBuf, "", `Expected no partial trailing stdout buffer, got: ${JSON.stringify(stdoutBuf)}`);
    assert.equal(stderrText, "", `Expected empty stderr, got: ${stderrText}`);

    const batch = parsedResponses.slice(1);
    assert.equal(batch.length, 8);
    assert.deepEqual(
      batch.map((r) => r.id),
      [101, 102, 103, 104, 105, 106, 107, 108],
      "Responses must arrive in exact FIFO request order"
    );

    // Verify each of the 8 responses
    // 101: ping
    assert.deepEqual(batch[0].result, {});

    // 102: tools/list
    const toolsResult = batch[1].result as { tools: Array<{ name: string }> };
    assert.ok(Array.isArray(toolsResult.tools) && toolsResult.tools.length >= 6);

    // 103: resources/list
    const resourcesResult = batch[2].result as { resources: Array<{ uri: string }> };
    assert.ok(Array.isArray(resourcesResult.resources) && resourcesResult.resources.length >= 4);

    // 104: prompts/list
    const promptsResult = batch[3].result as { prompts: Array<{ name: string }> };
    assert.deepEqual(
      promptsResult.prompts.map((p) => p.name),
      ["vibecode_rebuild_slice", "vibecode_fix_failures"]
    );

    // 105: vibecode_status
    const statusResult = batch[4].result as {
      isError?: boolean;
      structuredContent: { ok: boolean; command: string };
    };
    assert.equal(statusResult.isError, undefined);
    assert.equal(statusResult.structuredContent.ok, true);
    assert.equal(statusResult.structuredContent.command, "status");

    // 106: vibecode_doctor
    const doctorResult = batch[5].result as {
      isError?: boolean;
      structuredContent: { ok: boolean; command: string; checks: unknown[] };
    };
    assert.equal(doctorResult.isError, undefined);
    assert.equal(doctorResult.structuredContent.command, "doctor");
    assert.equal(typeof doctorResult.structuredContent.ok, "boolean");
    assert.ok(Array.isArray(doctorResult.structuredContent.checks) && doctorResult.structuredContent.checks.length > 0);

    // 107: unknown prompt -> -32602
    assert.equal(batch[6].error?.code, -32602);
    assert.match(batch[6].error?.message ?? "", /Unknown prompt/i);

    // 108: unknown method -> -32601
    assert.equal(batch[7].error?.code, -32601);
    assert.match(batch[7].error?.message ?? "", /Method not found/i);
  } finally {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
    cleanupDir(tmpDir);
  }
});
