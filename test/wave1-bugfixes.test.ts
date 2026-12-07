import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { redactHoldoutResult, scoreReport } from "../dist/core/parity.js";
import { evaluateAntiCheat } from "../dist/core/anti-cheat.js";
import { DETERMINISTIC_CLI_ENV, diffFsSnapshots, takeFsSnapshot, verifyFsEffects } from "../dist/core/fs-snapshot.js";
import { loadPlaywright, findSystemBrowser } from "../dist/core/adapters.js";
import { applyVerifyModeToInvariant } from "../dist/core/visual-semantic.js";
import { ingest as ingestCli } from "../dist/ingestors/cli.js";
import { ingest as ingestMcp } from "../dist/ingestors/mcp.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";
import { ingest as ingestStream } from "../dist/ingestors/stream.js";
import { ingest as ingestWeb } from "../dist/ingestors/web.js";
import { verifyContract, verifyInvariant } from "../dist/oracles/index.js";
import { lockProject, checkLockStatus } from "../dist/discovery/lock.js";
import { compareLiveTargets, VALID_COMPARE_NORMALIZE_MODES } from "../dist/core/compare.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { Invariant, InvariantResult, McpClient } from "../dist/core/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withVault<T>(fn: (cwd: string, vault: string) => Promise<T>): Promise<T> {
  const cwd = mkTmp("vc-w1-cwd-");
  const vault = mkTmp("vc-w1-vault-");
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vault;
  try {
    return await fn(cwd, vault);
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function startHttp(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

// =========================================================================
// 1. Security / Anti-Cheat / Holdout Vault / Parity
// =========================================================================

test("P0 security: redactHoldoutResult redacts PASSING holdout URLs, queries, methods, statuses, bytes", () => {
  const inv: Invariant = {
    id: "inv-har-get-comments-1",
    domain: "api",
    type: "http",
    severity: "hard",
    holdout: true,
    holdoutHint: "comment lookup",
    description: "secret route",
    tags: ["holdout"],
    sourceId: "src-1",
    input: { method: "GET", path: "/comments/1", query: { _embed: "post" } },
    expected: { status: 200 },
    tolerance: {}
  };
  const passOutcome: InvariantResult = {
    id: "inv-har-get-comments-1",
    type: "http",
    severity: "hard",
    status: "pass",
    score: 1,
    failures: [],
    metrics: {
      url: "http://127.0.0.1:57463/comments/1?_embed=post",
      method: "GET",
      status: 200,
      bytes: 123,
      candidateOutputHash: "abc123"
    },
    durationMs: 5
  };
  const redacted = redactHoldoutResult(inv, passOutcome, false);
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes("/comments/1"), false, `leaked path: ${serialized}`);
  assert.equal(serialized.includes("_embed"), false, `leaked query: ${serialized}`);
  assert.equal(serialized.includes("57463"), false, `leaked url: ${serialized}`);
  assert.equal(redacted.metrics?.redacted, true);
  assert.equal(redacted.metrics?.bytes, undefined);
  assert.equal(redacted.metrics?.status, undefined);
  assert.equal(redacted.metrics?.method, undefined);
});

test("P0 security: STUB_CONSTANT_OUTPUT does not false-trigger on genuine CLI aliases (--version vs -V) or usage+exitCode", async () => {
  const dir = mkTmp("vc-w1-cli-alias-");
  try {
    const script = path.join(dir, "tool.mjs");
    fs.writeFileSync(
      script,
      `const a = process.argv.slice(2);
if (a[0] === "--version" || a[0] === "-V") { process.stdout.write("mytool 1.2.3\\n"); process.exit(0); }
if (a[0] === "--help" || a[0] === "-h" || a.length === 0) { process.stdout.write("Usage: mytool [OPTIONS]\\n  -V, --version\\n"); process.exit(0); }
if (a[0] === "--bad") { process.stdout.write("Usage: mytool [OPTIONS]\\n  -V, --version\\n"); process.stderr.write("error: unknown flag --bad\\n"); process.exit(2); }
process.stdout.write("Usage: mytool [OPTIONS]\\n  -V, --version\\n"); process.stderr.write("error: invalid arg\\n"); process.exit(2);
`,
      "utf8"
    );
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const ingested = await ingestCli({
      source: cmd,
      probes: [["-V"], ["--bad"]],
      cwd: dir
    });
    const contract = makeDefaultContract({ name: "alias-cli", domain: "cli", source: cmd });
    contract.invariants = ingested.invariants;
    const report = await verifyContract(contract, { target: cmd, cwd: dir, skipWorkspaceHoldouts: true });
    assert.equal(report.gate.status, "pass", `Expected pass, got: ${JSON.stringify(report.gate)} / ${JSON.stringify(report.antiCheat)}`);
    assert.equal(report.antiCheat?.status, "clean");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 security: web_route constant 200 HTML stub across / and 404 holdout triggers STUB_CONSTANT_OUTPUT", () => {
  const invRoot: Invariant = {
    id: "inv-web-root",
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: "root",
    tags: [],
    sourceId: "src-1",
    input: { path: "/" },
    expected: { status: 200, titleContains: "Real App" },
    tolerance: {}
  };
  const inv404: Invariant = {
    id: "inv-web-404",
    domain: "web",
    type: "web_route",
    severity: "hard",
    holdout: true,
    description: "404",
    tags: [],
    sourceId: "src-1",
    input: { path: "/__vibecode_not_found_probe__" },
    expected: { status: 404 },
    tolerance: {}
  };
  const sameHash = "deadbeef".repeat(8);
  const ac = evaluateAntiCheat(
    [invRoot, inv404],
    [
      { id: "inv-web-root", type: "web_route", severity: "hard", status: "fail", score: 0, failures: ["title"], metrics: { candidateOutputHash: sameHash } },
      { id: "inv-web-404", type: "web_route", severity: "hard", status: "fail", score: 0, failures: ["status"], metrics: { candidateOutputHash: sameHash } }
    ]
  );
  assert.equal(ac.status, "suspected");
  assert.ok(ac.reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")));
});

test("P1 parity: skipped hard invariants never return pass / exitCode 0", () => {
  const report = scoreReport(
    { thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn" } as never },
    [
      { id: "h1", type: "web_route", severity: "hard", status: "pass", score: 1, failures: [] },
      { id: "h2", type: "web_flow", severity: "hard", status: "skipped", score: 0, failures: [], reason: "no browser" }
    ]
  );
  assert.notEqual(report.gate.status, "pass");
  assert.notEqual(report.gate.exitCode, 0);
  assert.equal(report.gate.passed, false);
});

test("P1 security: lock computes real non-empty sourceFingerprint for external --source and avoids SHA-256('')", async () => {
  await withVault(async (cwd) => {
    const extDir = mkTmp("vc-w1-ext-");
    try {
      const extCli = path.join(extDir, "ext-tool.mjs");
      fs.writeFileSync(extCli, `console.log("Usage: ext 1.0.0");\n`, "utf8");
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(extCli)}`;
      const locked = await lockProject({
        cwd,
        domain: "cli",
        source: cmd,
        noVerify: true,
        force: true
      });
      assert.equal(locked.ok, true);
      assert.notEqual(locked.manifest.sourceFingerprint, EMPTY_SHA256, "sourceFingerprint must not be SHA-256('')");
      assert.ok(locked.manifest.fingerprintedFiles.length >= 1, "external source file should be fingerprinted");

      fs.writeFileSync(extCli, `console.log("Usage: ext 2.0.0");\n`, "utf8");
      const check = checkLockStatus(cwd);
      assert.equal(check.sourceChanged, true, "editing external --source must flip sourceChanged=true");
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// 2. CLI Domain
// =========================================================================

test("P0 CLI: Python traceback and OS-localized ENOENT stderr are not locked into auto-holdout stderrContains", async () => {
  const dir = mkTmp("vc-w1-cli-tb-");
  try {
    const script = path.join(dir, "pylike.mjs");
    fs.writeFileSync(
      script,
      `const a = process.argv.slice(2);
if (a[0] === "--help" || a[0] === "-h") {
  console.log("Usage: pylike [OPTIONS] [FILE]\\n\\nOptions:\\n  --format <FMT>  output format\\n\\nExamples:\\n  demo    run sample\\n");
  process.exit(0);
}
if (a[0] === "--format" && a.length === 1) {
  console.error("Traceback (most recent call last):\\n  File \\"C:\\\\Users\\\\foo\\\\cli.py\\", line 42\\nValueError: missing format");
  process.exit(1);
}
if (a[0] === "__vibecode_unknown_cmd__") {
  console.error("Error: The system cannot find the file specified. (os error 2)");
  process.exit(1);
}
process.exit(0);
`,
      "utf8"
    );
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const res = await ingestCli({ source: cmd, cwd: dir });
    // parseHelpSubcommands must NOT treat Examples: "  demo    run sample" as a subcommand
    assert.equal(
      res.invariants.some((inv) => Array.isArray(inv.input?.args) && inv.input.args[0] === "demo"),
      false,
      "Examples entry 'demo' must not be probed as a subcommand"
    );
    const holdouts = res.invariants.filter((inv) => inv.holdout === true);
    for (const h of holdouts) {
      const errs = (h.expected?.stderrContains || []).join("\n");
      assert.equal(errs.includes("Traceback (most recent call last):"), false, `Locked Python traceback in ${h.id}`);
      assert.equal(errs.includes("system cannot find the file specified"), false, `Locked Windows ENOENT in ${h.id}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 CLI: DETERMINISTIC_CLI_ENV enforces PYTHONUTF8=1 and PYTHONIOENCODING=utf-8", () => {
  assert.equal(DETERMINISTIC_CLI_ENV.PYTHONUTF8, "1");
  assert.equal(DETERMINISTIC_CLI_ENV.PYTHONIOENCODING, "utf-8");
});

test("P1 CLI: explicit positive holdout probes (holdout: true) are preserved", async () => {
  const dir = mkTmp("vc-w1-cli-holdout-");
  try {
    const script = path.join(dir, "echo.mjs");
    fs.writeFileSync(script, `console.log(process.argv.slice(2).join(":"));\n`, "utf8");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const res = await ingestCli({
      source: cmd,
      noDefaultProbes: true,
      probes: [
        { name: "vis", args: ["a", "b"] },
        { name: "hid", args: ["secret", "42"], holdout: true, holdoutHint: "hidden positive" } as unknown as string
      ],
      cwd: dir
    });
    const hid = res.invariants.find((i) => i.holdout === true);
    assert.ok(hid, "Expected positive holdout invariant to be emitted");
    assert.equal(hid.expected?.exitCode, 0);
    assert.equal(hid.holdoutHint, "hidden positive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 CLI: verifyFsEffects normalizes CRLF text files when crlf mode is enabled", () => {
  const d1 = mkTmp("vc-w1-fs1-");
  const d2 = mkTmp("vc-w1-fs2-");
  try {
    const b1 = takeFsSnapshot(d1);
    fs.writeFileSync(path.join(d1, "out.txt"), "a\r\nb\r\n", "utf8");
    const e1 = diffFsSnapshots(b1, takeFsSnapshot(d1));

    const b2 = takeFsSnapshot(d2);
    fs.writeFileSync(path.join(d2, "out.txt"), "a\nb\n", "utf8");
    const e2 = diffFsSnapshots(b2, takeFsSnapshot(d2));

    const res = (verifyFsEffects as unknown as (a: unknown, b: unknown, opts?: { normalizeCrlf?: boolean }) => { failures: string[] })(
      e1,
      e2,
      { normalizeCrlf: true }
    );
    assert.deepEqual(res.failures, []);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. MCP Domain
// =========================================================================

test("P0 MCP: stateful MCP server achieves 100% self-parity between ingest and verify", async () => {
  const dir = mkTmp("vc-w1-mcp-state-");
  try {
    const srvPath = path.join(dir, "stateful-mcp.mjs");
    fs.writeFileSync(
      srvPath,
      `import readline from "node:readline";
let count = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse" } }) + "\\n");
    return;
  }
  if (msg.id === undefined) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") return reply({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "st", version: "1" } } });
  if (msg.method === "ping") return reply({ result: {} });
  if (msg.method === "tools/list") return reply({ result: { tools: [{ name: "step", inputSchema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] } }] } });
  if (msg.method === "tools/call") {
    if (!msg.params?.name) return reply({ error: { code: -32602, message: "missing name" } });
    if (msg.params.name !== "step") return reply({ result: { isError: true, content: [{ type: "text", text: "unknown" }] } });
    count += 1;
    return reply({ result: { content: [{ type: "text", text: JSON.stringify({ historyLen: count, v: msg.params.arguments?.v }) }] } });
  }
  return reply({ error: { code: -32601, message: "method not found" } });
});
`,
      "utf8"
    );
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(srvPath)}`;
    const ing = await ingestMcp({
      source: cmd,
      cwd: dir,
      probes: [
        { name: "first", method: "tools/call", params: { name: "step", arguments: { v: "a" } } },
        { name: "second", method: "tools/call", params: { name: "step", arguments: { v: "b" } } },
        { name: "third", method: "tools/call", params: { name: "step", arguments: { v: "c" } } }
      ]
    });
    const contract = makeDefaultContract({ name: "stateful-mcp", domain: "mcp", source: cmd });
    contract.invariants = ing.invariants;
    const report = await verifyContract(contract, { target: cmd, cwd: dir, skipWorkspaceHoldouts: true });
    assert.equal(report.gate.status, "pass", `Stateful self-parity failed: ${JSON.stringify(report.results.filter((r) => r.status !== "pass"))}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 MCP: probe-8a timeout/crash does not kill probe-8b holdout or stall 10s", async () => {
  const started = Date.now();
  let spawns = 0;
  const makeMockClient = (): McpClient => {
    spawns++;
    let alive = true;
    return {
      async initialize() {
        return { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "py-mcp", version: "1.4.1" }, durationMs: 1 };
      },
      async ping() {
        if (!alive) throw new Error("MCP server is not running");
        return { ok: true, durationMs: 1 };
      },
      async listTools() {
        return {
          supported: true,
          tools: [{ name: "add", title: "Add Tool", inputSchema: { type: "object", properties: { a: { type: "number", minimum: 1 } } }, outputSchema: { type: "object", properties: { sum: { type: "number" } } } } as unknown as { name: string }],
          pages: 1,
          truncated: false,
          durationMs: 1
        };
      },
      async listResources() { return { supported: false, resources: [], pages: 0, truncated: false, durationMs: 0 }; },
      async listPrompts() { return { supported: false, prompts: [], pages: 0, truncated: false, durationMs: 0 }; },
      async callTool(name: string) {
        if (!alive) throw new Error("MCP server exited unexpectedly");
        if (name === "__vibecode_unknown_tool__") {
          return { result: { isError: true, content: [{ type: "text", text: "Unknown tool" }] }, durationMs: 1 };
        }
        return { result: { content: [{ type: "text", text: "ok" }] }, durationMs: 1 };
      },
      async request(method: string, params?: unknown) {
        if (!alive) throw new Error("MCP server exited unexpectedly");
        if (method === "__vibecode_unknown_method_probe__") {
          alive = false;
          throw new Error("MCP request timed out");
        }
        if (method === "tools/call" && (!params || !(params as Record<string, unknown>).name)) {
          return { error: { code: -32603, message: "Internal error" }, durationMs: 1 };
        }
        return { error: { code: -32601, message: "not found" }, durationMs: 1 };
      },
      async sendRawFrame() {
        return { timedOut: true, closedEarly: false, durationMs: 10 };
      },
      async notify() {},
      getStdoutHygiene() { return { clean: true, nonJsonLines: 0, sample: [] }; },
      getStderrTail() { return ""; },
      async close() { alive = false; }
    } as unknown as McpClient;
  };
  const res = await ingestMcp(
    { source: "python mock.py", probes: [{ name: "hid", method: "tools/call", params: { name: "add", arguments: { a: 2 } }, holdout: true } as unknown as string] },
    { mcpClientFactory: async () => makeMockClient(), timeoutMs: 500 }
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `ingest stalled ${elapsed}ms`);
  const holdouts = res.invariants.filter((i) => i.holdout === true);
  assert.ok(holdouts.some((h) => h.id.includes("unknown-tool")), "8b unknown-tool holdout must survive 8a crash");
  assert.ok(holdouts.some((h) => h.id.includes("missing-tool-name")), "8c -32603 must be accepted");
  assert.ok(holdouts.some((h) => h.tags.includes("explicit")), "explicit holdout:true probe must be routed to holdout");
  assert.ok(spawns >= 1);
});

test("P1 MCP: schema bounds (minimum, additionalProperties) and outputSchema are enforced in exact mode", async () => {
  const dir = mkTmp("vc-w1-mcp-schema-");
  try {
    const mkSrv = (strictBounds: boolean) => {
      const p = path.join(dir, strictBounds ? "ref.mjs" : "loose.mjs");
      const tool = strictBounds
        ? {
            name: "calc",
            title: "Calc",
            inputSchema: {
              type: "object",
              additionalProperties: false,
              properties: { n: { type: "number", minimum: 1, maximum: 100 } },
              required: ["n"]
            },
            outputSchema: { type: "object", properties: { out: { type: "number" } }, required: ["out"] }
          }
        : {
            name: "calc",
            inputSchema: {
              type: "object",
              properties: { n: { type: "number" } },
              required: ["n"]
            }
          };
      fs.writeFileSync(
        p,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (r) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...r }) + "\\n");
  if (msg.method === "initialize") return reply({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "c", version: "1" } } });
  if (msg.method === "ping") return reply({ result: {} });
  if (msg.method === "tools/list") return reply({ result: { tools: [${JSON.stringify(tool)}] } });
  return reply({ error: { code: -32601, message: "nope" } });
});
`,
        "utf8"
      );
      return `${JSON.stringify(process.execPath)} ${JSON.stringify(p)}`;
    };
    const refCmd = mkSrv(true);
    const looseCmd = mkSrv(false);
    const ing = await ingestMcp({ source: refCmd, cwd: dir });
    const toolsInv = ing.invariants.find((i) => i.id === "inv-mcp-tools-list");
    assert.ok(toolsInv);
    const outcome = await verifyInvariant(toolsInv, { target: looseCmd, cwd: dir, mode: "exact" });
    assert.equal(outcome.status, "fail", `Dropped minimum/additionalProperties/outputSchema should fail exact mode: ${JSON.stringify(outcome)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. API / Stream Domain
// =========================================================================

test("P0 API: top-level JSON arrays reject empty [] candidate (api-repo and HAR trace)", async () => {
  const ref = await startHttp((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: "1", title: "alpha" }, { id: "2", title: "beta" }]));
  });
  const emptyStub = await startHttp((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  try {
    const ing = await ingestApi({ source: ref.url, endpoints: [{ id: "posts", method: "GET", path: "/posts" }] });
    const postInv = ing.invariants.find((i) => i.input?.path === "/posts");
    assert.ok(postInv);
    const out = await verifyInvariant(postInv, { target: emptyStub.url });
    assert.equal(out.status, "fail", `Empty [] must fail top-level array invariant: ${JSON.stringify(out)}`);

    const dir = mkTmp("vc-w1-har-");
    try {
      const harPath = path.join(dir, "t.har");
      fs.writeFileSync(
        harPath,
        JSON.stringify({
          log: {
            version: "1.2",
            entries: [
              {
                request: { method: "GET", url: `${ref.url}/posts`, headers: [] },
                response: {
                  status: 200,
                  headers: [{ name: "content-type", value: "application/json" }],
                  content: { mimeType: "application/json", text: JSON.stringify([{ id: "1", title: "alpha" }]) }
                }
              }
            ]
          }
        })
      );
      const harIng = await ingestFromHar({ fromHar: harPath, baseUrl: ref.url });
      const harInv = harIng.invariants[0];
      const harOut = await verifyInvariant(harInv, { target: emptyStub.url });
      assert.equal(harOut.status, "fail", `Empty [] must fail HAR top-level array invariant: ${JSON.stringify(harOut)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await ref.close();
    await emptyStub.close();
  }
});

test("P0 API/Stream: dynamic POST id and random SSE field self-verify cleanly; --normalize supports ids,uuids; --mode structural relaxes jsonSubset", async () => {
  let idSeq = 0;
  let sseVal = 10;
  const srv = await startHttp((req, res) => {
    if (req.method === "POST" && req.url === "/posts") {
      idSeq++;
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...parsed, id: `rnd_${idSeq}_${Math.random().toString(36).slice(2, 10)}` }));
      });
      return;
    }
    if (req.method === "GET" && req.url === "/sse") {
      sseVal += 137;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: \n\n`); // empty SSE keepalive frame (P1-1)
      res.write(`event: tick\ndata: ${JSON.stringify({ topic: "ch1", newVal: sseVal })}\n\n`);
      // intentionally keep open slightly then close or stay infinite
      const t = setTimeout(() => { try { res.end(); } catch {} }, 4000);
      req.on("close", () => clearTimeout(t));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });
  try {
    // Compare normalize modes include ids & uuids
    assert.ok(VALID_COMPARE_NORMALIZE_MODES.has("ids" as never));
    assert.ok(VALID_COMPARE_NORMALIZE_MODES.has("uuids" as never));

    // POST dynamic id self-verify
    const apiIng = await ingestApi({
      source: srv.url,
      endpoints: [{ method: "POST", path: "/posts", body: { title: "hello" } }]
    });
    const postInv = apiIng.invariants.find((i) => i.input?.method === "POST");
    assert.ok(postInv);
    const postSelf = await verifyInvariant(postInv, { target: srv.url });
    assert.equal(postSelf.status, "pass", `POST dynamic id failed self-verify: ${JSON.stringify(postSelf)}`);

    // Structural mode strips jsonSubset on http
    const structDec = applyVerifyModeToInvariant(
      { ...postInv, expected: { status: 201, jsonSubset: { id: "fixed", title: "hello" }, jsonSchema: { type: "object" } } },
      "structural"
    );
    assert.equal(structDec.adjustedInvariant.expected.jsonSubset, undefined);

    // Infinite SSE stream self-verify with keepalive + random newVal
    const sseIng = await ingestStream({
      source: `${srv.url}/sse`,
      probes: [{ method: "GET", path: "/sse", format: "sse", maxEvents: 1, timeoutMs: 2000 }] as never
    });
    const sseInv = sseIng.invariants.find((i) => i.type === "http_stream" && !i.holdout);
    assert.ok(sseInv);
    const sseSelf = await verifyInvariant(sseInv, { target: srv.url });
    assert.equal(sseSelf.status, "pass", `Random SSE field / keepalive failed self-verify: ${JSON.stringify(sseSelf)}`);

    // ingest --domain api handles infinite SSE stream with maxEvents: 1 without aborting
    const apiSseIng = await ingestApi({
      source: srv.url,
      endpoints: [{ id: "api-sse", method: "GET", path: "/sse", format: "sse", maxEvents: 1, timeoutMs: 1500 }] as never
    });
    assert.ok(apiSseIng.invariants.some((i) => i.type === "http_stream"), `ingestApi dropped SSE stream: ${JSON.stringify(apiSseIng.warnings)}`);

    // compareLiveTargets passes normalize flags for http
    const cmp = await compareLiveTargets({
      ref: srv.url,
      target: srv.url,
      domain: "api",
      endpoints: [{ method: "POST", path: "/posts", body: { title: "cmp" } }],
      normalize: ["ids", "timestamps"] as never,
      noReport: true
    });
    assert.equal(cmp.ok, true, `compareLiveTargets dynamic POST failed: ${JSON.stringify(cmp.results)}`);
  } finally {
    await srv.close();
  }
});

test("P0 Stream: --flow array on --domain stream is NOT silently dropped", async () => {
  await assert.rejects(
    async () => {
      await ingestStream({
        source: "ws://127.0.0.1:1/",
        flow: [
          { id: "flow-one", path: "/a", steps: [{ action: "send", text: "hi" }, { action: "expect", textContains: "hi" }] },
          { id: "flow-two", path: "/b", steps: [{ action: "send", text: "bye" }, { action: "expect", textContains: "bye" }] }
        ] as never,
        noDefaultProbes: true
      });
    },
    (err: unknown) => {
      // Must NOT fail with "requires at least one --probe or --endpoints" (which means flow array was dropped!)
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes("requires at least one --probe"), false, `Flow array was silently dropped: ${msg}`);
      return true;
    }
  );
});

// =========================================================================
// 5. Web UI Domain
// =========================================================================

test("P0 Web: fail-closed when --flow is requested and no browser driver is available", async () => {
  const srv = await startHttp((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>App</title></head><body><h1>App</h1><main>1 &times; 2 &minus; 3 &divide; 4</main></body></html>");
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-w1-degraded-"));
  try {
    await assert.rejects(
      async () => {
        await ingestWeb(
          {
            source: srv.url,
            cwd: tmpDir,
            routes: ["/"],
            flow: { id: "f1", startPath: "/", steps: [{ action: "click", selector: "#go" }], expected: { visibleText: ["done"] } }
          },
          { playwright: null }
        );
      },
      (err: unknown) => {
        const rec = err as { code?: string };
        return rec?.code === "ADAPTER_MISSING";
      }
    );

    // P1-2: fetch-fallback must decode HTML entities and NOT emit 80-char <main> textContains
    const degraded = await ingestWeb({ source: srv.url, cwd: tmpDir, routes: ["/"] }, { playwright: null });
    const routeInv = degraded.invariants.find((i) => i.id === "inv-web-route");
    assert.ok(routeInv);
    const mainLm = (routeInv.expected.landmarks || []).find((l) => l.tag === "main");
    assert.ok(mainLm);
    assert.equal(mainLm.textContains, undefined, "<main> should not freeze 80-char textContains");
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0 Web: zero-dep CDP browser auto-discovers Chrome/Edge and executes real JS web_flow", async (t) => {
  const sys = findSystemBrowser();
  if (!sys || typeof globalThis.WebSocket !== "function") {
    t.skip("No system Chrome/Edge installed on this host");
    return;
  }
  const pw = await loadPlaywright();
  assert.ok(pw, `Expected loadPlaywright() to return zero-dep CDP adapter when ${sys.name} exists at ${sys.path}`);

  const makePage = (workingJs: boolean) => `<!doctype html><html><head><title>Calc</title>
  <link rel="stylesheet" href="/style/legacy.css">
  </head><body>
  <h1>Calc</h1>
  <input id="out" placeholder="0" value="0" />
  <button id="btn">Add</button>
  <script>${workingJs ? `document.getElementById("btn").addEventListener("click", () => { document.getElementById("out").value = "42"; document.body.dataset.done = "yes"; });` : `/* dead js stub */`}</script>
  </body></html>`;

  const refSrv = await startHttp((req, res) => {
    if (req.url === "/style/legacy.css") { res.writeHead(200, { "content-type": "text/css" }); res.end("body{}"); return; }
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end(makePage(true)); return; }
    res.writeHead(404); res.end("404");
  });
  const stubSrv = await startHttp((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end(makePage(false)); return; }
    res.writeHead(404); res.end("404");
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-w1-cdp-"));
  try {
    const ing = await ingestWeb({
      source: refSrv.url,
      cwd: workDir,
      routes: ["/"],
      flow: {
        id: "inv-calc-flow",
        startPath: "/",
        steps: [{ action: "click", selector: "#btn" }],
        expected: {
          domAssertions: [{ selector: "#out", value: "42" } as never]
        }
      }
    });
    // P0-3: static CSS must NOT become a hard web_network invariant
    const hardNet = ing.invariants.find((i) => i.type === "web_network" && i.severity === "hard");
    assert.equal(hardNet, undefined, `Static asset /style/legacy.css leaked into hard web_network: ${JSON.stringify(hardNet)}`);

    const contract = makeDefaultContract({ name: "cdp-calc", domain: "web", source: refSrv.url });
    contract.artifacts = ing.artifacts;
    contract.invariants = ing.invariants;

    const passRep = await verifyContract(contract, { target: refSrv.url, cwd: workDir, mode: "functional", skipWorkspaceHoldouts: true });
    assert.equal(passRep.gate.status, "pass", `CDP self-verify failed: ${JSON.stringify(passRep.results)}`);

    const stubRep = await verifyContract(contract, { target: stubSrv.url, cwd: workDir, mode: "functional", skipWorkspaceHoldouts: true });
    assert.equal(stubRep.gate.status, "fail", "Dead-JS stub MUST fail web_flow under CDP!");
  } finally {
    await refSrv.close();
    await stubSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 6. Agent-First Slimdown: MCP Server (< 6 KB, annotations, no double-serialization) & Zero report.html
// =========================================================================

test("P1 Slimdown: MCP tools/list < 6 KB, <= 6 tools with annotations, no double-serialization", async () => {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const msgs: string[] = [];
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout, got ${msgs.length} msgs`)), 5000);
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) msgs.push(line);
      }
      if (msgs.length >= 3) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vibecode_status", arguments: {} } }) + "\n");
    await done;
    const listBytes = Buffer.byteLength(msgs[1], "utf8");
    assert.ok(listBytes < 6144, `MCP tools/list is ${listBytes} B (must be < 6144 B)`);
    const tools = JSON.parse(msgs[1]).result.tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
    assert.ok(tools.length >= 5 && tools.length <= 6, `Expected 5-6 MCP tools, got ${tools.length}`);
    for (const tool of tools) {
      assert.ok(tool.annotations && typeof tool.annotations.readOnlyHint === "boolean", `Missing annotations on ${tool.name}`);
    }
    const callRes = JSON.parse(msgs[2]).result;
    assert.equal(callRes.structuredContent, undefined, "MCP tool call must NOT duplicate payload into structuredContent");
  } finally {
    child.kill();
  }
});

test("P1 Slimdown: verify NEVER creates .vibecode/report.html even without --no-report", async () => {
  await withVault(async (cwd) => {
    const cli = path.join(cwd, "ok.mjs");
    fs.writeFileSync(cli, `console.log("ok 1.0.0");\n`, "utf8");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}`;
    const ing = spawnSync(process.execPath, [CLI_PATH, "ingest", "--domain", "cli", "--source", cmd, "--no-default-probes", "--probe", "hi", "--force"], { cwd, encoding: "utf8" });
    assert.equal(ing.status, 0, ing.stderr);
    const ver = spawnSync(process.execPath, [CLI_PATH, "verify", "--target", cmd], { cwd, encoding: "utf8" });
    assert.equal(ver.status, 0, ver.stdout + ver.stderr);
    assert.equal(fs.existsSync(path.join(cwd, ".vibecode", "report.html")), false, "report.html must NOT be created");
    // Compact default JSON omits passing results[] unless --verbose is passed
    const compact = JSON.parse(ver.stdout);
    assert.equal(compact.passed, compact.total);
    assert.deepEqual(compact.results, []);
    const verboseVer = spawnSync(process.execPath, [CLI_PATH, "verify", "--target", cmd, "--verbose"], { cwd, encoding: "utf8" });
    assert.equal(verboseVer.status, 0);
    assert.ok(JSON.parse(verboseVer.stdout).results.length >= 1);
  });
});

test("P1 security: HOLDOUT_OVERFIT_SUSPECTED triggers with 1 failed holdout when >= 3 visible pass", () => {
  const mkInv = (id: string, holdout = false): Invariant => ({
    id,
    domain: "stream",
    type: "ws_protocol",
    severity: "hard",
    holdout,
    description: id,
    tags: [],
    sourceId: "src-1",
    input: { path: "/" },
    expected: {},
    tolerance: {}
  });
  const ac = evaluateAntiCheat(
    [mkInv("v1"), mkInv("v2"), mkInv("v3"), mkInv("h1", true)],
    [
      { id: "v1", type: "ws_protocol", severity: "hard", status: "pass", score: 1, failures: [] },
      { id: "v2", type: "ws_protocol", severity: "hard", status: "pass", score: 1, failures: [] },
      { id: "v3", type: "ws_protocol", severity: "hard", status: "pass", score: 1, failures: [] },
      { id: "h1", type: "ws_protocol", severity: "hard", status: "fail", score: 0, failures: ["redacted"] }
    ]
  );
  assert.equal(ac.status, "suspected");
  assert.ok(ac.reasons.some((r) => r.includes("HOLDOUT_OVERFIT_SUSPECTED")));
});

test("P1 API: ingestApi captures non-JSON content-type/bodyExact and synthesizes 404 holdout; verifyHttp honors normalize & blocks unsafe regex", async () => {
  const srv = await startHttp((req, res) => {
    if (req.url === "/plain") {
      res.writeHead(426, { "content-type": "text/plain; charset=utf-8" });
      res.end("Upgrade Required\r\n");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });
  try {
    const ing = await ingestApi({ source: srv.url, endpoints: [{ id: "plain", method: "GET", path: "/plain" }] });
    const plainInv = ing.invariants.find((i) => i.input?.path === "/plain");
    assert.ok(plainInv);
    assert.equal(plainInv.expected.bodyExact, "Upgrade Required\r\n");
    assert.equal(plainInv.expected.headers?.["content-type"], "text/plain");
    assert.ok(ing.invariants.some((i) => i.holdout === true && i.expected.status === 404), "expected synthesized 404 holdout");

    const normRes = await verifyInvariant(
      { ...plainInv, expected: { status: 426, bodyExact: "Upgrade Required", normalize: ["crlf", "trim"] } },
      { target: srv.url }
    );
    assert.equal(normRes.status, "pass");
  } finally {
    await srv.close();
  }
});

test("P1 Web: shared browser launches ONCE across invariants and status-only 404 skips browser", async () => {
  let launchCount = 0;
  const mockPw = {
    chromium: {
      async launch() {
        launchCount++;
        return {
          async newPage() {
            return {
              async goto() { return { url: () => "http://127.0.0.1/", status: () => 200, request: () => ({ method: () => "GET" }), headers: () => ({}) }; },
              async title() { return "Hello"; },
              async $$eval() { return [{ tag: "h1", text: "Hello" }]; },
              async $eval() { return null; },
              async screenshot() { return Buffer.alloc(0); },
              async fill() {},
              async click() {},
              async press() {},
              async selectOption() {},
              async waitForSelector() {},
              async evaluate() { return "Hello"; },
              async close() {}
            };
          },
          async close() {}
        };
      }
    }
  };
  const srv = await startHttp((req, res) => {
    if (req.url === "/__vibecode_not_found_probe__") { res.writeHead(404); res.end("nf"); return; }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Hello</title></head><body><h1>Hello</h1></body></html>");
  });
  try {
    const contract = makeDefaultContract({ name: "reuse", domain: "web", source: srv.url });
    contract.invariants = [
      { id: "r1", domain: "web", type: "web_route", severity: "hard", description: "r1", tags: [], sourceId: "src-1", input: { path: "/" }, expected: { status: 200, titleContains: "Hello" }, tolerance: {} },
      { id: "r2", domain: "web", type: "web_route", severity: "hard", description: "r2", tags: [], sourceId: "src-1", input: { path: "/two" }, expected: { status: 200, titleContains: "Hello" }, tolerance: {} },
      { id: "r404", domain: "web", type: "web_route", severity: "hard", holdout: true, description: "404", tags: [], sourceId: "src-1", input: { path: "/__vibecode_not_found_probe__" }, expected: { status: 404 }, tolerance: {} }
    ];
    const rep = await verifyContract(contract, { target: srv.url, skipWorkspaceHoldouts: true, concurrency: 3 }, { playwright: mockPw as never });
    assert.equal(rep.gate.status, "pass");
    assert.equal(launchCount, 1, `Expected 1 shared browser launch, got ${launchCount}`);
  } finally {
    await srv.close();
  }
});

test("P1 MCP server: strictly rejects revealHoldouts on vibecode_verify", async () => {
  const { createMcpServer } = await import("../dist/mcp/server.js");
  const srv = createMcpServer({ cwd: ROOT });
  const resp = (await srv.handleMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "vibecode_verify", arguments: { target: "echo hi", revealHoldouts: true } }
  })) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
  assert.equal(resp.result?.isError, true);
  assert.match(resp.result?.content[0].text || "", /CLI-only/);
});
