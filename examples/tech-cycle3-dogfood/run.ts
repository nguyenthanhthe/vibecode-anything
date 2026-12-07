#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { readContract, readHoldouts } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  format?: string;
  exportedCount?: number;
  totalDiagnosed?: number;
  strength?: {
    ok?: boolean;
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
const API_KEY_SECRET = "dogfood-x-api-key-secret";
const API_TOKEN_SECRET = "dogfood-secret";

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
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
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

function assertNoSecretsInText(label: string, text: string): void {
  assert.equal(text.includes(API_KEY_SECRET), false, `${label} leaked x-api-key secret`);
  assert.equal(text.includes(API_TOKEN_SECRET), false, `${label} leaked API_TOKEN secret`);
}

function assertNoSecretsInDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      assertNoSecretsInDir(full);
    } else if (entry.isFile()) {
      assertNoSecretsInText(full, fs.readFileSync(full, "utf8"));
    }
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-cycle3-dogfood-"));
const workDir = path.join(tempRoot, "work");
const vaultDir = path.join(tempRoot, "vault");
const reportsDir = path.join(tempRoot, "reports");
const hitsLogPath = path.join(tempRoot, "upstream-hits.ndjson");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(reportsDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // Zero-dependency local HTTP API server managed by `--serve` and `--wait-on`
  const serverScript = path.join(workDir, "server.js");
  fs.writeFileSync(
    serverScript,
    `import fs from "node:fs";
import http from "node:http";

const port = Number(process.argv[2]);
const hitsLog = process.env.DOGFOOD_HITS_LOG || "";

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = (req.method || "GET").toUpperCase();
    const bodyText = Buffer.concat(chunks).toString("utf8");
    if (hitsLog) {
      fs.appendFileSync(
        hitsLog,
        JSON.stringify({
          method,
          pathname: url.pathname,
          apiKey: req.headers["x-api-key"] || null,
          traceToken: req.headers["x-trace-token"] || null
        }) + "\\n",
        "utf8"
      );
    }
    const sendJson = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    if (method === "GET" && url.pathname === "/health") {
      sendJson(200, { ok: true, service: "cycle3-dogfood" });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/orders") {
      let body = {};
      try {
        body = bodyText ? JSON.parse(bodyText) : {};
      } catch {
        body = {};
      }
      sendJson(201, {
        id: "ord-2",
        sku: typeof body.sku === "string" ? body.sku : "WIDGET-1",
        qty: typeof body.qty === "number" ? body.qty : 2,
        status: "created"
      });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/orders/ord-1") {
      sendJson(200, { id: "ord-1", sku: "WIDGET-1", qty: 2, status: "confirmed" });
      return;
    }
    sendJson(404, { error: "not_found" });
  });
});

server.listen(port, "127.0.0.1");
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  });
}
`,
    "utf8"
  );

  // 1. `record --upstream ... --serve ... --wait-on ... --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3`
  const port1 = await allocateEphemeralPort();
  const serveCmd1 = `"${process.execPath}" "${serverScript}" ${port1}`;
  const recChild = spawn(
    process.execPath,
    [
      CLI,
      "record",
      "--upstream",
      `http://127.0.0.1:${port1}`,
      "--serve",
      serveCmd1,
      "--wait-on",
      `http://127.0.0.1:${port1}/health`,
      "--serve-timeout",
      "8000",
      "--port",
      "0",
      "--redact-header",
      "x-api-key",
      "--var",
      `API_TOKEN=${API_TOKEN_SECRET}`,
      "--max-requests",
      "3"
    ],
    {
      cwd: workDir,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, DOGFOOD_HITS_LOG: hitsLogPath },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );

  let recStdout = "";
  let recStderr = "";
  recChild.stdout.setEncoding("utf8");
  recChild.stderr.setEncoding("utf8");
  recChild.stdout.on("data", (chunk: string) => {
    recStdout += chunk;
  });

  const listenUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      recChild.kill("SIGKILL");
      reject(new Error(`record timed out waiting for listening banner. stderr=${recStderr}`));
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
  assert.equal(
    (
      await sendHttpRequest(`${listenUrl}/v1/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sku: "WIDGET-1", qty: 2 })
      })
    ).status,
    201
  );
  assert.equal(
    (
      await sendHttpRequest(`${listenUrl}/v1/orders/ord-1`, {
        method: "GET",
        headers: {
          "X-Api-Key": API_KEY_SECRET,
          "X-Trace-Token": `trace-${API_TOKEN_SECRET}`
        }
      })
    ).status,
    200
  );

  const [recCode] = (await once(recChild, "close")) as [number | null];
  assert.equal(recCode, 0, `record exited ${recCode}\nstdout:\n${recStdout}\nstderr:\n${recStderr}`);

  // Confirm upstream received the real secret headers while persisted artifacts scrubbed them
  const hitRows = fs
    .readFileSync(hitsLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as { pathname: string; apiKey: string | null; traceToken: string | null });
  const orderHit = hitRows.find((h) => h.pathname === "/v1/orders/ord-1");
  assert.equal(orderHit?.apiKey, API_KEY_SECRET);
  assert.equal(orderHit?.traceToken, `trace-${API_TOKEN_SECRET}`);

  const harPath = path.join(workDir, ".vibecode", "recorded.har");
  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const specPath = path.join(workDir, ".vibecode", "SPEC.md");
  assert.equal(fs.existsSync(harPath), true);
  assert.equal(fs.existsSync(contractPath), true);
  assert.equal(fs.existsSync(specPath), true);
  assertNoSecretsInText("recorded.har", fs.readFileSync(harPath, "utf8"));
  assertNoSecretsInText("contract.json", fs.readFileSync(contractPath, "utf8"));
  assertNoSecretsInText("SPEC.md", fs.readFileSync(specPath, "utf8"));
  assertNoSecretsInText("record stdout", recStdout);
  assertNoSecretsInText("record stderr", recStderr);
  assertNoSecretsInDir(vaultDir);

  const contract = readContract(workDir);
  const holdouts = readHoldouts(workDir);
  assert.equal(contract.invariants.length + holdouts.length, 3);
  assert.ok(holdouts.length >= 1, "expected at least 1 vault holdout");

  console.log(
    `1. record (--serve + --wait-on + redaction) -> ok (3 recorded -> ${contract.invariants.length} visible + ${holdouts.length} vault holdout, 0 secret leaks)`
  );

  // 2. `verify --strict --serve ... --wait-on ...`
  const port2 = await allocateEphemeralPort();
  const verifyRes = await runVibecode(
    [
      "verify",
      "--target",
      `http://127.0.0.1:${port2}`,
      "--serve",
      `"${process.execPath}" "${serverScript}" ${port2}`,
      "--wait-on",
      `http://127.0.0.1:${port2}/health`,
      "--serve-timeout",
      "8000",
      "--var",
      `API_TOKEN=${API_TOKEN_SECRET}`,
      "--strict"
    ],
    workDir,
    vaultDir
  );
  assert.equal(verifyRes.status, 0, `verify failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.gate?.passed, true);
  assert.equal(verifyRes.json?.hard?.parity, 1);
  assert.equal(verifyRes.json?.hard?.passed, 3);
  assertNoSecretsInDir(path.join(workDir, ".vibecode"));
  assertNoSecretsInDir(vaultDir);

  console.log(
    `2. verify --strict (--serve + --wait-on) -> ok (gate=${verifyRes.json?.gate?.status}, hard=${verifyRes.json?.hard?.passed}/${verifyRes.json?.hard?.total}, parity=1)`
  );

  // 3. `lint --strength`, `diagnose`, and `flake --runs 2 --serve ... --wait-on ...`
  const lintRes = await runVibecode(["lint", "--strength"], workDir, vaultDir);
  assert.equal(lintRes.status, 0, `lint --strength failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
  assert.equal(lintRes.json?.ok, true);
  assert.equal(typeof lintRes.json?.strength?.score, "number");

  const diagRes = await runVibecode(["diagnose"], workDir, vaultDir);
  assert.equal(diagRes.status, 0, `diagnose failed:\n${diagRes.stdout}\n${diagRes.stderr}`);
  assert.equal(diagRes.json?.ok, true);
  assert.equal(diagRes.json?.totalDiagnosed, 0);

  const port3 = await allocateEphemeralPort();
  const flakeRes = await runVibecode(
    [
      "flake",
      "--runs",
      "2",
      "--target",
      `http://127.0.0.1:${port3}`,
      "--serve",
      `"${process.execPath}" "${serverScript}" ${port3}`,
      "--wait-on",
      `http://127.0.0.1:${port3}/health`,
      "--serve-timeout",
      "8000",
      "--var",
      `API_TOKEN=${API_TOKEN_SECRET}`,
      "--strict"
    ],
    workDir,
    vaultDir
  );
  assert.equal(flakeRes.status, 0, `flake failed:\n${flakeRes.stdout}\n${flakeRes.stderr}`);
  assert.equal(flakeRes.json?.ok, true);

  console.log(
    `3. lint --strength + diagnose + flake (--runs 2) -> ok (strength=${lintRes.json?.strength?.score}/100, diagnosed=0, flakeOk=true)`
  );

  // 4. `export-tests --format node-test` (execute!) + `report --sarif --junit --badge --markdown`
  const port4 = await allocateEphemeralPort();
  const exportedTestPath = path.join(reportsDir, "dogfood.test.mjs");
  const exportRes = await runVibecode(
    ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", `http://127.0.0.1:${port4}`],
    workDir,
    vaultDir
  );
  assert.equal(exportRes.status, 0, `export-tests failed:\n${exportRes.stdout}\n${exportRes.stderr}`);
  assert.equal(exportRes.json?.ok, true);
  assert.equal(fs.existsSync(exportedTestPath), true);
  const exportedBody = fs.readFileSync(exportedTestPath, "utf8");
  assertNoSecretsInText("exported node-test", exportedBody);
  for (const h of holdouts) {
    assert.equal(exportedBody.includes(h.id), false, `exported test leaked holdout id ${h.id}`);
  }

  const testServer = spawn(process.execPath, [serverScript, String(port4)], {
    cwd: workDir,
    stdio: "ignore",
    windowsHide: true
  });
  try {
    for (let i = 0; i < 40; i++) {
      const ready = await sendHttpRequest(`http://127.0.0.1:${port4}/health`)
        .then((r) => r.status === 200)
        .catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const nodeTestRes = await runProcess(["--test", exportedTestPath], workDir, {
      VIBECODE_VAULT_DIR: vaultDir
    });
    assert.equal(nodeTestRes.status, 0, `exported node --test failed:\n${nodeTestRes.stdout}\n${nodeTestRes.stderr}`);
  } finally {
    testServer.kill("SIGKILL");
    if (testServer.exitCode === null) {
      await once(testServer, "close").catch(() => {});
    }
  }

  const sarifPath = path.join(reportsDir, "report.sarif");
  const junitPath = path.join(reportsDir, "report.xml");
  const badgePath = path.join(reportsDir, "badge.svg");
  const markdownPath = path.join(reportsDir, "pr-summary.md");
  const htmlPath = path.join(reportsDir, "report.html");
  const reportRes = await runVibecode(
    [
      "report",
      "--sarif",
      sarifPath,
      "--junit",
      junitPath,
      "--badge",
      badgePath,
      "--markdown",
      markdownPath,
      "--out",
      htmlPath
    ],
    workDir,
    vaultDir
  );
  assert.equal(reportRes.status, 0, `report failed:\n${reportRes.stdout}\n${reportRes.stderr}`);
  assert.equal(reportRes.json?.ok, true);
  for (const artifact of [sarifPath, junitPath, badgePath, markdownPath, htmlPath]) {
    assert.equal(fs.existsSync(artifact), true, `missing report artifact: ${artifact}`);
    assertNoSecretsInText(artifact, fs.readFileSync(artifact, "utf8"));
  }

  console.log(
    `4. export-tests (node --test) + report (sarif, junit, badge, markdown, html) -> ok (exported=${exportRes.json?.exportedCount}, artifacts=5)`
  );

  // 5. Stdio JSON-RPC 2.0 MCP (`initialize`, `vibecode_status`, `vibecode_verify`, `vibecode_diagnose`)
  const port5 = await allocateEphemeralPort();
  const mcpServer = spawn(process.execPath, [serverScript, String(port5)], {
    cwd: workDir,
    stdio: "ignore",
    windowsHide: true
  });
  try {
    for (let i = 0; i < 40; i++) {
      const ready = await sendHttpRequest(`http://127.0.0.1:${port5}/health`)
        .then((r) => r.status === 200)
        .catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const mcp = startMcpStdio(workDir, vaultDir);
    try {
      const initRes = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "tech-cycle3-dogfood", version: "1.0.0" }
      });
      assert.equal(initRes.jsonrpc, "2.0");
      mcp.notify("notifications/initialized");

      const statusRes = await mcp.request("tools/call", {
        name: "vibecode_status",
        arguments: {}
      });
      const statusData = (
        statusRes.result as { structuredContent?: { contract?: { domains?: string[] } } }
      )?.structuredContent;
      assert.deepEqual(statusData?.contract?.domains, ["api"]);

      const mcpVerifyRes = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          target: `http://127.0.0.1:${port5}`,
          strict: true,
          vars: { API_TOKEN: API_TOKEN_SECRET }
        }
      });
      const verifyData = (
        mcpVerifyRes.result as {
          structuredContent?: { gate?: { passed?: boolean }; hard?: { passed?: number; total?: number; parity?: number } };
        }
      )?.structuredContent;
      assert.equal(verifyData?.gate?.passed, true);
      assert.equal(verifyData?.hard?.parity, 1);
      assert.equal(verifyData?.hard?.passed, 3);

      const mcpDiagRes = await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { includeStrength: true }
      });
      const diagData = (
        mcpDiagRes.result as {
          structuredContent?: { ok?: boolean; totalDiagnosed?: number; strength?: { score?: number } };
        }
      )?.structuredContent;
      assert.equal(diagData?.ok, true);
      assert.equal(diagData?.totalDiagnosed, 0);
      assert.equal(typeof diagData?.strength?.score, "number");

      console.log(
        `5. mcp stdio (status, verify, diagnose) -> ok (hard=${verifyData?.hard?.passed}/${verifyData?.hard?.total}, parity=1, diagnosed=0)`
      );
    } finally {
      await mcp.close();
    }
  } finally {
    mcpServer.kill("SIGKILL");
    if (mcpServer.exitCode === null) {
      await once(mcpServer, "close").catch(() => {});
    }
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
