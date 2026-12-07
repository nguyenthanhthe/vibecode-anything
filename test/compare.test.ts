import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encodePng } from "../dist/core/png.js";
import * as sdk from "../dist/index.js";
import {
  VALID_COMPARE_NORMALIZE_MODES,
  VibecodeError,
  applyNormalizeModesToInvariants,
  compareLiveTargets,
  formatPrettyCompare,
  parseNormalizeModes,
  readContract,
  readHoldouts,
  type CompareDeps,
  type CompareOptions,
  type CompareResult,
  type CompareSummary,
  type FormatPrettyCompareOptions,
  type Invariant,
  type NormalizeMode
} from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli.js");
const ANSI_RE = /\x1b\[[0-9;]*m/;

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runCliAsync(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {},
  timeoutMs = 30_000
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `CLI timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`
        )
      );
    }, timeoutMs);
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
    child.on("close", (code) => {
      clearTimeout(timer);
      let json: Record<string, unknown> | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

async function startLoopbackServer(
  handler: http.RequestListener
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to resolve loopback server address");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}

function startMcpStdio(cwd: string, vaultDir: string) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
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
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 90_000);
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

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
  }

  return { request, notify, close };
}

function makeSolidPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number]
): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return encodePng({ width, height, data });
}

test("Cycle 4 public compare exports exist on dist/index.js and dist/index.d.ts", () => {
  assert.equal(VALID_COMPARE_NORMALIZE_MODES instanceof Set, true);
  assert.deepEqual([...VALID_COMPARE_NORMALIZE_MODES], ["crlf", "ansi", "timestamps", "paths", "trim", "ids", "uuids"]);
  assert.equal(typeof sdk.parseNormalizeModes, "function");
  assert.equal(typeof sdk.applyNormalizeModesToInvariants, "function");
  assert.equal(typeof sdk.compareLiveTargets, "function");
  assert.equal(typeof sdk.formatPrettyCompare, "function");

  const dts = fs.readFileSync(path.join(ROOT, "dist", "index.d.ts"), "utf8");
  for (const sym of [
    "VALID_COMPARE_NORMALIZE_MODES",
    "parseNormalizeModes",
    "applyNormalizeModesToInvariants",
    "compareLiveTargets",
    "formatPrettyCompare",
    "CompareOptions",
    "CompareSummary",
    "CompareResult",
    "CompareDeps",
    "FormatPrettyCompareOptions"
  ]) {
    assert.ok(dts.includes(sym), `dist/index.d.ts missing export ${sym}`);
  }

  // Compile-time type checks for exported Cycle 4 interfaces
  const _optsCheck: CompareOptions = { ref: "a", target: "b", normalize: ["trim"] };
  const _depsCheck: CompareDeps = {};
  const _fmtCheck: FormatPrettyCompareOptions = { color: false, maxDiffLines: 10 };
  const _summaryCheck: CompareSummary = {
    total: 1,
    visible: 1,
    holdouts: 0,
    passed: 1,
    failed: 0,
    warned: 0,
    skipped: 0,
    parity: 1,
    compositeScore: 1
  };
  const _resultCheck: CompareResult = {
    ok: true,
    command: "compare",
    domain: "cli",
    ref: "a",
    target: "b",
    saved: false,
    normalize: ["trim"],
    durationMs: 1,
    summary: _summaryCheck,
    gate: { passed: true, status: "pass", exitCode: 0, reasons: [] },
    nextAction: "none",
    warnings: [],
    results: []
  };
  assert.ok(_optsCheck && _depsCheck && _fmtCheck && _resultCheck);
});

test("parseNormalizeModes parses, deduplicates, and rejects invalid inputs", () => {
  assert.deepEqual(parseNormalizeModes(undefined), []);
  assert.deepEqual(
    parseNormalizeModes("crlf, ansi , timestamps, paths, trim, ansi"),
    ["crlf", "ansi", "timestamps", "paths", "trim"]
  );
  assert.deepEqual(
    parseNormalizeModes(["trim,crlf", "paths", "crlf"]),
    ["trim", "crlf", "paths"]
  );

  for (const bad of ["", "   ", "crlf,,ansi", "crlf,", "unknown", ["crlf", ""], ["bogus"]]) {
    assert.throws(
      () => parseNormalizeModes(bad),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }
  assert.throws(
    () => parseNormalizeModes([123 as unknown as string]),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
});

test("applyNormalizeModesToInvariants clones without mutation, merges CLI modes, and prunes nested http jsonSubset timestamps", () => {
  const allModes: NormalizeMode[] = ["crlf", "ansi", "timestamps", "paths", "trim"];
  const original: Invariant[] = [
    {
      id: "inv-cli-1",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI stdout",
      input: { args: ["--run"] },
      expected: {
        exitCode: 0,
        stdoutExact: "ok\n",
        normalize: ["trim"]
      },
      tags: ["cli"],
      tolerance: {}
    },
    {
      id: "inv-http-nested",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Nested timestamps in jsonSubset without pre-existing jsonSchema",
      input: { method: "GET", path: "/orders" },
      expected: {
        status: 200,
        jsonSubset: {
          service: "orders",
          createdAt: "2026-12-06T10:00:00.123Z",
          epochMs: 1733479200000,
          epochMsStr: "1733479200000",
          meta: {
            updatedAt: "2026-12-06 10:05:00+02:00",
            version: 2
          },
          items: [
            { id: "ord-1", ts: "2026-12-06T09:00:00Z", qty: 3 },
            "plain-tag",
            42
          ]
        }
      },
      tags: ["api"],
      tolerance: {}
    },
    {
      id: "inv-http-all-ts",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Only top-level timestamp keys",
      input: { method: "GET", path: "/time" },
      expected: {
        status: 200,
        jsonSubset: {
          now: "2026-12-06T10:00:00Z",
          ms: 1733479200000
        }
      },
      tags: ["api"],
      tolerance: {}
    },
    {
      id: "inv-http-bodyexact",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "bodyExact untouched",
      input: { method: "GET", path: "/raw" },
      expected: {
        status: 200,
        bodyExact: "2026-12-06T10:00:00Z"
      },
      tags: ["api"],
      tolerance: {}
    },
    {
      id: "inv-web-route",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "web_route untouched",
      input: { path: "/" },
      expected: { status: 200 },
      tags: ["web"],
      tolerance: {}
    },
    {
      id: "inv-http-workflow",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "http_workflow untouched",
      input: { steps: [] },
      expected: {},
      tags: ["api"],
      tolerance: {}
    },
    {
      id: "inv-http-stream",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "http_stream untouched",
      input: { method: "GET", path: "/events" },
      expected: { status: 200 },
      tags: ["api"],
      tolerance: {}
    }
  ];

  const snapshotBefore = JSON.stringify(original);
  const transformed = applyNormalizeModesToInvariants(original, allModes);

  // Input invariants are never mutated
  assert.equal(JSON.stringify(original), snapshotBefore);
  assert.notEqual(transformed, original);

  // Command invariant merges modes preserving existing order & deduplicating
  assert.deepEqual(transformed[0].expected?.normalize, [
    "trim",
    "crlf",
    "ansi",
    "timestamps",
    "paths"
  ]);

  // HTTP nested jsonSubset prunes timestamps and synthesizes minimal jsonSchema
  const httpNested = transformed[1].expected!;
  assert.deepEqual(httpNested.jsonSchema, {
    type: "object",
    required: ["service", "createdAt", "epochMs", "epochMsStr", "meta", "items"]
  });
  assert.deepEqual(httpNested.jsonSubset, {
    service: "orders",
    meta: { version: 2 },
    items: [{ id: "ord-1", qty: 3 }, "plain-tag", 42]
  });

  // HTTP all-timestamps deletes jsonSubset while keeping synthesized required schema
  const httpAllTs = transformed[2].expected!;
  assert.deepEqual(httpAllTs.jsonSchema, { type: "object", required: ["now", "ms"] });
  assert.equal("jsonSubset" in httpAllTs, false);

  // bodyExact receives normalize modes so --normalize applies to text/plain HTTP responses; web_route & http_workflow remain untouched
  assert.equal(transformed[3].expected?.bodyExact, "2026-12-06T10:00:00Z");
  assert.deepEqual(transformed[3].expected?.normalize, allModes);
  assert.equal(transformed[4].expected?.normalize, undefined);
  assert.equal(transformed[5].expected?.normalize, undefined);
  assert.equal(transformed[6].expected?.normalize, undefined);
});

test("compareLiveTargets & dist/cli.js compare: CLI A/B match, mismatch, --normalize, and zero .vibecode residue", async () => {
  const workDir = makeTempDir("vibecode-compare-cli-");
  const vaultDir = makeTempDir("vibecode-compare-vault-");
  try {
    const refScript = path.join(workDir, "ref-cli.mjs");
    const noisyMatchScript = path.join(workDir, "cand-noisy-match.mjs");
    const brokenScript = path.join(workDir, "cand-broken.mjs");

    fs.writeFileSync(
      refScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: tool [--report]"); process.exit(0); }
if (arg === "--report") {
  process.stdout.write("2026-12-06T08:00:00.000Z run=1733472000000 path=C:/work/out.json\\nstatus=OK\\n");
  process.exit(0);
}
process.exit(2);
`,
      "utf8"
    );

    fs.writeFileSync(
      noisyMatchScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: tool [--report]"); process.exit(0); }
if (arg === "--report") {
  process.stdout.write("  \\x1b[32m2026-12-06T12:34:56.789Z\\x1b[0m run=1733488496789 path=C:\\\\work\\\\out.json\\r\\nstatus=OK   \\r\\n");
  process.exit(0);
}
process.exit(2);
`,
      "utf8"
    );

    fs.writeFileSync(
      brokenScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: tool [--report]"); process.exit(0); }
if (arg === "--report") {
  process.stdout.write("status=BROKEN\\n");
  process.exit(0);
}
process.exit(2);
`,
      "utf8"
    );

    const refCmd = `"${process.execPath}" "${refScript}"`;
    const noisyCmd = `"${process.execPath}" "${noisyMatchScript}"`;
    const brokenCmd = `"${process.execPath}" "${brokenScript}"`;

    // Without --normalize, noisy drift fails (exit 1) and leaves zero .vibecode/
    const unnormRes = await runCliAsync(
      ["compare", "--ref", refCmd, "--target", noisyCmd, "--probe", "--report"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(unnormRes.status, 1, `Expected unnormalized drift to fail:\n${unnormRes.stdout}`);
    assert.equal(unnormRes.json?.ok, false);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // With --normalize crlf,ansi,timestamps,paths,trim, drift passes (exit 0, parity=1)
    const normRes = await runCliAsync(
      [
        "compare",
        "--ref",
        refCmd,
        "--target",
        noisyCmd,
        "--probe",
        "--report",
        "--normalize",
        "crlf,ansi,timestamps,paths,trim"
      ],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(normRes.status, 0, `Expected normalized CLI compare to pass:\n${normRes.stdout}\n${normRes.stderr}`);
    assert.equal(normRes.json?.ok, true);
    assert.equal(normRes.json?.saved, false);
    assert.deepEqual(normRes.json?.normalize, ["crlf", "ansi", "timestamps", "paths", "trim"]);
    assert.equal((normRes.json?.summary as { parity?: number })?.parity, 1);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // Mismatch returns exit 1 with repro and zero .vibecode/ residue
    const failRes = await runCliAsync(
      ["compare", "--ref", refCmd, "--target", brokenCmd, "--probe", "--report"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(failRes.status, 1);
    assert.equal(failRes.json?.ok, false);
    const failResults = failRes.json?.results as Array<{ status?: string; repro?: string }>;
    assert.ok(failResults.some((r) => r.status === "fail" && typeof r.repro === "string" && r.repro.includes("compare")));
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // SDK compareLiveTargets --target-map formats CompareResult.target cleanly
    const mapSdkRes = await compareLiveTargets({
      ref: refCmd,
      targets: { cli: noisyCmd },
      domain: "cli",
      cwd: workDir,
      probes: ["--report"],
      normalize: ["crlf", "ansi", "timestamps", "paths", "trim"]
    });
    assert.equal(mapSdkRes.ok, true);
    assert.equal(mapSdkRes.target, `cli=${noisyCmd}`);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // CLI --target-map formats CompareResult.target cleanly
    const mapCliRes = await runCliAsync(
      [
        "compare",
        "--ref",
        refCmd,
        "--target-map",
        `cli=${noisyCmd}`,
        "--domain",
        "cli",
        "--probe",
        "--report",
        "--normalize",
        "crlf,ansi,timestamps,paths,trim"
      ],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(mapCliRes.status, 0, mapCliRes.stderr);
    assert.equal(mapCliRes.json?.target, `cli=${noisyCmd}`);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);
  } finally {
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});

test("dist/cli.js compare: live HTTP A/B with --normalize timestamps, --serve, --wait-on, and inferWaitOnUrl from candidate", async () => {
  const workDir = makeTempDir("vibecode-compare-http-");
  const vaultDir = makeTempDir("vibecode-compare-http-vault-");
  const refServer = await startLoopbackServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.end(
      JSON.stringify({
        service: "orders-api",
        generatedAt: "2026-12-06T08:00:00.000Z",
        meta: { epochMs: 1733472000000, region: "us-east" },
        items: [{ id: "ord-1", updatedAt: "2026-12-06T08:00:00Z", total: 42 }]
      })
    );
  });

  try {
    const candServerScript = path.join(workDir, "cand-server.mjs");
    fs.writeFileSync(
      candServerScript,
      `import http from "node:http";
const port = Number(process.argv[2]);
const delayMs = Number(process.argv[3] || "0");
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  res.writeHead(200, { "content-type": "application/json" });
  if (url.pathname === "/health") {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.end(JSON.stringify({
    service: "orders-api",
    generatedAt: "2026-12-06T12:30:00.999Z",
    meta: { epochMs: 1733488200999, region: "us-east" },
    items: [{ id: "ord-1", updatedAt: "2026-12-06T12:30:00Z", total: 42 }]
  }));
});
setTimeout(() => {
  server.listen(port, "127.0.0.1");
}, delayMs);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 150).unref();
  });
}
`,
      "utf8"
    );

    // 1. Explicit --serve + --wait-on with JSON timestamp drift normalized
    const candPort1 = await allocateEphemeralPort();
    const res1 = await runCliAsync(
      [
        "compare",
        "--domain",
        "api",
        "--ref",
        `${refServer.url}/orders`,
        "--target",
        `http://127.0.0.1:${candPort1}`,
        "--serve",
        `"${process.execPath}" "${candServerScript}" ${candPort1} 50`,
        "--wait-on",
        `http://127.0.0.1:${candPort1}/health`,
        "--serve-timeout",
        "8000",
        "--normalize",
        "timestamps"
      ],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(res1.status, 0, `HTTP --serve + --wait-on compare failed:\n${res1.stdout}\n${res1.stderr}`);
    assert.equal(res1.json?.ok, true);
    assert.equal((res1.json?.summary as { parity?: number })?.parity, 1);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // 2. inferWaitOnUrl uses candidate target (NOT --ref): omit --wait-on while candidate starts after 180ms
    const candPort2 = await allocateEphemeralPort();
    const res2 = await runCliAsync(
      [
        "compare",
        "--domain",
        "api",
        "--ref",
        `${refServer.url}/orders`,
        "--target",
        `http://127.0.0.1:${candPort2}`,
        "--serve",
        `"${process.execPath}" "${candServerScript}" ${candPort2} 180`,
        "--serve-timeout",
        "8000",
        "--normalize",
        "timestamps"
      ],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(res2.status, 0, `HTTP inferred wait-on compare failed:\n${res2.stdout}\n${res2.stderr}`);
    assert.equal(res2.json?.ok, true);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);
  } finally {
    await refServer.close();
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});

test("compareLiveTargets & dist/cli.js compare: removed image domain fails cleanly with zero residue", async () => {
  const workDir = makeTempDir("vibecode-compare-img-");
  const vaultDir = makeTempDir("vibecode-compare-img-vault-");
  try {
    const refPng = path.join(workDir, "ref.png");
    const samePng = path.join(workDir, "same.png");
    fs.writeFileSync(refPng, makeSolidPng(24, 24, [40, 120, 220, 255]));
    fs.writeFileSync(samePng, makeSolidPng(24, 24, [40, 120, 220, 255]));

    const res = await runCliAsync(
      ["compare", "--domain", "image", "--ref", "ref.png", "--target", samePng, "--strict"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(res.status, 2);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);
  } finally {
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});

test("dist/cli.js compare --save graduates into .vibecode artifacts + vault holdouts and passes verify --strict", async () => {
  const workDir = makeTempDir("vibecode-compare-save-");
  const vaultDir = makeTempDir("vibecode-compare-save-vault-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    const refScript = path.join(workDir, "ref.mjs");
    const candScript = path.join(workDir, "cand.mjs");
    fs.writeFileSync(
      refScript,
      `const arg = process.argv[2] || "";
if (arg === "--help") { console.log("Usage: demo [--sum]"); process.exit(0); }
if (arg === "--version") { console.log("2.0.0"); process.exit(0); }
if (arg === "--sum") { console.log("42"); process.exit(0); }
console.error("unknown flag");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(candScript, fs.readFileSync(refScript, "utf8"), "utf8");

    const refCmd = `"${process.execPath}" "${refScript}"`;
    const candCmd = `"${process.execPath}" "${candScript}"`;

    const saveRes = await runCliAsync(
      ["compare", "--ref", refCmd, "--target", candCmd, "--probe", "--sum", "--save"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(saveRes.status, 0, `compare --save failed:\n${saveRes.stdout}\n${saveRes.stderr}`);
    assert.equal(saveRes.json?.ok, true);
    assert.equal(saveRes.json?.saved, true);

    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");
    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const reportHtmlPath = path.join(workDir, ".vibecode", "report.html");
    for (const file of [contractPath, specPath, lastReportPath]) {
      assert.equal(fs.existsSync(file), true, `Missing saved artifact: ${file}`);
    }
    assert.equal(fs.existsSync(reportHtmlPath), false, "v0.6 must not generate report.html");

    const contract = readContract(workDir);
    const holdouts = readHoldouts(workDir);
    assert.ok(contract.invariants.length >= 1, "expected visible invariants");
    assert.ok(holdouts.length >= 1, "expected partitioned vault holdouts");

    // Without --force, second --save exits 2
    const conflictRes = await runCliAsync(
      ["compare", "--ref", refCmd, "--target", candCmd, "--probe", "--sum", "--save"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(conflictRes.status, 2);

    // --save --force overwrites cleanly
    const overwriteRes = await runCliAsync(
      ["compare", "--ref", refCmd, "--target", candCmd, "--probe", "--sum", "--save", "--force"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(overwriteRes.status, 0, overwriteRes.stderr);

    // Follow-up verify --strict passes against saved contract + vault holdouts
    const verifyRes = await runCliAsync(
      ["verify", "--target", candCmd, "--strict"],
      workDir,
      { VIBECODE_VAULT_DIR: vaultDir }
    );
    assert.equal(verifyRes.status, 0, `verify --strict failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
    assert.equal((verifyRes.json?.gate as { passed?: boolean })?.passed, true);
    assert.equal((verifyRes.json?.hard as { parity?: number })?.parity, 1);
  } finally {
    if (prevVault === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prevVault;
    }
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});

test("formatPrettyCompare formats pass/fail, diff snippets, repro, saved paths, and strips ANSI escapes", () => {
  const passResult: CompareResult = {
    ok: true,
    command: "compare",
    domain: "cli",
    ref: "node ref.mjs",
    target: "node cand.mjs",
    saved: true,
    contractPath: ".vibecode/contract.json",
    specPath: ".vibecode/SPEC.md",    normalize: ["crlf", "timestamps"],
    durationMs: 25,
    summary: {
      total: 1,
      visible: 1,
      holdouts: 0,
      passed: 1,
      failed: 0,
      warned: 0,
      skipped: 0,
      parity: 1,
      compositeScore: 1
    },
    gate: { passed: true, status: "pass", exitCode: 0, reasons: [] },
    nextAction: "none",
    warnings: [],
    results: [
      {
        id: "inv-cli-1",
        type: "command",
        severity: "hard",
        status: "pass",
        score: 1,
        failures: [],
        metrics: {}
      }
    ]
  };

  const passPretty = formatPrettyCompare(passResult, { color: false });
  assert.equal(ANSI_RE.test(passPretty), false);
  assert.match(passPretty, /\[PASS\] vibecode-anything compare \[cli\]/);
  assert.match(passPretty, /Normalize:\s+crlf, timestamps/);
  assert.match(passPretty, /Contract:\s+\.vibecode\/contract\.json/);
  assert.match(passPretty, /Spec:\s+\.vibecode\/SPEC\.md/);
  assert.equal(passPretty.includes("report.html"), false);

  const failResult: CompareResult = {
    ok: false,
    command: "compare",
    domain: "cli",
    ref: "node ref.mjs",
    target: "\x1b[31mnode cand.mjs\x1b[0m",
    saved: false,
    normalize: [],
    durationMs: 18,
    summary: {
      total: 1,
      visible: 1,
      holdouts: 0,
      passed: 0,
      failed: 1,
      warned: 0,
      skipped: 0,
      parity: 0,
      compositeScore: 0
    },
    gate: { passed: false, status: "fail", exitCode: 1, reasons: ["1 hard invariant failed"] },
    nextAction: "fix_hard_invariants_first",
    warnings: [],
    results: [
      {
        id: "inv-cli-1",
        type: "command",
        severity: "hard",
        status: "fail",
        score: 0,
        failures: ["\x1b[31mstdout differs from golden\x1b[0m"],
        repro: 'vibecode-anything compare --ref "node ref.mjs" --target "node cand.mjs" --domain cli',
        diff: {
          goldenStdout: {
            unified: "--- expected\n+++ actual\n@@ -1 +1 @@\n-hello\n+\x1b[31mworld\x1b[0m"
          }
        },
        metrics: {}
      }
    ]
  };

  const failPretty = formatPrettyCompare(failResult, { color: false, maxDiffLines: 10 });
  assert.equal(ANSI_RE.test(failPretty), false);
  assert.match(failPretty, /\[FAIL\] vibecode-anything compare \[cli\]/);
  assert.match(failPretty, /repro:\s+vibecode-anything compare --ref "node ref\.mjs"/);
  assert.match(failPretty, /Unified Diff:/);
  assert.match(failPretty, /-hello/);
  assert.match(failPretty, /\+world/);
});

test("stdio MCP vibecode_compare runs ephemeral compare, reports mismatches, and graduates with save=true", async () => {
  const workDir = makeTempDir("vibecode-compare-mcp-");
  const vaultDir = makeTempDir("vibecode-compare-mcp-vault-");
  try {
    const refScript = path.join(workDir, "ref.mjs");
    const matchScript = path.join(workDir, "match.mjs");
    const failScript = path.join(workDir, "fail.mjs");

    fs.writeFileSync(
      refScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: mcp-demo [--check]"); process.exit(0); }
if (arg === "--check") { console.log("2026-12-06T08:00:00Z status=OK"); process.exit(0); }
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      matchScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: mcp-demo [--check]"); process.exit(0); }
if (arg === "--check") { process.stdout.write("2026-12-06T12:00:00Z status=OK\\r\\n"); process.exit(0); }
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      failScript,
      `const arg = process.argv[2] || "";
if (arg === "--version") { console.log("1.0.0"); process.exit(0); }
if (arg === "--help") { console.log("Usage: mcp-demo [--check]"); process.exit(0); }
if (arg === "--check") { console.log("status=FAIL"); process.exit(0); }
process.exit(2);
`,
      "utf8"
    );

    const refCmd = `"${process.execPath}" "${refScript}"`;
    const matchCmd = `"${process.execPath}" "${matchScript}"`;
    const failCmd = `"${process.execPath}" "${failScript}"`;

    const mcp = startMcpStdio(workDir, vaultDir);
    try {
      const initRes = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "compare-test", version: "1.0.0" }
      });
      assert.equal(initRes.jsonrpc, "2.0");
      mcp.notify("notifications/initialized");

      const listRes = await mcp.request("tools/list", {});
      const tools = (listRes.result as { tools?: Array<{ name?: string }> })?.tools || [];
      assert.ok(tools.some((t) => t.name === "vibecode_compare"));

      const parseMcp = <T>(resp: { result?: unknown }): T =>
        JSON.parse(((resp.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) || "{}") as T;

      // 1. Ephemeral MCP compare pass with normalize
      const passCall = await mcp.request("tools/call", {
        name: "vibecode_compare",
        arguments: {
          ref: refCmd,
          target: matchCmd,
          probes: ["--check"],
          normalize: ["crlf", "timestamps"]
        }
      });
      assert.equal((passCall.result as { structuredContent?: unknown })?.structuredContent, undefined);
      const passData = parseMcp<CompareResult>(passCall);
      assert.equal(passData?.ok, true);
      assert.equal(passData?.saved, false);
      assert.equal(passData?.summary.parity, 1);
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

      // 2. Ephemeral MCP compare fail
      const failCall = await mcp.request("tools/call", {
        name: "vibecode_compare",
        arguments: {
          ref: refCmd,
          target: failCmd,
          probes: ["--check"]
        }
      });
      const failData = parseMcp<CompareResult>(failCall);
      assert.equal(failData?.ok, false);
      assert.equal(failData?.gate.status, "fail");
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

      // 3. Graduated MCP compare with save=true -> vibecode_verify passes
      const saveCall = await mcp.request("tools/call", {
        name: "vibecode_compare",
        arguments: {
          ref: refCmd,
          target: matchCmd,
          probes: ["--check"],
          normalize: ["crlf", "timestamps"],
          save: true
        }
      });
      const saveData = parseMcp<CompareResult>(saveCall);
      assert.equal(saveData?.ok, true);
      assert.equal(saveData?.saved, true);
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "contract.json")), true);

      const verifyCall = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: matchCmd, strict: true }
      });
      const verifyData = parseMcp<{ gate?: { passed?: boolean } }>(verifyCall);
      assert.equal(verifyData?.gate?.passed, true);
    } finally {
      await mcp.close();
    }
  } finally {
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});
