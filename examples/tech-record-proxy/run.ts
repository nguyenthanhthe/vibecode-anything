#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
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

interface EphemeralOrdersApi {
  origin: string;
  baseUrl: string;
  hits: Array<{ method: string; url: string; auth?: string; apiKey?: string }>;
  close: () => Promise<void>;
}

const ANSI_RE = /\x1b\[[0-9;]*m/;
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const AUTH_SECRET = "Bearer demo-proxy-secret-token";
const API_KEY_SECRET = "rk_live_demo_secret";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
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
        json = JSON.parse(stdout) as CliJson;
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
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function startOrdersApi(): Promise<EphemeralOrdersApi> {
  const hits: Array<{ method: string; url: string; auth?: string; apiKey?: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawUrl = req.url ?? "/";
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const bodyStr = Buffer.concat(chunks).toString("utf8");

      hits.push({
        method,
        url: rawUrl,
        auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined
      });

      const sendJson = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      };

      if (method === "GET" && parsed.pathname === "/v1/health") {
        sendJson(200, { ok: true, service: "orders-api" });
        return;
      }

      if (method === "POST" && parsed.pathname === "/v1/orders") {
        let payload: Record<string, unknown> = {};
        try {
          payload = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
        } catch {
          payload = {};
        }
        sendJson(201, {
          id: "ord-1",
          sku: typeof payload.sku === "string" ? payload.sku : "SKU-1",
          qty: typeof payload.qty === "number" ? payload.qty : 1,
          status: "confirmed"
        });
        return;
      }

      if (method === "GET" && parsed.pathname === "/v1/orders/ord-1") {
        sendJson(200, {
          id: "ord-1",
          sku: "SKU-1",
          qty: 2,
          status: "confirmed"
        });
        return;
      }

      sendJson(404, { error: "not_found" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    baseUrl: `${origin}/v1`,
    hits,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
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

  return { request, notify, close, stderr: () => stderr };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-record-proxy-"));
const workDir = path.join(tempRoot, "work");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  const api = await startOrdersApi();
  try {
    // 1. Spawn `vibecode-anything record --upstream ... --port 0 --max-requests 3 --pretty`
    const recordChild = spawn(
      process.execPath,
      [CLI, "record", "--upstream", api.baseUrl, "--port", "0", "--max-requests", "3", "--pretty"],
      {
        cwd: workDir,
        env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );

    let recordStdout = "";
    let recordStderr = "";
    recordChild.stdout.setEncoding("utf8");
    recordChild.stderr.setEncoding("utf8");
    recordChild.stdout.on("data", (chunk: string) => {
      recordStdout += chunk;
    });

    const listenUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for [RECORD PROXY] listening banner. stderr=${recordStderr}`));
      }, 15000);
      recordChild.stderr.on("data", (chunk: string) => {
        recordStderr += chunk;
        const match = recordStderr.match(/\[RECORD PROXY\] listening on (http:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      recordChild.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      recordChild.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`record proxy exited early (${code}) before listening. stderr=${recordStderr}`));
      });
    });

    // Send 3 live requests through the recording proxy
    const r1 = await sendHttpRequest(`${listenUrl}/health`, { method: "GET" });
    assert.equal(r1.status, 200);

    const r2 = await sendHttpRequest(`${listenUrl}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "SKU-1", qty: 2 })
    });
    assert.equal(r2.status, 201);

    const r3 = await sendHttpRequest(`${listenUrl}/orders/ord-1`, {
      method: "GET",
      headers: {
        Authorization: AUTH_SECRET,
        "X-API-Key": API_KEY_SECRET
      }
    });
    assert.equal(r3.status, 200);

    const [exitCode] = (await once(recordChild, "close")) as [number | null];
    assert.equal(exitCode, 0, `record exited with ${exitCode}\nstdout:\n${recordStdout}\nstderr:\n${recordStderr}`);
    assert.match(recordStdout, /\[RECORD PROXY\] OK \(max_requests\)/);
    assert.equal(ANSI_RE.test(recordStdout), false, "piped --pretty must emit zero ANSI");

    // Verify upstream saw real auth headers on request #3 while persisted artifacts scrubbed them
    assert.equal(api.hits.length, 3);
    assert.equal(api.hits[2]?.auth, AUTH_SECRET);
    assert.equal(api.hits[2]?.apiKey, API_KEY_SECRET);

    const harPath = path.join(workDir, ".vibecode", "recorded.har");
    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");
    assert.equal(fs.existsSync(harPath), true, "expected .vibecode/recorded.har");
    assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
    assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");

    for (const [label, content] of [
      ["recorded.har", fs.readFileSync(harPath, "utf8")],
      ["contract.json", fs.readFileSync(contractPath, "utf8")],
      ["SPEC.md", fs.readFileSync(specPath, "utf8")],
      ["record stdout", recordStdout],
      ["record stderr", recordStderr]
    ] as const) {
      assert.equal(content.includes("demo-proxy-secret-token"), false, `${label} leaked Bearer token`);
      assert.equal(content.includes(API_KEY_SECRET), false, `${label} leaked X-API-Key`);
    }

    const contract = readContract(workDir);
    const holdouts = readHoldouts(workDir);
    assert.deepEqual(contract.target.domains, ["api"]);
    assert.equal(contract.invariants.length + holdouts.length, 3);
    assert.ok(holdouts.length >= 1, "expected vault holdout partition for 3 recorded endpoints");

    console.log(
      `1. record live traffic -> ok (3 recorded -> ${contract.invariants.length} visible + ${holdouts.length} vault holdout, secrets stripped)`
    );

    // 2. Verify the recorded contract against the live upstream origin
    const verifyRes = await runVibecode(["verify", "--target", api.origin, "--strict"], workDir, vaultDir);
    assert.equal(verifyRes.status, 0, `verify failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
    assert.equal(verifyRes.json?.gate?.status, "pass");
    assert.equal(verifyRes.json?.hard?.parity, 1);
    assert.equal(verifyRes.json?.hard?.passed, 3);

    console.log(
      `2. verify recorded contract -> exit 0 (gate=${verifyRes.json?.gate?.status}, hard=${verifyRes.json?.hard?.passed}/${verifyRes.json?.hard?.total}, parity=1)`
    );

    // 3. Export standalone node:test suite AND exercise `vibecode mcp` stdio JSON-RPC 2.0
    const exportedTestPath = path.join(workDir, "recorded-api.test.mjs");
    const exportRes = await runVibecode(
      ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", api.origin],
      workDir,
      vaultDir
    );
    assert.equal(exportRes.status, 0, `export-tests failed:\n${exportRes.stdout}\n${exportRes.stderr}`);
    assert.equal(exportRes.json?.ok, true);
    assert.equal(exportRes.json?.format, "node-test");
    assert.equal(fs.existsSync(exportedTestPath), true);

    const exportedRaw = fs.readFileSync(exportedTestPath, "utf8");
    assert.equal(exportedRaw.includes("demo-proxy-secret-token"), false);
    assert.equal(exportedRaw.includes(API_KEY_SECRET), false);
    for (const h of holdouts) {
      assert.equal(exportedRaw.includes(h.id), false, `exported test leaked holdout ID ${h.id}`);
    }

    const nodeTestRun = await runProcess(["--test", exportedTestPath], workDir, {
      VIBECODE_VAULT_DIR: vaultDir
    });
    assert.equal(
      nodeTestRun.status,
      0,
      `exported node --test failed:\n${nodeTestRun.stdout}\n${nodeTestRun.stderr}`
    );

    const mcp = startMcpStdio(workDir, vaultDir);
    try {
      const initRes = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "tech-record-proxy-example", version: "1.0.0" }
      });
      assert.equal(initRes.jsonrpc, "2.0");
      assert.equal((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "vibecode-anything");
      mcp.notify("notifications/initialized");

      const statusRes = await mcp.request("tools/call", {
        name: "vibecode_status",
        arguments: {}
      });
      const statusText = (
        statusRes.result as { content?: Array<{ text?: string }> }
      )?.content?.[0]?.text ?? "";
      const statusPayload = JSON.parse(statusText) as {
        contract?: { domains?: string[] };
      };
      assert.deepEqual(statusPayload.contract?.domains, ["api"]);

      const mcpVerifyRes = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: api.origin, strict: true }
      });
      const verifyText = (
        mcpVerifyRes.result as { content?: Array<{ text?: string }> }
      )?.content?.[0]?.text ?? "";
      const mcpVerifyPayload = JSON.parse(verifyText) as {
        gate?: { passed?: boolean; status?: string };
        hard?: { passed?: number; total?: number; parity?: number };
      };
      assert.equal(mcpVerifyPayload.gate?.passed, true);
      assert.equal(mcpVerifyPayload.hard?.parity, 1);
      assert.equal(mcpVerifyPayload.hard?.passed, 3);
    } finally {
      await mcp.close();
    }

    console.log(
      `3. export-tests + mcp stdio verify -> ok (exported=${exportRes.json?.exportedCount} tests, nodeTest=exit 0, mcpVerify=pass 3/3)`
    );
  } finally {
    await api.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
