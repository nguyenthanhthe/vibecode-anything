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
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  writeContract,
  type ContractV02,
  type DiagnosisReport,
  type ImpactAnalysisReport,
  type MutationAuditReport,
  type ParityReport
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

function scaffoldMultiModuleGitRepo(
  repoDir: string,
  opts: { holdoutSentinel: string; env: NodeJS.ProcessEnv }
): void {
  fs.mkdirSync(path.join(repoDir, "src", "lib"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "routes"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "cli"), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "c8-e2e-app", version: "1.0.0", type: "module" }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "README.md"), "# C8 E2E App\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "src", "lib", "price.mjs"),
    "export function computeTotal(items) { return items.reduce((a, b) => a + b.cents, 0); }\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "routes", "orders.mjs"),
    [
      'import { computeTotal } from "../lib/price.mjs";',
      'export function getOrders() { return { orders: [{ id: "o1", cents: 500 }], totalCents: computeTotal([{ cents: 500 }]) }; }',
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "routes", "users.mjs"),
    'export function getUsers() { return { users: [{ id: "u1", name: "Grace" }], count: 1 }; }\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "cli", "tool.mjs"),
    [
      "const args = process.argv.slice(2);",
      'if (args[0] === "status") {',
      '  process.stdout.write(JSON.stringify({ service: "c8-e2e-app", state: "ok" }) + "\\n");',
      "  process.exit(0);",
      "}",
      `process.stderr.write("Error: ${opts.holdoutSentinel} invalid option " + String(args[0] ?? "") + "\\n");`,
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );

  runGit(repoDir, ["init", "-q"], opts.env);
  runGit(repoDir, ["config", "user.email", "e2e@example.test"], opts.env);
  runGit(repoDir, ["config", "user.name", "C8 E2E"], opts.env);
  runGit(repoDir, ["config", "commit.gpgsign", "false"], opts.env);
  runGit(repoDir, ["config", "core.autocrlf", "false"], opts.env);
}

function makeContract(invariants: ContractV02["invariants"]): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "e2e-c8" },
    target: {
      name: "c8-e2e-app",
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

async function startLocalApiServer(): Promise<{
  baseUrl: string;
  hits: { orders: number; users: number };
  close: () => Promise<void>;
}> {
  const hits = { orders: 0, users: 0 };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/orders") {
      hits.orders += 1;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ orders: [{ id: "o1", cents: 500 }], totalCents: 500 }));
      return;
    }
    if (pathname === "/users") {
      hits.users += 1;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ users: [{ id: "u1", name: "Grace" }], count: 1 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}

function startMcpClient(opts: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, ...opts.env, VIBECODE_MCP_DEBUG: "" }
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
  "examples/impact-smart-watch-strength/run.ts executes offline from a fresh empty cwd with zero residue",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "impact-smart-watch-strength");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c8-example-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 90000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `examples/impact-smart-watch-strength/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
      assert.match(
        res.stdout,
        /1\. strength audit -> weak exit=1 \(grade=[DF], score=\d+, brief=\d+ chars\) -> hardened exit=0 \(grade=[AB], score=\d+, holdouts=1\)/
      );
      assert.match(
        res.stdout,
        /2\. transitive impact \(src\/lib\/price\.mjs -> src\/routes\/orders\.mjs\) -> exit 0 \(selected=1, skipped=2, reductionPct=66\.7, fallbackToFull=false\)/
      );
      assert.match(
        res.stdout,
        /3\. docs-only skip & global fallback -> docsOnly=true \(selected=0\) \| global fallbackToFull=true \(reason=global_config, selected=3\/3\)/
      );
      assert.match(
        res.stdout,
        /4\. smart selective watch -> initial=ALL\(3\/3\) -> users\.mjs=1\/3\(orders cached, hits=1\) -> broken\+README=re-verified inv-users -> recovered\(newlyFixed=inv-users\)/
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ in examples/impact-smart-watch-strength/"
      );
      assert.deepEqual(
        listFilesSorted(exDir),
        beforeFiles,
        "must leave zero untracked files in examples/impact-smart-watch-strength/"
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
// Test 2: Direct CLI dogfooding (`verify --affected --pretty` & `lint --strength --strict`)
// ---------------------------------------------------------------------------

test(
  "dogfood CLI: verify --affected (--pretty & JSON) and lint --strength --strict shapes, exit codes, and zero secret/vault leaks",
  { timeout: 90000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c8-cli-e2e-"));
    const repoDir = path.join(tempRoot, "repo");
    const vaultCanary = "vault-c8-cli-canary-5291";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutSentinel = "HOLDOUT_CLI_C8_SENTINEL_7741";
    const dynStripeSecret = ["sk", "live", "C8CliSecretToken9911223344"].join("_");
    const dynGithubSecret = ["ghp", "C8CliGithubToken9911223344"].join("_");
    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    const forbidden = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel,
      dynStripeSecret,
      dynGithubSecret
    ] as const;

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    const api = await startLocalApiServer();

    try {
      scaffoldMultiModuleGitRepo(repoDir, { holdoutSentinel, env });
      const cliTarget = `${quoteCmd(process.execPath)} src/cli/tool.mjs`;

      // 1. Weak contract -> lint --strength --strict exits 1 with structured JSON & pretty output
      writeContract(
        makeContract([
          {
            id: "inv-orders",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /orders",
            tags: ["orders"],
            sourceId: "src-api",
            input: { method: "GET", path: "/orders" },
            expected: { status: 200 },
            tolerance: {}
          },
          {
            id: "inv-users",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /users",
            tags: ["users"],
            sourceId: "src-api",
            input: { method: "GET", path: "/users" },
            expected: { status: 200 },
            tolerance: {}
          },
          {
            id: "inv-cli",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI status",
            tags: ["tool"],
            sourceId: "src-cli",
            input: { args: ["status"] },
            expected: { exitCode: 0 },
            tolerance: {}
          }
        ]),
        repoDir,
        { force: true, replaceHoldouts: true }
      );

      const weakLint = await runCliAsync<{
        command: string;
        ok: boolean;
        exitCode: number;
        strength?: MutationAuditReport;
      }>(["lint", "--strength", "--strict"], repoDir, env);
      assert.equal(weakLint.status, 1, `expected exit 1 on weak contract:\n${weakLint.stdout}\n${weakLint.stderr}`);
      assert.ok(weakLint.json, "expected JSON output from lint --strength --strict");
      assert.equal(weakLint.json.command, "lint");
      assert.equal(weakLint.json.ok, false);
      assert.equal(weakLint.json.exitCode, 1);
      assert.ok(weakLint.json.strength, "expected strength payload");
      assert.equal(weakLint.json.strength.ok, false);
      assert.equal(weakLint.json.strength.strict, true);
      assert.match(weakLint.json.strength.grade, /^[DF]$/);
      assert.equal(typeof weakLint.json.strength.score, "number");
      assert.equal(weakLint.json.strength.summary.invariants, 3);
      assert.equal(weakLint.json.strength.summary.holdouts, 0);
      assert.ok(weakLint.json.strength.byDomain.api && weakLint.json.strength.byDomain.cli);
      assert.equal(weakLint.json.strength.invariants.length, 3);
      assert.ok(weakLint.json.strength.contractRisks.some((r) => r.code === "ZERO_HOLDOUTS"));
      assert.ok(weakLint.json.strength.topRisks.some((r) => r.code === "HTTP_STATUS_ONLY"));
      assert.ok(weakLint.json.strength.topRisks.some((r) => r.code === "CLI_EXIT_ONLY"));
      assert.ok(
        weakLint.json.strength.hardeningBrief.length > 0 &&
          weakLint.json.strength.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS
      );

      const weakLintPretty = await runCliAsync(["lint", "--strength", "--strict", "--pretty"], repoDir, env);
      assert.equal(weakLintPretty.status, 1);
      assert.equal(weakLintPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(weakLintPretty.stdout, /Oracle strength audit: grade [DF]/);
      assert.match(weakLintPretty.stdout, /Top stub-bypass mutation risks:/);

      // 2. Hardened contract + isolated vault holdout -> lint --strength --strict exits 0 (grade A)
      writeContract(
        makeContract([
          {
            id: "inv-orders",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /orders returns priced orders",
            tags: ["orders"],
            sourceId: "src-api",
            input: { method: "GET", path: "/orders" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: { type: "object", required: ["orders", "totalCents"] },
              jsonSubset: { totalCents: 500 }
            },
            tolerance: {}
          },
          {
            id: "inv-users",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /users returns active users",
            tags: ["users"],
            sourceId: "src-api",
            input: { method: "GET", path: "/users" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: { type: "object", required: ["users", "count"] },
              jsonSubset: { count: 1 }
            },
            tolerance: {}
          },
          {
            id: "inv-cli",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI tool status returns ok JSON",
            tags: ["tool"],
            sourceId: "src-cli",
            input: { args: ["status"] },
            expected: {
              exitCode: 0,
              stderrExact: "",
              jsonSchema: { type: "object", required: ["service", "state"] }
            },
            tolerance: {}
          },
          {
            id: "inv-holdout-secret",
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            description: "Hidden vault holdout",
            tags: ["holdout"],
            sourceId: "src-cli",
            input: { args: ["--bad-probe"] },
            expected: { exitCode: 2, stderrContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]),
        repoDir,
        { force: true, replaceHoldouts: true }
      );

      const strongLint = await runCliAsync<{
        ok: boolean;
        exitCode: number;
        strength?: MutationAuditReport;
      }>(["lint", "--strength", "--strict"], repoDir, env);
      assert.equal(strongLint.status, 0, `expected exit 0 on hardened contract:\n${strongLint.stdout}\n${strongLint.stderr}`);
      assert.equal(strongLint.json?.ok, true);
      assert.equal(strongLint.json?.strength?.grade, "A");
      assert.equal(strongLint.json?.strength?.score, 100);
      assert.equal(strongLint.json?.strength?.summary.holdouts, 1);

      // Commit app + contract (deliberately no .gitignore for .vibecode/last-report.json or report.html)
      runGit(repoDir, ["add", "-A"], env);
      runGit(repoDir, ["commit", "-q", "-m", "commit hardened contract"], env);

      // 3. Edit leaf module src/lib/price.mjs -> verify --affected JSON & --pretty
      fs.appendFileSync(path.join(repoDir, "src", "lib", "price.mjs"), "// e2e price change\n", "utf8");
      const targetArgs = [
        "--target-map",
        `api=${api.baseUrl}`,
        "--target-map",
        `cli=${cliTarget}`,
        "--var",
        `STRIPE_KEY=${dynStripeSecret}`,
        "--var",
        `GH_TOKEN=${dynGithubSecret}`
      ];

      api.hits.orders = 0;
      api.hits.users = 0;
      const verifyJson = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetArgs],
        repoDir,
        env
      );
      assert.equal(verifyJson.status, 0, `verify --affected JSON failed:\n${verifyJson.stdout}\n${verifyJson.stderr}`);
      assert.ok(verifyJson.json?.impact, "expected impact object in verify --affected JSON");
      const imp = verifyJson.json.impact;
      assert.equal(imp.fallbackToFull, false);
      assert.equal(imp.fallbackReason, "none");
      assert.equal(imp.docsOnly, false);
      assert.deepEqual(imp.changedFiles, ["src/lib/price.mjs"]);
      assert.deepEqual(imp.transitiveFiles, ["src/routes/orders.mjs"]);
      assert.deepEqual(imp.selectedInvariantIds, ["inv-orders"]);
      assert.deepEqual(imp.skippedInvariantIds, ["inv-users", "inv-cli"]);
      assert.deepEqual(imp.summary, { total: 3, selected: 1, skipped: 2, reductionPct: 66.7 });
      assert.equal(imp.matches.length, 1);
      assert.equal(imp.matches[0]?.id, "inv-orders");
      assert.deepEqual(verifyJson.json.results.map((r) => r.id), ["inv-orders"]);
      assert.equal(api.hits.orders, 1);
      assert.equal(api.hits.users, 0);

      const verifyPretty = await runCliAsync(["verify", "--affected", "--pretty", ...targetArgs], repoDir, env);
      assert.equal(verifyPretty.status, 0, `verify --affected --pretty failed:\n${verifyPretty.stdout}\n${verifyPretty.stderr}`);
      assert.equal(verifyPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(verifyPretty.stdout, /Impact analysis: 1\/3 invariants selected, 2 skipped \(66\.7% reduction\)/);
      assert.match(verifyPretty.stdout, /Mode: targeted/);
      assert.match(verifyPretty.stdout, /src\/routes\/orders\.mjs/);
      assert.ok(verifyPretty.stdout.indexOf("Impact analysis:") < verifyPretty.stdout.indexOf("[PASS]"));

      // 4. Consecutive docs-only edit with untracked .vibecode/last-report.json & .vibecode/report.html still on disk
      assert.equal(fs.existsSync(path.join(repoDir, ".vibecode", "last-report.json")), true);
      assert.equal(fs.existsSync(path.join(repoDir, ".vibecode", "report.html")), true);
      runGit(repoDir, ["checkout", "--", "src/lib/price.mjs"], env);
      fs.appendFileSync(path.join(repoDir, "README.md"), "Docs note.\n", "utf8");
      api.hits.orders = 0;
      api.hits.users = 0;

      const docsVerify = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetArgs],
        repoDir,
        env
      );
      assert.equal(docsVerify.status, 0, `docs-only verify failed:\n${docsVerify.stdout}\n${docsVerify.stderr}`);
      assert.equal(docsVerify.json?.impact?.docsOnly, true);
      assert.equal(docsVerify.json?.impact?.fallbackToFull, false);
      assert.equal(docsVerify.json?.impact?.summary.selected, 0);
      assert.deepEqual(docsVerify.json?.results, []);
      assert.equal(api.hits.orders, 0);
      assert.equal(api.hits.users, 0);

      // 5. Global config edit -> fail-closed full fallback
      runGit(repoDir, ["checkout", "--", "README.md"], env);
      fs.writeFileSync(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "c8-e2e-app", version: "1.0.2", type: "module" }, null, 2) + "\n",
        "utf8"
      );
      const fallbackVerify = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetArgs],
        repoDir,
        env
      );
      assert.equal(fallbackVerify.status, 0, `global fallback verify failed:\n${fallbackVerify.stdout}\n${fallbackVerify.stderr}`);
      assert.equal(fallbackVerify.json?.impact?.fallbackToFull, true);
      assert.equal(fallbackVerify.json?.impact?.fallbackReason, "global_config");
      assert.equal(fallbackVerify.json?.impact?.summary.selected, 3);
      assert.equal(api.hits.orders, 1);
      assert.equal(api.hits.users, 1);

      assertNoLeaks(
        [
          { label: "weakLint", content: weakLint.stdout + weakLint.stderr },
          { label: "weakLintPretty", content: weakLintPretty.stdout + weakLintPretty.stderr },
          { label: "strongLint", content: strongLint.stdout + strongLint.stderr },
          { label: "verifyJson", content: verifyJson.stdout + verifyJson.stderr },
          { label: "verifyPretty", content: verifyPretty.stdout + verifyPretty.stderr },
          { label: "docsVerify", content: docsVerify.stdout + docsVerify.stderr },
          { label: "fallbackVerify", content: fallbackVerify.stdout + fallbackVerify.stderr },
          { label: ".vibecode/contract.json", content: fs.readFileSync(path.join(repoDir, ".vibecode", "contract.json"), "utf8") },
          { label: ".vibecode/last-report.json", content: fs.readFileSync(path.join(repoDir, ".vibecode", "last-report.json"), "utf8") }
        ],
        forbidden
      );
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      await api.close();
      cleanupDir(tempRoot);
    }
  }
);

// ---------------------------------------------------------------------------
// Test 3: Real stdio JSON-RPC 2.0 MCP server (`vibecode_verify` affected & `vibecode_diagnose` includeStrength)
// ---------------------------------------------------------------------------

test(
  "dogfood MCP: dist/cli.js mcp over stdio JSON-RPC 2.0 verifies affected leaf impact, diagnose includeStrength, zero leakage, and clean EOF exit 0",
  { timeout: 90000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c8-mcp-e2e-"));
    const repoDir = path.join(tempRoot, "repo");
    const vaultCanary = "vault-c8-mcp-canary-6183";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutSentinel = "HOLDOUT_MCP_C8_SENTINEL_6629";
    const dynSecret = ["sk", "live", "C8McpSecretToken8822334455"].join("_");
    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    const forbidden = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel,
      "inv-holdout-mcp-secret",
      dynSecret
    ] as const;

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    const api = await startLocalApiServer();
    let mcp: ReturnType<typeof startMcpClient> | null = null;
    let exitedCleanly = false;

    try {
      scaffoldMultiModuleGitRepo(repoDir, { holdoutSentinel, env });
      const cliTarget = `${quoteCmd(process.execPath)} src/cli/tool.mjs`;

      // Contract has strong inv-orders + intentionally weak status-only inv-users + strong inv-cli + vault holdout
      writeContract(
        makeContract([
          {
            id: "inv-orders",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /orders returns priced order schema",
            tags: ["orders"],
            sourceId: "src-api",
            input: { method: "GET", path: "/orders" },
            expected: {
              status: 200,
              headers: { "content-type": "application/json" },
              jsonSchema: { type: "object", required: ["orders", "totalCents"] },
              jsonSubset: { totalCents: 500 }
            },
            tolerance: {}
          },
          {
            id: "inv-users",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "GET /users (weak status-only draft to surface strength risks)",
            tags: ["users"],
            sourceId: "src-api",
            input: { method: "GET", path: "/users" },
            expected: { status: 200 },
            tolerance: {}
          },
          {
            id: "inv-cli",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI tool status",
            tags: ["tool"],
            sourceId: "src-cli",
            input: { args: ["status"] },
            expected: {
              exitCode: 0,
              stderrExact: "",
              jsonSchema: { type: "object", required: ["service", "state"] }
            },
            tolerance: {}
          },
          {
            id: "inv-holdout-mcp-secret",
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            description: "Hidden vault holdout probe",
            tags: ["holdout"],
            sourceId: "src-cli",
            input: { args: ["--bad-probe"] },
            expected: { exitCode: 2, stderrContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]),
        repoDir,
        { force: true, replaceHoldouts: true }
      );

      runGit(repoDir, ["add", "-A"], env);
      runGit(repoDir, ["commit", "-q", "-m", "initial mcp c8 repo"], env);

      // Mutate only leaf helper src/lib/price.mjs (imported by src/routes/orders.mjs)
      fs.appendFileSync(path.join(repoDir, "src", "lib", "price.mjs"), "// leaf mcp edit\n", "utf8");

      mcp = startMcpClient({ cwd: repoDir, env: { VIBECODE_VAULT_DIR: vaultDir } });

      // 1. JSON-RPC 2.0 initialize handshake
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "impact-strength-e2e", version: "1.0.0" }
      })) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      mcp.notify("notifications/initialized");

      // 2. Verify tools/list surfaces affected & includeStrength without exposing plugin/revealHoldouts
      const listRes = (await mcp.request("tools/list")) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { type?: string }> } }> };
      };
      const verifySchema = listRes.result.tools.find((t) => t.name === "vibecode_verify")?.inputSchema.properties;
      const diagSchema = listRes.result.tools.find((t) => t.name === "vibecode_diagnose")?.inputSchema.properties;
      assert.ok(verifySchema && verifySchema.affected?.type === "boolean");
      assert.equal("plugin" in verifySchema, false);
      assert.equal("revealHoldouts" in verifySchema, false);
      assert.ok(diagSchema && diagSchema.includeStrength?.type === "boolean");
      assert.equal("revealHoldouts" in diagSchema, false);

      // 3. vibecode_verify with affected: true + targets on single changed leaf module
      const verifyCall = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          affected: true,
          targets: { api: api.baseUrl, cli: cliTarget },
          vars: { API_SECRET: dynSecret }
        }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: ParityReport & { impact?: ImpactAnalysisReport };
        };
      };
      assert.equal(verifyCall.result.isError, undefined, verifyCall.result.content[0]?.text);
      const vsc = verifyCall.result.structuredContent;
      assert.equal(vsc.gate.passed, true);
      assert.ok(vsc.impact, "expected structured impact report from vibecode_verify");
      assert.equal(vsc.impact.fallbackToFull, false);
      assert.equal(vsc.impact.fallbackReason, "none");
      assert.deepEqual(vsc.impact.changedFiles, ["src/lib/price.mjs"]);
      assert.deepEqual(vsc.impact.transitiveFiles, ["src/routes/orders.mjs"]);
      assert.deepEqual(vsc.impact.selectedInvariantIds, ["inv-orders"]);
      assert.deepEqual(vsc.impact.skippedInvariantIds, ["inv-users", "inv-cli"]);
      assert.equal(vsc.impact.summary.selected, 1);
      assert.equal(vsc.impact.summary.skipped, 2);
      assert.deepEqual(vsc.results.map((r) => r.id), ["inv-orders"]);
      assert.equal(api.hits.orders, 1, "MCP affected verify must hit /orders once");
      assert.equal(api.hits.users, 0, "MCP affected verify must skip /users");

      // 4. vibecode_diagnose with includeStrength: true (full & briefOnly)
      const diagCall = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { includeVisualHeatmap: false, includeStrength: true }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: DiagnosisReport & { tool: string; strength?: MutationAuditReport };
        };
      };
      assert.equal(diagCall.result.isError, undefined, diagCall.result.content[0]?.text);
      const dsc = diagCall.result.structuredContent;
      assert.equal(dsc.tool, "vibecode_diagnose");
      assert.equal(dsc.ok, true);
      assert.ok(dsc.strength, "expected structured strength report in vibecode_diagnose");
      assert.match(dsc.strength.grade, /^[ABCDF]$/);
      assert.equal(typeof dsc.strength.score, "number");
      assert.ok(dsc.strength.score >= 0 && dsc.strength.score <= 100);
      assert.equal(dsc.strength.summary.invariants, 3);
      assert.equal(dsc.strength.summary.holdouts, 1);
      assert.ok(
        dsc.strength.topRisks.some((r) => r.code === "HTTP_STATUS_ONLY" && r.invariantId === "inv-users"),
        "expected HTTP_STATUS_ONLY risk for weak inv-users"
      );
      assert.ok(
        dsc.strength.hardeningBrief.length > 0 &&
          dsc.strength.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS
      );
      assert.match(dsc.strength.hardeningBrief, /HTTP_STATUS_ONLY @inv-users/);

      const diagBriefCall = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: true, includeStrength: true, maxBriefChars: 450 }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: {
            tool: string;
            items?: unknown;
            strength?: MutationAuditReport;
          };
        };
      };
      assert.equal(diagBriefCall.result.isError, undefined);
      assert.equal(diagBriefCall.result.structuredContent.items, undefined);
      assert.ok(diagBriefCall.result.structuredContent.strength);
      assert.ok(
        diagBriefCall.result.structuredContent.strength.hardeningBrief.length > 0 &&
          diagBriefCall.result.structuredContent.strength.hardeningBrief.length <= 450
      );

      // 5. Verify zero vault/holdout/secret leakage across entire stdio transcript & stderr
      assertNoLeaks(
        [
          { label: "MCP raw stdout transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() }
        ],
        forbidden
      );

      // 6. Close stdin and assert clean exit 0
      const exitInfo = await mcp.shutdownGracefully();
      exitedCleanly = true;
      assert.equal(exitInfo.signal, null, `expected null signal on stdin EOF, got ${String(exitInfo.signal)}`);
      assert.equal(exitInfo.code, 0, `expected exit code 0 on stdin EOF, got ${String(exitInfo.code)}; stderr=${mcp.stderr()}`);
    } finally {
      if (mcp && !exitedCleanly) mcp.forceKill();
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      await api.close();
      cleanupDir(tempRoot);
    }
  }
);
