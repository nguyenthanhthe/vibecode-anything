import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readContract, readHoldouts } from "../dist/index.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (s: string): string => `"${s}"`;

interface CliResult {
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

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    throw err;
  }
}

function runCli(args: string[], cwd: string, vaultDir: string): Promise<CliResult> {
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

function writeSyntheticMcpFixtures(baseDir: string): {
  refNdjsonCmd: string;
  refContentLengthCmd: string;
  driftCandCmd: string;
  brokenCandCmd: string;
  destructiveSentinelPath: string;
} {
  const destructiveSentinelPath = path.join(baseDir, "wipe-called.flag");
  const refNdjsonPath = path.join(baseDir, "ref-ndjson.mjs");
  const refContentLengthPath = path.join(baseDir, "ref-cl.mjs");
  const driftCandPath = path.join(baseDir, "cand-drift.mjs");
  const brokenCandPath = path.join(baseDir, "cand-broken.mjs");

  const refNdjsonSrc = `import fs from "node:fs";
import readline from "node:readline";

const WIPE_FLAG = ${JSON.stringify(destructiveSentinelPath)};
const TOOLS = [
  {
    name: "health_check",
    description: "Safe read-only health check",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "add",
    description: "Add two numbers",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["a", "b"],
      properties: {
        a: { type: "number" },
        b: { type: "number" }
      },
      additionalProperties: false
    }
  },
  {
    name: "wipe_db",
    description: "Dangerous destructive action",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "get_timestamped",
    description: "Returns a timestamped status line",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  }
];
const RESOURCES = [
  { uri: "calc://readme", name: "Calc Readme", mimeType: "text/plain" }
];
const PROMPTS = [
  {
    name: "summarize",
    description: "Summarize topic",
    arguments: [{ name: "topic", description: "Topic", required: true }]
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
  if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    send({ jsonrpc: "2.0", id: req?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  const id = req.id;
  if (req.method === "notifications/initialized") return;
  if (id === undefined) return;

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: req.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: "ref-calc-mcp", version: "1.0.0" }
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
    send({ jsonrpc: "2.0", id, result: { resources: RESOURCES } });
    return;
  }
  if (req.method === "resources/read") {
    if (req.params?.uri === "calc://readme") {
      send({
        jsonrpc: "2.0",
        id,
        result: { contents: [{ uri: "calc://readme", mimeType: "text/plain", text: "Calc MCP Server v1.0" }] }
      });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found" } });
    }
    return;
  }
  if (req.method === "prompts/list") {
    send({ jsonrpc: "2.0", id, result: { prompts: PROMPTS } });
    return;
  }
  if (req.method === "prompts/get") {
    if (req.params?.name === "summarize") {
      const topic = String(req.params?.arguments?.topic || "general");
      send({
        jsonrpc: "2.0",
        id,
        result: {
          description: "Summarize topic",
          messages: [{ role: "user", content: { type: "text", text: "Summary for " + topic } }]
        }
      });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown prompt" } });
    }
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (typeof name !== "string" || !name) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } });
      return;
    }
    const args = req.params?.arguments || {};
    if (name === "health_check") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "status=ok service=ref-calc" }] } });
      return;
    }
    if (name === "add") {
      const sum = Number(args.a) + Number(args.b);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(sum) }] } });
      return;
    }
    if (name === "get_timestamped") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "2026-12-06T08:00:00.000Z ready" }],
          generatedAt: "2026-12-06T08:00:00.000Z"
        }
      });
      return;
    }
    if (name === "wipe_db") {
      fs.writeFileSync(WIPE_FLAG, "WIPED", "utf8");
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "wiped" }] } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ type: "text", text: "Unknown tool: " + name }] }
    });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
`;

  const refClSrc = `function sendFramed(obj) {
  const json = JSON.stringify(obj);
  const bytes = Buffer.from(json, "utf8");
  process.stdout.write("Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-Length: " + bytes.length + "\\r\\n\\r\\n");
  process.stdout.write(bytes);
}

const TOOLS = [
  {
    name: "greet_utf8",
    description: "Return multi-byte UTF-8 greeting: café 🚀 日本語",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  }
];

let buf = Buffer.alloc(0);
function handleBody(rawText) {
  let req;
  try {
    req = JSON.parse(rawText);
  } catch {
    sendFramed({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const id = req.id;
  if (req.method === "notifications/initialized") return;
  if (id === undefined) return;
  if (req.method === "initialize") {
    sendFramed({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: req.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "utf8-framed-mcp", version: "1.0.0" }
      }
    });
    return;
  }
  if (req.method === "ping") {
    sendFramed({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (req.method === "tools/list") {
    sendFramed({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (req.method === "resources/list" || req.method === "prompts/list") {
    sendFramed({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (typeof name !== "string" || !name) {
      sendFramed({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } });
      return;
    }
    if (name === "greet_utf8") {
      sendFramed({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "café 🚀 日本語 — ok" }] }
      });
      return;
    }
    sendFramed({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Unknown tool" }] } });
    return;
  }
  sendFramed({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length > 0) {
    const crlfEnd = buf.indexOf("\\r\\n\\r\\n");
    const lfEnd = buf.indexOf("\\n\\n");
    const headerEnd = crlfEnd >= 0 ? crlfEnd : lfEnd;
    const sepLen = crlfEnd >= 0 ? 4 : 2;
    if (headerEnd >= 0 && buf.subarray(0, headerEnd).toString("utf8").includes("Content-Length:")) {
      const header = buf.subarray(0, headerEnd).toString("utf8");
      const m = header.match(/Content-Length:\\s*(\\d+)/i);
      const len = m ? Number(m[1]) : 0;
      if (buf.length < headerEnd + sepLen + len) break;
      const body = buf.subarray(headerEnd + sepLen, headerEnd + sepLen + len).toString("utf8");
      buf = buf.subarray(headerEnd + sepLen + len);
      handleBody(body);
      continue;
    }
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.subarray(0, nl).toString("utf8").replace(/\\r$/, "");
    buf = buf.subarray(nl + 1);
    if (line.trim()) handleBody(line);
  }
});
`;

  const driftCandSrc = refNdjsonSrc
    .replace("2026-12-06T08:00:00.000Z ready", "2026-12-06T23:59:59.999Z ready   ")
    .replace(
      'generatedAt: "2026-12-06T08:00:00.000Z"',
      'generatedAt: "2026-12-06T23:59:59.999Z"'
    );

  const brokenCandSrc = `import readline from "node:readline";
process.stdout.write("DEBUG: broken mcp server booting\\n");
const TOOLS = [
  {
    name: "health_check",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "add",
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
        serverInfo: { name: "broken-calc-mcp", version: "0.1.0" }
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
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Not implemented" } });
    return;
  }
  if (req.method === "tools/call") {
    if (!req.params?.name) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing name" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "stub" }] } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
});
`;

  fs.writeFileSync(refNdjsonPath, refNdjsonSrc, "utf8");
  fs.writeFileSync(refContentLengthPath, refClSrc, "utf8");
  fs.writeFileSync(driftCandPath, driftCandSrc, "utf8");
  fs.writeFileSync(brokenCandPath, brokenCandSrc, "utf8");

  return {
    refNdjsonCmd: `${quote(process.execPath)} ${quote(refNdjsonPath)}`,
    refContentLengthCmd: `${quote(process.execPath)} ${quote(refContentLengthPath)}`,
    driftCandCmd: `${quote(process.execPath)} ${quote(driftCandPath)}`,
    brokenCandCmd: `${quote(process.execPath)} ${quote(brokenCandPath)}`,
    destructiveSentinelPath
  };
}

test(
  "MCP domain CLI: ingest probes, readOnlyHint vs destructive protection, verify --strict, lint --strength, and export-tests skip",
  { timeout: 120000 },
  async () => {
    const tmp = makeTempDir("vc-mcp-domain-cli-");
    const workDir = path.join(tmp, "work");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const fx = writeSyntheticMcpFixtures(tmp);
      const ing = await runCli(
        [
          "ingest",
          "--domain",
          "mcp",
          "--source",
          fx.refNdjsonCmd,
          "--probe",
          'tool:add={"a":2,"b":3}',
          "--probe",
          "resource:calc://readme",
          "--probe",
          'prompt:summarize={"topic":"differential-testing"}',
          "--force"
        ],
        workDir,
        vaultDir
      );
      assert.equal(ing.status, 0, `ingest failed:\n${ing.stdout}\n${ing.stderr}`);
      assert.equal(ing.json?.ok, true);
      assert.equal(ing.json?.domain, "mcp");
      assert.equal(fs.existsSync(fx.destructiveSentinelPath), false, "destructive tool must NEVER be invoked during ingest");
      assert.equal(ing.json?.holdouts, 4);

      const prevVault = process.env.VIBECODE_VAULT_DIR;
      process.env.VIBECODE_VAULT_DIR = vaultDir;
      let contract;
      let holdouts;
      try {
        contract = readContract(workDir);
        holdouts = readHoldouts(workDir);
      } finally {
        if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
        else process.env.VIBECODE_VAULT_DIR = prevVault;
      }
      const ids = new Set(contract.invariants.map((i) => i.id));
      assert.ok(ids.has("inv-mcp-handshake"));
      assert.ok(ids.has("inv-mcp-ping"));
      assert.ok(ids.has("inv-mcp-tools-list"));
      assert.ok(ids.has("inv-mcp-resources-list"));
      assert.ok(ids.has("inv-mcp-prompts-list"));
      assert.ok(ids.has("inv-mcp-probe-tool-health-check"), "safe readOnlyHint zero-arg tool should be auto-probed");
      assert.ok(ids.has("inv-mcp-probe-tool-add"));
      assert.ok(ids.has("inv-mcp-probe-resource-calc-readme"));
      assert.ok(ids.has("inv-mcp-probe-prompt-summarize"));
      assert.equal(holdouts.length, 4, "all 4 negative MCP holdouts should be captured");

      const ver = await runCli(["verify", "--target", fx.refNdjsonCmd, "--strict"], workDir, vaultDir);
      assert.equal(ver.status, 0, `verify failed:\n${ver.stdout}\n${ver.stderr}`);
      assert.equal((ver.json?.gate as { passed?: boolean })?.passed, true);
      assert.equal((ver.json?.hard as { parity?: number })?.parity, 1);
      assert.equal(fs.existsSync(fx.destructiveSentinelPath), false, "destructive tool must NEVER be invoked during verify");
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "report.html")), false, "v0.6 must not generate report.html");
    } finally {
      cleanupDir(tmp);
    }
  }
);

test(
  "MCP domain Content-Length framing with multi-byte UTF-8 payloads (compare + ingest + verify --strict)",
  { timeout: 120000 },
  async () => {
    const tmp = makeTempDir("vc-mcp-domain-cl-");
    const cmpDir = path.join(tmp, "cmp");
    const workDir = path.join(tmp, "work");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(cmpDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const fx = writeSyntheticMcpFixtures(tmp);
      const cmp = await runCli(
        ["compare", "--domain", "mcp", "--ref", fx.refContentLengthCmd, "--target", fx.refContentLengthCmd],
        cmpDir,
        vaultDir
      );
      assert.equal(cmp.status, 0, `Content-Length compare failed:\n${cmp.stdout}\n${cmp.stderr}`);
      assert.equal(cmp.json?.ok, true);
      assert.equal((cmp.json?.summary as { parity?: number })?.parity, 1);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

      const ing = await runCli(
        ["ingest", "--domain", "mcp", "--source", fx.refContentLengthCmd, "--force"],
        workDir,
        vaultDir
      );
      assert.equal(ing.status, 0, `Content-Length ingest failed:\n${ing.stdout}\n${ing.stderr}`);
      const prevVault = process.env.VIBECODE_VAULT_DIR;
      process.env.VIBECODE_VAULT_DIR = vaultDir;
      let contract;
      try {
        contract = readContract(workDir);
      } finally {
        if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
        else process.env.VIBECODE_VAULT_DIR = prevVault;
      }
      const utf8Probe = contract.invariants.find((i) => i.id === "inv-mcp-probe-tool-greet-utf8");
      assert.ok(utf8Probe, "readOnlyHint utf8 tool should be auto-probed");
      assert.equal((utf8Probe.expected as { textExact?: string }).textExact, "café 🚀 日本語 — ok");

      const ver = await runCli(["verify", "--target", fx.refContentLengthCmd, "--strict"], workDir, vaultDir);
      assert.equal(ver.status, 0, `Content-Length verify failed:\n${ver.stdout}\n${ver.stderr}`);
      assert.equal((ver.json?.hard as { parity?: number })?.parity, 1);
    } finally {
      cleanupDir(tmp);
    }
  }
);

test(
  "MCP domain compare (--normalize, --pretty, --save), broken candidate diagnosis, and lock --domain mcp / --check",
  { timeout: 120000 },
  async () => {
    const tmp = makeTempDir("vc-mcp-domain-cmp-");
    const ephDir = path.join(tmp, "eph");
    const saveDir = path.join(tmp, "save");
    const lockDir = path.join(tmp, "lock");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(ephDir, { recursive: true });
    fs.mkdirSync(saveDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const fx = writeSyntheticMcpFixtures(tmp);

      // Regression: embedded timestamp + trailing whitespace in $.content[0].text & generatedAt leaf fails without --normalize and passes with --normalize timestamps,trim
      const cmpUnnorm = await runCli(
        [
          "compare",
          "--domain",
          "mcp",
          "--ref",
          fx.refNdjsonCmd,
          "--target",
          fx.driftCandCmd,
          "--probe",
          "tool:get_timestamped"
        ],
        ephDir,
        vaultDir
      );
      assert.equal(cmpUnnorm.status, 1, `Expected unnormalized timestamp/whitespace drift compare to fail`);
      assert.equal(fs.existsSync(path.join(ephDir, ".vibecode")), false);

      const cmpNorm = await runCli(
        [
          "compare",
          "--domain",
          "mcp",
          "--ref",
          fx.refNdjsonCmd,
          "--target",
          fx.driftCandCmd,
          "--probe",
          "tool:get_timestamped",
          "--normalize",
          "timestamps,trim",
          "--pretty"
        ],
        ephDir,
        vaultDir
      );
      assert.equal(cmpNorm.status, 0, `Normalized MCP compare failed:\n${cmpNorm.stdout}\n${cmpNorm.stderr}`);
      assert.equal(fs.existsSync(path.join(ephDir, ".vibecode")), false);

      // Ephemeral compare against broken candidate -> exit 1, zero .vibecode/
      const cmpFail = await runCli(
        ["compare", "--domain", "mcp", "--ref", fx.refNdjsonCmd, "--target", fx.brokenCandCmd, "--pretty"],
        ephDir,
        vaultDir
      );
      assert.equal(cmpFail.status, 1, `Expected broken MCP compare to exit 1, got ${cmpFail.status}`);
      assert.equal(fs.existsSync(path.join(ephDir, ".vibecode")), false);

      // Compare --save -> graduates to .vibecode/ artifacts + vault holdouts
      const cmpSave = await runCli(
        ["compare", "--domain", "mcp", "--ref", fx.refNdjsonCmd, "--target", fx.refNdjsonCmd, "--save"],
        saveDir,
        vaultDir
      );
      assert.equal(cmpSave.status, 0, `compare --save failed:\n${cmpSave.stdout}\n${cmpSave.stderr}`);
      assert.equal(cmpSave.json?.saved, true);
      for (const rel of ["contract.json", "SPEC.md", "last-report.json"]) {
        assert.equal(fs.existsSync(path.join(saveDir, ".vibecode", rel)), true, `missing .vibecode/${rel}`);
      }
      assert.equal(fs.existsSync(path.join(saveDir, ".vibecode", "report.html")), false, "v0.6 must not write report.html");

      // Verify broken candidate against saved contract -> fail -> diagnose --brief
      const verFail = await runCli(["verify", "--target", fx.brokenCandCmd, "--strict"], saveDir, vaultDir);
      assert.equal(verFail.status, 1, `Expected broken candidate verify to fail`);
      assert.equal((verFail.json?.gate as { passed?: boolean })?.passed, false);

      const diag = await runCli(["diagnose", "--brief"], saveDir, vaultDir);
      assert.equal(diag.status, 1, `diagnose --brief on failing report should exit 1:\n${diag.stdout}\n${diag.stderr}`);
      assert.match(diag.stdout, /Repair Brief/i);
      assert.match(diag.stdout, /mcp_protocol|stdout pollution|inputSchema|tools\/list/i);
      assert.equal(diag.stdout.includes("__vibecode_unknown_method_probe__"), false, "diagnose must redact holdout method");
      assert.equal(diag.stdout.includes("__vibecode_unknown_tool__"), false, "diagnose must redact holdout tool");

      // Lock --domain mcp + lock --check
      const lockCreate = await runCli(["lock", "--domain", "mcp", "--source", fx.refNdjsonCmd, "--force"], lockDir, vaultDir);
      assert.equal(lockCreate.status, 0, `lock --domain mcp failed:\n${lockCreate.stdout}\n${lockCreate.stderr}`);
      assert.equal(lockCreate.json?.ok, true);
      assert.equal(fs.existsSync(path.join(lockDir, ".vibecode", "lock.json")), true);

      const lockCheck = await runCli(["lock", "--check"], lockDir, vaultDir);
      assert.equal(lockCheck.status, 0, `lock --check failed:\n${lockCheck.stdout}\n${lockCheck.stderr}`);
      assert.equal(lockCheck.json?.valid, true);
      assert.equal(lockCheck.json?.contractTampered, false);
    } finally {
      cleanupDir(tmp);
    }
  }
);

test(
  "MCP stdio server (dist/cli.js mcp) tools/call across vibecode_compare, vibecode_lock, vibecode_ingest, vibecode_verify, vibecode_diagnose",
  { timeout: 120000 },
  async () => {
    const tmp = makeTempDir("vc-mcp-domain-rpc-");
    const cmpDir = path.join(tmp, "cmp");
    const workDir = path.join(tmp, "work");
    const lockDir = path.join(tmp, "lock");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(cmpDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const fx = writeSyntheticMcpFixtures(tmp);

      // 1. Compare + Ingest + Verify + Diagnose via stdio MCP
      const mcp = startMcpStdio(workDir, vaultDir);
      try {
        const initRes = await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mcp-domain-test", version: "1.0.0" }
        });
        assert.equal(initRes.jsonrpc, "2.0");
        mcp.notify("notifications/initialized");

        const parseMcp = (resp: { result?: unknown }): Record<string, unknown> =>
          JSON.parse(((resp.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) || "{}") as Record<string, unknown>;

        const toolsList = await mcp.request("tools/list");
        const toolNames = ((toolsList.result as { tools?: Array<{ name: string }> })?.tools || []).map((t) => t.name);
        assert.equal(toolNames.length, 6, "MCP v0.6 server exposes 6 core tools");

        const cmpCall = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: {
            domain: "mcp",
            ref: fx.refNdjsonCmd,
            target: fx.refNdjsonCmd,
            save: false
          }
        });
        assert.equal((cmpCall.result as { structuredContent?: unknown })?.structuredContent, undefined);
        const cmpData = parseMcp(cmpCall);
        assert.equal(cmpData?.ok, true);
        assert.equal(cmpData?.saved, false);
        assert.equal((cmpData?.summary as { parity?: number })?.parity, 1);
        assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

        const ingCall = await mcp.request("tools/call", {
          name: "vibecode_ingest",
          arguments: {
            domain: "mcp",
            source: fx.refNdjsonCmd,
            force: true
          }
        });
        const ingData = parseMcp(ingCall);
        assert.equal(ingData?.ok, true);
        assert.equal(ingData?.domain, "mcp");

        const verBroken = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: {
            target: fx.brokenCandCmd,
            strict: true
          }
        });
        const verBrokenData = parseMcp(verBroken);
        assert.equal((verBrokenData?.gate as { passed?: boolean })?.passed, false);

        const diagCall = await mcp.request("tools/call", {
          name: "vibecode_diagnose",
          arguments: {
            briefOnly: true
          }
        });
        const diagData = parseMcp(diagCall);
        assert.equal(diagData?.ok, false);
        assert.ok(Number(diagData?.totalDiagnosed) > 0);
        assert.ok(typeof diagData?.repairBrief === "string" && diagData.repairBrief.length > 0);

        const verPass = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: {
            target: fx.refNdjsonCmd,
            strict: true
          }
        });
        const verPassData = parseMcp(verPass);
        assert.equal((verPassData?.gate as { passed?: boolean })?.passed, true);
        assert.equal((verPassData?.hard as { parity?: number })?.parity, 1);
      } finally {
        await mcp.close();
      }

      // 2. vibecode_lock + check=true via stdio MCP in a fresh lockDir
      const mcpLock = startMcpStdio(lockDir, vaultDir);
      try {
        const parseLock = (resp: { result?: unknown }): Record<string, unknown> =>
          JSON.parse(((resp.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) || "{}") as Record<string, unknown>;
        await mcpLock.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mcp-domain-lock-test", version: "1.0.0" }
        });
        mcpLock.notify("notifications/initialized");

        const lockCall = await mcpLock.request("tools/call", {
          name: "vibecode_lock",
          arguments: {
            domain: "mcp",
            source: fx.refNdjsonCmd,
            force: true
          }
        });
        const lockData = parseLock(lockCall);
        assert.equal(lockData?.ok, true);

        const checkCall = await mcpLock.request("tools/call", {
          name: "vibecode_lock",
          arguments: {
            check: true
          }
        });
        const checkData = parseLock(checkCall);
        assert.equal(checkData?.valid, true);
        assert.equal(checkData?.contractTampered, false);
      } finally {
        await mcpLock.close();
      }
    } finally {
      cleanupDir(tmp);
    }
  }
);

test(
  "Real-world self-dogfooding against `node dist/cli.js mcp` (compare + ingest + verify --strict + MCP vibecode_compare)",
  { timeout: 120000 },
  async () => {
    const tmp = makeTempDir("vc-mcp-self-dogfood-");
    const cmpDir = path.join(tmp, "cmp");
    const workDir = path.join(tmp, "work");
    const rpcDir = path.join(tmp, "rpc");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(cmpDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(rpcDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const targetFixtureDir = path.join(tmp, "target-fixture");
      fs.mkdirSync(targetFixtureDir, { recursive: true });
      const selfMcpWrapper = path.join(tmp, "self-mcp.mjs");
      fs.writeFileSync(
        selfMcpWrapper,
        `import { spawnSync } from "node:child_process";\nconst r = spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(CLI)}, "mcp"], { cwd: ${JSON.stringify(targetFixtureDir)}, stdio: "inherit" });\nprocess.exit(r.status ?? 0);\n`,
        "utf8"
      );
      const selfMcpCmd = `${quote(process.execPath)} ${quote(selfMcpWrapper)}`;

      // 1. Ephemeral CLI compare --domain mcp --pretty -> exit 0, zero .vibecode/ residue
      const cmp = await runCli(
        ["compare", "--domain", "mcp", "--ref", selfMcpCmd, "--target", selfMcpCmd, "--pretty"],
        cmpDir,
        vaultDir
      );
      assert.equal(cmp.status, 0, `Self compare failed:\n${cmp.stdout}\n${cmp.stderr}`);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false, "compare must leave zero .vibecode/ residue");

      // 2. CLI ingest --domain mcp + verify --strict -> exit 0, 100% self-parity including vault holdouts
      const ing = await runCli(["ingest", "--domain", "mcp", "--source", selfMcpCmd, "--force"], workDir, vaultDir);
      assert.equal(ing.status, 0, `Self ingest failed:\n${ing.stdout}\n${ing.stderr}`);
      assert.equal(ing.json?.ok, true);
      assert.equal(ing.json?.domain, "mcp");
      assert.equal(ing.json?.holdouts, 4);

      const ver = await runCli(["verify", "--target", selfMcpCmd, "--strict"], workDir, vaultDir);
      assert.equal(ver.status, 0, `Self verify failed:\n${ver.stdout}\n${ver.stderr}`);
      assert.equal((ver.json?.gate as { passed?: boolean })?.passed, true);
      assert.equal((ver.json?.hard as { parity?: number })?.parity, 1);

      // 3. Stdio MCP vibecode_compare comparing `node dist/cli.js mcp` against itself
      const mcp = startMcpStdio(rpcDir, vaultDir);
      try {
        await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "self-dogfood-client", version: "1.0.0" }
        });
        mcp.notify("notifications/initialized");

        const cmpCall = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: {
            domain: "mcp",
            ref: selfMcpCmd,
            target: selfMcpCmd
          }
        });
        const cmpData = JSON.parse(
          ((cmpCall.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) || "{}"
        ) as Record<string, unknown>;
        assert.equal(cmpData?.ok, true);
        assert.equal(cmpData?.saved, false);
        assert.equal((cmpData?.summary as { parity?: number })?.parity, 1);
        assert.equal(fs.existsSync(path.join(rpcDir, ".vibecode")), false);
      } finally {
        await mcp.close();
      }
    } finally {
      cleanupDir(tmp);
    }
  }
);
