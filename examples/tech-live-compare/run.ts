#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readContract, readHoldouts } from "../../dist/index.js";

interface CompareJson {
  ok?: boolean;
  command?: string;
  saved?: boolean;
  summary?: {
    total?: number;
    visible?: number;
    holdouts?: number;
    passed?: number;
    failed?: number;
    parity?: number;
  };
  gate?: {
    passed?: boolean;
    status?: string;
    exitCode?: number;
  };
  hard?: {
    passed?: number;
    total?: number;
    parity?: number;
  };
  contractPath?: string;
  specPath?: string;
  reportHtmlPath?: string;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CompareJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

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

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: CompareJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CompareJson) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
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
      }, 30_000);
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-live-compare-"));
const ephemeralDir = path.join(tempRoot, "ephemeral");
const saveDir = path.join(tempRoot, "saved");
const mcpDir = path.join(tempRoot, "mcp");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(ephemeralDir, { recursive: true });
fs.mkdirSync(saveDir, { recursive: true });
fs.mkdirSync(mcpDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // Build reference & candidate CLI scripts inside tempRoot
  const refCli = path.join(tempRoot, "ref-cli.mjs");
  const noisyCandCli = path.join(tempRoot, "cand-noisy-cli.mjs");
  const brokenCandCli = path.join(tempRoot, "cand-broken-cli.mjs");

  fs.writeFileSync(
    refCli,
    `const arg = process.argv[2] || "";
if (arg === "--help") { console.log("Usage: report-cli [--summary]"); process.exit(0); }
if (arg === "--version") { console.log("1.2.0"); process.exit(0); }
if (arg === "--summary") {
  process.stdout.write("2026-12-06T08:00:00.000Z jobs=3 status=READY\\n");
  process.exit(0);
}
console.error("unknown option");
process.exit(2);
`,
    "utf8"
  );

  fs.writeFileSync(
    noisyCandCli,
    `const arg = process.argv[2] || "";
if (arg === "--help") { console.log("Usage: report-cli [--summary]"); process.exit(0); }
if (arg === "--version") { console.log("1.2.0"); process.exit(0); }
if (arg === "--summary") {
  process.stdout.write("  \\x1b[36m2026-12-06T12:45:10.500Z\\x1b[0m jobs=3 status=READY   \\r\\n");
  process.exit(0);
}
console.error("unknown option");
process.exit(2);
`,
    "utf8"
  );

  fs.writeFileSync(
    brokenCandCli,
    `const arg = process.argv[2] || "";
if (arg === "--help") { console.log("Usage: report-cli [--summary]"); process.exit(0); }
if (arg === "--version") { console.log("1.2.0"); process.exit(0); }
if (arg === "--summary") {
  process.stdout.write("jobs=0 status=DRIFTED\\n");
  process.exit(0);
}
console.error("unknown option");
process.exit(2);
`,
    "utf8"
  );

  const refCmd = `"${process.execPath}" "${refCli}"`;
  const noisyCandCmd = `"${process.execPath}" "${noisyCandCli}"`;
  const brokenCandCmd = `"${process.execPath}" "${brokenCandCli}"`;

  // 1. Ephemeral CLI A/B compare with timestamp/CRLF/ANSI drift + --normalize -> exit 0, zero .vibecode/
  const cliPass = await runVibecode(
    [
      "compare",
      "--ref",
      refCmd,
      "--target",
      noisyCandCmd,
      "--probe",
      "--summary",
      "--normalize",
      "crlf,ansi,timestamps,trim"
    ],
    ephemeralDir,
    vaultDir
  );
  assert.equal(cliPass.status, 0, `CLI compare failed:\n${cliPass.stdout}\n${cliPass.stderr}`);
  assert.equal(cliPass.json?.ok, true);
  assert.equal(cliPass.json?.saved, false);
  assert.equal(cliPass.json?.summary?.parity, 1);
  assert.equal(fs.existsSync(path.join(ephemeralDir, ".vibecode")), false);
  console.log(
    "1. ephemeral cli compare (--normalize crlf,ansi,timestamps,trim) -> exit 0 (parity=1, zero .vibecode/ residue)"
  );

  // 2. Ephemeral CLI mismatch -> exit 1, zero .vibecode/
  const cliFail = await runVibecode(
    ["compare", "--ref", refCmd, "--target", brokenCandCmd, "--probe", "--summary"],
    ephemeralDir,
    vaultDir
  );
  assert.equal(cliFail.status, 1, `Expected CLI mismatch to exit 1, got ${cliFail.status}`);
  assert.equal(cliFail.json?.ok, false);
  assert.equal(cliFail.json?.gate?.status, "fail");
  assert.equal(fs.existsSync(path.join(ephemeralDir, ".vibecode")), false);
  console.log("2. ephemeral cli mismatch -> exit 1 (gate=fail, zero .vibecode/ residue)");

  // 3. Live HTTP A/B compare using --serve + --wait-on against loopback reference & candidate servers
  const refServer = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.end(
      JSON.stringify({
        service: "billing",
        generatedAt: "2026-12-06T08:00:00.000Z",
        meta: { epochMs: 1733472000000, currency: "USD" },
        lines: [{ sku: "PRO", updatedAt: "2026-12-06T08:00:00Z", amount: 99 }]
      })
    );
  });
  await new Promise<void>((resolve, reject) => {
    refServer.once("error", reject);
    refServer.listen(0, "127.0.0.1", () => resolve());
  });
  const refAddr = refServer.address();
  assert.ok(refAddr && typeof refAddr !== "string");

  try {
    const candServerScript = path.join(tempRoot, "cand-http-server.mjs");
    fs.writeFileSync(
      candServerScript,
      `import http from "node:http";
const port = Number(process.argv[2]);
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  res.writeHead(200, { "content-type": "application/json" });
  if (url.pathname === "/health") {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.end(JSON.stringify({
    service: "billing",
    generatedAt: "2026-12-06T14:22:33.777Z",
    meta: { epochMs: 1733494953777, currency: "USD" },
    lines: [{ sku: "PRO", updatedAt: "2026-12-06T14:22:33Z", amount: 99 }]
  }));
});
server.listen(port, "127.0.0.1");
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 150).unref();
  });
}
`,
      "utf8"
    );

    const candPort = await allocateEphemeralPort();
    const httpRes = await runVibecode(
      [
        "compare",
        "--domain",
        "api",
        "--ref",
        `http://127.0.0.1:${refAddr.port}/invoice`,
        "--target",
        `http://127.0.0.1:${candPort}`,
        "--serve",
        `"${process.execPath}" "${candServerScript}" ${candPort}`,
        "--wait-on",
        `http://127.0.0.1:${candPort}/health`,
        "--serve-timeout",
        "8000",
        "--normalize",
        "timestamps"
      ],
      ephemeralDir,
      vaultDir
    );
    assert.equal(httpRes.status, 0, `HTTP live compare failed:\n${httpRes.stdout}\n${httpRes.stderr}`);
    assert.equal(httpRes.json?.ok, true);
    assert.equal(httpRes.json?.summary?.parity, 1);
    assert.equal(fs.existsSync(path.join(ephemeralDir, ".vibecode")), false);
    console.log(
      "3. live http compare (--serve + --wait-on + --normalize timestamps) -> exit 0 (parity=1, zero .vibecode/ residue)"
    );
  } finally {
    await new Promise<void>((resolve) => refServer.close(() => resolve()));
  }

  // 4. --save graduation creating .vibecode/contract.json, SPEC.md, last-report.json, report.html -> verify --strict
  const saveRes = await runVibecode(
    [
      "compare",
      "--ref",
      refCmd,
      "--target",
      noisyCandCmd,
      "--probe",
      "--summary",
      "--normalize",
      "crlf,ansi,timestamps,trim",
      "--save"
    ],
    saveDir,
    vaultDir
  );
  assert.equal(saveRes.status, 0, `compare --save failed:\n${saveRes.stdout}\n${saveRes.stderr}`);
  assert.equal(saveRes.json?.ok, true);
  assert.equal(saveRes.json?.saved, true);

  for (const rel of ["contract.json", "SPEC.md", "last-report.json", "report.html"]) {
    assert.equal(
      fs.existsSync(path.join(saveDir, ".vibecode", rel)),
      true,
      `missing .vibecode/${rel}`
    );
  }
  const savedContract = readContract(saveDir);
  const savedHoldouts = readHoldouts(saveDir);
  assert.ok(savedContract.invariants.length >= 1);
  assert.ok(savedHoldouts.length >= 1);

  const verifyRes = await runVibecode(["verify", "--target", noisyCandCmd, "--strict"], saveDir, vaultDir);
  assert.equal(verifyRes.status, 0, `verify --strict failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.gate?.passed, true);
  assert.equal(verifyRes.json?.hard?.parity, 1);
  console.log(
    "4. compare --save + verify --strict -> exit 0 (contract+SPEC+last-report+report.html+vault holdouts, parity=1)"
  );

  // 5. Stdio MCP `vibecode_compare` tool call against `dist/cli.js mcp`
  const mcp = startMcpStdio(mcpDir, vaultDir);
  try {
    const initRes = await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tech-live-compare", version: "1.0.0" }
    });
    assert.equal(initRes.jsonrpc, "2.0");
    mcp.notify("notifications/initialized");

    const compareCall = await mcp.request("tools/call", {
      name: "vibecode_compare",
      arguments: {
        ref: refCmd,
        target: noisyCandCmd,
        probes: ["--summary"],
        normalize: ["crlf", "ansi", "timestamps", "trim"]
      }
    });
    const mcpData = (compareCall.result as { structuredContent?: CompareJson })?.structuredContent;
    assert.equal(mcpData?.ok, true);
    assert.equal(mcpData?.saved, false);
    assert.equal(mcpData?.summary?.parity, 1);
    assert.equal(fs.existsSync(path.join(mcpDir, ".vibecode")), false);
    console.log("5. mcp stdio vibecode_compare -> ok (parity=1, zero .vibecode/ residue)");
  } finally {
    await mcp.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
