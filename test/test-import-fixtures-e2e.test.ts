import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  readContract,
  readHoldouts,
  writeContract,
  writeSpecFile,
  type ContractV02,
  type FixtureRunSummary,
  type ParityReport
} from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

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

interface McpToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}

interface OrderRecord {
  id: string;
  sku?: string;
  qty?: number;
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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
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
  "examples/test-import-and-fixtures/run.ts executes offline from a fresh empty cwd with zero residue",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "test-import-and-fixtures");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c11-example-cwd-"));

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
        `examples/test-import-and-fixtures/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
      assert.match(
        res.stdout,
        /1\. ingest --from-tests \.\/tests -> exit 0 \(files=2, frameworks=supertest\+pytest, visible=3, holdouts=2, execTraps=0, secretsScrubbed=true\)/
      );
      assert.match(
        res.stdout,
        /2\. lint --strength --strict -> exit 0 \(errors=0, warnings=0, secretExposed=0, grade=[A-C], score=\d+\)/
      );
      assert.match(
        res.stdout,
        /3\. attach fixtures & lint --strict -> exit 0 \(seedFiles=1, snapshotPaths=1, httpSetup=2, httpTeardown=1, errors=0\)/
      );
      assert.match(
        res.stdout,
        /4\. verify --pretty \(stateful\) -> exit 0 \(applied=true, rolledBack=true, setup=2, teardown=1, ordersRestored=exact, seedFlagDeleted=true, secretLeaks=0\)/
      );
      assert.match(
        res.stdout,
        /5\. buggy mutation verify -> exit 1 \(rolledBack=true, httpTeardown=1, ordersRestored=exact, leakedTmpDeleted=true, seedFlagDeleted=true\)/
      );
      assert.match(
        res.stdout,
        /6\. verify --no-fixtures -> exit 1 \(fixtureSummary=absent, setupSkipped=true, teardownSkipped=true, ordersRestored=exact\)/
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ in examples/test-import-and-fixtures/"
      );
      assert.deepEqual(
        listFilesSorted(exDir),
        beforeFiles,
        "must leave zero untracked files in examples/test-import-and-fixtures/"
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
// Test 2: CLI commandSetup / commandTeardown opt-in gate & guaranteed teardown on failure
// ---------------------------------------------------------------------------

test(
  "dogfood CLI: verify enforces --allow-fixture-commands opt-in (exit 2 CONFIG_INVALID) and runs guaranteed commandTeardown even on failing invariant",
  { timeout: 120000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c11-cmd-hooks-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-c11-cmd-canary-8214";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(path.join(workDir, "data"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "hooks"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "audit"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const env = cleanEnvWithVault(vaultDir);
    const dynCmdSecret = ["sk", "live", "C11CmdHookSecretValue665544"].join("_");
    const origStateBytes = Buffer.from('{"state":"original-prod","rev":1}', "utf8");
    const stateFile = path.join(workDir, "data", "cmd-state.json");
    const leakedFile = path.join(workDir, "data", "cmd-leaked.txt");
    const auditLogFile = path.join(workDir, "audit", "hook-events.ndjson");

    fs.writeFileSync(stateFile, origStateBytes);

    // Setup hook script: validates interpolated CMD_TOKEN, seeds data/cmd-state.json, logs to audit/hook-events.ndjson
    fs.writeFileSync(
      path.join(workDir, "hooks", "setup.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const token = process.env.CMD_TOKEN ?? "";',
        'if (!token || token.includes("{{")) { console.error("missing interpolated CMD_TOKEN"); process.exit(3); }',
        'fs.writeFileSync(path.join(process.cwd(), "data", "cmd-state.json"), JSON.stringify({ state: "seeded-by-cmd", rev: 2 }), "utf8");',
        'fs.appendFileSync(path.join(process.cwd(), "audit", "hook-events.ndjson"), JSON.stringify({ phase: "setup", hasToken: token.length > 0 }) + "\\n", "utf8");',
        ""
      ].join("\n"),
      "utf8"
    );

    // Teardown hook script: validates interpolated CMD_TOKEN and appends teardown record to audit/hook-events.ndjson
    fs.writeFileSync(
      path.join(workDir, "hooks", "teardown.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const token = process.env.CMD_TOKEN ?? "";',
        'if (!token || token.includes("{{")) { console.error("missing interpolated CMD_TOKEN in teardown"); process.exit(4); }',
        'fs.appendFileSync(path.join(process.cwd(), "audit", "hook-events.ndjson"), JSON.stringify({ phase: "teardown", hasToken: token.length > 0 }) + "\\n", "utf8");',
        ""
      ].join("\n"),
      "utf8"
    );

    // Passing CLI target reading seeded state and mutating data/cmd-state.json
    fs.writeFileSync(
      path.join(workDir, "app-pass.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const statePath = path.join(process.cwd(), "data", "cmd-state.json");',
        'const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
        'fs.writeFileSync(statePath, JSON.stringify({ state: "mutated-during-pass", rev: 99 }), "utf8");',
        'process.stdout.write(JSON.stringify({ ok: true, state: state.state, rev: state.rev }) + "\\n");',
        ""
      ].join("\n"),
      "utf8"
    );

    // Failing CLI target that corrupts data/cmd-state.json, leaks data/cmd-leaked.txt, and fails invariant (exit 1)
    fs.writeFileSync(
      path.join(workDir, "app-fail.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'fs.writeFileSync(path.join(process.cwd(), "data", "cmd-state.json"), JSON.stringify({ state: "corrupted-by-fail", rev: -1 }), "utf8");',
        'fs.writeFileSync(path.join(process.cwd(), "data", "cmd-leaked.txt"), "leaked-artifact\\n", "utf8");',
        'process.stderr.write("simulated invariant failure\\n");',
        "process.exit(1);",
        ""
      ].join("\n"),
      "utf8"
    );

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      const contract: ContractV02 = {
        schemaVersion: "0.2.0",
        createdAt: "2026-12-05T00:00:00.000Z",
        generator: { name: "vibecode-anything", version: "0.4.0", adapter: "e2e-c11-cmd" },
        target: {
          name: "c11-cmd-hooks",
          domains: ["cli"],
          sources: [{ id: "src-cli", kind: "cli", ref: "node app-pass.mjs", meta: {} }]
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
        fixtures: {
          snapshotPaths: ["data"],
          commandSetup: [
            {
              command: process.execPath,
              args: ["hooks/setup.mjs"],
              env: { CMD_TOKEN: "{{vars.CMD_TOKEN}}" },
              expectExitCode: 0
            }
          ],
          commandTeardown: [
            {
              command: process.execPath,
              args: ["hooks/teardown.mjs"],
              env: { CMD_TOKEN: "{{vars.CMD_TOKEN}}" },
              expectExitCode: 0
            }
          ]
        },
        invariants: [
          {
            id: "inv-cmd-seeded-state",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI sees state seeded by commandSetup hook",
            tags: ["fixture", "cli"],
            sourceId: "src-cli",
            input: { args: [] },
            expected: {
              exitCode: 0,
              stdoutContains: ["seeded-by-cmd"]
            },
            tolerance: {}
          }
        ]
      };
      writeContract(contract, workDir, { force: true, replaceHoldouts: true });

      const passTarget = `${quoteCmd(process.execPath)} app-pass.mjs`;
      const failTarget = `${quoteCmd(process.execPath)} app-fail.mjs`;

      // 1. WITHOUT --allow-fixture-commands -> fails closed with exit 2 / CONFIG_INVALID and runs ZERO hooks
      const denied = await runCliAsync(
        ["verify", "--target", passTarget, "--var", `CMD_TOKEN=${dynCmdSecret}`, "--no-report"],
        workDir,
        env
      );
      assert.equal(denied.status, 2, `expected exit 2 without opt-in:\n${denied.stdout}\n${denied.stderr}`);
      assert.match(denied.stderr, /CONFIG_INVALID/);
      assert.equal(fs.existsSync(auditLogFile), false, "commandSetup/commandTeardown must NOT execute without opt-in");
      assert.deepEqual(fs.readFileSync(stateFile), origStateBytes);

      // 2. WITH --allow-fixture-commands -> passes (exit 0), runs setup + teardown, rolls back disk byte-for-byte
      const allowedPass = await runCliAsync<ParityReport>(
        [
          "verify",
          "--target",
          passTarget,
          "--var",
          `CMD_TOKEN=${dynCmdSecret}`,
          "--allow-fixture-commands",
          "--no-report"
        ],
        workDir,
        env
      );
      assert.equal(
        allowedPass.status,
        0,
        `expected exit 0 with --allow-fixture-commands:\n${allowedPass.stdout}\n${allowedPass.stderr}`
      );
      assert.equal(allowedPass.json?.gate.status, "pass");
      assert.equal(allowedPass.json?.fixtureSummary?.applied, true);
      assert.equal(allowedPass.json?.fixtureSummary?.rolledBack, true);
      assert.equal(allowedPass.json?.fixtureSummary?.commandSetupCount, 1);
      assert.equal(allowedPass.json?.fixtureSummary?.commandTeardownCount, 1);
      assert.equal(allowedPass.json?.fixtureSummary?.failedHooks, 0);
      assert.deepEqual(
        fs.readFileSync(stateFile),
        origStateBytes,
        "data/cmd-state.json must be restored byte-for-byte after passing verify"
      );

      const eventsAfterPass = fs
        .readFileSync(auditLogFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { phase: string; hasToken: boolean });
      assert.deepEqual(eventsAfterPass, [
        { phase: "setup", hasToken: true },
        { phase: "teardown", hasToken: true }
      ]);

      // 3. Failing invariant WITH --allow-fixture-commands -> exits 1 AND STILL runs guaranteed commandTeardown + rollback!
      const allowedFail = await runCliAsync<ParityReport>(
        [
          "verify",
          "--target",
          failTarget,
          "--var",
          `CMD_TOKEN=${dynCmdSecret}`,
          "--allow-fixture-commands",
          "--no-report"
        ],
        workDir,
        env
      );
      assert.equal(
        allowedFail.status,
        1,
        `expected exit 1 on failing invariant:\n${allowedFail.stdout}\n${allowedFail.stderr}`
      );
      assert.equal(allowedFail.json?.gate.status, "fail");
      assert.equal(allowedFail.json?.fixtureSummary?.applied, true);
      assert.equal(allowedFail.json?.fixtureSummary?.rolledBack, true);
      assert.equal(allowedFail.json?.fixtureSummary?.commandSetupCount, 1);
      assert.equal(allowedFail.json?.fixtureSummary?.commandTeardownCount, 1);
      assert.equal(allowedFail.json?.fixtureSummary?.failedHooks, 0);

      assert.deepEqual(
        fs.readFileSync(stateFile),
        origStateBytes,
        "data/cmd-state.json must be restored byte-for-byte after failing invariant"
      );
      assert.equal(fs.existsSync(leakedFile), false, "data/cmd-leaked.txt must be deleted on rollback");

      const eventsAfterFail = fs
        .readFileSync(auditLogFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { phase: string; hasToken: boolean });
      assert.deepEqual(eventsAfterFail, [
        { phase: "setup", hasToken: true },
        { phase: "teardown", hasToken: true },
        { phase: "setup", hasToken: true },
        { phase: "teardown", hasToken: true }
      ]);

      // 4. Zero secret or vault leaks across CLI outputs and last-report.json
      const lastReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
      assertNoLeaks(
        [
          { label: "denied", content: denied.stdout + denied.stderr },
          { label: "allowedPass", content: allowedPass.stdout + allowedPass.stderr },
          { label: "allowedFail", content: allowedFail.stdout + allowedFail.stderr },
          { label: "last-report.json", content: lastReportRaw }
        ],
        [dynCmdSecret, vaultCanary, vaultDir, ".vibecode-vault", "holdouts.json"]
      );
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
      cleanupDir(tempRoot);
    }
  }
);

// ---------------------------------------------------------------------------
// Test 3: Real stdio JSON-RPC 2.0 MCP server (vibecode_ingest fromTests + vibecode_verify fixtures)
// ---------------------------------------------------------------------------

test(
  "dogfood MCP: dist/cli.js mcp over stdio JSON-RPC 2.0 imports tests safely, runs declarative fixtures with rollback, supports skipFixtures, blocks command hooks, and exits 0 on EOF",
  { timeout: 120000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c11-mcp-e2e-"));
    const repoDir = path.join(tempRoot, "repo");
    const outsideDir = path.join(tempRoot, "outside");
    const vaultCanary = "vault-c11-mcp-canary-6419";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(path.join(repoDir, "data"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const fakeImportedSecret = ["sk", "live", "C11McpImportSecret88776655"].join("_");
    const dynMcpAdminKey = ["AK", "IA", "C11MCPADMINKEY443322"].join("");
    const seedPrivateBody = "mcp-seed-private-only-5541";
    const origOrdersBytes = Buffer.from('{"orders":[{"id":"orig-1"}]}', "utf8");
    const ordersPath = path.join(repoDir, "data", "orders.json");
    const seedFlagPath = path.join(repoDir, "data", "seed-flag.txt");
    const tsExecMarker = path.join(repoDir, "mcp-ts-pwned.txt");
    const pyExecMarker = path.join(repoDir, "mcp-py-pwned.txt");
    const cmdHookMarker = path.join(repoDir, "mcp-cmd-hook-ran.txt");

    fs.writeFileSync(ordersPath, origOrdersBytes);
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_API_KEY=must_not_be_read\n", "utf8");
    fs.writeFileSync(
      path.join(outsideDir, "escape.test.ts"),
      'import test from "node:test";\ntest("outside", async () => { await fetch("http://127.0.0.1:4000/escape"); });\n',
      "utf8"
    );

    // Local mini CLI reading data/orders.json and data/seed-flag.txt
    fs.writeFileSync(
      path.join(repoDir, "cli.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const args = process.argv.slice(2);",
        'const ordersFile = path.join(process.cwd(), "data", "orders.json");',
        'const seedFlagFile = path.join(process.cwd(), "data", "seed-flag.txt");',
        'if (args[0] === "list") {',
        '  const parsed = JSON.parse(fs.readFileSync(ordersFile, "utf8"));',
        '  const seedFlag = fs.existsSync(seedFlagFile) ? fs.readFileSync(seedFlagFile, "utf8").split(/\\r?\\n/)[0].trim() : "missing";',
        '  process.stdout.write(JSON.stringify({ ok: true, seedFlag, firstOrderId: parsed.orders?.[0]?.id ?? null }) + "\\n");',
        "  process.exit(0);",
        "}",
        'process.stderr.write("unknown flag\\n");',
        "process.exit(2);",
        ""
      ].join("\n"),
      "utf8"
    );

    // TS + Python test suites with side-effect traps and fake secret header
    fs.writeFileSync(
      path.join(repoDir, "tests", "orders.test.ts"),
      [
        'import fs from "node:fs";',
        'import request from "supertest";',
        `fs.writeFileSync(${JSON.stringify(tsExecMarker)}, "EXECUTED");`,
        'const BASE_URL = "http://127.0.0.1:4200";',
        'describe("Orders API", () => {',
        '  it("lists seeded orders", async () => {',
        `    const res = await fetch(\`\${BASE_URL}/api/orders\`, { headers: { Authorization: "Bearer ${fakeImportedSecret}" } });`,
        "    const body = await res.json();",
        "    expect(res.status).toBe(200);",
        '    expect(body.orders[0].id).toBe("seed-1");',
        "  });",
        '  it("creates an order", async () => {',
        '    const res = await request(app).post("/api/orders").send({ sku: "mouse-1", qty: 1 }).expect(201);',
        '    expect(res.body).toMatchObject({ ok: true, sku: "mouse-1" });',
        "  });",
        '  it("rejects missing order with 404", async () => {',
        '    const res = await request(app).get("/api/orders/missing-mcp-999").expect(404);',
        '    expect(res.body).toMatchObject({ error: "not_found" });',
        "  });",
        "});",
        ""
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(repoDir, "tests", "test_cli.py"),
      [
        "import subprocess",
        `open(${JSON.stringify(pyExecMarker)}, "w").write("EXECUTED")`,
        "def test_cli_list():",
        '    result = subprocess.run(["node", "./cli.mjs", "list"], capture_output=True, text=True)',
        "    assert result.returncode == 0",
        '    assert "seed-1" in result.stdout',
        '    assert "mcp-seed-ready" in result.stdout',
        "def test_cli_bad_flag():",
        '    result = subprocess.run(["node", "./cli.mjs", "--mcp-invalid-flag"], capture_output=True, text=True)',
        "    assert result.returncode == 2",
        '    assert "unknown flag" in result.stderr',
        ""
      ].join("\n"),
      "utf8"
    );

    const counters = { resetCalls: 0, seedCalls: 0, unauthorizedCalls: 0, createdCount: 0 };
    const server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      if (method === "POST" && parsed.pathname === "/test/reset") {
        if (req.headers["x-admin-key"] !== dynMcpAdminKey) {
          counters.unauthorizedCalls += 1;
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        counters.resetCalls += 1;
        fs.writeFileSync(ordersPath, JSON.stringify({ orders: [] }), "utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === "POST" && parsed.pathname === "/test/seed") {
        if (req.headers["x-admin-key"] !== dynMcpAdminKey) {
          counters.unauthorizedCalls += 1;
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        counters.seedCalls += 1;
        fs.writeFileSync(ordersPath, JSON.stringify({ orders: [{ id: "seed-1", sku: "desk-1", qty: 1 }] }), "utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === "GET" && parsed.pathname === "/api/orders") {
        const data = JSON.parse(fs.readFileSync(ordersPath, "utf8")) as { orders: OrderRecord[] };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, orders: data.orders }));
        return;
      }
      if (method === "POST" && parsed.pathname === "/api/orders") {
        const raw = await readRequestBody(req);
        const body = raw.trim() ? (JSON.parse(raw) as { sku?: string; qty?: number }) : {};
        const data = JSON.parse(fs.readFileSync(ordersPath, "utf8")) as { orders: OrderRecord[] };
        counters.createdCount += 1;
        const created: OrderRecord = { id: `mcp-ord-${counters.createdCount}`, sku: body.sku, qty: body.qty };
        data.orders.push(created);
        fs.writeFileSync(ordersPath, JSON.stringify(data), "utf8");
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, ...created }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const cliTarget = `${quoteCmd(process.execPath)} ./cli.mjs`;

    const env = cleanEnvWithVault(vaultDir);
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    let mcp: ReturnType<typeof startMcpClient> | null = null;
    let exitedCleanly = false;

    try {
      mcp = startMcpClient({ cwd: repoDir, env });

      // 1. Initialize JSON-RPC 2.0 session
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-import-fixtures-e2e", version: "1.0.0" }
      })) as { result: { protocolVersion: string; serverInfo: { name: string } } };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      mcp.notify("notifications/initialized");

      // 2. tools/list exposes fromTests & skipFixtures and NEVER exposes allowFixtureCommands/allowCommandHooks
      const listRes = (await mcp.request("tools/list")) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { type?: string }> } }> };
      };
      const ingestProps = listRes.result.tools.find((t) => t.name === "vibecode_ingest")?.inputSchema.properties;
      const verifyProps = listRes.result.tools.find((t) => t.name === "vibecode_verify")?.inputSchema.properties;
      assert.equal(ingestProps?.fromTests?.type, "string");
      assert.equal(verifyProps?.skipFixtures?.type, "boolean");
      assert.equal("allowFixtureCommands" in (verifyProps ?? {}), false);
      assert.equal("allowCommandHooks" in (verifyProps ?? {}), false);

      const callTool = async (name: string, args: Record<string, unknown>): Promise<McpToolCallResult> => {
        const res = (await mcp!.request("tools/call", { name, arguments: args })) as {
          result: McpToolCallResult;
        };
        return res.result;
      };

      // 3. Traversal & secret-file rejection on vibecode_ingest({ fromTests })
      const traversalRes = await callTool("vibecode_ingest", { fromTests: "../outside" });
      assert.equal(traversalRes.isError, true, "traversal path ../outside must be rejected");
      assert.equal((traversalRes.structuredContent?.error as { code?: string } | undefined)?.code, "CONTRACT_INVALID");

      const envFileRes = await callTool("vibecode_ingest", { fromTests: ".env" });
      assert.equal(envFileRes.isError, true, ".env secret file must be rejected");
      assert.equal((envFileRes.structuredContent?.error as { code?: string } | undefined)?.code, "CONTRACT_INVALID");

      // 4. Static vibecode_ingest({ fromTests: "./tests" })
      const ingestRes = await callTool("vibecode_ingest", {
        fromTests: "./tests",
        name: "mcp-brownfield-orders"
      });
      assert.notEqual(ingestRes.isError, true, ingestRes.content[0]?.text);
      const isc = ingestRes.structuredContent ?? {};
      assert.equal(isc.ok, true);
      assert.equal(isc.filesScanned, 2);
      assert.equal(isc.invariants, 5);
      assert.equal(isc.visibleInvariants, 3);
      assert.equal(isc.holdouts, 2);
      assert.equal(fs.existsSync(tsExecMarker), false, "MCP static import must NEVER execute TS tests");
      assert.equal(fs.existsSync(pyExecMarker), false, "MCP static import must NEVER execute Python tests");

      const holdouts = readHoldouts(repoDir);
      assert.equal(holdouts.length, 2);
      const holdoutIds = holdouts.map((h) => h.id);

      const rawContractAfterIngest = fs.readFileSync(path.join(repoDir, ".vibecode", "contract.json"), "utf8");
      const rawSpecAfterIngest = fs.readFileSync(path.join(repoDir, ".vibecode", "SPEC.md"), "utf8");
      assertNoLeaks(
        [
          { label: "MCP ingest response", content: JSON.stringify(ingestRes) },
          { label: "contract.json", content: rawContractAfterIngest },
          { label: "SPEC.md", content: rawSpecAfterIngest }
        ],
        [
          fakeImportedSecret,
          vaultCanary,
          vaultDir,
          ".vibecode-vault",
          "holdouts.json",
          "/api/orders/missing-mcp-999",
          "--mcp-invalid-flag",
          ...holdoutIds
        ]
      );

      // 5. Attach declarative fixtures to contract (preserving vault holdouts)
      const contract = readContract(repoDir);
      const getOrdersInv = contract.invariants.find(
        (inv) => inv.type === "http" && inv.input.method === "GET" && inv.input.path === "/api/orders"
      );
      const cliListInv = contract.invariants.find((inv) => inv.type === "command");
      assert.ok(getOrdersInv && cliListInv);

      contract.fixtures = {
        seedFiles: [{ path: "data/seed-flag.txt", content: `mcp-seed-ready\n${seedPrivateBody}\n` }],
        snapshotPaths: ["data"],
        httpSetup: [
          {
            method: "POST",
            path: "/test/reset",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          },
          {
            method: "POST",
            path: "/test/seed",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          }
        ],
        httpTeardown: [
          {
            method: "POST",
            path: "/test/reset",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          }
        ]
      };
      writeContract(contract, repoDir, { force: true, preserveHoldouts: true });
      writeSpecFile(repoDir, { contract, holdoutCount: holdouts.length });

      // Read vibecode://contract and vibecode://spec resources to verify safe exposure without holdouts or secrets
      const contractResource = (await mcp.request("resources/read", {
        uri: "vibecode://contract"
      })) as { result: { contents: Array<{ text: string }> } };
      const contractResourceText = contractResource.result.contents[0]?.text ?? "";
      assert.match(contractResourceText, /"fixtures"/);

      const specResource = (await mcp.request("resources/read", {
        uri: "vibecode://spec"
      })) as { result: { contents: Array<{ text: string }> } };
      const specResourceText = specResource.result.contents[0]?.text ?? "";
      assert.match(specResourceText, /## Fixtures & Rollback/);
      assert.equal(specResourceText.includes(seedPrivateBody), false, "vibecode://spec must never echo seedFiles content");

      // 6. vibecode_verify with declarative fixtures + runtime vars -> pass + exact rollback
      const verifyPass = await callTool("vibecode_verify", {
        targets: { api: baseUrl, cli: cliTarget },
        vars: { ADMIN_KEY: dynMcpAdminKey },
        noReport: true
      });
      assert.notEqual(verifyPass.isError, true, verifyPass.content[0]?.text);
      const vsc = verifyPass.structuredContent ?? {};
      const passGate = vsc.gate as { passed?: boolean; status?: string } | undefined;
      const passSummary = vsc.fixtureSummary as FixtureRunSummary | undefined;
      assert.equal(passGate?.passed, true);
      assert.equal(passGate?.status, "pass");
      assert.equal(passSummary?.applied, true);
      assert.equal(passSummary?.rolledBack, true);
      assert.equal(passSummary?.seededFiles, 1);
      assert.equal(passSummary?.httpSetupCount, 2);
      assert.equal(passSummary?.httpTeardownCount, 1);
      assert.equal(passSummary?.failedHooks, 0);
      assert.equal(counters.unauthorizedCalls, 0);
      assert.equal(counters.resetCalls, 2);
      assert.equal(counters.seedCalls, 1);
      assert.ok(counters.createdCount >= 1, "POST /api/orders must have mutated orders.json during MCP verify");

      // Exact disk rollback check
      assert.deepEqual(fs.readFileSync(ordersPath), origOrdersBytes, "data/orders.json must roll back byte-for-byte");
      assert.equal(fs.existsSync(seedFlagPath), false, "data/seed-flag.txt must be deleted on rollback");

      // 7. vibecode_verify({ skipFixtures: true }) -> skips fixtures cleanly
      const resetsBeforeSkip = counters.resetCalls;
      const seedsBeforeSkip = counters.seedCalls;
      const verifySkip = await callTool("vibecode_verify", {
        targets: { api: baseUrl, cli: cliTarget },
        vars: { ADMIN_KEY: dynMcpAdminKey },
        invariantIds: [getOrdersInv.id, cliListInv.id],
        skipFixtures: true,
        noReport: true
      });
      assert.notEqual(verifySkip.isError, true, verifySkip.content[0]?.text);
      const skipSc = verifySkip.structuredContent ?? {};
      assert.equal((skipSc.gate as { passed?: boolean } | undefined)?.passed, false);
      assert.equal("fixtureSummary" in skipSc, false, "skipFixtures: true must omit fixtureSummary");
      assert.equal(counters.resetCalls, resetsBeforeSkip);
      assert.equal(counters.seedCalls, seedsBeforeSkip);
      assert.equal(fs.existsSync(seedFlagPath), false);
      assert.deepEqual(fs.readFileSync(ordersPath), origOrdersBytes);

      // 8. vibecode_verify({ allowFixtureCommands: true }) -> REJECTED with CONFIG_INVALID (CLI-only!)
      const deniedFlag = await callTool("vibecode_verify", {
        targets: { api: baseUrl, cli: cliTarget },
        allowFixtureCommands: true
      });
      assert.equal(deniedFlag.isError, true);
      assert.equal((deniedFlag.structuredContent?.error as { code?: string } | undefined)?.code, "CONFIG_INVALID");

      // Also verify contract-declared commandSetup fails closed over MCP without executing the hook
      const cmdContract = readContract(repoDir);
      cmdContract.fixtures = {
        ...cmdContract.fixtures,
        commandSetup: [
          {
            command: process.execPath,
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(cmdHookMarker)}, "RAN")`]
          }
        ]
      };
      writeContract(cmdContract, repoDir, { force: true, preserveHoldouts: true });

      const deniedContractCmd = await callTool("vibecode_verify", {
        targets: { api: baseUrl, cli: cliTarget },
        vars: { ADMIN_KEY: dynMcpAdminKey },
        noReport: true
      });
      assert.equal(deniedContractCmd.isError, true);
      assert.equal(
        (deniedContractCmd.structuredContent?.error as { code?: string } | undefined)?.code,
        "CONFIG_INVALID"
      );
      assert.equal(fs.existsSync(cmdHookMarker), false, "commandSetup hook must NEVER execute over MCP");

      // 9. Verify ZERO secret, vault, or holdout probe leaks across entire MCP stdio transcript & stderr
      assertNoLeaks(
        [
          { label: "MCP raw stdout transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() }
        ],
        [
          fakeImportedSecret,
          dynMcpAdminKey,
          vaultCanary,
          vaultDir,
          ".vibecode-vault",
          "holdouts.json",
          "/api/orders/missing-mcp-999",
          "--mcp-invalid-flag"
        ]
      );
      assertNoLeaks(
        [
          { label: "MCP verifyPass response", content: JSON.stringify(verifyPass) },
          { label: "MCP verifySkip response", content: JSON.stringify(verifySkip) },
          { label: "MCP vibecode://spec resource", content: specResourceText },
          { label: "MCP stderr", content: mcp.stderr() }
        ],
        [seedPrivateBody]
      );
      assertNoLeaks(
        [
          { label: "MCP vibecode://contract resource", content: contractResourceText },
          { label: "MCP vibecode://spec resource", content: specResourceText }
        ],
        holdoutIds
      );

      // 10. Close stdin and assert clean exit 0
      const exitInfo = await mcp.shutdownGracefully();
      exitedCleanly = true;
      assert.equal(exitInfo.signal, null, `expected null signal on stdin EOF, got ${String(exitInfo.signal)}`);
      assert.equal(
        exitInfo.code,
        0,
        `expected exit code 0 on stdin EOF, got ${String(exitInfo.code)}; stderr=${mcp.stderr()}`
      );
    } finally {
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
