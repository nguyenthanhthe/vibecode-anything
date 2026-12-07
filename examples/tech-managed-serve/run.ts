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

import { readContract } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  gate?: { passed?: boolean; status?: string; exitCode?: number };
  hard?: { passed?: number; total?: number; parity?: number };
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

function sendHttpRequest(urlStr: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET"
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-managed-serve-"));
const workDir = path.join(tempRoot, "work");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // Ephemeral zero-dep HTTP server script managed entirely by `--serve`
  const serverScript = path.join(workDir, "server.mjs");
  fs.writeFileSync(
    serverScript,
    `import http from "node:http";

const port = Number(process.argv[2]);
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "managed-demo" }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/v1/items") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ id: "item-1", name: "Widget" }] }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Managed Demo</title></head><body><main><h1>Catalog</h1></main></body></html>");
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

setTimeout(() => server.listen(port, "127.0.0.1"), 40);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  });
}
`,
    "utf8"
  );

  const openApiSpec = path.join(workDir, "openapi.yaml");
  fs.writeFileSync(
    openApiSpec,
    `openapi: 3.0.3
info:
  title: Managed Serve Demo API
  version: 1.0.0
paths:
  /health:
    get:
      responses:
        "200":
          description: OK
          content:
            application/json:
              example:
                ok: true
                service: managed-demo
  /v1/items:
    get:
      responses:
        "200":
          description: Items
          content:
            application/json:
              example:
                items:
                  - id: item-1
                    name: Widget
`,
    "utf8"
  );

  // 1. CLI `ingest` + `verify --strict` with `--serve`, `--wait-on`, and `--serve-timeout`
  const port1 = await allocateEphemeralPort();
  const ingestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "web",
      "--source",
      `http://127.0.0.1:${port1}/`,
      "--route",
      "/",
      "--serve",
      `"${process.execPath}" "${serverScript}" ${port1}`,
      "--wait-on",
      `http://127.0.0.1:${port1}/health`,
      "--serve-timeout",
      "8000",
      "--force"
    ],
    workDir,
    vaultDir
  );
  assert.equal(ingestRes.status, 0, `ingest --serve failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`);
  assert.equal(ingestRes.json?.ok, true);

  const verifyWebRes = await runVibecode(
    [
      "verify",
      "--target",
      `http://127.0.0.1:${port1}`,
      "--serve",
      `"${process.execPath}" "${serverScript}" ${port1}`,
      "--wait-on",
      `http://127.0.0.1:${port1}/health`,
      "--strict"
    ],
    workDir,
    vaultDir
  );
  assert.equal(verifyWebRes.status, 0, `verify --serve failed:\n${verifyWebRes.stdout}\n${verifyWebRes.stderr}`);
  assert.equal(verifyWebRes.json?.gate?.passed, true);

  console.log(
    `1. ingest + verify --strict (--serve + --wait-on) -> ok (domain=web, gate=${verifyWebRes.json?.gate?.status})`
  );

  // 2. `.vibecode/config.json` with `serve`, `waitOn`, `serveTimeoutMs`, `targets` -> `verify` & `flake`
  const port2 = await allocateEphemeralPort();
  const ingestApiRes = await runVibecode(["ingest", "--source", openApiSpec, "--force"], workDir, vaultDir);
  assert.equal(ingestApiRes.status, 0, `ingest openapi failed:\n${ingestApiRes.stdout}\n${ingestApiRes.stderr}`);

  fs.writeFileSync(
    path.join(workDir, ".vibecode", "config.json"),
    JSON.stringify(
      {
        targets: { api: `http://127.0.0.1:${port2}` },
        serve: [process.execPath, serverScript, String(port2)],
        waitOn: `http://127.0.0.1:${port2}/health`,
        serveTimeoutMs: 8000
      },
      null,
      2
    ),
    "utf8"
  );

  const cfgVerifyRes = await runVibecode(["verify", "--strict"], workDir, vaultDir);
  assert.equal(cfgVerifyRes.status, 0, `config verify failed:\n${cfgVerifyRes.stdout}\n${cfgVerifyRes.stderr}`);
  assert.equal(cfgVerifyRes.json?.gate?.passed, true);

  const cfgFlakeRes = await runVibecode(["flake", "--runs", "2", "--strict"], workDir, vaultDir);
  assert.equal(cfgFlakeRes.status, 0, `config flake failed:\n${cfgFlakeRes.stdout}\n${cfgFlakeRes.stderr}`);
  assert.equal(cfgFlakeRes.json?.ok, true);

  console.log(
    `2. .vibecode/config.json verify + flake (--runs 2) -> ok (hard=${cfgVerifyRes.json?.hard?.passed}/${cfgVerifyRes.json?.hard?.total}, parity=1)`
  );

  // 3. `record --serve --wait-on` + stdio MCP verification against a live managed server
  const recWorkDir = path.join(tempRoot, "rec-work");
  fs.mkdirSync(recWorkDir, { recursive: true });
  const port3 = await allocateEphemeralPort();
  const recChild = spawn(
    process.execPath,
    [
      CLI,
      "record",
      "--upstream",
      `http://127.0.0.1:${port3}`,
      "--serve",
      `"${process.execPath}" "${serverScript}" ${port3}`,
      "--wait-on",
      `http://127.0.0.1:${port3}/health`,
      "--port",
      "0",
      "--max-requests",
      "2"
    ],
    {
      cwd: recWorkDir,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  let recStderr = "";
  let recStdout = "";
  recChild.stdout.setEncoding("utf8");
  recChild.stderr.setEncoding("utf8");
  recChild.stdout.on("data", (c: string) => {
    recStdout += c;
  });
  const listenUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      recChild.kill("SIGKILL");
      reject(new Error(`record timed out waiting for listening banner. stderr=${recStderr}`));
    }, 20_000);
    recChild.stderr.on("data", (c: string) => {
      recStderr += c;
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
  assert.equal((await sendHttpRequest(`${listenUrl}/v1/items`)).status, 200);

  const [recCode] = (await once(recChild, "close")) as [number | null];
  assert.equal(recCode, 0, `record exited ${recCode}\nstdout:\n${recStdout}\nstderr:\n${recStderr}`);
  const recordedContract = readContract(recWorkDir);
  assert.equal(recordedContract.target.domains[0], "api");

  // Also verify via stdio MCP while an ephemeral server instance answers
  const portMcp = await allocateEphemeralPort();
  const mcpServerChild = spawn(process.execPath, [serverScript, String(portMcp)], {
    cwd: recWorkDir,
    stdio: "ignore",
    windowsHide: true
  });
  try {
    // Wait briefly until portMcp accepts TCP connections
    for (let i = 0; i < 40; i++) {
      const ok = await sendHttpRequest(`http://127.0.0.1:${portMcp}/health`)
        .then((r) => r.status === 200)
        .catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const mcp = startMcpStdio(recWorkDir, vaultDir);
    try {
      const init = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "tech-managed-serve-example", version: "1.0.0" }
      });
      assert.equal(init.jsonrpc, "2.0");
      mcp.notify("notifications/initialized");

      const statusRes = await mcp.request("tools/call", {
        name: "vibecode_status",
        arguments: {}
      });
      const statusData = (statusRes.result as { structuredContent?: { contract?: { domains?: string[] } } })
        ?.structuredContent;
      assert.deepEqual(statusData?.contract?.domains, ["api"]);

      const verifyRes = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: `http://127.0.0.1:${portMcp}`, strict: true }
      });
      const verifyData = (
        verifyRes.result as {
          structuredContent?: { gate?: { passed?: boolean }; hard?: { passed?: number; total?: number } };
        }
      )?.structuredContent;
      assert.equal(verifyData?.gate?.passed, true);

      console.log(
        `3. record (--serve + --wait-on) + mcp stdio verify -> ok (recorded=${recordedContract.invariants.length} visible, mcpVerify=${verifyData?.hard?.passed}/${verifyData?.hard?.total})`
      );
    } finally {
      await mcp.close();
    }
  } finally {
    mcpServerChild.kill("SIGKILL");
    if (mcpServerChild.exitCode === null) {
      await once(mcpServerChild, "close").catch(() => {});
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
