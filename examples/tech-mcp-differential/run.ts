#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readContract, readHoldouts } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  saved?: boolean;
  invariants?: number;
  holdouts?: number;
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
  strength?: {
    score?: number;
    grade?: string;
  };
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const quote = (s: string): string => `"${s}"`;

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
      let json: CliJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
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
      }, 60_000);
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-mcp-diff-"));
const cmpDir = path.join(tempRoot, "compare");
const workDir = path.join(tempRoot, "workspace");
const rpcDir = path.join(tempRoot, "rpc");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(cmpDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(rpcDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  const refMcpPath = path.join(tempRoot, "ref-mcp.mjs");
  const brokenMcpPath = path.join(tempRoot, "broken-mcp.mjs");
  const fixedMcpPath = path.join(tempRoot, "fixed-mcp.mjs");

  const healthySource = `import readline from "node:readline";

const TOOLS = [
  {
    name: "ping_status",
    description: "Read-only server health summary",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "sum",
    description: "Add two integers",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["a", "b"],
      properties: { a: { type: "number" }, b: { type: "number" } },
      additionalProperties: false
    }
  }
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const id = req.id;
  if (req.method === "notifications/initialized" || id === undefined) return;
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: req.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: "inventory-mcp", version: "1.0.0" }
      }
    });
    return;
  }
  if (req.method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (req.method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (req.method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: { resources: [{ uri: "inv://catalog", name: "Catalog", mimeType: "application/json" }] }
    });
    return;
  }
  if (req.method === "prompts/list") {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (typeof name !== "string" || !name) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } });
      return;
    }
    const args = req.params?.arguments || {};
    if (name === "ping_status") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "inventory-mcp=ok" }] } });
      return;
    }
    if (name === "sum") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Unknown tool" }] } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
`;

  const brokenSource = `import readline from "node:readline";
process.stdout.write("WARN: debug print polluting stdout\\n");

const TOOLS = [
  {
    name: "ping_status",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "sum",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["a"],
      properties: { a: { type: "string" }, b: { type: "number" } }
    }
  }
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    process.exit(1);
  }
  const id = req.id;
  if (req.method === "notifications/initialized" || id === undefined) return;
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: req.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "inventory-mcp-broken", version: "0.1.0" }
      }
    });
    return;
  }
  if (req.method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (req.method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (req.method === "resources/list" || req.method === "prompts/list") {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    return;
  }
  if (req.method === "tools/call") {
    if (!req.params?.name) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
`;

  fs.writeFileSync(refMcpPath, healthySource, "utf8");
  fs.writeFileSync(brokenMcpPath, brokenSource, "utf8");
  fs.writeFileSync(fixedMcpPath, healthySource, "utf8");

  const refCmd = `${quote(process.execPath)} ${quote(refMcpPath)}`;
  const brokenCmd = `${quote(process.execPath)} ${quote(brokenMcpPath)}`;
  const fixedCmd = `${quote(process.execPath)} ${quote(fixedMcpPath)}`;
  const selfMcpCmd = `${quote(process.execPath)} ${quote(CLI)} mcp`;

  // 1a. Instant ephemeral `compare --domain mcp` (broken candidate vs ref) -> exit 1, zero .vibecode/
  const cmpBroken = await runVibecode(
    ["compare", "--domain", "mcp", "--ref", refCmd, "--target", brokenCmd, "--probe", 'tool:sum={"a":4,"b":5}'],
    cmpDir,
    vaultDir
  );
  assert.equal(cmpBroken.status, 1);
  assert.equal(cmpBroken.json?.ok, false);
  assert.equal(cmpBroken.json?.saved, false);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
  console.log(
    `1. compare --domain mcp (broken candidate vs ref) -> exit 1 (failed=${cmpBroken.json?.summary?.failed}, zero .vibecode/ residue)`
  );

  // 1b. Self-dogfooding `compare --domain mcp` on `dist/cli.js mcp` vs itself -> exit 0, zero .vibecode/
  const cmpSelf = await runVibecode(
    ["compare", "--domain", "mcp", "--ref", selfMcpCmd, "--target", selfMcpCmd],
    cmpDir,
    vaultDir
  );
  assert.equal(cmpSelf.status, 0, `Self MCP compare failed:\n${cmpSelf.stdout}\n${cmpSelf.stderr}`);
  assert.equal(cmpSelf.json?.ok, true);
  assert.equal(cmpSelf.json?.summary?.parity, 1);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
  console.log(
    `2. compare --domain mcp self-dogfood (dist/cli.js mcp) -> exit 0 (parity=${cmpSelf.json?.summary?.parity}, ${cmpSelf.json?.summary?.visible} visible + ${cmpSelf.json?.summary?.holdouts} holdouts, zero .vibecode/ residue)`
  );

  // 2. `ingest --domain mcp` -> `verify --strict` failing on broken candidate -> `diagnose --brief` -> `verify --strict` fixed + `lint --strength`
  const ing = await runVibecode(
    ["ingest", "--domain", "mcp", "--source", refCmd, "--probe", 'tool:sum={"a":4,"b":5}', "--force"],
    workDir,
    vaultDir
  );
  assert.equal(ing.status, 0, `ingest failed:\n${ing.stdout}\n${ing.stderr}`);
  assert.equal(ing.json?.ok, true);
  assert.equal(ing.json?.domain, "mcp");

  const contract = readContract(workDir);
  const holdouts = readHoldouts(workDir);
  assert.ok(contract.invariants.length >= 5);
  assert.equal(holdouts.length, 4);

  const verBroken = await runVibecode(["verify", "--target", brokenCmd, "--strict"], workDir, vaultDir);
  assert.equal(verBroken.status, 1);
  assert.equal(verBroken.json?.gate?.passed, false);
  console.log(
    `3. ingest --domain mcp + verify broken --strict -> exit 1 (visible=${contract.invariants.length}, holdouts=${holdouts.length}, gate=fail)`
  );

  const diag = await runVibecode(["diagnose", "--brief"], workDir, vaultDir);
  assert.equal(diag.status, 1);
  assert.match(diag.stdout, /Repair Brief/i);
  assert.match(diag.stdout, /mcp_protocol|stdout pollution|inputSchema|tools\/list/i);
  assert.equal(diag.stdout.includes("__vibecode_unknown_tool__"), false);
  console.log("4. diagnose --brief -> ok (triage brief generated, holdouts redacted)");

  const verFixed = await runVibecode(["verify", "--target", fixedCmd, "--strict"], workDir, vaultDir);
  assert.equal(verFixed.status, 0, `verify fixed failed:\n${verFixed.stdout}\n${verFixed.stderr}`);
  assert.equal(verFixed.json?.gate?.passed, true);
  assert.equal(verFixed.json?.hard?.parity, 1);

  const lint = await runVibecode(["lint", "--strength"], workDir, vaultDir);
  assert.equal(lint.status, 0, `lint --strength failed:\n${lint.stdout}\n${lint.stderr}`);
  assert.equal(lint.json?.ok, true);
  console.log(
    `5. verify fixed --strict + lint --strength -> exit 0 (hard=${verFixed.json?.hard?.passed}/${verFixed.json?.hard?.total}, parity=1, strength=${lint.json?.strength?.score}/100)`
  );

  // 3. Stdio MCP `vibecode_compare` on `--domain mcp`
  const mcp = startMcpStdio(rpcDir, vaultDir);
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tech-mcp-differential", version: "1.0.0" }
    });
    mcp.notify("notifications/initialized");

    const cmpCall = await mcp.request("tools/call", {
      name: "vibecode_compare",
      arguments: {
        domain: "mcp",
        ref: refCmd,
        target: fixedCmd,
        probes: ['tool:sum={"a":4,"b":5}']
      }
    });
    const mcpData = (cmpCall.result as { structuredContent?: CliJson })?.structuredContent;
    assert.equal(mcpData?.ok, true);
    assert.equal(mcpData?.saved, false);
    assert.equal(mcpData?.summary?.parity, 1);
    assert.equal(fs.existsSync(path.join(rpcDir, ".vibecode")), false);
    console.log("6. mcp stdio vibecode_compare -> ok (parity=1, zero .vibecode/ residue)");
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
