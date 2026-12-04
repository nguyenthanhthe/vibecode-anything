import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ProjectDiscoveryReport } from "../dist/discovery/discover.js";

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
    throw err;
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
      }, 30000);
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

test(
  "examples/10-discover-refactor-lock/run.ts executes end-to-end offline without leaving residue",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "10-discover-refactor-lock");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-ex10-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        timeout: 90000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `10-discover-refactor-lock failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
      assert.match(res.stdout, /1\. scaffold mini project -> ok \(/);
      assert.match(
        res.stdout,
        /2\. discover \(--pretty \+ JSON\) -> ok \(cli=bin\/ledger\.mjs, routes=\d+, specs=1, ports=4100, zero secrets\)/
      );
      assert.match(
        res.stdout,
        /3\. lock --strict --pretty \(no --source\) -> exit 0 \(\[LOCKED\], domain=cli, \d+ visible \+ \d+ vault holdouts, parity=100%\)/
      );
      assert.match(
        res.stdout,
        /4\. verify buggy refactor --strict -> exit 1 \(gate=fail, hardFailed=\d+, visible=inv-cli-noargs, redactedHoldouts=\d+\)/
      );
      assert.match(
        res.stdout,
        /5\. lock --check \(tampered contract\) -> exit 1 \(valid=false, contractTampered=true\)/
      );
      assert.match(
        res.stdout,
        /6\. restore \+ clean refactor -> lock --check exit 0 \(sourceChanged=true, contractTampered=false\) & verify --strict exit 0 \(hard=\d+\/\d+, parity=100%\)/
      );

      assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false, "must leave zero .vibecode/ in example dir");
      assert.deepEqual(listFilesSorted(exDir), beforeFiles, "must leave zero untracked files in example dir");
      assert.equal(fs.existsSync(path.join(spawnCwd, ".vibecode")), false, "must leave zero .vibecode/ in caller cwd");
      assert.deepEqual(listFilesSorted(spawnCwd), [], "must leave zero residue in caller cwd");
    } finally {
      fs.rmSync(spawnCwd, { recursive: true, force: true });
    }
  }
);

test(
  "dogfood CLI: dist/cli.js discover --dir <repoRoot> scans vibecode-anything quickly with zero secret leakage",
  { timeout: 30000 },
  () => {
    const start = performance.now();
    const jsonRes = spawnSync(process.execPath, [CLI_PATH, "discover", "--dir", ROOT], {
      cwd: os.tmpdir(),
      encoding: "utf8",
      timeout: 30000
    });
    const elapsedMs = performance.now() - start;
    if (jsonRes.error) throw jsonRes.error;

    assert.equal(jsonRes.status, 0, `discover on repoRoot failed:\n${jsonRes.stdout}\n${jsonRes.stderr}`);
    assert.ok(elapsedMs < 15000, `discover on vibecode-anything should finish fast, took ${elapsedMs.toFixed(0)}ms`);

    const report = JSON.parse(jsonRes.stdout) as ProjectDiscoveryReport;
    assert.equal(report.ok, true);
    assert.equal(report.schemaVersion, "1.0.0");
    assert.equal(report.projectName, "vibecode-anything");
    assert.ok(report.ecosystems.includes("node"), `expected node ecosystem: ${JSON.stringify(report.ecosystems)}`);
    assert.equal(report.primaryDomain, "cli");
    assert.ok(report.suggestedDomains.includes("cli"));
    assert.ok(report.suggestedDomains.includes("repo"));

    const cliBin = report.entrypoints.find((ep) => ep.kind === "cli" && ep.name === "vibecode-anything");
    assert.ok(cliBin, `expected vibecode-anything CLI bin in ${JSON.stringify(report.entrypoints)}`);
    assert.equal(cliBin.path, "dist/cli.js");
    assert.equal(cliBin.command, "node dist/cli.js");

    const repoEntries = report.entrypoints.filter((ep) => ep.kind === "repo");
    assert.ok(repoEntries.some((ep) => ep.path === "dist/index.js"), "expected dist/index.js repo export");
    assert.ok(repoEntries.some((ep) => ep.path === "src/index.ts"), "expected src/index.ts repo export");
    assert.equal(
      repoEntries.some((ep) => (ep.path ?? "").endsWith(".d.ts")),
      false,
      "repo exports must never include .d.ts declaration files"
    );

    assert.ok(report.stats.filesScanned > 20, `expected >20 scanned files, got ${report.stats.filesScanned}`);
    assert.ok(report.commands.some((c) => c.action === "lock" && c.command.includes("vibecode-anything lock")));

    const prettyRes = spawnSync(process.execPath, [CLI_PATH, "discover", "--dir", ROOT, "--pretty"], {
      cwd: os.tmpdir(),
      encoding: "utf8",
      timeout: 30000
    });
    if (prettyRes.error) throw prettyRes.error;
    assert.equal(prettyRes.status, 0, `discover --pretty failed:\n${prettyRes.stderr}`);
    assert.equal(prettyRes.stdout.includes(ANSI_ESCAPE), false, "piped --pretty must emit zero ANSI escapes");
    assert.match(prettyRes.stdout, /vibecode-anything discover vibecode-anything \[CLI\]/);
    assert.match(prettyRes.stdout, /dist\/cli\.js/);
    assert.match(prettyRes.stdout, /src\/index\.ts/);

    for (const output of [jsonRes.stdout, prettyRes.stdout]) {
      assert.equal(output.includes(".vibecode-vault"), false, "discover must never leak vault paths");
      assert.equal(output.includes("holdouts.json"), false, "discover must never leak holdout filenames");
      assert.equal(/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(output), false, "discover must never leak private keys");
      assert.equal(/\bBearer\s+[A-Za-z0-9._-]{12,}/i.test(output), false, "discover must never leak bearer tokens");
    }

    // Invalid directory exits 2 cleanly without stack trace
    const missingDir = path.join(os.tmpdir(), `vibecode-nonexistent-${Date.now()}`);
    const badRes = spawnSync(process.execPath, [CLI_PATH, "discover", "--dir", missingDir], {
      cwd: os.tmpdir(),
      encoding: "utf8",
      timeout: 15000
    });
    if (badRes.error) throw badRes.error;
    assert.equal(badRes.status, 2, `expected exit 2 for missing --dir, got ${badRes.status}`);
    const errObj = JSON.parse(badRes.stderr) as { error?: { code?: string } };
    assert.equal(errObj.error?.code, "NOT_FOUND");
  }
);

test(
  "dogfood MCP: dist/cli.js mcp over stdio JSON-RPC 2.0 exercises discover, lock, check, traversal rejection, and zero secret/vault leakage",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-mcp-dogfood-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultDir = path.join(tempRoot, "vault-canary-9876");
    fs.mkdirSync(path.join(workDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const holdoutSentinel = "MCP_DOGFOOD_HOLDOUT_SENTINEL_8842";
    const envExampleSecret = "MCP_EXAMPLE_API_KEY_NEVER_LEAK";
    const dotenvRealSecret = "MCP_REAL_JWT_SECRET_NEVER_LEAK";

    const binPath = path.join(workDir, "bin", "worker.mjs");
    fs.writeFileSync(
      binPath,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.length === 0) {
  process.stdout.write(JSON.stringify({ app: "mcp-dogfood-app", ok: true, mode: "default" }) + "\\n");
  process.exit(0);
}
if (args[0] === "--help" || args[0] === "-h") {
  process.stdout.write([
    "Usage: mcp-dogfood-app <command> [options]",
    "",
    "Commands:",
    "  run    Execute a job",
    "",
    "Options:",
    "  --mode <name>  Execution mode",
    "  --version      Show version",
    "  --help         Show help"
  ].join("\\n") + "\\n");
  process.exit(0);
}
if (args[0] === "--version") {
  process.stdout.write("mcp-dogfood-app 1.0.0\\n");
  process.exit(0);
}
if (args[0] === "run") {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: mcp-dogfood-app run --mode <name>\\n");
    process.exit(0);
  }
  const idx = args.indexOf("--mode");
  if (idx >= 0 && !args[idx + 1]) {
    process.stderr.write("${holdoutSentinel}: missing mode\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ ran: true }) + "\\n");
  process.exit(0);
}
process.stderr.write("${holdoutSentinel}: unknown arg " + args[0] + "\\n");
process.exit(2);
`,
      "utf8"
    );

    fs.writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify(
        {
          name: "mcp-dogfood-app",
          version: "1.0.0",
          type: "module",
          bin: { "mcp-dogfood-app": "./bin/worker.mjs" },
          dependencies: { express: "^4.19.2" }
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    fs.writeFileSync(
      path.join(workDir, "src", "api.js"),
      [
        'import express from "express";',
        "const app = express();",
        'app.get("/health", (_req, res) => res.json({ ok: true }));',
        'app.post("/v1/jobs", (_req, res) => res.status(202).json({ queued: true }));',
        ""
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(workDir, ".env.example"),
      `PORT=4321\nAPI_KEY=${envExampleSecret}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(workDir, ".env"),
      `PORT=9999\nJWT_SECRET=${dotenvRealSecret}\n`,
      "utf8"
    );

    const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
    try {
      // 1. initialize handshake
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "dogfood-e2e", version: "1.0.0" }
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

      // 2. tools/list verifies vibecode_discover and vibecode_lock schemas
      const listRes = (await mcp.request("tools/list")) as {
        result: {
          tools: Array<{
            name: string;
            inputSchema: { additionalProperties?: boolean; properties?: Record<string, unknown> };
          }>;
        };
      };
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("vibecode_discover"), "tools/list must include vibecode_discover");
      assert.ok(toolNames.includes("vibecode_lock"), "tools/list must include vibecode_lock");
      const lockTool = listRes.result.tools.find((t) => t.name === "vibecode_lock")!;
      assert.equal(lockTool.inputSchema.additionalProperties, false);
      assert.equal(
        lockTool.inputSchema.properties ? "revealHoldouts" in lockTool.inputSchema.properties : false,
        false,
        "vibecode_lock schema must never expose revealHoldouts"
      );

      // 3. tools/call vibecode_discover (clean workspace root)
      const discoverRes = (await mcp.request("tools/call", {
        name: "vibecode_discover",
        arguments: {}
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: ProjectDiscoveryReport & { tool: string };
        };
      };
      assert.equal(discoverRes.result.isError, undefined);
      assert.equal(discoverRes.result.structuredContent.ok, true);
      assert.equal(discoverRes.result.structuredContent.tool, "vibecode_discover");
      assert.equal(discoverRes.result.structuredContent.projectName, "mcp-dogfood-app");
      assert.ok(
        discoverRes.result.structuredContent.entrypoints.some(
          (ep) => ep.kind === "cli" && ep.path === "bin/worker.mjs"
        )
      );
      assert.ok(
        discoverRes.result.structuredContent.routes.some((r) => r.method === "GET" && r.path === "/health")
      );
      assert.ok(
        discoverRes.result.structuredContent.routes.some((r) => r.method === "POST" && r.path === "/v1/jobs")
      );
      assert.ok(discoverRes.result.structuredContent.ports.includes(4321), "should infer PORT=4321 from .env.example");
      assert.equal(
        discoverRes.result.structuredContent.ports.includes(9999),
        false,
        "must never read PORT=9999 from real .env"
      );

      // 4. Path-traversal & vault-escape rejection on vibecode_discover
      for (const badDir of ["../../", "..", "..\\..\\", "../outside-escape", vaultDir, tempRoot, ".vibecode-vault"]) {
        const rejected = (await mcp.request("tools/call", {
          name: "vibecode_discover",
          arguments: { dir: badDir }
        })) as {
          result: {
            isError?: boolean;
            structuredContent: { error: { code: string; message: string } };
          };
        };
        assert.equal(rejected.result.isError, true, `vibecode_discover must reject traversal dir="${badDir}"`);
        assert.equal(rejected.result.structuredContent.error.code, "CONTRACT_INVALID");
        assert.equal(
          rejected.result.structuredContent.error.message.includes("vault-canary-9876"),
          false,
          `error message for dir="${badDir}" must redact vault path`
        );
      }

      // 5. vibecode_lock check before locking -> exists: false
      const preCheck = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { check: true }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: { ok: boolean; mode: string; exists: boolean; valid: boolean };
        };
      };
      assert.equal(preCheck.result.isError, undefined);
      assert.equal(preCheck.result.structuredContent.mode, "check");
      assert.equal(preCheck.result.structuredContent.ok, false);
      assert.equal(preCheck.result.structuredContent.exists, false);

      // 6. vibecode_lock with zero source auto-discovers CLI bin and passes baseline verification
      const lockCall = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { strict: true }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: {
            ok: boolean;
            tool: string;
            mode: string;
            manifest: {
              domain: string;
              baselineVerified: boolean;
              baselineGate: string;
              visibleInvariants: number;
              holdoutInvariants: number;
            };
          };
        };
      };
      assert.equal(lockCall.result.isError, undefined);
      assert.equal(lockCall.result.structuredContent.ok, true);
      assert.equal(lockCall.result.structuredContent.tool, "vibecode_lock");
      assert.equal(lockCall.result.structuredContent.mode, "lock");
      assert.equal(lockCall.result.structuredContent.manifest.domain, "cli");
      assert.equal(lockCall.result.structuredContent.manifest.baselineVerified, true);
      assert.equal(lockCall.result.structuredContent.manifest.baselineGate, "pass");
      assert.ok(lockCall.result.structuredContent.manifest.visibleInvariants >= 5);
      assert.ok(lockCall.result.structuredContent.manifest.holdoutInvariants >= 1);
      assert.deepEqual(JSON.parse(lockCall.result.content[0]?.text ?? "{}"), lockCall.result.structuredContent);

      // 7. vibecode_lock check: clean -> sourceChanged -> contractTampered -> restored
      const cleanCheck = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { check: true }
      })) as {
        result: {
          structuredContent: { ok: boolean; exists: boolean; valid: boolean; contractTampered: boolean; sourceChanged: boolean };
        };
      };
      assert.equal(cleanCheck.result.structuredContent.ok, true);
      assert.equal(cleanCheck.result.structuredContent.exists, true);
      assert.equal(cleanCheck.result.structuredContent.valid, true);
      assert.equal(cleanCheck.result.structuredContent.contractTampered, false);
      assert.equal(cleanCheck.result.structuredContent.sourceChanged, false);

      fs.appendFileSync(binPath, "\n// refactored implementation comment\n", "utf8");
      const driftCheck = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { check: true }
      })) as {
        result: {
          structuredContent: { ok: boolean; valid: boolean; contractTampered: boolean; sourceChanged: boolean };
        };
      };
      assert.equal(driftCheck.result.structuredContent.ok, true);
      assert.equal(driftCheck.result.structuredContent.valid, true);
      assert.equal(driftCheck.result.structuredContent.contractTampered, false);
      assert.equal(driftCheck.result.structuredContent.sourceChanged, true);

      const contractPath = path.join(workDir, ".vibecode", "contract.json");
      const originalContract = fs.readFileSync(contractPath, "utf8");
      const tamperedObj = JSON.parse(originalContract) as { thresholds: { hardBehavioralParity: number } };
      tamperedObj.thresholds.hardBehavioralParity = 0.5;
      const tamperedRaw = JSON.stringify(tamperedObj, null, 2) + "\n";
      assert.notEqual(tamperedRaw, originalContract, "tampered contract must differ from locked snapshot");
      fs.writeFileSync(contractPath, tamperedRaw, "utf8");
      const tamperCheck = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { check: true }
      })) as {
        result: {
          structuredContent: { ok: boolean; valid: boolean; contractTampered: boolean; issues: string[] };
        };
      };
      assert.equal(tamperCheck.result.structuredContent.ok, false);
      assert.equal(tamperCheck.result.structuredContent.valid, false);
      assert.equal(tamperCheck.result.structuredContent.contractTampered, true);
      assert.ok(tamperCheck.result.structuredContent.issues.length >= 1);

      fs.writeFileSync(contractPath, originalContract, "utf8");
      const restoredCheck = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { check: true }
      })) as {
        result: {
          structuredContent: { ok: boolean; valid: boolean; contractTampered: boolean; sourceChanged: boolean };
        };
      };
      assert.equal(restoredCheck.result.structuredContent.ok, true);
      assert.equal(restoredCheck.result.structuredContent.valid, true);
      assert.equal(restoredCheck.result.structuredContent.contractTampered, false);
      assert.equal(restoredCheck.result.structuredContent.sourceChanged, true);

      // 8. Reject revealHoldouts on vibecode_lock
      const rejectReveal = (await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: { revealHoldouts: true }
      })) as {
        result: { isError?: boolean; structuredContent: { error: { code: string } } };
      };
      assert.equal(rejectReveal.result.isError, true);
      assert.equal(rejectReveal.result.structuredContent.error.code, "CONTRACT_INVALID");

      // 9. Zero vault path or secret leakage across entire JSON-RPC transcript, stderr, and workspace artifacts
      const lockJsonRaw = fs.readFileSync(path.join(workDir, ".vibecode", "lock.json"), "utf8");
      const specRaw = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");
      const auditPayloads: Array<{ label: string; text: string }> = [
        { label: "MCP JSON-RPC stdout transcript", text: mcp.rawTranscript() },
        { label: "MCP stderr", text: mcp.stderr() },
        { label: ".vibecode/lock.json", text: lockJsonRaw },
        { label: ".vibecode/contract.json", text: originalContract },
        { label: ".vibecode/SPEC.md", text: specRaw }
      ];
      const forbiddenNeedles = [
        holdoutSentinel,
        envExampleSecret,
        dotenvRealSecret,
        "vault-canary-9876",
        ".vibecode-vault"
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
