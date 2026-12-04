#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  writeContract,
  type ContractV02,
  type DiagnosisReport,
  type MutationAuditReport,
  type ParityReport,
  type TrendReport
} from "../../dist/index.js";

type ServerMode = "fast" | "slow-n-plus-1" | "bloated-payload";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface LintStrengthOutput {
  command: string;
  ok: boolean;
  exitCode: number;
  strength?: MutationAuditReport;
}

interface StatusTrendsOutput {
  ok: boolean;
  command: string;
  contract?: {
    exists: boolean;
    holdouts?: number;
  };
  trends?: TrendReport;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const SPARKLINE_RE = /^[▁▂▃▄▅▆▇█]{6}$/;
const VAULT_CANARY = "vault-c10-dogfood-4829";
const HOLDOUT_ID = "inv-holdout-c10-secret-probe";
const HOLDOUT_SENTINEL = "HOLDOUT_SENTINEL_C10_8421";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") throw err;
  }
}

function quoteCmd(value: string): string {
  return value.includes(" ") ? `"${value}"` : value;
}

function runVibecodeAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vibecode CLI timed out for args: ${args.join(" ")}`));
    }, 60000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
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

function buildContract(): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-05T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "dogfood-c10" },
    target: {
      name: "c10-perf-trends-demo",
      domains: ["api", "cli"],
      sources: [
        { id: "src-api", kind: "api", ref: "http://127.0.0.1/api", meta: {} },
        { id: "src-cli", kind: "cli", ref: "node cli-tool.mjs", meta: {} }
      ]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      {
        id: "inv-api-orders-perf",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "GET /orders stays within p95 latency (<=120ms) and payload (<=4096B) budgets",
        tags: ["orders", "perf"],
        sourceId: "src-api",
        input: {
          kind: "http",
          method: "GET",
          path: "/orders",
          runs: 4,
          warmupRuns: 1
        },
        expected: {
          status: 200,
          maxP95Ms: 120,
          maxBytes: 4096
        },
        tolerance: {}
      },
      {
        id: "inv-cli-startup-perf",
        domain: "cli",
        type: "perf_budget",
        severity: "hard",
        description: "CLI status command starts within p95 latency (<=5000ms) and output (<=2048B) budgets",
        tags: ["cli", "perf"],
        sourceId: "src-cli",
        input: {
          kind: "command",
          args: ["status"],
          runs: 3,
          warmupRuns: 1
        },
        expected: {
          exitCode: 0,
          maxP95Ms: 5000,
          maxBytes: 2048
        },
        tolerance: {}
      },
      {
        id: "inv-api-health",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "GET /health returns structured service status JSON",
        tags: ["health"],
        sourceId: "src-api",
        input: {
          method: "GET",
          path: "/health"
        },
        expected: {
          status: 200,
          headers: { "content-type": "application/json" },
          jsonSchema: {
            type: "object",
            required: ["ok", "service"],
            properties: {
              ok: { type: "boolean" },
              service: { type: "string" }
            }
          },
          jsonSubset: { ok: true, service: "orders-api" }
        },
        tolerance: {}
      },
      {
        id: "inv-cli-health",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI status outputs valid ready JSON with empty stderr (replay-cacheable control)",
        tags: ["cli", "health"],
        sourceId: "src-cli",
        input: {
          args: ["status"]
        },
        expected: {
          exitCode: 0,
          stderrExact: "",
          stdoutContains: ["orders-cli", "ready"],
          jsonSchema: {
            type: "object",
            required: ["service", "state"],
            properties: {
              service: { type: "string" },
              state: { type: "string" }
            }
          }
        },
        tolerance: {}
      },
      {
        id: HOLDOUT_ID,
        domain: "cli",
        type: "command",
        severity: "hard",
        holdout: true,
        description: "Vault holdout probe ensuring trends never leak holdout IDs or sentinels",
        tags: ["holdout"],
        sourceId: "src-cli",
        input: {
          args: ["--holdout-check"]
        },
        expected: {
          exitCode: 0,
          stdoutContains: [HOLDOUT_SENTINEL]
        },
        tolerance: {}
      }
    ]
  };
}

function writeCliFixture(workDir: string): string {
  const cliScriptPath = path.join(workDir, "cli-tool.mjs");
  fs.writeFileSync(
    cliScriptPath,
    [
      "const args = process.argv.slice(2);",
      'if (args[0] === "--holdout-check") {',
      `  process.stdout.write(${JSON.stringify(HOLDOUT_SENTINEL + "\n")});`,
      "  process.exit(0);",
      "}",
      'if (args[0] === "status") {',
      '  process.stdout.write(JSON.stringify({ service: "orders-cli", state: "ready" }) + "\\n");',
      "  process.exit(0);",
      "}",
      'process.stderr.write("unknown command\\n");',
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );
  return cliScriptPath;
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c10-"));
  const workDir = path.join(tempRoot, "workspace");
  const vaultDir = path.join(tempRoot, VAULT_CANARY);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const cliEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const key of Object.keys(cliEnv)) {
    if (key.startsWith("VIBECODE_VAR_")) delete cliEnv[key];
  }

  const forbiddenEverywhere = [
    HOLDOUT_SENTINEL,
    VAULT_CANARY,
    vaultDir,
    ".vibecode-vault",
    "holdouts.json"
  ] as const;
  const forbiddenHoldoutId = [HOLDOUT_ID] as const;

  let mode: ServerMode = "fast";
  const hits = { orders: 0, health: 0 };
  const compactOrdersPayload = JSON.stringify({
    orders: [
      { id: "ord-101", totalCents: 1500, status: "paid" },
      { id: "ord-102", totalCents: 2400, status: "shipped" }
    ],
    count: 2
  });
  const bloatedOrdersPayload = JSON.stringify({
    orders: Array.from({ length: 120 }, (_, i) => ({
      id: `ord-${i + 1}`,
      totalCents: 1500 + i,
      status: "paid",
      debugAuditTrail: "x".repeat(96)
    })),
    count: 120
  });
  assert.ok(Buffer.byteLength(compactOrdersPayload, "utf8") < 512, "compact payload must stay small");
  assert.ok(Buffer.byteLength(bloatedOrdersPayload, "utf8") > 16_384, "bloated payload must exceed 16KB");

  let server: http.Server | null = null;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  try {
    writeCliFixture(workDir);
    writeContract(buildContract(), workDir, { force: true, replaceHoldouts: true });

    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/health") {
        hits.health += 1;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, service: "orders-api" }));
        return;
      }
      if (pathname === "/orders") {
        hits.orders += 1;
        if (mode === "slow-n-plus-1") {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
              res.end(compactOrdersPayload);
            }
          }, 160);
          pendingTimers.add(timer);
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(mode === "bloated-payload" ? bloatedOrdersPayload : compactOrdersPayload);
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const cliTarget = `${quoteCmd(process.execPath)} cli-tool.mjs`;
    const targetMapArgs = ["--target-map", `api=${baseUrl}`, "--target-map", `cli=${cliTarget}`];

    // ------------------------------------------------------------------
    // 1. Lint & Strength Audit (`lint --strength --strict`)
    // ------------------------------------------------------------------
    const lintJson = await runVibecodeAsync<LintStrengthOutput>(
      ["lint", "--strength", "--strict"],
      workDir,
      cliEnv
    );
    assert.equal(lintJson.status, 0, `lint --strength --strict failed:\n${lintJson.stdout}\n${lintJson.stderr}`);
    assert.ok(lintJson.json?.strength, "expected strength audit report");
    assert.equal(lintJson.json.ok, true);
    assert.equal(lintJson.json.strength.grade, "A");
    assert.equal(lintJson.json.strength.score, 100);
    assert.equal(lintJson.json.strength.summary.invariants, 4);
    assert.equal(lintJson.json.strength.summary.holdouts, 1);

    const lintPretty = await runVibecodeAsync(
      ["lint", "--strength", "--strict", "--pretty"],
      workDir,
      cliEnv
    );
    assert.equal(lintPretty.status, 0, `lint --pretty failed:\n${lintPretty.stdout}\n${lintPretty.stderr}`);
    assert.equal(lintPretty.stdout.includes(ANSI_ESCAPE), false, "piped lint --pretty must emit zero ANSI");
    assert.match(lintPretty.stdout, /Oracle strength audit: grade A \(100\/100\) PASS \[strict\]/);

    console.log(
      `1. lint --strength --strict -> exit 0 (grade=${lintJson.json.strength.grade}, score=${lintJson.json.strength.score}, invariants=${lintJson.json.strength.summary.invariants}, holdouts=${lintJson.json.strength.summary.holdouts})`
    );

    // ------------------------------------------------------------------
    // 2. Two clean baseline `verify --cache` runs (entries #1-#2)
    // ------------------------------------------------------------------
    mode = "fast";
    const run1 = await runVibecodeAsync<ParityReport>(
      ["verify", ...targetMapArgs, "--cache"],
      workDir,
      cliEnv
    );
    assert.equal(run1.status, 0, `baseline run 1 failed:\n${run1.stdout}\n${run1.stderr}`);
    assert.equal(run1.json?.gate.status, "pass");
    assert.equal(hits.orders, 5, "run 1 must execute warmup(1) + runs(4) = 5 /orders requests");
    assert.equal(hits.health, 1, "run 1 must execute /health once");

    const run2 = await runVibecodeAsync<ParityReport>(
      ["verify", ...targetMapArgs, "--cache"],
      workDir,
      cliEnv
    );
    assert.equal(run2.status, 0, `baseline run 2 failed:\n${run2.stdout}\n${run2.stderr}`);
    assert.equal(run2.json?.gate.status, "pass");
    assert.equal(hits.orders, 10, "run 2 with --cache must still execute perf_budget /orders live (+5 hits)");
    const run2CliHealth = run2.json?.results.find((r) => r.id === "inv-cli-health");
    const run2CliPerf = run2.json?.results.find((r) => r.id === "inv-cli-startup-perf");
    const run2ApiPerf = run2.json?.results.find((r) => r.id === "inv-api-orders-perf");
    assert.equal(run2CliHealth?.metrics?.cached, true, "standard local command invariant must hit replay cache on run 2");
    assert.notEqual(run2CliPerf?.metrics?.cached, true, "CLI perf_budget must bypass replay cache");
    assert.notEqual(run2ApiPerf?.metrics?.cached, true, "HTTP perf_budget must bypass replay cache");

    const replayCachePath = path.join(workDir, ".vibecode", "cache", "replay.json");
    assert.equal(fs.existsSync(replayCachePath), true, "replay cache file must exist after --cache runs");
    const replayCacheRaw = fs.readFileSync(replayCachePath, "utf8");
    assert.equal(replayCacheRaw.includes("inv-cli-health"), true, "replay cache must store standard CLI invariant");
    assert.equal(replayCacheRaw.includes("inv-cli-startup-perf"), false, "replay cache must never store CLI perf_budget");
    assert.equal(replayCacheRaw.includes("inv-api-orders-perf"), false, "replay cache must never store HTTP perf_budget");

    const trendsPath = path.join(workDir, ".vibecode", "trends.ndjson");
    assert.equal(fs.existsSync(trendsPath), true, ".vibecode/trends.ndjson must exist after baseline runs");
    const baselineLines = fs.readFileSync(trendsPath, "utf8").trim().split(/\r?\n/);
    assert.equal(baselineLines.length, 2, "expected 2 entries in .vibecode/trends.ndjson after baseline runs");

    console.log(
      `2. baseline verify --cache (x2) -> exit 0 (ordersHits=${hits.orders}, cliHealthCached=true, perfBudgetCached=false, trendEntries=${baselineLines.length})`
    );

    // ------------------------------------------------------------------
    // 3. Inject N+1 latency regression (160ms) -> fails even with --cache -> diagnose
    // ------------------------------------------------------------------
    mode = "slow-n-plus-1";
    const run3 = await runVibecodeAsync<ParityReport>(
      ["verify", ...targetMapArgs, "--cache"],
      workDir,
      cliEnv
    );
    assert.equal(run3.status, 1, `slow N+1 run must exit 1 even with --cache:\n${run3.stdout}\n${run3.stderr}`);
    assert.equal(run3.json?.gate.status, "fail");
    assert.equal(hits.orders, 15, "run 3 with --cache must still execute perf_budget /orders live (+5 hits)");
    const run3Orders = run3.json?.results.find((r) => r.id === "inv-api-orders-perf");
    const run3CliHealth = run3.json?.results.find((r) => r.id === "inv-cli-health");
    assert.equal(run3Orders?.status, "fail");
    assert.equal((run3Orders?.diff as { code?: string } | undefined)?.code, "PERFORMANCE_REGRESSION");
    const run3Latency = run3Orders?.metrics?.latency as { p95Ms?: number } | undefined;
    assert.ok(typeof run3Latency?.p95Ms === "number" && run3Latency.p95Ms > 120, `expected p95Ms > 120, got ${String(run3Latency?.p95Ms)}`);
    assert.equal(run3CliHealth?.metrics?.cached, true, "unchanged control CLI invariant stays cached during regression");

    const diagBrief = await runVibecodeAsync(
      ["diagnose", "--brief", "--pretty"],
      workDir,
      cliEnv
    );
    assert.equal(diagBrief.status, 1, `diagnose --brief --pretty should exit 1 on failed gate:\n${diagBrief.stdout}\n${diagBrief.stderr}`);
    assert.equal(diagBrief.stdout.includes(ANSI_ESCAPE), false, "piped diagnose --brief --pretty must emit zero ANSI");
    assert.match(diagBrief.stdout, /PERFORMANCE_REGRESSION/);
    assert.match(diagBrief.stdout, /inv-api-orders-perf/);

    const diagJson = await runVibecodeAsync<DiagnosisReport>(["diagnose"], workDir, cliEnv);
    assert.equal(diagJson.status, 1);
    assert.equal(diagJson.json?.categoryCounts.PERFORMANCE_REGRESSION, 1);
    assert.equal(diagJson.json?.items[0]?.category, "PERFORMANCE_REGRESSION");
    assert.equal(diagJson.json?.items[0]?.invariantId, "inv-api-orders-perf");

    console.log(
      `3. slow N+1 regression (160ms, --cache) -> verify exit 1 (p95Ms=${run3Latency.p95Ms}, bypassesCache=true) -> diagnose=PERFORMANCE_REGRESSION`
    );

    // ------------------------------------------------------------------
    // 4. Inject payload bloat (16KB) -> fails on maxBytes
    // ------------------------------------------------------------------
    mode = "bloated-payload";
    const run4 = await runVibecodeAsync<ParityReport>(
      ["verify", ...targetMapArgs],
      workDir,
      cliEnv
    );
    assert.equal(run4.status, 1, `bloated payload run must exit 1:\n${run4.stdout}\n${run4.stderr}`);
    assert.equal(run4.json?.gate.status, "fail");
    const run4Orders = run4.json?.results.find((r) => r.id === "inv-api-orders-perf");
    assert.equal(run4Orders?.status, "fail");
    assert.equal((run4Orders?.diff as { code?: string } | undefined)?.code, "PERFORMANCE_REGRESSION");
    const run4Bytes = run4Orders?.metrics?.bytes as { maxBytes?: number } | undefined;
    assert.ok(typeof run4Bytes?.maxBytes === "number" && run4Bytes.maxBytes > 4096, `expected maxBytes > 4096, got ${String(run4Bytes?.maxBytes)}`);
    assert.ok(
      (run4Orders?.failures ?? []).some((f) => /maxBytes/i.test(f)),
      `expected maxBytes failure message, got ${JSON.stringify(run4Orders?.failures)}`
    );

    console.log(
      `4. payload bloat regression (${run4Bytes.maxBytes}B > 4096B) -> verify exit 1 (code=PERFORMANCE_REGRESSION, maxBytes breached)`
    );

    // ------------------------------------------------------------------
    // 5. Fix both regressions -> 2 clean passing `verify` runs (#5-#6)
    // ------------------------------------------------------------------
    mode = "fast";
    const run5 = await runVibecodeAsync<ParityReport>(["verify", ...targetMapArgs], workDir, cliEnv);
    assert.equal(run5.status, 0, `recovery run 5 failed:\n${run5.stdout}\n${run5.stderr}`);
    assert.equal(run5.json?.gate.status, "pass");

    const run6 = await runVibecodeAsync<ParityReport>(["verify", ...targetMapArgs], workDir, cliEnv);
    assert.equal(run6.status, 0, `recovery run 6 failed:\n${run6.stdout}\n${run6.stderr}`);
    assert.equal(run6.json?.gate.status, "pass");

    console.log(
      `5. fix both regressions -> verify x2 exit 0 (gate=${run6.json?.gate.status}, parity=${run6.json?.parity}, compositeScore=${run6.json?.compositeScore})`
    );

    // ------------------------------------------------------------------
    // 6. Verify `status --trends --pretty` & JSON `status --trends` + zero leaks
    // ------------------------------------------------------------------
    const statusJson = await runVibecodeAsync<StatusTrendsOutput>(
      ["status", "--trends"],
      workDir,
      cliEnv
    );
    assert.equal(statusJson.status, 0, `status --trends JSON failed:\n${statusJson.stdout}\n${statusJson.stderr}`);
    const trends = statusJson.json?.trends;
    assert.ok(trends, "expected trends object in status --trends JSON");
    assert.equal(trends.runCount, 6);
    assert.equal(trends.windowSize, 6);
    assert.match(trends.scoreSparkline, SPARKLINE_RE);
    assert.match(trends.durationSparkline, SPARKLINE_RE);
    assert.equal(trends.streak.status, "pass");
    assert.equal(trends.streak.count, 2);
    assert.equal(trends.latest?.holdoutCount, 1);
    assert.equal(
      trends.latest?.visibleInvariants.some((v) => v.id === HOLDOUT_ID),
      false,
      "holdout ID must never appear in visibleInvariants"
    );
    assert.ok(trends.hotspots.length >= 1, "expected at least one hotspot");
    const topHotspot = trends.hotspots[0];
    assert.equal(topHotspot.id, "inv-api-orders-perf");
    assert.ok(topHotspot.failures >= 2, `expected failures >= 2, got ${topHotspot.failures}`);
    assert.ok(topHotspot.flips >= 2, `expected flips >= 2, got ${topHotspot.flips}`);
    assert.equal(topHotspot.lastStatus, "pass");

    const statusPretty = await runVibecodeAsync(
      ["status", "--trends", "--pretty"],
      workDir,
      cliEnv
    );
    assert.equal(statusPretty.status, 0, `status --trends --pretty failed:\n${statusPretty.stdout}\n${statusPretty.stderr}`);
    assert.equal(statusPretty.stdout.includes(ANSI_ESCAPE), false, "piped status --trends --pretty must emit zero ANSI");
    assert.match(statusPretty.stdout, /\[TRENDS\] 6 runs/);
    assert.match(statusPretty.stdout, /Score sparkline:\s+[▁▂▃▄▅▆▇█]{6}/);
    assert.match(statusPretty.stdout, /Latency sparkline:\s+[▁▂▃▄▅▆▇█]{6}/);
    assert.match(statusPretty.stdout, /inv-api-orders-perf/);
    assert.match(statusPretty.stdout, /holdouts 1/);

    const rawTrendsFile = fs.readFileSync(trendsPath, "utf8");
    const rawContractFile = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
    const rawLastReportFile = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
    assertNoLeaks(
      [
        { label: "lintJson", content: lintJson.stdout + lintJson.stderr },
        { label: "lintPretty", content: lintPretty.stdout + lintPretty.stderr },
        { label: "run1", content: run1.stdout + run1.stderr },
        { label: "run2", content: run2.stdout + run2.stderr },
        { label: "run3", content: run3.stdout + run3.stderr },
        { label: "diagBrief", content: diagBrief.stdout + diagBrief.stderr },
        { label: "diagJson", content: diagJson.stdout + diagJson.stderr },
        { label: "run4", content: run4.stdout + run4.stderr },
        { label: "run5", content: run5.stdout + run5.stderr },
        { label: "run6", content: run6.stdout + run6.stderr },
        { label: "statusJson", content: statusJson.stdout + statusJson.stderr },
        { label: "statusPretty", content: statusPretty.stdout + statusPretty.stderr },
        { label: ".vibecode/trends.ndjson", content: rawTrendsFile },
        { label: ".vibecode/contract.json", content: rawContractFile },
        { label: ".vibecode/last-report.json", content: rawLastReportFile }
      ],
      forbiddenEverywhere
    );
    assertNoLeaks(
      [
        { label: "lintJson", content: lintJson.stdout + lintJson.stderr },
        { label: "lintPretty", content: lintPretty.stdout + lintPretty.stderr },
        { label: "diagBrief", content: diagBrief.stdout + diagBrief.stderr },
        { label: "diagJson", content: diagJson.stdout + diagJson.stderr },
        { label: "statusJson", content: statusJson.stdout + statusJson.stderr },
        { label: "statusPretty", content: statusPretty.stdout + statusPretty.stderr },
        { label: ".vibecode/trends.ndjson", content: rawTrendsFile },
        { label: ".vibecode/contract.json", content: rawContractFile }
      ],
      forbiddenHoldoutId
    );

    console.log(
      `6. status --trends -> runs=${trends.runCount}, sparkline=${trends.scoreSparkline}, topHotspot=${topHotspot.id}(failures=${topHotspot.failures}, flips=${topHotspot.flips}), holdoutCount=${trends.latest?.holdoutCount}, leaks=0`
    );
  } finally {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
    }
    removeDirSafe(tempRoot);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
