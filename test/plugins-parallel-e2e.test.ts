import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ContractV02, ParityReport } from "../dist/core/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
  errorJson: { error?: { code?: string; message?: string } } | null;
}

function makeFakeSecret(kind: "stripe" | "github" | "aws"): string {
  if (kind === "stripe") return ["sk", "live", "dogfoodParallel987654321"].join("_");
  if (kind === "github") return ["ghp", "dogfoodParallel1234567890abcd"].join("_");
  return ["AK", "IA", "DOGFOOD", "TEST98765"].join("");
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

function runCliSync<T = unknown>(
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

  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  let json: T | null = null;
  try {
    json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
  } catch {
    json = null;
  }
  let errorJson: { error?: { code?: string; message?: string } } | null = null;
  try {
    errorJson = stderr.trim()
      ? (JSON.parse(stderr) as { error?: { code?: string; message?: string } })
      : null;
  } catch {
    errorJson = null;
  }
  return { status: res.status, stdout, stderr, json, errorJson };
}

function buildMiniCliSource(): string {
  return [
    "const args = process.argv.slice(2);",
    'const cmd = args[0] ?? "";',
    'const name = args[1] ?? "";',
    'const delayIdx = args.indexOf("--delay");',
    "const delayMs = delayIdx >= 0 ? Math.max(0, Math.min(500, Number(args[delayIdx + 1]) || 0)) : 0;",
    "const TABLE = { one: 11, two: 22, three: 33, four: 44 };",
    'if (cmd !== "run" || !Object.prototype.hasOwnProperty.call(TABLE, name)) process.exit(1);',
    "setTimeout(() => {",
    '  process.stdout.write(JSON.stringify({ ok: true, step: name, code: TABLE[name] }) + "\\n");',
    "}, delayMs);",
    ""
  ].join("\n");
}

function buildBuiltinPluginParallelContract(): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "manual" },
    target: {
      name: "plugins-parallel-e2e",
      domains: ["cli", "repo"],
      sources: [
        { id: "src-cli", kind: "cli", ref: "node cli.mjs", meta: {} },
        { id: "src-repo", kind: "repo", ref: "workspace-files", meta: {} }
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
        id: "inv-cli-01",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI step one (slowest first to prove parallel ordering)",
        tags: ["cli", "parallel"],
        sourceId: "src-cli",
        input: { args: ["run", "one", "--delay", "120"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.step", equals: "one" },
            { path: "$.code", equals: 11 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-02",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI step two",
        tags: ["cli", "parallel"],
        sourceId: "src-cli",
        input: { args: ["run", "two", "--delay", "90"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.step", equals: "two" },
            { path: "$.code", equals: 22 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-03",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI step three",
        tags: ["cli", "parallel"],
        sourceId: "src-cli",
        input: { args: ["run", "three", "--delay", "50"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.step", equals: "three" },
            { path: "$.code", equals: 33 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-cli-04",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI step four (fastest last)",
        tags: ["cli", "parallel"],
        sourceId: "src-cli",
        input: { args: ["run", "four", "--delay", "15"], timeoutMs: 5000 },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.step", equals: "four" },
            { path: "$.code", equals: 44 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-svg-a11y",
        domain: "repo",
        type: "plugin_svg_a11y",
        severity: "hard",
        description: "Built-in SVG a11y + XSS audit on logo.svg",
        tags: ["plugin", "svg"],
        sourceId: "src-repo",
        input: { path: "logo.svg" },
        expected: {
          requireViewBox: true,
          requireAccessibleName: true,
          minElements: 2,
          requiredIds: ["logo-bg", "logo-path"]
        },
        tolerance: {}
      },
      {
        id: "inv-state-file",
        domain: "repo",
        type: "plugin_state_file",
        severity: "hard",
        description: "Built-in state file diff ignoring volatile updatedAt",
        tags: ["plugin", "state"],
        sourceId: "src-repo",
        input: { path: "state.json", ignorePaths: ["$.updatedAt"] },
        expected: {
          jsonSchema: {
            type: "object",
            required: ["version", "items"],
            additionalProperties: false,
            properties: {
              version: { type: "string" },
              items: { type: "array", minItems: 2, maxItems: 2 }
            }
          },
          jsonSubset: {
            version: "1.2.3",
            updatedAt: "1999-01-01T00:00:00.000Z"
          },
          jsonPaths: [
            { path: "$.items[0].id", equals: "first" },
            { path: "$.items[1].id", equals: "second" }
          ]
        },
        tolerance: {}
      }
    ]
  };
}

function scaffoldBuiltinWorkspace(workDir: string): void {
  fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
  fs.writeFileSync(path.join(workDir, "cli.mjs"), buildMiniCliSource(), "utf8");
  fs.writeFileSync(
    path.join(workDir, "logo.svg"),
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
      "  <title>Accessible Mark</title>",
      '  <rect id="logo-bg" width="64" height="64" fill="#0f172a"/>',
      '  <path id="logo-path" d="M12 16 L32 48 L52 16" stroke="#38bdf8" fill="none"/>',
      "</svg>",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "state.json"),
    JSON.stringify(
      {
        version: "1.2.3",
        updatedAt: "2026-12-04T16:25:00.000Z",
        items: [
          { id: "first", count: 1 },
          { id: "second", count: 2 }
        ]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, ".vibecode", "contract.json"),
    JSON.stringify(buildBuiltinPluginParallelContract(), null, 2) + "\n",
    "utf8"
  );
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
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n"
    );
  }

  async function closeGracefully(timeoutMs = 5000): Promise<number | null> {
    if (child.exitCode !== null) return child.exitCode;
    return new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`MCP process did not exit within ${timeoutMs}ms after stdin end; stderr=${stderr}`));
      }, timeoutMs);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      try {
        child.stdin.end();
      } catch {
        /* already ended */
      }
    });
  }

  async function forceClose(): Promise<void> {
    if (child.exitCode !== null) return;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    child.kill();
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
  }

  return {
    request,
    notify,
    closeGracefully,
    forceClose,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

test(
  "examples/plugins-parallel-gauntlet/run.ts runs offline from a fresh empty temp cwd with zero residue",
  { timeout: 60000 },
  () => {
    const exDir = path.join(ROOT, "examples", "plugins-parallel-gauntlet");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-plugins-gauntlet-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        timeout: 60000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `examples/plugins-parallel-gauntlet/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );

      assert.match(
        res.stdout,
        /1\. lint --strict -> exit 0 \(ok=true, invariants=7, hard=7, errors=0, warnings=0\)/
      );
      assert.match(
        res.stdout,
        /2\. verify broken SVG\/state \(--concurrency 4 --plugin --strict\) -> exit 1 \(gate=fail, passed=4\/7, failed=inv-plugin-svg-logo,inv-plugin-state-file,inv-plugin-semver\)/
      );
      assert.match(
        res.stdout,
        /3\. verify fixed \(--concurrency 1 vs 4 \+ --cache --plugin --strict\) -> exit 0 \(gate=pass, 7\/7, identicalOrder=true, cachedHits=7\/7\)/
      );
      assert.match(
        res.stdout,
        /4\. verify traversal guard \(--plugin \.\.\/\.\.\/evil\.mjs\) -> exit 2 \(code=CONFIG_INVALID\)/
      );

      assertNoLeaks(
        [
          { label: "walkthrough stdout", content: res.stdout },
          { label: "walkthrough stderr", content: res.stderr }
        ],
        ["vault-plugins-parallel-canary", ".vibecode-vault", "holdouts.json"]
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ inside examples/plugins-parallel-gauntlet"
      );
      assert.deepEqual(listFilesSorted(exDir), beforeFiles, "must leave zero extra files in example dir");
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
  "dogfood CLI: built-in plugins without --plugin, volatile ignorePaths hash stability, secret redaction, and boundary guards",
  { timeout: 60000 },
  () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-plugins-cli-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-plugins-cli-canary-5519";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    const fakeStripe = makeFakeSecret("stripe");
    const fakeGithub = makeFakeSecret("github");
    const fakeAws = makeFakeSecret("aws");

    try {
      scaffoldBuiltinWorkspace(workDir);
      fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });
      fs.writeFileSync(path.join(workDir, "plugins", "not-js.json"), '{"kind":"oracle"}\n', "utf8");

      // 1. Built-in plugins execute automatically without --plugin + volatile ignorePaths keeps hash identical
      const run1 = runCliSync<ParityReport>(
        ["verify", "--target", "node cli.mjs", "--concurrency", "4", "--strict"],
        workDir,
        env
      );
      assert.equal(run1.status, 0, run1.stdout + run1.stderr);
      assert.ok(run1.json && run1.json.gate.passed === true);
      const stateHash1 = run1.json.results.find((r) => r.id === "inv-state-file")?.metrics?.candidateOutputHash;
      assert.equal(typeof stateHash1, "string");

      // Mutate ONLY volatile updatedAt timestamp in state.json
      fs.writeFileSync(
        path.join(workDir, "state.json"),
        JSON.stringify(
          {
            version: "1.2.3",
            updatedAt: "2099-12-31T23:59:59.000Z",
            items: [
              { id: "first", count: 1 },
              { id: "second", count: 2 }
            ]
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
      const run2 = runCliSync<ParityReport>(
        ["verify", "--target", "node cli.mjs", "--concurrency", "4", "--strict"],
        workDir,
        env
      );
      assert.equal(run2.status, 0, run2.stdout + run2.stderr);
      assert.ok(run2.json && run2.json.gate.passed === true);
      const stateHash2 = run2.json.results.find((r) => r.id === "inv-state-file")?.metrics?.candidateOutputHash;
      assert.equal(stateHash2, stateHash1, "volatile $.updatedAt change must keep identical candidateOutputHash");

      // 2. Invalid --concurrency values exit 2 with CONFIG_INVALID
      for (const badConc of ["0", "9", "abc"]) {
        const res = runCliSync(
          ["verify", "--target", "node cli.mjs", "--concurrency", badConc],
          workDir,
          env
        );
        assert.equal(res.status, 2, `expected exit 2 for --concurrency ${badConc}, got ${res.status}`);
        assert.equal(res.errorJson?.error?.code, "CONFIG_INVALID");
      }

      // 3. Confined plugin loader blocks traversal, non-JS extensions, vault paths, and missing files
      for (const badPlugin of ["../../evil.mjs", "plugins/not-js.json", ".vibecode-vault/hook.mjs"]) {
        const res = runCliSync(
          ["verify", "--target", "node cli.mjs", "--plugin", badPlugin],
          workDir,
          env
        );
        assert.equal(res.status, 2, `expected exit 2 for --plugin ${badPlugin}, got ${res.status}`);
        assert.equal(res.errorJson?.error?.code, "CONFIG_INVALID");
      }
      const missingPlugin = runCliSync(
        ["verify", "--target", "node cli.mjs", "--plugin", "plugins/missing.mjs"],
        workDir,
        env
      );
      assert.equal(missingPlugin.status, 2);
      assert.equal(missingPlugin.errorJson?.error?.code, "NOT_FOUND");

      // 4. Secret & vault redaction when a custom throwing plugin + state file fail with secret payloads
      fs.writeFileSync(
        path.join(workDir, "plugins", "throwing.mjs"),
        [
          "export default {",
          '  kind: "oracle",',
          '  name: "throwing-secret-oracle",',
          '  invariantTypes: ["plugin_throw_check"],',
          "  verify() {",
          `    throw new Error(${JSON.stringify(`boom ${fakeStripe} ${fakeGithub} ${path.join(vaultDir, "holdouts.json")}`)});`,
          "  }",
          "};",
          ""
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(workDir, "state.json"),
        JSON.stringify(
          {
            version: fakeAws,
            updatedAt: "2026-12-04T16:30:00.000Z",
            items: [{ id: "wrong", count: 0 }]
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
      const contractWithThrow = buildBuiltinPluginParallelContract();
      contractWithThrow.invariants.push({
        id: "inv-plugin-throw",
        domain: "repo",
        type: "plugin_throw_check",
        severity: "hard",
        description: "Throwing custom plugin must be isolated and redacted",
        tags: ["plugin", "security"],
        sourceId: "src-repo",
        input: { check: true },
        expected: { ok: true },
        tolerance: {}
      });
      fs.writeFileSync(
        path.join(workDir, ".vibecode", "contract.json"),
        JSON.stringify(contractWithThrow, null, 2) + "\n",
        "utf8"
      );

      const failRes = runCliSync<ParityReport>(
        ["verify", "--target", "node cli.mjs", "--concurrency", "4", "--plugin", "plugins/throwing.mjs", "--strict"],
        workDir,
        env
      );
      assert.equal(failRes.status, 1, `expected isolated exit 1, got ${failRes.status}\n${failRes.stderr}`);
      assert.ok(failRes.json);
      assert.equal(failRes.json.gate.passed, false);
      assert.equal(failRes.json.results.find((r) => r.id === "inv-plugin-throw")?.status, "fail");
      assert.equal(failRes.json.results.find((r) => r.id === "inv-svg-a11y")?.status, "pass");

      assertNoLeaks(
        [
          { label: "fail stdout", content: failRes.stdout },
          { label: "fail stderr", content: failRes.stderr },
          { label: "last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
          { label: "report.html", content: fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8") }
        ],
        [fakeStripe, fakeGithub, fakeAws, vaultCanary, ".vibecode-vault", "holdouts.json"]
      );
    } finally {
      cleanupDir(tempRoot);
    }
  }
);

test(
  "dogfood MCP: dist/cli.js mcp stdio JSON-RPC 2.0 verifies concurrency=4 + built-in plugins, rejects plugin/plugins and concurrency=99, and exits immediately",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-plugins-mcp-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-plugins-mcp-canary-7723";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    scaffoldBuiltinWorkspace(workDir);
    const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });

    const expectedOrder = [
      "inv-cli-01",
      "inv-cli-02",
      "inv-cli-03",
      "inv-cli-04",
      "inv-svg-a11y",
      "inv-state-file"
    ];

    try {
      // 1. JSON-RPC 2.0 initialize handshake + tools/list schema contract check
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "plugins-parallel-e2e", version: "1.0.0" }
      })) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: unknown };
        };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      assert.ok(init.result.capabilities.tools);
      mcp.notify("notifications/initialized");

      const listRes = (await mcp.request("tools/list")) as {
        result: {
          tools: Array<{
            name: string;
            inputSchema: {
              additionalProperties?: boolean;
              properties?: Record<string, { type?: string; minimum?: number; maximum?: number }>;
            };
          }>;
        };
      };
      const verifyTool = listRes.result.tools.find((t) => t.name === "vibecode_verify");
      assert.ok(verifyTool, "expected vibecode_verify in tools/list");
      assert.equal(
        verifyTool.inputSchema.additionalProperties,
        false,
        "vibecode_verify inputSchema must declare additionalProperties: false"
      );
      assert.equal(verifyTool.inputSchema.properties?.concurrency?.type, "integer");
      assert.equal(verifyTool.inputSchema.properties?.concurrency?.minimum, 1);
      assert.equal(verifyTool.inputSchema.properties?.concurrency?.maximum, 8);
      assert.equal(
        verifyTool.inputSchema.properties?.plugin,
        undefined,
        "vibecode_verify must NOT expose custom plugin loading over MCP"
      );
      assert.equal(
        verifyTool.inputSchema.properties?.plugins,
        undefined,
        "vibecode_verify must NOT expose custom plugins array over MCP"
      );

      // 2. Call vibecode_verify with concurrency: 4 on CLI + built-in plugin_svg_a11y + plugin_state_file
      const verifyPar = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: "node cli.mjs", concurrency: 4, strict: true }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(verifyPar.result.isError, undefined, `MCP parallel verify failed: ${JSON.stringify(verifyPar)}`);
      assert.equal(verifyPar.result.structuredContent.gate.passed, true);
      assert.equal(verifyPar.result.structuredContent.gate.status, "pass");
      assert.equal(verifyPar.result.structuredContent.hard.passed, 6);
      assert.equal(verifyPar.result.structuredContent.hard.total, 6);
      assert.equal(verifyPar.result.structuredContent.parity, 1);
      assert.deepEqual(
        verifyPar.result.structuredContent.results.map((r) => r.id),
        expectedOrder,
        "MCP concurrency=4 must preserve 100% deterministic invariant ordering"
      );

      // Compare against concurrency: 1 to double-check identical deterministic order
      const verifySeq = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: "node cli.mjs", concurrency: 1, strict: true, noReport: true }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(verifySeq.result.isError, undefined);
      assert.equal(verifySeq.result.structuredContent.gate.passed, true);
      assert.deepEqual(
        verifySeq.result.structuredContent.results.map((r) => r.id),
        expectedOrder
      );

      // 3. Reject forbidden plugin / plugins / pluginRegistry properties over MCP (prevents untrusted plugin execution)
      for (const forbiddenArgs of [
        { target: "node cli.mjs", plugin: "plugins/evil.mjs" },
        { target: "node cli.mjs", plugins: ["plugins/evil.mjs"] },
        { target: "node cli.mjs", pluginRegistry: {} }
      ]) {
        const rejected = (await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: forbiddenArgs
        })) as {
          result: { isError?: boolean; structuredContent: { ok?: boolean; error?: { code?: string; message?: string } } };
        };
        assert.equal(rejected.result.isError, true, `expected MCP rejection for ${JSON.stringify(forbiddenArgs)}`);
        assert.equal(rejected.result.structuredContent.ok, false);
        assert.equal(rejected.result.structuredContent.error?.code, "CONFIG_INVALID");
        assert.match(rejected.result.structuredContent.error?.message ?? "", /CLI-only|not permitted/i);
      }

      // 4. Reject invalid concurrency: 99 (plus boundary/type violations)
      for (const badConcurrency of [99, 0, -1, 1.5, "4", null]) {
        const rejected = (await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: "node cli.mjs", concurrency: badConcurrency, noReport: true }
        })) as {
          result: { isError?: boolean; structuredContent: { ok?: boolean; error?: { code?: string; message?: string } } };
        };
        assert.equal(rejected.result.isError, true, `expected MCP rejection for concurrency=${String(badConcurrency)}`);
        assert.equal(rejected.result.structuredContent.ok, false);
        assert.equal(rejected.result.structuredContent.error?.code, "CONFIG_INVALID");
      }

      // 5. Verify zero secret/vault leakage across MCP transcript, stderr, and generated artifacts
      assertNoLeaks(
        [
          { label: "MCP stdout JSON-RPC transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          { label: ".vibecode/last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
          { label: ".vibecode/report.html", content: fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8") }
        ],
        [vaultCanary, ".vibecode-vault", "holdouts.json"]
      );

      // 6. Verify immediate clean exit when stdin closes
      const exitCode = await mcp.closeGracefully(5000);
      assert.equal(exitCode, 0, `expected MCP server to exit cleanly with code 0, got ${String(exitCode)}`);
    } finally {
      await mcp.forceClose();
      cleanupDir(tempRoot);
    }
  }
);
