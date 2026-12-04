import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  writeContract,
  type ContractV02,
  type DiagnosisReport,
  type ImpactAnalysisReport,
  type ParityReport,
  type TrendReport
} from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const ANSI_ESCAPE = "\x1b[";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface StatusTrendsResponse {
  ok: boolean;
  command: string;
  trends?: TrendReport;
}

function listFilesSorted(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => String(entry).replace(/\\/g, "/"))
    .sort();
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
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

function cleanEnvWithVault(vaultDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VIBECODE_VAR_")) delete env[key];
  }
  return env;
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30000
  });
}

function runCliAsync<T = unknown>(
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
      reject(new Error(`CLI timed out for args: ${args.join(" ")}`));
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

function makeBaseContract(name: string, invariants: ContractV02["invariants"]): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-05T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "e2e-c10" },
    target: {
      name,
      domains: ["api", "cli"],
      sources: [
        { id: "src-api", kind: "api", ref: "http://127.0.0.1/api", meta: {} },
        { id: "src-cli", kind: "cli", ref: "node src/cli/tool.mjs", meta: {} }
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
    invariants
  };
}

function startMcpClient(opts: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), VIBECODE_MCP_DEBUG: "" };
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }>();
  const rawResponses: string[] = [];
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      rawResponses.push(line);
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 30000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n"
    );
  }

  async function shutdownGracefully(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        closePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            child.kill();
            reject(new Error(`MCP server did not exit cleanly after stdin EOF; stderr=${stderr}`));
          }, 10000);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function forceKill(): void {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null) child.kill();
  }

  return {
    request,
    notify,
    shutdownGracefully,
    forceKill,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

// ---------------------------------------------------------------------------
// Test 1: Full offline example walkthrough from a fresh empty temp cwd
// ---------------------------------------------------------------------------

test(
  "examples/perf-budget-and-trends/run.ts executes offline from a fresh empty cwd with zero residue",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "perf-budget-and-trends");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c10-example-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 120000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `examples/perf-budget-and-trends/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
      assert.match(
        res.stdout,
        /1\. lint --strength --strict -> exit 0 \(grade=A, score=100, invariants=4, holdouts=1\)/
      );
      assert.match(
        res.stdout,
        /2\. baseline verify --cache \(x2\) -> exit 0 \(ordersHits=10, cliHealthCached=true, perfBudgetCached=false, trendEntries=2\)/
      );
      assert.match(
        res.stdout,
        /3\. slow N\+1 regression \(160ms, --cache\) -> verify exit 1 \(p95Ms=[0-9.]+, bypassesCache=true\) -> diagnose=PERFORMANCE_REGRESSION/
      );
      assert.match(
        res.stdout,
        /4\. payload bloat regression \(\d+B > 4096B\) -> verify exit 1 \(code=PERFORMANCE_REGRESSION, maxBytes breached\)/
      );
      assert.match(
        res.stdout,
        /5\. fix both regressions -> verify x2 exit 0 \(gate=pass, parity=1, compositeScore=1\)/
      );
      assert.match(
        res.stdout,
        /6\. status --trends -> runs=6, sparkline=[▁▂▃▄▅▆▇█]{6}, topHotspot=inv-api-orders-perf\(failures=2, flips=2\), holdoutCount=1, leaks=0/
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ in examples/perf-budget-and-trends/"
      );
      assert.deepEqual(
        listFilesSorted(exDir),
        beforeFiles,
        "must leave zero untracked files in examples/perf-budget-and-trends/"
      );
      assert.equal(
        fs.existsSync(path.join(spawnCwd, ".vibecode")),
        false,
        "must leave zero .vibecode/ in caller cwd"
      );
      assert.deepEqual(listFilesSorted(spawnCwd), [], "must leave zero residue in caller cwd");
    } finally {
      cleanupDir(spawnCwd);
    }
  }
);

// ---------------------------------------------------------------------------
// Test 2: CLI verify --affected x2 with perf_budget + trends.ndjson + --var redaction
// ---------------------------------------------------------------------------

test(
  "dogfood CLI: verify --affected x2 ignores untracked trends.ndjson, maps perf_budget via transitive/domain affinity, and redacts --var secrets",
  { timeout: 120000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c10-affected-e2e-"));
    const repoDir = path.join(tempRoot, "repo");
    const vaultCanary = "vault-c10-affected-canary-9341";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutId = "inv-holdout-c10-affected-secret";
    const holdoutSentinel = "HOLDOUT_C10_AFFECTED_SENTINEL_5512";
    const dynApiSecret = ["sk", "live", "C10AffectedApiSecret99112233"].join("_");
    const dynQueryToken = ["ghp", "C10AffectedQueryTok4455667788"].join("_");
    const dynCliSecret = ["AKIA", "C10AFFECTEDCLITOKEN1234"].join("");
    const env = cleanEnvWithVault(vaultDir);

    const forbiddenEverywhere = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel,
      dynApiSecret,
      dynQueryToken,
      dynCliSecret,
      encodeURIComponent(dynQueryToken)
    ] as const;

    let slowOrders = false;
    const hits = { orders: 0, health: 0 };
    const seenHeaders: string[] = [];
    const seenTokens: string[] = [];
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsed.pathname === "/health") {
        hits.health += 1;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, service: "c10-affected-api" }));
        return;
      }
      if (parsed.pathname === "/orders") {
        hits.orders += 1;
        seenHeaders.push(String(req.headers["x-api-key"] ?? ""));
        seenTokens.push(String(parsed.searchParams.get("token") ?? ""));
        const send = (): void => {
          if (res.writableEnded) return;
          if (req.headers["x-api-key"] !== dynApiSecret || parsed.searchParams.get("token") !== dynQueryToken) {
            res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ orders: [{ id: "o-1", cents: 500 }], totalCents: 500 }));
        };
        if (slowOrders) {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            send();
          }, 170);
          pendingTimers.add(timer);
          return;
        }
        send();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      // Scaffold multi-module git repo
      fs.mkdirSync(path.join(repoDir, "src", "lib"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "src", "routes"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "src", "api"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "src", "cli"), { recursive: true });

      fs.writeFileSync(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "c10-affected-e2e", version: "1.0.0", type: "module" }, null, 2) + "\n",
        "utf8"
      );
      fs.writeFileSync(path.join(repoDir, "README.md"), "# Cycle 10 Affected E2E\n", "utf8");
      fs.writeFileSync(
        path.join(repoDir, "src", "lib", "price.mjs"),
        "export function computeTotal(items) { return items.reduce((sum, item) => sum + item.cents, 0); }\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(repoDir, "src", "routes", "orders.mjs"),
        [
          'import { computeTotal } from "../lib/price.mjs";',
          'export function getOrders() { return { orders: [{ id: "o-1", cents: 500 }], totalCents: computeTotal([{ cents: 500 }]) }; }',
          ""
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(repoDir, "src", "api", "shared.mjs"),
        "export const API_TAG = 'v1';\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(repoDir, "src", "cli", "tool.mjs"),
        [
          "const args = process.argv.slice(2);",
          'if (args[0] === "--holdout-check") {',
          `  process.stdout.write(${JSON.stringify(holdoutSentinel + "\n")});`,
          "  process.exit(0);",
          "}",
          'if (args[0] === "status") {',
          '  if (!process.env.CLI_TOKEN) { process.stderr.write("missing CLI_TOKEN\\n"); process.exit(3); }',
          '  process.stdout.write(JSON.stringify({ service: "c10-affected-cli", ok: true }) + "\\n");',
          "  process.exit(0);",
          "}",
          'process.stderr.write("bad arg\\n");',
          "process.exit(2);",
          ""
        ].join("\n"),
        "utf8"
      );

      writeContract(
        makeBaseContract("c10-affected-e2e", [
          {
            id: "inv-api-orders-perf",
            domain: "api",
            type: "perf_budget",
            severity: "hard",
            description: "GET /orders latency and payload budget with runtime auth vars",
            tags: ["orders", "perf"],
            sourceId: "src-api",
            input: {
              kind: "http",
              method: "GET",
              path: "/orders",
              query: { token: "{{vars.QUERY_TOKEN}}" },
              headers: { "X-Api-Key": "{{vars.API_SECRET}}" },
              runs: 3,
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
            id: "inv-api-health",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /health returns ok JSON",
            tags: ["health"],
            sourceId: "src-api",
            input: { method: "GET", path: "/health" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: { type: "object", required: ["ok", "service"] },
              jsonSubset: { ok: true, service: "c10-affected-api" }
            },
            tolerance: {}
          },
          {
            id: "inv-cli-startup-perf",
            domain: "cli",
            type: "perf_budget",
            severity: "hard",
            description: "CLI status startup latency and output size budget",
            tags: ["cli", "perf"],
            sourceId: "src-cli",
            input: {
              kind: "command",
              args: ["status"],
              env: { CLI_TOKEN: "{{vars.CLI_SECRET}}" },
              runs: 3,
              warmupRuns: 1
            },
            expected: {
              exitCode: 0,
              maxP95Ms: 1500,
              maxBytes: 2048
            },
            tolerance: {}
          },
          {
            id: holdoutId,
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            description: "Vault holdout probe",
            tags: ["holdout"],
            sourceId: "src-cli",
            input: { args: ["--holdout-check"] },
            expected: { exitCode: 0, stdoutContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]),
        repoDir,
        { force: true, replaceHoldouts: true }
      );

      runGit(repoDir, ["init", "-q"], env);
      runGit(repoDir, ["config", "user.email", "c10-e2e@example.test"], env);
      runGit(repoDir, ["config", "user.name", "Cycle 10 E2E"], env);
      runGit(repoDir, ["config", "commit.gpgsign", "false"], env);
      runGit(repoDir, ["config", "core.autocrlf", "false"], env);
      runGit(repoDir, ["add", "-A"], env);
      runGit(repoDir, ["commit", "-q", "-m", "initial c10 affected repo"], env);

      const cliTarget = `${quoteCmd(process.execPath)} src/cli/tool.mjs`;
      const baseArgs = [
        "--target-map",
        `api=${baseUrl}`,
        "--target-map",
        `cli=${cliTarget}`,
        "--var",
        `API_SECRET=${dynApiSecret}`,
        "--var",
        `QUERY_TOKEN=${dynQueryToken}`,
        "--var",
        `CLI_SECRET=${dynCliSecret}`
      ];

      // 1. Initial full verify -> creates untracked .vibecode/trends.ndjson (+ last-report.json, report.html)
      const fullRun = await runCliAsync<ParityReport>(["verify", ...baseArgs], repoDir, env);
      assert.equal(fullRun.status, 0, `full verify failed:\n${fullRun.stdout}\n${fullRun.stderr}`);
      assert.equal(fullRun.json?.gate.status, "pass");
      assert.ok(seenHeaders.every((h) => h === dynApiSecret), "server must receive interpolated API_SECRET header");
      assert.ok(seenTokens.every((t) => t === dynQueryToken), "server must receive interpolated QUERY_TOKEN query param");

      const trendsPath = path.join(repoDir, ".vibecode", "trends.ndjson");
      assert.equal(fs.existsSync(trendsPath), true, ".vibecode/trends.ndjson must be created on disk");

      // 2. Edit leaf helper src/lib/price.mjs -> run verify --affected TWICE in a row!
      //    Untracked .vibecode/trends.ndjson written by run #1 MUST NEVER trigger unmapped_code_change!
      fs.appendFileSync(path.join(repoDir, "src", "lib", "price.mjs"), "// leaf perf tweak\n", "utf8");
      hits.orders = 0;
      hits.health = 0;

      const aff1 = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...baseArgs],
        repoDir,
        env
      );
      assert.equal(aff1.status, 0, `verify --affected #1 failed:\n${aff1.stdout}\n${aff1.stderr}`);
      assert.equal(aff1.json?.impact?.fallbackToFull, false, JSON.stringify(aff1.json?.impact));
      assert.equal(aff1.json?.impact?.fallbackReason, "none");
      assert.deepEqual(aff1.json?.impact?.changedFiles, ["src/lib/price.mjs"]);
      assert.deepEqual(aff1.json?.impact?.transitiveFiles, ["src/routes/orders.mjs"]);
      assert.deepEqual(aff1.json?.impact?.selectedInvariantIds, ["inv-api-orders-perf"]);
      assert.deepEqual(aff1.json?.impact?.skippedInvariantIds, ["inv-api-health", "inv-cli-startup-perf"]);
      assert.equal(hits.orders, 4, "affected run #1 must execute warmup(1)+runs(3)=4 /orders hits");
      assert.equal(hits.health, 0, "affected run #1 must skip /health");

      const aff2 = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...baseArgs],
        repoDir,
        env
      );
      assert.equal(aff2.status, 0, `verify --affected #2 failed:\n${aff2.stdout}\n${aff2.stderr}`);
      assert.equal(aff2.json?.impact?.fallbackToFull, false, JSON.stringify(aff2.json?.impact));
      assert.equal(aff2.json?.impact?.fallbackReason, "none");
      assert.deepEqual(aff2.json?.impact?.changedFiles, ["src/lib/price.mjs"]);
      assert.equal(
        aff2.json?.impact?.changedFiles.includes(".vibecode/trends.ndjson"),
        false,
        "untracked .vibecode/trends.ndjson must never appear in impact changedFiles"
      );
      assert.deepEqual(aff2.json?.impact?.selectedInvariantIds, ["inv-api-orders-perf"]);
      assert.equal(hits.orders, 8, "affected run #2 must execute +4 /orders hits");
      assert.equal(hits.health, 0, "affected run #2 must still skip /health");

      // 3. Slow failure under --affected + --var secrets -> verify zero secret leaks even in failure/diff/repro/trends
      slowOrders = true;
      const affFail = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...baseArgs],
        repoDir,
        env
      );
      assert.equal(affFail.status, 1, `slow --affected run must exit 1:\n${affFail.stdout}\n${affFail.stderr}`);
      assert.equal(affFail.json?.impact?.fallbackToFull, false);
      assert.equal(affFail.json?.impact?.fallbackReason, "none");
      const failedOrders = affFail.json?.results.find((r) => r.id === "inv-api-orders-perf");
      assert.equal(failedOrders?.status, "fail");
      assert.equal((failedOrders?.diff as { code?: string } | undefined)?.code, "PERFORMANCE_REGRESSION");

      // Recover fast run so previousFailedIds clears before testing pure domain_affinity
      slowOrders = false;
      const affRecover = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...baseArgs],
        repoDir,
        env
      );
      assert.equal(affRecover.status, 0, `recovery --affected run failed:\n${affRecover.stdout}\n${affRecover.stderr}`);

      // 4. Domain affinity check: editing src/api/shared.mjs (generic stem inside api/) must select BOTH
      //    inv-api-orders-perf (perf_budget, domain api) AND inv-api-health (http), while skipping CLI perf_budget!
      runGit(repoDir, ["checkout", "--", "src/lib/price.mjs"], env);
      fs.appendFileSync(path.join(repoDir, "src", "api", "shared.mjs"), "export const API_REV = 2;\n", "utf8");
      hits.orders = 0;
      hits.health = 0;

      const affDomain = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...baseArgs],
        repoDir,
        env
      );
      assert.equal(affDomain.status, 0, `domain_affinity --affected failed:\n${affDomain.stdout}\n${affDomain.stderr}`);
      assert.equal(affDomain.json?.impact?.fallbackToFull, false, JSON.stringify(affDomain.json?.impact));
      assert.equal(affDomain.json?.impact?.fallbackReason, "none");
      assert.deepEqual(affDomain.json?.impact?.selectedInvariantIds, ["inv-api-orders-perf", "inv-api-health"]);
      assert.deepEqual(affDomain.json?.impact?.skippedInvariantIds, ["inv-cli-startup-perf"]);
      assert.equal(hits.orders, 4);
      assert.equal(hits.health, 1);

      // 5. Inspect status --trends & raw .vibecode/trends.ndjson for gitSha, run count, affected flags, and ZERO leaks
      const statusTrends = await runCliAsync<StatusTrendsResponse>(["status", "--trends"], repoDir, env);
      assert.equal(statusTrends.status, 0, statusTrends.stdout + statusTrends.stderr);
      assert.ok(statusTrends.json?.trends, "expected trends in status --trends JSON");
      assert.equal(statusTrends.json.trends.runCount, 6);
      assert.equal(statusTrends.json.trends.latest?.affected, true);
      assert.match(String(statusTrends.json.trends.latest?.gitSha), /^[0-9a-f]{4,40}$/i);
      assert.equal(statusTrends.json.trends.hotspots[0]?.id, "inv-api-orders-perf");

      const statusPretty = await runCliAsync(["status", "--trends", "--pretty"], repoDir, env);
      assert.equal(statusPretty.status, 0, statusPretty.stdout + statusPretty.stderr);
      assert.equal(statusPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(statusPretty.stdout, /\[TRENDS\] 6 runs/);

      const rawTrends = fs.readFileSync(trendsPath, "utf8");
      const rawLastReport = fs.readFileSync(path.join(repoDir, ".vibecode", "last-report.json"), "utf8");
      assertNoLeaks(
        [
          { label: "fullRun", content: fullRun.stdout + fullRun.stderr },
          { label: "aff1", content: aff1.stdout + aff1.stderr },
          { label: "aff2", content: aff2.stdout + aff2.stderr },
          { label: "affFail", content: affFail.stdout + affFail.stderr },
          { label: "affRecover", content: affRecover.stdout + affRecover.stderr },
          { label: "affDomain", content: affDomain.stdout + affDomain.stderr },
          { label: "statusTrends", content: statusTrends.stdout + statusTrends.stderr },
          { label: "statusPretty", content: statusPretty.stdout + statusPretty.stderr },
          { label: ".vibecode/trends.ndjson", content: rawTrends },
          { label: ".vibecode/last-report.json", content: rawLastReport }
        ],
        forbiddenEverywhere
      );
      assertNoLeaks(
        [
          { label: "statusTrends", content: statusTrends.stdout + statusTrends.stderr },
          { label: "statusPretty", content: statusPretty.stdout + statusPretty.stderr },
          { label: ".vibecode/trends.ndjson", content: rawTrends }
        ],
        [holdoutId]
      );
    } finally {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      cleanupDir(tempRoot);
    }
  }
);

// ---------------------------------------------------------------------------
// Test 3: Real stdio JSON-RPC 2.0 MCP server (vibecode_verify + vibecode_status trends + vibecode_diagnose)
// ---------------------------------------------------------------------------

test(
  "dogfood MCP: dist/cli.js mcp over stdio JSON-RPC 2.0 tracks perf_budget trends, diagnoses PERFORMANCE_REGRESSION, leaks nothing, and exits 0 on EOF",
  { timeout: 120000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c10-mcp-e2e-"));
    const repoDir = path.join(tempRoot, "repo");
    const vaultCanary = "vault-c10-mcp-canary-7154";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutId = "inv-holdout-c10-mcp-secret";
    const holdoutSentinel = "HOLDOUT_C10_MCP_SENTINEL_3389";
    const dynMcpSecret = ["sk", "live", "C10McpRuntimeSecret77665544"].join("_");
    const env = cleanEnvWithVault(vaultDir);

    const forbiddenEverywhere = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel,
      dynMcpSecret
    ] as const;

    let slowMode = false;
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsed.pathname === "/orders") {
        const respond = (): void => {
          if (res.writableEnded) return;
          if (req.headers["x-api-key"] !== dynMcpSecret) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ orders: [{ id: "m-1", totalCents: 1200 }], count: 1 }));
        };
        if (slowMode) {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            respond();
          }, 160);
          pendingTimers.add(timer);
          return;
        }
        respond();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    let mcp: ReturnType<typeof startMcpClient> | null = null;
    let exitedCleanly = false;

    try {
      fs.mkdirSync(path.join(repoDir, "src", "cli"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "src", "cli", "tool.mjs"),
        [
          "const args = process.argv.slice(2);",
          'if (args[0] === "--holdout-check") {',
          `  process.stdout.write(${JSON.stringify(holdoutSentinel + "\n")});`,
          "  process.exit(0);",
          "}",
          'process.stdout.write(JSON.stringify({ service: "c10-mcp-cli", ok: true }) + "\\n");',
          "process.exit(0);",
          ""
        ].join("\n"),
        "utf8"
      );

      writeContract(
        makeBaseContract("c10-mcp-e2e", [
          {
            id: "inv-api-orders-perf",
            domain: "api",
            type: "perf_budget",
            severity: "hard",
            description: "GET /orders latency and payload budget",
            tags: ["orders", "perf"],
            sourceId: "src-api",
            input: {
              kind: "http",
              method: "GET",
              path: "/orders",
              headers: { "X-Api-Key": "{{vars.API_SECRET}}" },
              runs: 3,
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
            description: "CLI status startup latency budget",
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
              maxP95Ms: 1500,
              maxBytes: 2048
            },
            tolerance: {}
          },
          {
            id: holdoutId,
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            description: "Hidden vault holdout probe",
            tags: ["holdout"],
            sourceId: "src-cli",
            input: { args: ["--holdout-check"] },
            expected: { exitCode: 0, stdoutContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]),
        repoDir,
        { force: true, replaceHoldouts: true }
      );

      const cliTarget = `${quoteCmd(process.execPath)} src/cli/tool.mjs`;
      mcp = startMcpClient({ cwd: repoDir, env });

      // 1. JSON-RPC 2.0 initialize handshake
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "perf-trends-e2e", version: "1.0.0" }
      })) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      mcp.notify("notifications/initialized");

      // 2. Verify tools/list surfaces includeTrends & trendWindow on vibecode_status
      const listRes = (await mcp.request("tools/list")) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { type?: string }> } }> };
      };
      const statusProps = listRes.result.tools.find((t) => t.name === "vibecode_status")?.inputSchema.properties;
      assert.ok(statusProps && statusProps.includeTrends?.type === "boolean");
      assert.ok(statusProps && statusProps.trendWindow?.type === "integer");
      assert.equal("revealHoldouts" in statusProps, false);

      const callVerify = async (): Promise<ParityReport> => {
        const res = (await mcp!.request("tools/call", {
          name: "vibecode_verify",
          arguments: {
            targets: { api: baseUrl, cli: cliTarget },
            vars: { API_SECRET: dynMcpSecret }
          }
        })) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent: ParityReport;
          };
        };
        assert.equal(res.result.isError, undefined, res.result.content[0]?.text);
        return res.result.structuredContent;
      };

      // 3. Run vibecode_verify multiple times: 2 fast passes -> 1 slow fail -> diagnose -> 1 fast pass
      slowMode = false;
      const v1 = await callVerify();
      assert.equal(v1.gate.passed, true);
      const v2 = await callVerify();
      assert.equal(v2.gate.passed, true);

      slowMode = true;
      const v3 = await callVerify();
      assert.equal(v3.gate.passed, false);
      const v3Orders = v3.results.find((r) => r.id === "inv-api-orders-perf");
      assert.equal(v3Orders?.type, "perf_budget");
      assert.equal(v3Orders?.status, "fail");
      assert.ok(
        (v3Orders?.failures ?? []).some((f) => /p95\s+latency/i.test(f)),
        `expected p95 latency budget failure in compact MCP verify result, got ${JSON.stringify(v3Orders?.failures)}`
      );

      // 4. Call vibecode_diagnose while slow regression is active -> confirms PERFORMANCE_REGRESSION
      const diagCall = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { includeVisualHeatmap: false }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: DiagnosisReport & { tool: string };
        };
      };
      assert.equal(diagCall.result.isError, undefined, diagCall.result.content[0]?.text);
      const dsc = diagCall.result.structuredContent;
      assert.equal(dsc.tool, "vibecode_diagnose");
      assert.equal(dsc.ok, false);
      assert.equal(dsc.categoryCounts.PERFORMANCE_REGRESSION, 1);
      assert.equal(dsc.items[0]?.category, "PERFORMANCE_REGRESSION");
      assert.equal(dsc.items[0]?.invariantId, "inv-api-orders-perf");
      assert.match(dsc.repairBrief, /PERFORMANCE_REGRESSION/);

      // Run 4: fix slow regression -> passing verification
      slowMode = false;
      const v4 = await callVerify();
      assert.equal(v4.gate.passed, true);

      // 5. Call vibecode_status({ includeTrends: true, trendWindow: 10 }) -> verify structured trends
      const statusCall = (await mcp.request("tools/call", {
        name: "vibecode_status",
        arguments: { includeTrends: true, trendWindow: 10 }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: { ok: boolean; command: string; trends?: TrendReport };
        };
      };
      assert.equal(statusCall.result.isError, undefined, statusCall.result.content[0]?.text);
      const trends = statusCall.result.structuredContent.trends;
      assert.ok(trends, "expected structured trends from vibecode_status");
      assert.equal(trends.runCount, 4);
      assert.equal(trends.windowSize, 4);
      assert.match(trends.scoreSparkline, /^[▁▂▃▄▅▆▇█]{4}$/);
      assert.match(trends.durationSparkline, /^[▁▂▃▄▅▆▇█]{4}$/);
      assert.equal(trends.streak.status, "pass");
      assert.equal(trends.streak.count, 1);
      assert.equal(trends.latest?.holdoutCount, 1);
      assert.deepEqual(
        trends.latest?.visibleInvariants.map((v) => v.id).sort(),
        ["inv-api-orders-perf", "inv-cli-startup-perf"]
      );
      assert.ok(trends.hotspots.length >= 1, "expected hotspot for regressed perf_budget invariant");
      assert.equal(trends.hotspots[0]?.id, "inv-api-orders-perf");
      assert.equal(trends.hotspots[0]?.failures, 1);
      assert.equal(trends.hotspots[0]?.flips, 2);
      assert.equal(trends.hotspots[0]?.lastStatus, "pass");

      // 6. Verify ZERO secret/vault/holdout leaks across entire stdio transcript, status, diagnose, and trends.ndjson
      const rawTrends = fs.readFileSync(path.join(repoDir, ".vibecode", "trends.ndjson"), "utf8");
      assertNoLeaks(
        [
          { label: "MCP raw stdout transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          { label: ".vibecode/trends.ndjson", content: rawTrends }
        ],
        forbiddenEverywhere
      );
      assertNoLeaks(
        [
          { label: "vibecode_status response", content: JSON.stringify(statusCall.result) },
          { label: "vibecode_diagnose response", content: JSON.stringify(diagCall.result) },
          { label: ".vibecode/trends.ndjson", content: rawTrends }
        ],
        [holdoutId]
      );

      // 7. Close stdin and assert clean exit 0
      const exitInfo = await mcp.shutdownGracefully();
      exitedCleanly = true;
      assert.equal(exitInfo.signal, null, `expected null signal on stdin EOF, got ${String(exitInfo.signal)}`);
      assert.equal(exitInfo.code, 0, `expected exit code 0 on stdin EOF, got ${String(exitInfo.code)}; stderr=${mcp.stderr()}`);
    } finally {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (mcp && !exitedCleanly) mcp.forceKill();
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      cleanupDir(tempRoot);
    }
  }
);
