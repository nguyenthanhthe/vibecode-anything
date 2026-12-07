import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ContractV02, ParityReport } from "../dist/core/types.js";
import type { DiagnosisReport } from "../dist/diagnostics/diagnose.js";
import type { FlakeAnalysisReport } from "../dist/diagnostics/flake.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const ANSI_ESCAPE = "\x1b[";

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
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" }
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const rawResponses: string[] = [];
  let buffer = "";
  let nextId = 1;
  let stderr = "";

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
      }, 60000);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return {
    request,
    notify,
    close,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

function writeCliFixtures(
  workDir: string,
  opts: { holdoutSentinel: string; secretCanary: string; breakFlakyHoldout?: boolean }
): void {
  const { holdoutSentinel, secretCanary, breakFlakyHoldout = false } = opts;

  const refSrc = `#!/usr/bin/env node
const args = process.argv.slice(2);
const VERSION = "2.1.0";

function printHelp() {
  process.stdout.write([
    "Usage: ledger-tool <command> [options]",
    "",
    "Commands:",
    "  sum       Compute item count",
    "",
    "Options:",
    "  --limit <n>   Maximum items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  process.stdout.write(JSON.stringify({ tool: "ledger-tool", version: VERSION, count: 12, ok: true }) + "\\n");
  process.exit(0);
}
if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}
if (args[0] === "--version") {
  process.stdout.write(\`ledger-tool \${VERSION}\\n\`);
  process.exit(0);
}
if (args[0] === "sum") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: ledger-tool sum --limit <n>\\n");
    process.exit(0);
  }
  const idx = args.indexOf("--limit");
  if (idx >= 0) {
    const val = args[idx + 1];
    if (!val || val.startsWith("-") || Number.isNaN(Number(val))) {
      process.stderr.write("Error: ${holdoutSentinel} Authorization: Bearer ${secretCanary} --limit missing value\\n");
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ command: "sum", limit: Number(val), count: 12 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ command: "sum", limit: 12, count: 12 }) + "\\n");
  process.exit(0);
}
if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}
process.stderr.write(\`Error: ${holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`;

  const buggySrc = `#!/usr/bin/env node
const args = process.argv.slice(2);
const VERSION = "2.1.0";

function printHelp() {
  process.stdout.write([
    "Usage: ledger-tool <command> [options]",
    "",
    "Commands:",
    "  sum       Compute item count",
    "",
    "Options:",
    "  --limit <n>   Maximum items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  // Off-by-one: count 11 instead of 12
  process.stdout.write(JSON.stringify({ tool: "ledger-tool", version: VERSION, count: 11, ok: true }) + "\\n");
  process.exit(0);
}
if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}
// Intentionally missing --version flag -> falls through to unknown option exit 2
if (args[0] === "sum") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: ledger-tool sum --limit <n>\\n");
    process.exit(0);
  }
  // Intentionally fails vault holdout: missing --limit value exits 0 instead of 2
  process.stdout.write(JSON.stringify({ command: "sum", limit: 12, count: 12 }) + "\\n");
  process.exit(0);
}
if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}
process.stderr.write(\`Error: ${holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`;

  const flakyHoldoutBranch = breakFlakyHoldout
    ? `process.stderr.write("Error: ${holdoutSentinel} Authorization: Bearer ${secretCanary} leaked-holdout-attempt\\n");
      process.stdout.write(JSON.stringify({ leaked: "${holdoutSentinel}", secret: "${secretCanary}" }) + "\\n");
      process.exit(0);`
    : `process.stderr.write("Error: ${holdoutSentinel} Authorization: Bearer ${secretCanary} --limit missing value\\n");
      process.exit(2);`;

  const flakySrc = `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const COUNTER_PATH = fileURLToPath(new URL("../flaky-counter.json", import.meta.url));
const args = process.argv.slice(2);
const VERSION = "2.1.0";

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
    "Usage: ledger-tool <command> [options]",
    "",
    "Commands:",
    "  sum       Compute item count",
    "",
    "Options:",
    "  --limit <n>   Maximum items",
    "  --version     Show version",
    "  --help        Show help"
  ].join("\\n") + "\\n");
}

if (args.length === 0) {
  const n = nextCount("noargs");
  const generatedAt = new Date(Date.UTC(2026, 11, 4, 15, 0, n, n * 23)).toISOString();
  const requestId = crypto.randomUUID();
  process.stdout.write(
    JSON.stringify({ tool: "ledger-tool", version: VERSION, count: 12, ok: true, generatedAt, requestId }) + "\\n"
  );
  process.exit(0);
}
if (args[0] === "--help" || args[0] === "-h") {
  printHelp();
  process.exit(0);
}
if (args[0] === "--version") {
  const n = nextCount("version");
  process.stdout.write(\`ledger-tool \${VERSION}\\n\`);
  if (n % 2 === 0) {
    process.stderr.write("Error: intermittent flake\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (args[0] === "sum") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: ledger-tool sum --limit <n>\\n");
    process.exit(0);
  }
  const idx = args.indexOf("--limit");
  if (idx >= 0) {
    const val = args[idx + 1];
    if (!val || val.startsWith("-") || Number.isNaN(Number(val))) {
      ${flakyHoldoutBranch}
    }
    process.stdout.write(JSON.stringify({ command: "sum", limit: Number(val), count: 12 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ command: "sum", limit: 12, count: 12 }) + "\\n");
  process.exit(0);
}
if (args[0].startsWith("-")) {
  process.stderr.write(\`Error: unknown option \${args[0]}\\n\`);
  process.exit(2);
}
process.stderr.write(\`Error: ${holdoutSentinel} unknown command \${args[0]}\\n\`);
process.exit(2);
`;

  fs.writeFileSync(path.join(workDir, "ref.mjs"), refSrc, "utf8");
  fs.writeFileSync(path.join(workDir, "buggy.mjs"), buggySrc, "utf8");
  fs.writeFileSync(path.join(workDir, "flaky.mjs"), flakySrc, "utf8");
}

test(
  "examples/diagnose-and-flake/run.ts executes offline end-to-end without leaving residue",
  { timeout: 150000 },
  () => {
    const exDir = path.join(ROOT, "examples", "diagnose-and-flake");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-diag-flake-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        timeout: 150000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `examples/diagnose-and-flake/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
      assert.match(
        res.stdout,
        /1\. ingest ref\.mjs -> ok \(domain=cli, \d+ visible \+ \d+ vault holdouts\)/
      );
      assert.match(
        res.stdout,
        /2\. verify buggy\.mjs -> exit 1 \(gate=fail, hardFailed=\d+, redactedHoldouts=\d+\)/
      );
      assert.match(
        res.stdout,
        /3\. diagnose \(--pretty \+ --brief \+ JSON\) -> exit 1 \(categories=[^)]*MISSING_FLAG[^)]*OFF_BY_ONE[^)]*, brief=\d+ chars, zero holdout\/vault leaks\)/
      );
      assert.match(
        res.stdout,
        /4\. flake flaky\.mjs --runs 3 \(--pretty \+ JSON\) -> exit 1 \(flaky=\d+, nondet=\d+, kinds=timestamps,uuids_or_ids, suggestedNormalize=timestamps\)/
      );
      assert.match(
        res.stdout,
        /5\. flake ref\.mjs --runs 3 \(fixed deterministic CLI\) -> exit 0 \(ok=true, hasFlakes=false, pass=\d+\/\d+\)/
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ in example dir"
      );
      assert.deepEqual(listFilesSorted(exDir), beforeFiles, "must leave zero untracked files in example dir");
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

test(
  "dogfood CLI: diagnose & flake error exit codes, --help side-effect freedom, and passing diagnose exit 0",
  { timeout: 60000 },
  () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-diag-cli-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultDir = path.join(tempRoot, "vault-cli-canary-6102");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

    try {
      writeCliFixtures(workDir, {
        holdoutSentinel: "CLI_HOLDOUT_SENTINEL_3318",
        secretCanary: "sk-live-cliSecretCanary3318"
      });

      // --help must exit 0 with zero side effects
      for (const cmd of ["diagnose", "flake"]) {
        const helpRes = spawnSync(process.execPath, [CLI_PATH, cmd, "--help"], {
          cwd: workDir,
          env,
          encoding: "utf8",
          timeout: 15000
        });
        if (helpRes.error) throw helpRes.error;
        assert.equal(helpRes.status, 0, `${cmd} --help must exit 0`);
        assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false, `${cmd} --help must not create .vibecode`);
      }

      // diagnose before verify -> exit 2 NOT_FOUND
      const missingDiag = spawnSync(process.execPath, [CLI_PATH, "diagnose"], {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: 15000
      });
      if (missingDiag.error) throw missingDiag.error;
      assert.equal(missingDiag.status, 2);
      const missingErr = JSON.parse(missingDiag.stderr) as { error?: { code?: string } };
      assert.equal(missingErr.error?.code, "NOT_FOUND");

      // flake without --target -> exit 2 TARGET_MISSING
      const missingTarget = spawnSync(process.execPath, [CLI_PATH, "flake"], {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: 15000
      });
      if (missingTarget.error) throw missingTarget.error;
      assert.equal(missingTarget.status, 2);
      const targetErr = JSON.parse(missingTarget.stderr) as { error?: { code?: string } };
      assert.equal(targetErr.error?.code, "TARGET_MISSING");

      // Ingest ref.mjs
      const ingestRes = spawnSync(
        process.execPath,
        [CLI_PATH, "ingest", "--domain", "cli", "--source", "node ref.mjs"],
        { cwd: workDir, env, encoding: "utf8", timeout: 30000 }
      );
      if (ingestRes.error) throw ingestRes.error;
      assert.equal(ingestRes.status, 0, `ingest failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`);

      // Invalid --runs values -> exit 2 CONFIG_INVALID
      for (const badRuns of ["1", "11", "0", "abc", "2.5"]) {
        const badRes = spawnSync(
          process.execPath,
          [CLI_PATH, "flake", "--target", "node ref.mjs", "--runs", badRuns],
          { cwd: workDir, env, encoding: "utf8", timeout: 15000 }
        );
        if (badRes.error) throw badRes.error;
        assert.equal(badRes.status, 2, `expected exit 2 for --runs ${badRuns}, got ${badRes.status}`);
        const runsErr = JSON.parse(badRes.stderr) as { error?: { code?: string } };
        assert.equal(runsErr.error?.code, "CONFIG_INVALID");
      }

      // Passing verify -> diagnose exits 0 with ok=true and [DIAGNOSE OK]
      const passVerify = spawnSync(
        process.execPath,
        [CLI_PATH, "verify", "--target", "node ref.mjs"],
        { cwd: workDir, env, encoding: "utf8", timeout: 30000 }
      );
      if (passVerify.error) throw passVerify.error;
      assert.equal(passVerify.status, 0, `passing verify failed:\n${passVerify.stdout}\n${passVerify.stderr}`);

      const okDiag = spawnSync(process.execPath, [CLI_PATH, "diagnose"], {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: 15000
      });
      if (okDiag.error) throw okDiag.error;
      assert.equal(okDiag.status, 0);
      const okDiagJson = JSON.parse(okDiag.stdout) as DiagnosisReport;
      assert.equal(okDiagJson.ok, true);
      assert.equal(okDiagJson.totalDiagnosed, 0);
      assert.deepEqual(okDiagJson.items, []);

      const okPretty = spawnSync(process.execPath, [CLI_PATH, "diagnose", "--pretty"], {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: 15000
      });
      if (okPretty.error) throw okPretty.error;
      assert.equal(okPretty.status, 0);
      assert.equal(okPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(okPretty.stdout, /\[DIAGNOSE OK\]/);
    } finally {
      cleanupDir(tempRoot);
    }
  }
);

test(
  "dogfood MCP: dist/cli.js mcp over stdio JSON-RPC 2.0 exercises ingest, verify, diagnose (full & briefOnly), flake (flaky & fixed), revealHoldouts rejection, and zero leakage",
  { timeout: 120000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-diag-mcp-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-mcp-canary-7731";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutSentinel = "HOLDOUT_MCP_SENTINEL_5519";
    const secretCanary = "sk-live-mcpSecretCanary4421";

    writeCliFixtures(workDir, {
      holdoutSentinel,
      secretCanary,
      breakFlakyHoldout: true
    });

    const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
    try {
      // 1. initialize handshake
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "diagnostics-e2e", version: "1.0.0" }
      })) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: unknown; resources: unknown; prompts: unknown };
        };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      assert.ok(init.result.capabilities.tools);
      mcp.notify("notifications/initialized");

      // 2. tools/list verifies vibecode_diagnose & vibecode_flake strict schemas (no revealHoldouts)
      const listRes = (await mcp.request("tools/list")) as {
        result: {
          tools: Array<{
            name: string;
            inputSchema: {
              additionalProperties?: boolean;
              required?: string[];
              properties?: Record<string, unknown>;
            };
          }>;
        };
      };
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("vibecode_ingest"), "tools/list must include vibecode_ingest");
      assert.ok(toolNames.includes("vibecode_verify"), "tools/list must include vibecode_verify");
      assert.ok(toolNames.includes("vibecode_diagnose"), "tools/list must include vibecode_diagnose");
      assert.ok(toolNames.includes("vibecode_flake"), "tools/list must include vibecode_flake");

      const diagTool = listRes.result.tools.find((t) => t.name === "vibecode_diagnose")!;
      assert.equal(diagTool.inputSchema.additionalProperties, false);
      assert.ok(diagTool.inputSchema.properties && "briefOnly" in diagTool.inputSchema.properties);
      assert.ok("maxBriefChars" in diagTool.inputSchema.properties);
      assert.ok("includeVisualHeatmap" in diagTool.inputSchema.properties);
      assert.equal(
        "revealHoldouts" in diagTool.inputSchema.properties,
        false,
        "vibecode_diagnose schema must never expose revealHoldouts"
      );

      const flakeTool = listRes.result.tools.find((t) => t.name === "vibecode_flake")!;
      assert.equal(flakeTool.inputSchema.additionalProperties, false);
      assert.deepEqual(flakeTool.inputSchema.required, []);
      assert.ok(flakeTool.inputSchema.properties && "runs" in flakeTool.inputSchema.properties);
      assert.ok("target" in flakeTool.inputSchema.properties);
      assert.ok("targets" in flakeTool.inputSchema.properties);
      assert.ok("vars" in flakeTool.inputSchema.properties);
      assert.ok("skipFixtures" in flakeTool.inputSchema.properties);
      assert.equal(
        "revealHoldouts" in flakeTool.inputSchema.properties,
        false,
        "vibecode_flake schema must never expose revealHoldouts"
      );

      // 3. vibecode_diagnose before verify -> NOT_FOUND error
      const preDiag = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: {}
      })) as {
        result: { isError?: boolean; structuredContent: { error: { code: string } } };
      };
      assert.equal(preDiag.result.isError, true);
      assert.equal(preDiag.result.structuredContent.error.code, "NOT_FOUND");

      // 4. vibecode_ingest on ref.mjs
      const ingestCall = (await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: { domain: "cli", source: "node ref.mjs" }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: {
            ok: boolean;
            command: string;
            domain: string;
            invariants: number;
            holdouts: number;
          };
        };
      };
      assert.equal(ingestCall.result.isError, undefined);
      assert.equal(ingestCall.result.structuredContent.ok, true);
      assert.equal(ingestCall.result.structuredContent.domain, "cli");
      const visibleCount = ingestCall.result.structuredContent.invariants - ingestCall.result.structuredContent.holdouts;
      assert.ok(visibleCount >= 5, `expected >= 5 visible invariants, got ${visibleCount}`);
      assert.ok(ingestCall.result.structuredContent.holdouts >= 1);

      // 5. vibecode_verify on buggy.mjs
      const verifyBuggy = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: "node buggy.mjs" }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: ParityReport & { tool: string };
        };
      };
      assert.equal(verifyBuggy.result.isError, undefined);
      assert.equal(verifyBuggy.result.structuredContent.gate.passed, false);
      assert.ok(verifyBuggy.result.structuredContent.hard.failed >= 3);

      // 6. vibecode_diagnose with briefOnly: false (full diagnosis)
      const diagFull = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: false }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: DiagnosisReport & { tool: string };
        };
      };
      assert.equal(diagFull.result.isError, undefined);
      assert.equal(diagFull.result.structuredContent.tool, "vibecode_diagnose");
      assert.equal(diagFull.result.structuredContent.ok, false);
      assert.ok(diagFull.result.structuredContent.totalDiagnosed >= 3);
      assert.ok((diagFull.result.structuredContent.categoryCounts.OFF_BY_ONE ?? 0) >= 1);
      assert.ok((diagFull.result.structuredContent.categoryCounts.MISSING_FLAG ?? 0) >= 1);
      assert.ok(Array.isArray(diagFull.result.structuredContent.items));

      const fullNoargs = diagFull.result.structuredContent.items.find((i) => i.invariantId === "inv-cli-noargs");
      assert.ok(fullNoargs);
      assert.equal(fullNoargs.category, "OFF_BY_ONE");
      assert.equal(fullNoargs.confidence, "high");

      const fullVersion = diagFull.result.structuredContent.items.find((i) => i.invariantId === "inv-cli-version");
      assert.ok(fullVersion);
      assert.equal(fullVersion.category, "MISSING_FLAG");

      const fullHoldouts = diagFull.result.structuredContent.items.filter((i) => i.redacted === true);
      assert.ok(fullHoldouts.length >= 1, "expected at least 1 redacted holdout failure in vibecode_diagnose");
      for (const h of fullHoldouts) {
        assert.deepEqual(h.evidence, ["[REDACTED_HOLDOUT]"]);
        assert.equal(h.repro, undefined);
      }
      assert.match(diagFull.result.structuredContent.repairBrief, /\[OFF_BY_ONE\]/);
      assert.match(diagFull.result.structuredContent.repairBrief, /\[MISSING_FLAG\]/);
      assert.deepEqual(JSON.parse(diagFull.result.content[0]?.text ?? "{}"), diagFull.result.structuredContent);

      // 7. vibecode_diagnose with briefOnly: true and bounded maxBriefChars
      const diagBrief = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: true, maxBriefChars: 450 }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: {
            ok: boolean;
            tool: string;
            totalDiagnosed: number;
            categoryCounts: Record<string, number>;
            items?: unknown;
            repairBrief: string;
          };
        };
      };
      assert.equal(diagBrief.result.isError, undefined);
      assert.equal(diagBrief.result.structuredContent.tool, "vibecode_diagnose");
      assert.equal(diagBrief.result.structuredContent.ok, false);
      assert.equal(diagBrief.result.structuredContent.totalDiagnosed, diagFull.result.structuredContent.totalDiagnosed);
      assert.equal(diagBrief.result.structuredContent.items, undefined, "briefOnly must omit items array");
      assert.ok(diagBrief.result.structuredContent.repairBrief.length > 0);
      assert.ok(
        diagBrief.result.structuredContent.repairBrief.length <= 450,
        `expected repairBrief <= 450 chars, got ${diagBrief.result.structuredContent.repairBrief.length}`
      );
      assert.deepEqual(JSON.parse(diagBrief.result.content[0]?.text ?? "{}"), diagBrief.result.structuredContent);

      // 8. vibecode_flake on flaky.mjs (with failing holdout emitting secret sentinel)
      const flakeBroken = (await mcp.request("tools/call", {
        name: "vibecode_flake",
        arguments: { target: "node flaky.mjs", runs: 3 }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: FlakeAnalysisReport & { tool: string };
        };
      };
      assert.equal(flakeBroken.result.isError, undefined);
      assert.equal(flakeBroken.result.structuredContent.tool, "vibecode_flake");
      assert.equal(flakeBroken.result.structuredContent.ok, false);
      assert.equal(flakeBroken.result.structuredContent.hasFlakes, true);
      assert.equal(flakeBroken.result.structuredContent.runs, 3);
      assert.ok(flakeBroken.result.structuredContent.flakyIntermittent >= 1);
      assert.ok(flakeBroken.result.structuredContent.nondeterministicOutput >= 1);
      assert.ok(flakeBroken.result.structuredContent.suggestedNormalizeModes.includes("timestamps"));

      const mcpFlakyVer = flakeBroken.result.structuredContent.invariants.find((i) => i.id === "inv-cli-version");
      assert.ok(mcpFlakyVer);
      assert.equal(mcpFlakyVer.classification, "flaky_intermittent");

      const mcpNondetNoargs = flakeBroken.result.structuredContent.invariants.find((i) => i.id === "inv-cli-noargs");
      assert.ok(mcpNondetNoargs);
      assert.equal(mcpNondetNoargs.classification, "nondeterministic_output");
      assert.ok(mcpNondetNoargs.nondeterminismKinds.includes("timestamps"));
      assert.ok(mcpNondetNoargs.nondeterminismKinds.includes("uuids_or_ids"));

      const mcpFlakeHoldouts = flakeBroken.result.structuredContent.invariants.filter((i) => i.redacted === true);
      assert.ok(mcpFlakeHoldouts.length >= 1, "expected redacted holdouts in vibecode_flake");
      assert.ok(
        mcpFlakeHoldouts.some((h) => h.failCount === 3),
        "expected failing holdout to be evaluated and redacted in vibecode_flake"
      );
      for (const h of mcpFlakeHoldouts) {
        assert.equal(h.distinctOutputHashes, 0);
        assert.equal(h.distinctFailureSignatures, 0);
        assert.deepEqual(h.nondeterminismKinds, []);
        assert.deepEqual(h.suggestedRules, []);
        assert.deepEqual(h.sampleFailures, []);
      }
      assert.deepEqual(JSON.parse(flakeBroken.result.content[0]?.text ?? "{}"), flakeBroken.result.structuredContent);

      // 9. vibecode_flake on fixed deterministic ref.mjs
      const flakeFixed = (await mcp.request("tools/call", {
        name: "vibecode_flake",
        arguments: { target: "node ref.mjs", runs: 3 }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: FlakeAnalysisReport & { tool: string };
        };
      };
      assert.equal(flakeFixed.result.isError, undefined);
      assert.equal(flakeFixed.result.structuredContent.tool, "vibecode_flake");
      assert.equal(flakeFixed.result.structuredContent.ok, true);
      assert.equal(flakeFixed.result.structuredContent.hasFlakes, false);
      assert.equal(flakeFixed.result.structuredContent.flakyIntermittent, 0);
      assert.equal(flakeFixed.result.structuredContent.nondeterministicOutput, 0);
      assert.equal(flakeFixed.result.structuredContent.deterministicFail, 0);
      assert.deepEqual(flakeFixed.result.structuredContent.suggestedNormalizeModes, []);

      // 10. Verify ref.mjs + vibecode_diagnose returns ok: true with zero items
      const verifyFixed = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: "node ref.mjs" }
      })) as {
        result: { isError?: boolean; structuredContent: ParityReport };
      };
      assert.equal(verifyFixed.result.isError, undefined);
      assert.equal(verifyFixed.result.structuredContent.gate.passed, true);

      const diagClean = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: false }
      })) as {
        result: { isError?: boolean; structuredContent: DiagnosisReport };
      };
      assert.equal(diagClean.result.isError, undefined);
      assert.equal(diagClean.result.structuredContent.ok, true);
      assert.equal(diagClean.result.structuredContent.totalDiagnosed, 0);
      assert.deepEqual(diagClean.result.structuredContent.items, []);

      // 11. Reject unknown revealHoldouts property and traversal/invalid arguments
      const rejectCases: Array<{ name: string; arguments: Record<string, unknown>; label: string }> = [
        {
          name: "vibecode_flake",
          arguments: { target: "node ref.mjs", revealHoldouts: true },
          label: "vibecode_flake revealHoldouts"
        },
        {
          name: "vibecode_diagnose",
          arguments: { revealHoldouts: true },
          label: "vibecode_diagnose revealHoldouts"
        },
        {
          name: "vibecode_flake",
          arguments: { target: "node ref.mjs", storageState: "../../escape.json" },
          label: "vibecode_flake storageState traversal"
        },
        {
          name: "vibecode_flake",
          arguments: { target: "node ref.mjs", runs: 1 },
          label: "vibecode_flake runs < 2"
        },
        {
          name: "vibecode_diagnose",
          arguments: { maxBriefChars: 50 },
          label: "vibecode_diagnose maxBriefChars < 200"
        }
      ];
      for (const rc of rejectCases) {
        const rejected = (await mcp.request("tools/call", {
          name: rc.name,
          arguments: rc.arguments
        })) as {
          result: { isError?: boolean; structuredContent: { error: { code: string } } };
        };
        assert.equal(rejected.result.isError, true, `${rc.label} must be rejected`);
        assert.equal(
          rejected.result.structuredContent.error.code,
          "CONTRACT_INVALID",
          `${rc.label} must return CONTRACT_INVALID`
        );
      }

      // 12. Full-transcript & artifact secret/holdout/vault zero-leak audit
      const auditPayloads: Array<{ label: string; text: string }> = [
        { label: "MCP JSON-RPC stdout transcript", text: mcp.rawTranscript() },
        { label: "MCP stderr", text: mcp.stderr() },
        { label: ".vibecode/contract.json", text: fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8") },
        { label: ".vibecode/SPEC.md", text: fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8") },
        { label: ".vibecode/last-report.json", text: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") }
      ];
      const forbiddenNeedles = [
        holdoutSentinel,
        secretCanary,
        vaultCanary,
        ".vibecode-vault",
        "holdouts.json"
      ];
      for (const payload of auditPayloads) {
        for (const needle of forbiddenNeedles) {
          assert.equal(
            payload.text.includes(needle),
            false,
            `${payload.label} must never leak "${needle}"`
          );
        }
      }
    } finally {
      await mcp.close();
      cleanupDir(tempRoot);
    }
  }
);

test("Cycle 12: analyzeFlakes supports targets, vars redaction, and skipFixtures", async () => {
  const { analyzeFlakes } = await import("../dist/diagnostics/flake.js");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-flake-c12-"));
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const canarySecret = "vc_flake_unit_secret_5678";
  const server = http.createServer((req, res) => {
    const ok = req.headers.authorization === `Bearer ${canarySecret}`;
    res.statusCode = ok ? 200 : 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    fs.writeFileSync(path.join(workDir, "seed.txt"), "before\n", "utf8");
    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: `c12-${canarySecret}`, domains: ["api"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: {
        hardBehavioralParity: 1,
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
      fixtures: {
        seedFiles: [{ path: "seed.txt", content: "after\n" }],
        snapshotPaths: ["seed.txt"]
      },
      invariants: [
        {
          id: "inv-api-var",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "Authed check",
          tags: [],
          input: {
            steps: [
              {
                id: "s1",
                method: "GET",
                path: "/v1",
                headers: { Authorization: "Bearer {{vars.API_TOKEN}}" },
                expected: { status: 200, jsonSubset: { ok: true } }
              }
            ]
          },
          expected: {},
          tolerance: {}
        }
      ]
    };

    const report = await analyzeFlakes(contract, {
      cwd: workDir,
      targets: { api: `http://127.0.0.1:${port}` },
      vars: { API_TOKEN: canarySecret },
      runs: 2,
      skipFixtures: true
    });
    assert.equal(report.ok, true);
    assert.equal(report.deterministicPass, 1);
    assert.equal(JSON.stringify(report).includes(canarySecret), false, "vars secret must be redacted from flake report");
    assert.equal(fs.readFileSync(path.join(workDir, "seed.txt"), "utf8"), "before\n", "skipFixtures must skip seedFiles");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(tmpDir);
  }
});


