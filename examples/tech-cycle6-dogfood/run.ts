#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readContract, readHoldouts } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  saved?: boolean;
  agent?: string;
  stoppedReason?: string;
  exportedCount?: number;
  toolNames?: string[];
  totalDiagnosed?: number;
  iterations?: Array<{
    iteration?: number;
    gateStatus?: string;
    parity?: number;
  }>;
  finalReport?: {
    gate?: { passed?: boolean; status?: string };
    hard?: { passed?: number; total?: number; parity?: number };
  };
  impact?: {
    fallbackToFull?: boolean;
    fallbackReason?: string;
    selectedInvariantIds?: string[];
    skippedInvariantIds?: string[];
    summary?: { total?: number; selected?: number; skipped?: number };
  };
  summary?: {
    total?: number;
    visible?: number;
    holdouts?: number;
    passed?: number;
    failed?: number;
    parity?: number;
  };
  strength?: {
    score?: number;
    grade?: string;
  };
  gate?: {
    passed?: boolean;
    status?: string;
    exitCode?: number;
  };
  hard?: {
    passed?: number;
    evaluated?: number;
    total?: number;
    parity?: number;
  };
  reportHtmlPath?: string;
  badgeSvgPath?: string;
  markdownPath?: string;
  sarifPath?: string;
  junitPath?: string;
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
const quote = (value: string): string => `"${value}"`;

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

function runProcess(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {}
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...envOverrides },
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

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return runProcess([CLI, ...args], cwd, { VIBECODE_VAULT_DIR: vaultDir });
}

function runGit(args: string[], cwd: string): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
}

function sendHttpRequest(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function startMcpStdio(
  commandArgs: string[],
  cwd: string,
  vaultDir: string
) {
  const child = spawn(process.execPath, commandArgs, {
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

async function startLiveMockServer(cwd: string, vaultDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const child = spawn(process.execPath, [CLI, "mock", "--port", "0"], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => {
    stderr += c;
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`mock server timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      try {
        const parsed = JSON.parse(stdout) as { ok?: boolean; url?: string };
        if (parsed.ok && typeof parsed.url === "string") {
          clearTimeout(timer);
          resolve(parsed.url);
        }
      } catch {
        // wait for full JSON payload
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`mock server exited early (${code}). stderr=${stderr}`));
    });
  });

  return {
    url,
    close: async () => {
      child.kill("SIGKILL");
      if (child.exitCode === null) {
        await once(child, "close").catch(() => {});
      }
    }
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-cycle6-dogfood-"));
const runDir = path.join(tempRoot, "run-argv");
const gitDir = path.join(tempRoot, "git-affected");
const cmpDir = path.join(tempRoot, "mcp-compare");
const recDir = path.join(tempRoot, "record-mock-pipeline");
const reportsDir = path.join(tempRoot, "reports");
const vaultDir = path.join(tempRoot, "vault");
for (const dir of [runDir, gitDir, cmpDir, recDir, reportsDir, vaultDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // 1. `run --config .vibecode/config.json --agent mock:...` with `string[]` `source`/`target` argv containing spaces & quotes ([REQ-M2T-007])
  const expr = `Write-Host 'cycle6 "argv"'`;
  const refArgvScript = path.join(runDir, "ref argv tool.mjs");
  const candArgvScript = path.join(runDir, "cand argv tool.mjs");
  const argvLogPath = path.join(runDir, "argv-calls.ndjson");
  const mockAgentPath = path.join(runDir, "mock-agent.mjs");
  const runConfigPath = path.join(runDir, ".vibecode", "config.json");

  fs.writeFileSync(
    refArgvScript,
    `console.log(JSON.stringify({ ok: true, mode: "normal", argv: process.argv.slice(2) }));\n`,
    "utf8"
  );
  fs.writeFileSync(
    candArgvScript,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");
/* @patch:mode:start */
const mode = "broken";
/* @patch:mode:end */
console.log(JSON.stringify({ ok: true, mode, argv: process.argv.slice(2) }));
`,
    "utf8"
  );
  fs.writeFileSync(
    mockAgentPath,
    `import fs from "node:fs";
import path from "node:path";

const targetPath = path.join(process.cwd(), "cand argv tool.mjs");
const source = fs.readFileSync(targetPath, "utf8");
const startTag = "/* @patch:mode:start */";
const endTag = "/* @patch:mode:end */";
const s = source.indexOf(startTag);
const e = source.indexOf(endTag);
if (s >= 0 && e > s) {
  const next = source.slice(0, s) + startTag + '\\nconst mode = "normal";\\n' + source.slice(e);
  fs.writeFileSync(targetPath, next, "utf8");
}
process.stdout.write("patched cand argv tool.mjs\\n");
`,
    "utf8"
  );
  fs.mkdirSync(path.dirname(runConfigPath), { recursive: true });
  fs.writeFileSync(
    runConfigPath,
    JSON.stringify(
      {
        domain: "cli",
        name: "cycle6-argv-run",
        source: [process.execPath, refArgvScript, "--expr", expr],
        target: [process.execPath, candArgvScript, "--expr", expr],
        probes: [["--label", "hello world"]],
        noDefaultProbes: true,
        strict: true
      },
      null,
      2
    ),
    "utf8"
  );

  const runRes = await runVibecode(
    ["run", "--config", ".vibecode/config.json", "--agent", `mock:${mockAgentPath}`, "--max-iterations", "3", "--force"],
    runDir,
    vaultDir
  );
  assert.equal(runRes.status, 0, `run --config failed:\n${runRes.stdout}\n${runRes.stderr}`);
  assert.equal(runRes.json?.ok, true);
  assert.equal(runRes.json?.stoppedReason, "passed");
  assert.ok((runRes.json?.iterations?.length ?? 0) >= 2, "expected >= 2 closed-loop iterations");
  assert.equal(runRes.json?.iterations?.[0]?.gateStatus, "fail");
  assert.equal(runRes.json?.finalReport?.gate?.passed, true);
  assert.equal(runRes.json?.finalReport?.hard?.parity, 1);
  const recordedArgvs = fs
    .readFileSync(argvLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as string[]);
  assert.ok(
    recordedArgvs.some((argv) => argv.length === 4 && argv[0] === "--expr" && argv[1] === expr && argv[2] === "--label" && argv[3] === "hello world"),
    `expected exact un-split argv tokens in ${JSON.stringify(recordedArgvs)}`
  );
  console.log(
    `1. run --config (string[] argv with spaces/quotes) -> ok (iterations=${runRes.json?.iterations?.length}, parity=1)`
  );

  // 2. `verify --affected --config .vibecode/config.json` in an initialized temp git repo ([REQ-M2T-008])
  const routerScript = path.join(gitDir, "cli router.mjs");
  fs.mkdirSync(path.join(gitDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "cycle6-affected-repo", version: "1.0.0" }, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), `export const ordersVersion = 1;\n`, "utf8");
  fs.writeFileSync(path.join(gitDir, "src", "users.mjs"), `export const usersVersion = 1;\n`, "utf8");
  fs.writeFileSync(
    routerScript,
    `const args = process.argv.slice(2);
const routeIdx = args.indexOf("--route");
const route = routeIdx >= 0 ? args[routeIdx + 1] : "health";
console.log(JSON.stringify({ ok: true, route, args }));
`,
    "utf8"
  );
  fs.mkdirSync(path.join(gitDir, ".vibecode"), { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, ".vibecode", "config.json"),
    JSON.stringify(
      {
        domain: "cli",
        name: "cycle6-affected",
        source: [process.execPath, "cli router.mjs", "--expr", expr],
        target: [process.execPath, "cli router.mjs", "--expr", expr],
        probes: [["--route", "orders"], ["--route", "users"]],
        noDefaultProbes: true,
        strict: true
      },
      null,
      2
    ),
    "utf8"
  );

  const gitIngest = await runVibecode(["ingest", "--config", ".vibecode/config.json", "--force"], gitDir, vaultDir);
  assert.equal(gitIngest.status, 0, `git ingest failed:\n${gitIngest.stdout}\n${gitIngest.stderr}`);

  runGit(["init"], gitDir);
  runGit(["config", "user.email", "dogfood@example.com"], gitDir);
  runGit(["config", "user.name", "Cycle6 Dogfood"], gitDir);
  runGit(["config", "core.autocrlf", "false"], gitDir);
  runGit(["add", "."], gitDir);
  runGit(["commit", "-m", "baseline"], gitDir);

  // Edit only src/orders.mjs -> verify --affected selects only the orders invariant
  fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), `export const ordersVersion = 2;\n`, "utf8");
  const affectedTargeted = await runVibecode(["verify", "--affected", "--config", ".vibecode/config.json"], gitDir, vaultDir);
  assert.equal(affectedTargeted.status, 0, `verify --affected targeted failed:\n${affectedTargeted.stdout}\n${affectedTargeted.stderr}`);
  assert.equal(affectedTargeted.json?.impact?.fallbackToFull, false);
  assert.equal(affectedTargeted.json?.impact?.summary?.selected, 1);
  assert.equal(affectedTargeted.json?.impact?.summary?.total, 2);
  assert.equal(affectedTargeted.json?.hard?.evaluated, 1);

  // Also verify fail-closed full fallback when package.json changes
  fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), `export const ordersVersion = 1;\n`, "utf8");
  fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "cycle6-affected-repo", version: "1.0.1" }, null, 2) + "\n", "utf8");
  const affectedFallback = await runVibecode(["verify", "--affected", "--config", ".vibecode/config.json"], gitDir, vaultDir);
  assert.equal(affectedFallback.status, 0, `verify --affected fallback failed:\n${affectedFallback.stdout}\n${affectedFallback.stderr}`);
  assert.equal(affectedFallback.json?.impact?.fallbackToFull, true);
  assert.equal(affectedFallback.json?.impact?.fallbackReason, "global_config");
  assert.equal(affectedFallback.json?.impact?.summary?.selected, 2);
  console.log(
    `2. verify --affected --config -> ok (targeted=${affectedTargeted.json?.impact?.summary?.selected}/${affectedTargeted.json?.impact?.summary?.total}, fallback=${affectedFallback.json?.impact?.fallbackReason})`
  );

  // 3. `compare --domain mcp` self-dogfooding `node dist/cli.js mcp` vs mutated broken MCP server
  const brokenMcpPath = path.join(tempRoot, "mutated-mcp.mjs");
  fs.writeFileSync(
    brokenMcpPath,
    `import readline from "node:readline";
process.stdout.write("NOISE: stdout polluted before handshake\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { process.exit(1); }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mutated-mcp", version: "0.0.1" } } }) + "\\n");
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
});
`,
    "utf8"
  );
  const selfMcpCmd = `${quote(process.execPath)} ${quote(CLI)} mcp`;
  const mutatedMcpCmd = `${quote(process.execPath)} ${quote(brokenMcpPath)}`;

  const selfCompare = await runVibecode(
    ["compare", "--domain", "mcp", "--ref", selfMcpCmd, "--target", selfMcpCmd],
    cmpDir,
    vaultDir
  );
  assert.equal(selfCompare.status, 0, `self MCP compare failed:\n${selfCompare.stdout}\n${selfCompare.stderr}`);
  assert.equal(selfCompare.json?.ok, true);
  assert.equal(selfCompare.json?.summary?.parity, 1);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

  const mutatedCompare = await runVibecode(
    ["compare", "--domain", "mcp", "--ref", selfMcpCmd, "--target", mutatedMcpCmd],
    cmpDir,
    vaultDir
  );
  assert.equal(mutatedCompare.status, 1, "mutated MCP compare must fail");
  assert.equal(mutatedCompare.json?.ok, false);
  assert.ok((mutatedCompare.json?.summary?.failed ?? 0) >= 1);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
  console.log(
    `3. compare --domain mcp (self vs mutated) -> ok (selfParity=1, mutatedFailed=${mutatedCompare.json?.summary?.failed}, zero .vibecode/ residue)`
  );

  // 4. Full pipeline: `record` -> `mock` -> `verify --strict` -> `lint --strength` -> `diagnose --brief` -> `export-mcp` -> `report`
  const upstreamPort = await allocateEphemeralPort();
  const brokenPort = await allocateEphemeralPort();
  const apiServerScript = path.join(recDir, "api-server.mjs");
  fs.writeFileSync(
    apiServerScript,
    `import http from "node:http";
const port = Number(process.argv[2]);
const broken = process.argv.includes("--broken");
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/health") return send(200, { ok: true });
  if (url.pathname === "/items") {
    if (broken) return send(500, { error: "items_unavailable" });
    return send(200, { items: [{ id: "item-1", qty: 2 }] });
  }
  if (url.pathname === "/orders") {
    return send(200, { orders: [{ id: "ord-1", status: "confirmed" }] });
  }
  send(404, { error: "not_found" });
});
server.listen(port, "127.0.0.1");
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 200).unref(); });
}
`,
    "utf8"
  );

  const recChild = spawn(
    process.execPath,
    [
      CLI,
      "record",
      "--upstream",
      `http://127.0.0.1:${upstreamPort}`,
      "--serve",
      `${quote(process.execPath)} ${quote(apiServerScript)} ${upstreamPort}`,
      "--wait-on",
      `http://127.0.0.1:${upstreamPort}/health`,
      "--serve-timeout",
      "8000",
      "--port",
      "0",
      "--max-requests",
      "3"
    ],
    {
      cwd: recDir,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );

  let recStderr = "";
  recChild.stderr.setEncoding("utf8");
  const listenUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      recChild.kill("SIGKILL");
      reject(new Error(`record timed out. stderr=${recStderr}`));
    }, 20_000);
    recChild.stderr.on("data", (chunk: string) => {
      recStderr += chunk;
      const m = recStderr.match(/\[RECORD PROXY\] listening on (http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    recChild.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    recChild.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`record exited early (${code}). stderr=${recStderr}`));
    });
  });

  assert.equal((await sendHttpRequest(`${listenUrl}/health`)).status, 200);
  assert.equal((await sendHttpRequest(`${listenUrl}/items`)).status, 200);
  assert.equal((await sendHttpRequest(`${listenUrl}/orders`)).status, 200);
  const [recCode] = (await once(recChild, "close")) as [number | null];
  assert.equal(recCode, 0, `record failed (${recCode}). stderr=${recStderr}`);

  const contract = readContract(recDir);
  const holdouts = readHoldouts(recDir);
  assert.equal(contract.invariants.length + holdouts.length, 3);
  assert.ok(contract.invariants.length >= 2);
  assert.ok(holdouts.length >= 1);

  // Verify against broken server -> diagnose --brief
  const brokenVerify = await runVibecode(
    [
      "verify",
      "--target",
      `http://127.0.0.1:${brokenPort}`,
      "--serve",
      `${quote(process.execPath)} ${quote(apiServerScript)} ${brokenPort} --broken`,
      "--wait-on",
      `http://127.0.0.1:${brokenPort}/health`,
      "--serve-timeout",
      "8000",
      "--strict"
    ],
    recDir,
    vaultDir
  );
  assert.equal(brokenVerify.status, 1, "broken HTTP server must fail strict verify");

  const diagBrief = await runVibecode(["diagnose", "--brief"], recDir, vaultDir);
  assert.equal(diagBrief.status, 1);
  assert.match(diagBrief.stdout, /Repair Brief/i);

  // Boot live `mock --port 0` and verify visible invariants against it (vault holdouts are never in contract.json / mock routes)
  const mockDry = await runVibecode(["mock", "--dry-run"], recDir, vaultDir);
  assert.equal(mockDry.status, 0, `mock --dry-run failed:\n${mockDry.stdout}\n${mockDry.stderr}`);
  assert.equal((mockDry.json as { routes?: unknown[] } | null)?.routes?.length, contract.invariants.length);

  const mockHandle = await startLiveMockServer(recDir, vaultDir);
  try {
    const visibleInvariantFlags = contract.invariants.flatMap((inv) => ["--invariant", inv.id]);
    const mockVerify = await runVibecode(
      ["verify", "--target", mockHandle.url, "--strict", ...visibleInvariantFlags],
      recDir,
      vaultDir
    );
    assert.equal(mockVerify.status, 0, `mock verify failed:\n${mockVerify.stdout}\n${mockVerify.stderr}`);
    assert.equal(mockVerify.json?.gate?.passed, true);
    assert.equal(mockVerify.json?.hard?.parity, 1);

    // Re-verify all visible + vault holdouts against a healthy live server so `lastReport` reflects full parity
    const healthyPort = await allocateEphemeralPort();
    const healthyServer = spawn(process.execPath, [apiServerScript, String(healthyPort)], {
      cwd: recDir,
      stdio: "ignore",
      windowsHide: true
    });
    try {
      const healthyUrl = `http://127.0.0.1:${healthyPort}`;
      for (let i = 0; i < 40; i++) {
        const ready = await sendHttpRequest(`${healthyUrl}/health`)
          .then((r) => r.status === 200)
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const fullVerify = await runVibecode(["verify", "--target", healthyUrl, "--strict"], recDir, vaultDir);
      assert.equal(fullVerify.status, 0, `full verify failed:\n${fullVerify.stdout}\n${fullVerify.stderr}`);
      assert.equal(fullVerify.json?.gate?.passed, true);
      assert.equal(fullVerify.json?.hard?.passed, 3);
      assert.equal(fullVerify.json?.hard?.parity, 1);

      const lintRes = await runVibecode(["lint", "--strength"], recDir, vaultDir);
      assert.equal(lintRes.status, 0, `lint --strength failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
      assert.equal(lintRes.json?.ok, true);
      assert.equal(typeof lintRes.json?.strength?.score, "number");

      const exportedMcpPath = path.join(reportsDir, "exported-mcp.mjs");
      const exportMcpRes = await runVibecode(
        ["export-mcp", "--format", "node-mjs", "--out", exportedMcpPath, "--base-url", mockHandle.url],
        recDir,
        vaultDir
      );
      assert.equal(exportMcpRes.status, 0, `export-mcp failed:\n${exportMcpRes.stdout}\n${exportMcpRes.stderr}`);
      assert.equal(exportMcpRes.json?.ok, true);
      assert.ok((exportMcpRes.json?.exportedCount ?? 0) >= 1);

      const exportedMcp = startMcpStdio([exportedMcpPath], recDir, vaultDir);
      try {
        const expInit = await exportedMcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cycle6-exported-check", version: "1.0.0" }
        });
        assert.equal(expInit.jsonrpc, "2.0");
        exportedMcp.notify("notifications/initialized");
        const expTools = await exportedMcp.request("tools/list");
        const toolCount = ((expTools.result as { tools?: unknown[] } | undefined)?.tools ?? []).length;
        assert.ok(toolCount >= 1, "expected exported MCP server to expose >= 1 tool");
      } finally {
        await exportedMcp.close();
      }

      const htmlPath = path.join(reportsDir, "report.html");
      const badgePath = path.join(reportsDir, "parity.svg");
      const mdPath = path.join(reportsDir, "summary.md");
      const sarifPath = path.join(reportsDir, "report.sarif");
      const junitPath = path.join(reportsDir, "report.xml");
      const reportRes = await runVibecode(
        ["report", "--out", htmlPath, "--badge", badgePath, "--markdown", mdPath, "--sarif", sarifPath, "--junit", junitPath],
        recDir,
        vaultDir
      );
      assert.equal(reportRes.status, 0, `report failed:\n${reportRes.stdout}\n${reportRes.stderr}`);
      for (const filePath of [htmlPath, badgePath, mdPath, sarifPath, junitPath]) {
        assert.equal(fs.existsSync(filePath), true, `missing report output ${filePath}`);
      }

      console.log(
        `4. record -> mock -> verify --strict -> lint --strength -> diagnose --brief -> export-mcp -> report -> ok (parity=1, strength=${lintRes.json?.strength?.score}/100, exportedTools=${exportMcpRes.json?.exportedCount})`
      );

      // 5. Stdio JSON-RPC 2.0 MCP session asserting `structuredContent` schemas on `vibecode_status`, `vibecode_verify`, `vibecode_compare`
      const mcp = startMcpStdio([CLI, "mcp"], recDir, vaultDir);
      try {
        const initRes = await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "tech-cycle6-dogfood", version: "1.0.0" }
        });
        assert.equal(initRes.jsonrpc, "2.0");
        mcp.notify("notifications/initialized");

        const statusRes = await mcp.request("tools/call", {
          name: "vibecode_status",
          arguments: { includeTrends: true }
        });
        const statusData = (statusRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(statusData?.ok, true);
        assert.equal(statusData?.command, "status");
        assert.equal(typeof statusData?.adapters, "object");
        assert.equal((statusData?.contract as { exists?: boolean } | undefined)?.exists, true);
        assert.ok(Array.isArray((statusData?.contract as { domains?: unknown[] } | undefined)?.domains));
        assert.equal(typeof statusData?.lastReport, "object");
        assert.equal(typeof statusData?.trends, "object");

        const verifyRes = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: healthyUrl, strict: true }
        });
        const verifyData = (verifyRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(typeof verifyData?.schemaVersion, "string");
        assert.equal(typeof verifyData?.timestamp, "string");
        assert.equal(typeof verifyData?.passed, "number");
        assert.equal(typeof verifyData?.total, "number");
        assert.equal(verifyData?.parity, 1);
        assert.equal(typeof verifyData?.compositeScore, "number");
        assert.equal((verifyData?.gate as { passed?: boolean } | undefined)?.passed, true);
        assert.equal(typeof (verifyData?.hard as { parity?: number } | undefined)?.parity, "number");
        assert.equal(typeof (verifyData?.soft as { parity?: number } | undefined)?.parity, "number");
        assert.ok(Array.isArray(verifyData?.results));

        const compareRes = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: { domain: "mcp", ref: selfMcpCmd, target: selfMcpCmd }
        });
        const compareData = (compareRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(compareData?.ok, true);
        assert.equal(compareData?.command, "compare");
        assert.equal(compareData?.domain, "mcp");
        assert.equal(compareData?.saved, false);
        assert.equal((compareData?.summary as { parity?: number } | undefined)?.parity, 1);
        assert.equal(typeof (compareData?.summary as { total?: number } | undefined)?.total, "number");
        assert.equal(typeof (compareData?.summary as { visible?: number } | undefined)?.visible, "number");
        assert.equal(typeof (compareData?.summary as { holdouts?: number } | undefined)?.holdouts, "number");
        assert.equal(typeof (compareData?.summary as { compositeScore?: number } | undefined)?.compositeScore, "number");
        assert.equal((compareData?.gate as { passed?: boolean } | undefined)?.passed, true);
        assert.equal(typeof compareData?.nextAction, "string");
        assert.equal(typeof compareData?.durationMs, "number");
        assert.ok(Array.isArray(compareData?.normalize));
        assert.ok(Array.isArray(compareData?.warnings));
        assert.ok(Array.isArray(compareData?.results));

        console.log(
          "5. mcp stdio structuredContent (vibecode_status, vibecode_verify, vibecode_compare) -> ok (schemas verified)"
        );
      } finally {
        await mcp.close();
      }
    } finally {
      healthyServer.kill("SIGKILL");
      if (healthyServer.exitCode === null) {
        await once(healthyServer, "close").catch(() => {});
      }
    }
  } finally {
    await mockHandle.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
