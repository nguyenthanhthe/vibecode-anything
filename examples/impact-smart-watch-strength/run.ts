#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  formatPrettyWatchEvent,
  formatWatchEvent,
  startWatch,
  verifyContract,
  writeContract,
  type ContractV02,
  type ImpactAnalysisReport,
  type MutationAuditReport,
  type ParityReport,
  type WatchRunEvent
} from "../../dist/index.js";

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

interface VerifyAffectedOutput extends ParityReport {
  note?: string;
  impact?: ImpactAnalysisReport;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const VAULT_CANARY = "vault-c8-dogfood-7319";
const HOLDOUT_SENTINEL = "HOLDOUT_SENTINEL_C8_9142";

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

async function waitForEvents(events: WatchRunEvent[], count: number, label: string): Promise<WatchRunEvent> {
  const deadline = Date.now() + 15000;
  while (events.length < count && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  if (events.length < count) {
    throw new Error(`Timed out waiting for ${label} (expected ${count} watch events, got ${events.length})`);
  }
  return events[count - 1];
}

function makeContractBase(invariants: ContractV02["invariants"]): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "dogfood-c8" },
    target: {
      name: "c8-impact-demo",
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

function buildWeakDraftContract(): ContractV02 {
  return makeContractBase([
    {
      id: "inv-orders",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /orders returns status 200 (weak status-only draft)",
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
      description: "GET /users returns status 200 (weak status-only draft)",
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
      description: "CLI tool status exits 0 (weak exit-only draft)",
      tags: ["tool"],
      sourceId: "src-cli",
      input: { args: ["status"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);
}

function buildHardenedContract(): ContractV02 {
  return makeContractBase([
    {
      id: "inv-orders",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /orders returns priced order list with JSON schema and content-type",
      tags: ["orders"],
      sourceId: "src-api",
      input: { method: "GET", path: "/orders" },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSchema: {
          type: "object",
          required: ["orders", "totalCents"],
          properties: {
            orders: { type: "array" },
            totalCents: { type: "number" }
          }
        },
        jsonSubset: { totalCents: 3500 }
      },
      tolerance: {}
    },
    {
      id: "inv-users",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /users returns active users list with JSON schema and content-type",
      tags: ["users"],
      sourceId: "src-api",
      input: { method: "GET", path: "/users" },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSchema: {
          type: "object",
          required: ["users", "count"],
          properties: {
            users: { type: "array" },
            count: { type: "number" }
          }
        },
        jsonSubset: { count: 2 }
      },
      tolerance: {}
    },
    {
      id: "inv-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI tool status emits structured JSON and empty stderr",
      tags: ["tool"],
      sourceId: "src-cli",
      input: { args: ["status"] },
      expected: {
        exitCode: 0,
        stderrExact: "",
        stdoutContains: ["c8-impact-demo", "ready"],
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
      id: "inv-holdout-cli-err",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Holdout validation probe for unknown CLI flag",
      tags: ["holdout"],
      sourceId: "src-cli",
      input: { args: ["--unknown-probe"] },
      expected: {
        exitCode: 2,
        stderrContains: [HOLDOUT_SENTINEL]
      },
      tolerance: {}
    }
  ]);
}

function writeAppFixtures(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, "src", "lib"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "routes"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "cli"), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "c8-impact-demo", version: "1.0.0", type: "module" }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "README.md"),
    "# Cycle 8 Impact, Smart Watch & Strength Demo\n\nOffline dogfood workspace.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "lib", "price.mjs"),
    [
      "export function computeOrderTotal(items) {",
      "  return items.reduce((sum, item) => sum + item.cents, 0);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "routes", "orders.mjs"),
    [
      'import { computeOrderTotal } from "../lib/price.mjs";',
      "",
      "export function buildOrdersPayload() {",
      '  const orders = [{ id: "ord-1", cents: 1500 }, { id: "ord-2", cents: 2000 }];',
      "  return { orders, totalCents: computeOrderTotal(orders) };",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "routes", "users.mjs"),
    [
      "export function buildUsersPayload() {",
      '  const users = [{ id: "u-1", name: "Ada" }, { id: "u-2", name: "Linus" }];',
      "  return { users, count: users.length };",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "cli", "tool.mjs"),
    [
      "const args = process.argv.slice(2);",
      'if (args[0] === "status") {',
      '  process.stdout.write(JSON.stringify({ service: "c8-impact-demo", state: "ready" }) + "\\n");',
      "  process.exit(0);",
      "}",
      `process.stderr.write("Error: ${HOLDOUT_SENTINEL} unknown flag " + String(args[0] ?? "") + "\\n");`,
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c8-"));
  const repoDir = path.join(tempRoot, "repo");
  const vaultDir = path.join(tempRoot, VAULT_CANARY);
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const cliEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  const forbidden = [HOLDOUT_SENTINEL, VAULT_CANARY, ".vibecode-vault", "holdouts.json"] as const;

  let server: http.Server | null = null;
  try {
    writeAppFixtures(repoDir);

    const ordersMod = (await import(pathToFileURL(path.join(repoDir, "src", "routes", "orders.mjs")).href)) as {
      buildOrdersPayload: () => { orders: Array<{ id: string; cents: number }>; totalCents: number };
    };
    const usersMod = (await import(pathToFileURL(path.join(repoDir, "src", "routes", "users.mjs")).href)) as {
      buildUsersPayload: () => { users: Array<{ id: string; name: string }>; count: number };
    };

    const hits = { orders: 0, users: 0 };
    let breakUsers = false;

    server = http.createServer((req, res) => {
      const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (urlPath === "/orders") {
        hits.orders += 1;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(ordersMod.buildOrdersPayload()));
        return;
      }
      if (urlPath === "/users") {
        hits.users += 1;
        if (breakUsers) {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end("users service unavailable");
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(usersMod.buildUsersPayload()));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const cliTarget = `${quoteCmd(process.execPath)} src/cli/tool.mjs`;

    // Initialize real temporary git repo (no .gitignore hack for .vibecode/ needed)
    runGit(repoDir, ["init", "-q"], cliEnv);
    runGit(repoDir, ["config", "user.email", "dogfood@example.test"], cliEnv);
    runGit(repoDir, ["config", "user.name", "Cycle 8 Dogfood"], cliEnv);
    runGit(repoDir, ["config", "commit.gpgsign", "false"], cliEnv);
    runGit(repoDir, ["config", "core.autocrlf", "false"], cliEnv);

    // ------------------------------------------------------------------
    // 1. Strength Audit (`lint --strength --strict --pretty` & JSON)
    // ------------------------------------------------------------------
    writeContract(buildWeakDraftContract(), repoDir, { force: true, replaceHoldouts: true });

    const weakPretty = await runVibecodeAsync(["lint", "--strength", "--strict", "--pretty"], repoDir, cliEnv);
    assert.equal(weakPretty.status, 1, `weak lint --pretty must exit 1:\n${weakPretty.stdout}\n${weakPretty.stderr}`);
    assert.equal(weakPretty.stdout.includes(ANSI_ESCAPE), false, "weak lint --pretty must emit zero ANSI in pipe");
    assert.match(weakPretty.stdout, /Oracle strength audit: grade [DF] \(\d+\/100\) FAIL \[strict\]/);
    assert.match(weakPretty.stdout, /HTTP_STATUS_ONLY/);
    assert.match(weakPretty.stdout, /CLI_EXIT_ONLY/);
    assert.match(weakPretty.stdout, /ZERO_HOLDOUTS/);
    assert.match(weakPretty.stdout, /mutant:/);

    const weakJson = await runVibecodeAsync<LintStrengthOutput>(["lint", "--strength", "--strict"], repoDir, cliEnv);
    assert.equal(weakJson.status, 1, `weak lint JSON must exit 1:\n${weakJson.stdout}\n${weakJson.stderr}`);
    assert.ok(weakJson.json?.strength, "expected strength report in lint JSON");
    assert.equal(weakJson.json.ok, false);
    assert.match(weakJson.json.strength.grade, /^[DF]$/);
    assert.ok(weakJson.json.strength.topRisks.some((r) => r.code === "HTTP_STATUS_ONLY"));
    assert.ok(weakJson.json.strength.topRisks.some((r) => r.code === "CLI_EXIT_ONLY"));
    assert.ok(weakJson.json.strength.topRisks.some((r) => r.code === "ZERO_HOLDOUTS"));
    assert.ok(
      weakJson.json.strength.hardeningBrief.length > 0 &&
        weakJson.json.strength.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS,
      `expected bounded hardeningBrief, got ${weakJson.json.strength.hardeningBrief.length} chars`
    );

    // Upgrade to hardened contract + isolated vault holdout
    writeContract(buildHardenedContract(), repoDir, { force: true, replaceHoldouts: true });
    const hardenedPretty = await runVibecodeAsync(["lint", "--strength", "--strict", "--pretty"], repoDir, cliEnv);
    assert.equal(
      hardenedPretty.status,
      0,
      `hardened lint --pretty must exit 0:\n${hardenedPretty.stdout}\n${hardenedPretty.stderr}`
    );
    assert.equal(hardenedPretty.stdout.includes(ANSI_ESCAPE), false, "hardened lint --pretty must emit zero ANSI");
    assert.match(hardenedPretty.stdout, /Oracle strength audit: grade [AB] \(\d+\/100\) PASS \[strict\]/);
    assert.match(hardenedPretty.stdout, /holdouts 1/);

    const hardenedJson = await runVibecodeAsync<LintStrengthOutput>(["lint", "--strength", "--strict"], repoDir, cliEnv);
    assert.equal(hardenedJson.status, 0, `hardened lint JSON must exit 0:\n${hardenedJson.stdout}\n${hardenedJson.stderr}`);
    assert.ok(hardenedJson.json?.strength, "expected hardened strength report");
    assert.equal(hardenedJson.json.ok, true);
    assert.match(hardenedJson.json.strength.grade, /^[AB]$/);
    assert.equal(hardenedJson.json.strength.summary.invariants, 3);
    assert.equal(hardenedJson.json.strength.summary.holdouts, 1);

    const visibleContractText = fs.readFileSync(path.join(repoDir, ".vibecode", "contract.json"), "utf8");
    assertNoLeaks(
      [
        { label: "weak lint --pretty", content: weakPretty.stdout + weakPretty.stderr },
        { label: "hardened lint --pretty", content: hardenedPretty.stdout + hardenedPretty.stderr },
        { label: "hardened lint JSON", content: hardenedJson.stdout + hardenedJson.stderr },
        { label: ".vibecode/contract.json", content: visibleContractText }
      ],
      forbidden
    );
    console.log(
      `1. strength audit -> weak exit=${weakJson.status} (grade=${weakJson.json.strength.grade}, score=${weakJson.json.strength.score}, brief=${weakJson.json.strength.hardeningBrief.length} chars) -> hardened exit=${hardenedJson.status} (grade=${hardenedJson.json.strength.grade}, score=${hardenedJson.json.strength.score}, holdouts=${hardenedJson.json.strength.summary.holdouts})`
    );

    // Commit initial multi-module app + hardened visible contract
    runGit(repoDir, ["add", "-A"], cliEnv);
    runGit(repoDir, ["commit", "-q", "-m", "initial multi-module app with hardened contract"], cliEnv);

    // ------------------------------------------------------------------
    // 2. Transitive Git Diff Impact (`verify --affected --target-map ...`)
    // ------------------------------------------------------------------
    fs.appendFileSync(path.join(repoDir, "src", "lib", "price.mjs"), "// leaf pricing tweak\n", "utf8");
    hits.orders = 0;
    hits.users = 0;

    const targetMapArgs = ["--target-map", `api=${baseUrl}`, "--target-map", `cli=${cliTarget}`];
    const transitiveJson = await runVibecodeAsync<VerifyAffectedOutput>(
      ["verify", "--affected", ...targetMapArgs],
      repoDir,
      cliEnv
    );
    assert.equal(
      transitiveJson.status,
      0,
      `transitive verify --affected failed:\n${transitiveJson.stdout}\n${transitiveJson.stderr}`
    );
    assert.ok(transitiveJson.json?.impact, "expected impact metadata on verify --affected JSON");
    assert.equal(transitiveJson.json.gate.status, "pass");
    assert.equal(transitiveJson.json.impact.fallbackToFull, false);
    assert.equal(transitiveJson.json.impact.docsOnly, false);
    assert.deepEqual(transitiveJson.json.impact.changedFiles, ["src/lib/price.mjs"]);
    assert.deepEqual(transitiveJson.json.impact.transitiveFiles, ["src/routes/orders.mjs"]);
    assert.deepEqual(transitiveJson.json.impact.selectedInvariantIds, ["inv-orders"]);
    assert.deepEqual(transitiveJson.json.impact.skippedInvariantIds, ["inv-users", "inv-cli"]);
    assert.equal(transitiveJson.json.impact.summary.selected, 1);
    assert.equal(transitiveJson.json.impact.summary.skipped, 2);
    assert.ok(
      transitiveJson.json.impact.summary.reductionPct >= 66,
      `expected reductionPct >= 66, got ${transitiveJson.json.impact.summary.reductionPct}`
    );
    assert.deepEqual(transitiveJson.json.results.map((r) => r.id), ["inv-orders"]);
    assert.equal(hits.orders, 1, "expected /orders endpoint to run exactly once");
    assert.equal(hits.users, 0, "expected /users endpoint to be skipped");

    const transitivePretty = await runVibecodeAsync(
      ["verify", "--affected", "--pretty", ...targetMapArgs],
      repoDir,
      cliEnv
    );
    assert.equal(transitivePretty.status, 0, `transitive --pretty failed:\n${transitivePretty.stdout}\n${transitivePretty.stderr}`);
    assert.equal(transitivePretty.stdout.includes(ANSI_ESCAPE), false, "verify --affected --pretty must emit zero ANSI");
    assert.match(transitivePretty.stdout, /Impact analysis: 1\/3 invariants selected, 2 skipped/);
    assert.match(transitivePretty.stdout, /Transitive importers \(1\):/);
    assert.match(transitivePretty.stdout, /src\/routes\/orders\.mjs/);
    assert.ok(
      transitivePretty.stdout.indexOf("Impact analysis:") < transitivePretty.stdout.indexOf("[PASS]"),
      "impact summary must render above parity report"
    );
    console.log(
      `2. transitive impact (src/lib/price.mjs -> src/routes/orders.mjs) -> exit 0 (selected=${transitiveJson.json.impact.summary.selected}, skipped=${transitiveJson.json.impact.summary.skipped}, reductionPct=${transitiveJson.json.impact.summary.reductionPct}, fallbackToFull=${transitiveJson.json.impact.fallbackToFull})`
    );

    // ------------------------------------------------------------------
    // 3. Docs-Only Zero-Waste Skip & Fail-Closed Global Fallback
    // ------------------------------------------------------------------
    runGit(repoDir, ["checkout", "--", "src/lib/price.mjs"], cliEnv);
    fs.appendFileSync(path.join(repoDir, "README.md"), "\nUpdated docs line.\n", "utf8");
    hits.orders = 0;
    hits.users = 0;

    const docsJson = await runVibecodeAsync<VerifyAffectedOutput>(
      ["verify", "--affected", ...targetMapArgs],
      repoDir,
      cliEnv
    );
    assert.equal(docsJson.status, 0, `docs-only verify --affected failed:\n${docsJson.stdout}\n${docsJson.stderr}`);
    assert.ok(docsJson.json?.impact, "expected impact metadata on docs-only verify");
    assert.equal(docsJson.json.gate.status, "pass");
    assert.equal(docsJson.json.impact.docsOnly, true);
    assert.equal(docsJson.json.impact.fallbackToFull, false);
    assert.equal(docsJson.json.impact.summary.selected, 0);
    assert.equal(docsJson.json.impact.summary.skipped, 3);
    assert.equal(docsJson.json.impact.summary.reductionPct, 100);
    assert.deepEqual(docsJson.json.results, []);
    assert.equal(hits.orders, 0, "docs-only verify must not hit /orders");
    assert.equal(hits.users, 0, "docs-only verify must not hit /users");

    runGit(repoDir, ["checkout", "--", "README.md"], cliEnv);
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "c8-impact-demo", version: "1.0.1", type: "module" }, null, 2) + "\n",
      "utf8"
    );
    hits.orders = 0;
    hits.users = 0;

    const globalFallbackJson = await runVibecodeAsync<VerifyAffectedOutput>(
      ["verify", "--affected", ...targetMapArgs],
      repoDir,
      cliEnv
    );
    assert.equal(
      globalFallbackJson.status,
      0,
      `global fallback verify --affected failed:\n${globalFallbackJson.stdout}\n${globalFallbackJson.stderr}`
    );
    assert.ok(globalFallbackJson.json?.impact, "expected impact metadata on global fallback");
    assert.equal(globalFallbackJson.json.gate.status, "pass");
    assert.equal(globalFallbackJson.json.impact.fallbackToFull, true);
    assert.equal(globalFallbackJson.json.impact.fallbackReason, "global_config");
    assert.equal(globalFallbackJson.json.impact.summary.selected, 3);
    assert.equal(globalFallbackJson.json.impact.summary.skipped, 0);
    assert.deepEqual(globalFallbackJson.json.impact.selectedInvariantIds, ["inv-orders", "inv-users", "inv-cli"]);
    assert.equal(hits.orders, 1, "global fallback must verify /orders");
    assert.equal(hits.users, 1, "global fallback must verify /users");
    assert.ok(
      globalFallbackJson.json.results.length >= 3,
      `expected all 3 visible invariants (+ holdout) to run, got ${globalFallbackJson.json.results.length}`
    );
    assertNoLeaks(
      [
        { label: "global fallback stdout", content: globalFallbackJson.stdout },
        { label: "global fallback stderr", content: globalFallbackJson.stderr }
      ],
      forbidden
    );
    runGit(repoDir, ["checkout", "--", "package.json"], cliEnv);
    console.log(
      `3. docs-only skip & global fallback -> docsOnly=${docsJson.json.impact.docsOnly} (selected=${docsJson.json.impact.summary.selected}) | global fallbackToFull=${globalFallbackJson.json.impact.fallbackToFull} (reason=${globalFallbackJson.json.impact.fallbackReason}, selected=${globalFallbackJson.json.impact.summary.selected}/${globalFallbackJson.json.impact.summary.total})`
    );

    // ------------------------------------------------------------------
    // 4. Smart Selective Watch (`startWatch({ smart: true, targets, ... })`)
    // ------------------------------------------------------------------
    hits.orders = 0;
    hits.users = 0;
    const watchEvents: WatchRunEvent[] = [];
    const executedIdsByRun: Array<string[] | "ALL"> = [];
    const watchErrors: unknown[] = [];

    const handle = await startWatch(
      {
        smart: true,
        targets: { api: baseUrl, cli: cliTarget },
        cwd: repoDir,
        watchPaths: [path.join(repoDir, "src")],
        debounceMs: 20,
        maxRuns: 5,
        onRun: (ev) => watchEvents.push(ev),
        onError: (err) => watchErrors.push(err)
      },
      {
        verifyContract: async (contract, ctx, deps) => {
          executedIdsByRun.push(
            ctx.invariantIds && ctx.invariantIds.length > 0 ? [...ctx.invariantIds] : "ALL"
          );
          return verifyContract(contract, ctx, deps);
        }
      }
    );

    // Run 1: initial full pass (all 3 visible + holdout)
    assert.equal(watchEvents.length, 1, "expected initial watch run on start");
    assert.equal(watchEvents[0].reason, "initial");
    assert.equal(watchEvents[0].report.gate.status, "pass");
    assert.equal(executedIdsByRun[0], "ALL");
    assert.equal(hits.orders, 1);
    assert.equal(hits.users, 1);

    // Run 2: edit src/routes/users.mjs -> ONLY inv-users re-runs; inv-orders & inv-cli stay cached in merged report
    handle.trigger([path.join(repoDir, "src", "routes", "users.mjs")]);
    const run2 = await waitForEvents(watchEvents, 2, "watch run #2 (users edit)");
    assert.equal(run2.report.gate.status, "pass");
    assert.deepEqual(executedIdsByRun[1], ["inv-users"]);
    assert.deepEqual(run2.impact?.selectedInvariantIds, ["inv-users"]);
    assert.deepEqual(run2.impact?.skippedInvariantIds, ["inv-orders", "inv-cli"]);
    assert.equal(hits.orders, 1, "inv-orders must stay cached (no extra /orders request)");
    assert.equal(hits.users, 2, "inv-users must re-execute on users.mjs edit");
    assert.deepEqual(
      run2.report.results.slice(0, 3).map((r) => r.id),
      ["inv-orders", "inv-users", "inv-cli"],
      "merged report must preserve contract order with cached results"
    );
    assert.match(formatWatchEvent(run2), /smart=1\/3$/);

    // Run 3: break /users response & trigger users.mjs -> inv-users fails (newlyBroken)
    breakUsers = true;
    handle.trigger([path.join(repoDir, "src", "routes", "users.mjs")]);
    const run3 = await waitForEvents(watchEvents, 3, "watch run #3 (broken users)");
    assert.equal(run3.report.gate.status, "fail");
    assert.deepEqual(executedIdsByRun[2], ["inv-users"]);
    assert.deepEqual(run3.newlyBroken, ["inv-users"]);
    assert.equal(hits.orders, 1, "inv-orders must still stay cached on broken users run");
    assert.equal(hits.users, 3);

    // Run 4: edit README.md while inv-users is broken -> previousFailedIds still re-verifies inv-users
    handle.trigger([path.join(repoDir, "README.md")]);
    const run4 = await waitForEvents(watchEvents, 4, "watch run #4 (README while users broken)");
    assert.equal(run4.impact?.docsOnly, true);
    assert.equal(run4.impact?.fallbackToFull, false);
    assert.deepEqual(run4.impact?.selectedInvariantIds, ["inv-users"]);
    assert.deepEqual(run4.impact?.matches[0]?.matchedBy, ["previous_failure"]);
    assert.deepEqual(executedIdsByRun[3], ["inv-users"]);
    assert.equal(run4.report.gate.status, "fail");
    assert.equal(hits.orders, 1, "inv-orders must not re-run on docs edit");
    assert.equal(hits.users, 4, "broken inv-users must still re-verify on docs edit via previousFailedIds");

    // Run 5: fix /users & trigger README.md -> previousFailedIds re-verifies & transitions to newlyFixed
    breakUsers = false;
    handle.trigger([path.join(repoDir, "README.md")]);
    const run5 = await waitForEvents(watchEvents, 5, "watch run #5 (users recovered on docs edit)");
    await handle.done;
    assert.equal(watchErrors.length, 0, `unexpected watch errors: ${JSON.stringify(watchErrors)}`);
    assert.deepEqual(executedIdsByRun[4], ["inv-users"]);
    assert.equal(run5.report.gate.status, "pass");
    assert.deepEqual(run5.newlyFixed, ["inv-users"]);
    assert.equal(hits.orders, 1);
    assert.equal(hits.users, 5);

    const prettyWatchLines = watchEvents.map((ev) => formatPrettyWatchEvent(ev, { color: false })).join("\n");
    assert.equal(prettyWatchLines.includes(ANSI_ESCAPE), false, "formatPrettyWatchEvent(color:false) must emit zero ANSI");
    assertNoLeaks([{ label: "smart watch output", content: prettyWatchLines }], forbidden);

    console.log(
      `4. smart selective watch -> initial=ALL(3/3) -> users.mjs=1/3(orders cached, hits=${hits.orders}) -> broken+README=re-verified inv-users -> recovered(newlyFixed=inv-users)`
    );
  } finally {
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
