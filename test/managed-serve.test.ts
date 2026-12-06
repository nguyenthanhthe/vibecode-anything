import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { encodePng } from "../dist/core/png.js";
import { readContract, writeContract } from "../dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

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
): Promise<CliResult> {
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
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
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

async function checkTcpClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (closed: boolean) => {
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(false));
    socket.once("error", () => done(true));
    socket.once("timeout", () => done(true));
  });
}

function writeTestHttpServerScript(filePath: string, options: { stateFile?: string } = {}): void {
  const stateExpr = options.stateFile ? JSON.stringify(options.stateFile) : "null";
  fs.writeFileSync(
    filePath,
    `import fs from "node:fs";
import http from "node:http";

const port = Number(process.argv[2]);
const readyDelayMs = Number(process.argv[3] || "0");
const stateFile = ${stateExpr};

function readTotal() {
  if (!stateFile) return 42;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return Number(parsed.total ?? 42);
  } catch {
    return 999;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/v1/quote") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, total: readTotal() }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Managed Demo</title></head><body><main><h1>Managed Serve</h1></main></body></html>");
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

setTimeout(() => {
  server.listen(port, "127.0.0.1");
}, readyDelayMs);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  });
}
`,
    "utf8"
  );
}

function createApiQuoteContract(dir: string): void {
  writeContract(
    {
      schemaVersion: "0.2.0",
      createdAt: "2026-01-01T00:00:00.000Z",
      generator: { name: "vibecode-anything", version: "0.5.0", adapter: "api" },
      target: { name: "managed-api", domains: ["api"], sources: [{ id: "src-1", kind: "api", ref: "openapi.yaml" }] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn" },
      invariants: [
        {
          id: "inv-health",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "GET /health returns ok",
          tags: ["api", "health"],
          sourceId: "src-1",
          input: { method: "GET", path: "/health" },
          expected: { status: 200, jsonMatch: { ok: true } },
          tolerance: {}
        },
        {
          id: "inv-quote",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "GET /v1/quote returns total=42",
          tags: ["api", "quote"],
          sourceId: "src-1",
          input: { method: "GET", path: "/v1/quote" },
          expected: { status: 200, jsonMatch: { ok: true, total: 42 } },
          tolerance: {}
        }
      ]
    },
    dir,
    { force: true }
  );
}

function startMcpStdio(cwd: string, vaultDir: string, extraPathDir?: string, adbShimPath?: string) {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const nextPath = extraPathDir ? `${extraPathDir}${path.delimiter}${currentPath}` : currentPath;
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: {
      ...process.env,
      [pathKey]: nextPath,
      ...(adbShimPath ? { VIBECODE_ADB_PATH: adbShimPath } : {}),
      VIBECODE_VAULT_DIR: vaultDir,
      VIBECODE_MCP_DEBUG: ""
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const pending = new Map<number, { resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }>();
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
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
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

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return encodePng({ width, height, data });
}

function createMockAdbBinDir(dir: string, pngBuf: Buffer): string {
  const binDir = path.join(dir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const refPngPath = path.join(binDir, "device-screen.png");
  fs.writeFileSync(refPngPath, pngBuf);

  const mockAdbJs = path.join(binDir, "adb-mock.mjs");
  fs.writeFileSync(
    mockAdbJs,
    `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const joined = args.join(" ");
const refPng = ${JSON.stringify(refPngPath)};
const uiXml = '<hierarchy rotation="0"><node text="Managed Home" resource-id="com.example.managed:id/title"/><node text="Launch" resource-id="com.example.managed:id/btn"/></hierarchy>';

if (joined === "devices") {
  process.stdout.write("List of devices attached\\nemulator-5554\\tdevice\\n");
  process.exit(0);
}
if (joined.includes("shell pm path")) {
  process.stdout.write("package:/data/app/com.example.managed/base.apk\\n");
  process.exit(0);
}
if (joined.includes("logcat -c")) {
  process.exit(0);
}
if (joined.includes("shell am start") || joined.includes("shell monkey")) {
  process.stdout.write("Status: ok\\n");
  process.exit(0);
}
if (joined.includes("shell pidof")) {
  process.stdout.write("4321\\n");
  process.exit(0);
}
if (joined.includes("logcat -d")) {
  process.stdout.write("");
  process.exit(0);
}
if (joined.includes("shell uiautomator dump") || joined.includes("shell screencap -p") || joined.includes("shell rm -f")) {
  process.exit(0);
}
if (args.includes("pull")) {
  const pullIdx = args.indexOf("pull");
  const remote = args[pullIdx + 1] || "";
  const localOut = args[pullIdx + 2] || "";
  if (localOut) {
    fs.mkdirSync(path.dirname(localOut), { recursive: true });
    if (remote.endsWith(".xml")) {
      fs.writeFileSync(localOut, uiXml, "utf8");
    } else {
      fs.copyFileSync(refPng, localOut);
    }
  }
  process.exit(0);
}
process.exit(0);
`,
    "utf8"
  );

  // Cross-platform shims: adb.cmd for Windows, adb for POSIX
  fs.writeFileSync(
    path.join(binDir, "adb.cmd"),
    `@echo off\r\n"${process.execPath}" "${mockAdbJs}" %*\r\n`,
    "utf8"
  );
  const posixShim = path.join(binDir, "adb");
  fs.writeFileSync(
    posixShim,
    `#!/bin/sh\nexec "${process.execPath}" "${mockAdbJs}" "$@"\n`,
    "utf8"
  );
  if (process.platform !== "win32") {
    fs.chmodSync(posixShim, 0o755);
  }
  return binDir;
}

/* ---------------------------------------------------------------- *
 * 1. Managed Serve across verify (HTTP, TCP, config.json) & flake
 * ---------------------------------------------------------------- */

test("managed-serve: verify supports --serve + HTTP/TCP --wait-on + .vibecode/config.json and tears down cleanly", async () => {
  const dir = makeTempDir("vc-ms-verify-");
  const vault = makeTempDir("vc-ms-vault-");
  try {
    createApiQuoteContract(dir);
    const serverScript = path.join(dir, "server.mjs");
    writeTestHttpServerScript(serverScript);

    // A. HTTP --wait-on + --serve-timeout
    const portHttp = await allocateEphemeralPort();
    const resHttp = await runCliAsync(
      [
        "verify",
        "--target",
        `http://127.0.0.1:${portHttp}`,
        "--serve",
        `"${process.execPath}" "${serverScript}" ${portHttp} 60`,
        "--wait-on",
        `http://127.0.0.1:${portHttp}/health`,
        "--serve-timeout",
        "8000",
        "--strict"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(resHttp.status, 0, `HTTP verify failed:\n${resHttp.stdout}\n${resHttp.stderr}`);
    assert.equal((resHttp.json?.gate as { passed?: boolean } | undefined)?.passed, true);
    assert.equal(await checkTcpClosed(portHttp), true, "managed server port must be closed after verify exits");

    // B. TCP --wait-on
    const portTcp = await allocateEphemeralPort();
    const resTcp = await runCliAsync(
      [
        "verify",
        "--target",
        `http://127.0.0.1:${portTcp}`,
        "--serve",
        `"${process.execPath}" "${serverScript}" ${portTcp} 50`,
        "--wait-on",
        `tcp://127.0.0.1:${portTcp}`,
        "--strict"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(resTcp.status, 0, `TCP verify failed:\n${resTcp.stdout}\n${resTcp.stderr}`);
    assert.equal((resTcp.json?.gate as { passed?: boolean } | undefined)?.passed, true);
    assert.equal(await checkTcpClosed(portTcp), true, "managed server port must be closed after TCP verify exits");

    // C. .vibecode/config.json (serve argv array, waitOn, serveTimeoutMs, targets) + flake
    const portCfg = await allocateEphemeralPort();
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify(
        {
          targets: { api: `http://127.0.0.1:${portCfg}` },
          serve: [process.execPath, serverScript, String(portCfg), "40"],
          waitOn: `http://127.0.0.1:${portCfg}/health`,
          serveTimeoutMs: 8000
        },
        null,
        2
      ),
      "utf8"
    );

    const resCfgVerify = await runCliAsync(["verify", "--strict"], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(resCfgVerify.status, 0, `config verify failed:\n${resCfgVerify.stdout}\n${resCfgVerify.stderr}`);
    assert.equal((resCfgVerify.json?.gate as { passed?: boolean } | undefined)?.passed, true);
    assert.equal(await checkTcpClosed(portCfg), true);

    const resFlake = await runCliAsync(["flake", "--runs", "2", "--strict"], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(resFlake.status, 0, `config flake failed:\n${resFlake.stdout}\n${resFlake.stderr}`);
    assert.equal(resFlake.json?.ok, true);
    assert.equal(await checkTcpClosed(portCfg), true);
  } finally {
    removeDirSafe(dir);
    removeDirSafe(vault);
  }
});

/* ---------------------------------------------------------------- *
 * 2. Managed Serve across ingest, lock, record, and run
 * ---------------------------------------------------------------- */

test("managed-serve: ingest, lock, record, and run --agent mock:... work end-to-end", async () => {
  const dir = makeTempDir("vc-ms-cmds-");
  const vault = makeTempDir("vc-ms-vault2-");
  try {
    const serverScript = path.join(dir, "server.mjs");
    const stateFile = path.join(dir, "state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ total: 42 }), "utf8");
    writeTestHttpServerScript(serverScript, { stateFile });

    // A. ingest --domain web --serve --wait-on
    const portIngest = await allocateEphemeralPort();
    const ingestRes = await runCliAsync(
      [
        "ingest",
        "--domain",
        "web",
        "--source",
        `http://127.0.0.1:${portIngest}/`,
        "--route",
        "/",
        "--serve",
        `"${process.execPath}" "${serverScript}" ${portIngest} 30`,
        "--wait-on",
        `http://127.0.0.1:${portIngest}/health`,
        "--force"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(ingestRes.status, 0, `ingest --serve failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`);
    assert.equal(ingestRes.json?.ok, true);
    assert.equal(ingestRes.json?.domain, "web");
    assert.equal(await checkTcpClosed(portIngest), true);

    // B. lock with OpenAPI spec + --serve + --wait-on + lock --check
    const lockDir = makeTempDir("vc-ms-lock-");
    try {
      fs.writeFileSync(
        path.join(lockDir, "openapi.yaml"),
        `openapi: 3.0.3
info:
  title: Managed Quote API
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
  /v1/quote:
    get:
      responses:
        "200":
          description: OK
          content:
            application/json:
              example:
                ok: true
                total: 42
`,
        "utf8"
      );
      const portLock = await allocateEphemeralPort();
      const lockRes = await runCliAsync(
        [
          "lock",
          "--source",
          "openapi.yaml",
          "--domain",
          "api",
          "--target",
          `http://127.0.0.1:${portLock}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portLock} 30`,
          "--wait-on",
          `http://127.0.0.1:${portLock}/health`,
          "--force"
        ],
        lockDir,
        { VIBECODE_VAULT_DIR: vault }
      );
      assert.equal(lockRes.status, 0, `lock --serve failed:\n${lockRes.stdout}\n${lockRes.stderr}`);
      assert.equal(lockRes.json?.ok, true);
      assert.equal(await checkTcpClosed(portLock), true);

      const lockCheckRes = await runCliAsync(["lock", "--check"], lockDir, { VIBECODE_VAULT_DIR: vault });
      assert.equal(lockCheckRes.status, 0, `lock --check failed:\n${lockCheckRes.stdout}\n${lockCheckRes.stderr}`);
      assert.equal(lockCheckRes.json?.valid, true);
    } finally {
      removeDirSafe(lockDir);
    }

    // C. record --serve --wait-on --upstream --port 0 --max-requests 2
    const recDir = makeTempDir("vc-ms-record-");
    try {
      const portRec = await allocateEphemeralPort();
      const recChild = spawn(
        process.execPath,
        [
          CLI,
          "record",
          "--upstream",
          `http://127.0.0.1:${portRec}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portRec} 30`,
          "--wait-on",
          `http://127.0.0.1:${portRec}/health`,
          "--port",
          "0",
          "--max-requests",
          "2"
        ],
        {
          cwd: recDir,
          env: { ...process.env, VIBECODE_VAULT_DIR: vault },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        }
      );
      let recStdout = "";
      let recStderr = "";
      recChild.stdout.setEncoding("utf8");
      recChild.stderr.setEncoding("utf8");
      recChild.stdout.on("data", (c: string) => {
        recStdout += c;
      });
      const listenUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          recChild.kill("SIGKILL");
          reject(new Error(`record --serve timed out waiting for listening banner. stderr=${recStderr}`));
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
          reject(new Error(`record --serve exited early (${code}). stderr=${recStderr}`));
        });
      });

      const r1 = await sendHttpRequest(`${listenUrl}/health`);
      assert.equal(r1.status, 200);
      const r2 = await sendHttpRequest(`${listenUrl}/v1/quote`);
      assert.equal(r2.status, 200);

      const [recExit] = (await once(recChild, "close")) as [number | null];
      assert.equal(recExit, 0, `record --serve exited ${recExit}\nstdout:\n${recStdout}\nstderr:\n${recStderr}`);
      assert.equal(fs.existsSync(path.join(recDir, ".vibecode", "recorded.har")), true);
      assert.equal(fs.existsSync(path.join(recDir, ".vibecode", "contract.json")), true);
      assert.equal(await checkTcpClosed(portRec), true);
    } finally {
      removeDirSafe(recDir);
    }

    // D. run --serve --wait-on --agent mock:...
    const runDir = makeTempDir("vc-ms-run-");
    try {
      const runStateFile = path.join(runDir, "state.json");
      fs.writeFileSync(runStateFile, JSON.stringify({ total: 999 }), "utf8");
      const runServer = path.join(runDir, "server.mjs");
      writeTestHttpServerScript(runServer, { stateFile: runStateFile });
      createApiQuoteContract(runDir);

      const mockAgent = path.join(runDir, "mock-agent.mjs");
      fs.writeFileSync(
        mockAgent,
        `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(runStateFile)}, JSON.stringify({ total: 42 }), "utf8");
console.log("patched state.json total=42");
`,
        "utf8"
      );

      const portRun = await allocateEphemeralPort();
      const runRes = await runCliAsync(
        [
          "run",
          "--target",
          `http://127.0.0.1:${portRun}`,
          "--serve",
          `"${process.execPath}" "${runServer}" ${portRun} 30`,
          "--wait-on",
          `http://127.0.0.1:${portRun}/health`,
          "--agent",
          `mock:${mockAgent}`,
          "--max-iterations",
          "3"
        ],
        runDir,
        { VIBECODE_VAULT_DIR: vault }
      );
      assert.equal(runRes.status, 0, `run --serve failed:\n${runRes.stdout}\n${runRes.stderr}`);
      assert.equal(runRes.json?.ok, true);
      assert.equal(runRes.json?.stoppedReason, "passed");
      assert.equal(await checkTcpClosed(portRun), true);
    } finally {
      removeDirSafe(runDir);
    }
  } finally {
    removeDirSafe(dir);
    removeDirSafe(vault);
  }
});

/* ---------------------------------------------------------------- *
 * 3. Error exit codes (SERVE_EXITED, SERVE_TIMEOUT, CONFIG_INVALID)
 *    & Zero-spawn gates (--dry-run, --check, 0-impact --affected)
 * ---------------------------------------------------------------- */

test("managed-serve: SERVE_EXITED (exit 1), SERVE_TIMEOUT (exit 1), CONFIG_INVALID (exit 2), and zero-spawn gates", async () => {
  const dir = makeTempDir("vc-ms-errors-");
  const vault = makeTempDir("vc-ms-vault3-");
  try {
    createApiQuoteContract(dir);

    const crashScript = path.join(dir, "crash.mjs");
    fs.writeFileSync(crashScript, 'console.error("fatal startup failure"); process.exit(17);\n', "utf8");

    const hangScript = path.join(dir, "hang.mjs");
    fs.writeFileSync(hangScript, "setInterval(() => {}, 1000);\n", "utf8");

    const sentinelFile = path.join(dir, "spawn-sentinel.txt");
    const sentinelScript = path.join(dir, "sentinel.mjs");
    fs.writeFileSync(
      sentinelScript,
      `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(sentinelFile)}, "spawned\\n");\n`,
      "utf8"
    );

    // 1. SERVE_EXITED (exit 1)
    const portDead = await allocateEphemeralPort();
    const exitedRes = await runCliAsync(
      [
        "verify",
        "--target",
        `http://127.0.0.1:${portDead}`,
        "--serve",
        `"${process.execPath}" "${crashScript}"`,
        "--wait-on",
        `http://127.0.0.1:${portDead}/health`,
        "--serve-timeout",
        "5000"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(exitedRes.status, 1);
    assert.match(exitedRes.stderr, /SERVE_EXITED/);

    // 2. SERVE_TIMEOUT (exit 1)
    const timeoutRes = await runCliAsync(
      [
        "verify",
        "--target",
        `http://127.0.0.1:${portDead}`,
        "--serve",
        `"${process.execPath}" "${hangScript}"`,
        "--wait-on",
        `http://127.0.0.1:${portDead}/health`,
        "--serve-timeout",
        "250"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(timeoutRes.status, 1);
    assert.match(timeoutRes.stderr, /SERVE_TIMEOUT/);

    // 3. CONFIG_INVALID (exit 2) cases
    const invalidCases: Array<{ name: string; args: string[] }> = [
      {
        name: "wait-on without serve",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--wait-on", `http://127.0.0.1:${portDead}/health`]
      },
      {
        name: "serve-timeout without serve",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve-timeout", "5000"]
      },
      {
        name: "serve-timeout below minimum",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve", `"${process.execPath}" "${hangScript}"`, "--serve-timeout", "50"]
      },
      {
        name: "serve-timeout non-numeric",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve", `"${process.execPath}" "${hangScript}"`, "--serve-timeout", "abc"]
      },
      {
        name: "duplicate --serve",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve", "node a.js", "--serve", "node b.js"]
      },
      {
        name: "SSRF metadata --wait-on",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve", `"${process.execPath}" "${hangScript}"`, "--wait-on", "http://169.254.169.254/latest"]
      },
      {
        name: "unquoted shell chaining in --serve",
        args: ["verify", "--target", `http://127.0.0.1:${portDead}`, "--serve", "node a.js && echo evil"]
      }
    ];

    for (const c of invalidCases) {
      const res = await runCliAsync(c.args, dir, { VIBECODE_VAULT_DIR: vault });
      assert.equal(res.status, 2, `${c.name} should exit 2, got ${res.status}\nstderr=${res.stderr}`);
      assert.match(res.stderr, /CONFIG_INVALID/, `${c.name} missing CONFIG_INVALID`);
    }

    // Invalid .vibecode/config.json serveTimeoutMs -> exit 2
    fs.writeFileSync(path.join(dir, ".vibecode", "config.json"), JSON.stringify({ serve: ["node", "a.js"], serveTimeoutMs: 50 }), "utf8");
    const badCfgRes = await runCliAsync(["verify", "--target", `http://127.0.0.1:${portDead}`], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(badCfgRes.status, 2);
    assert.match(badCfgRes.stderr, /CONFIG_INVALID/);
    fs.rmSync(path.join(dir, ".vibecode", "config.json"), { force: true });

    // 4. Zero server process spawn on --dry-run / --check / 0-impact --affected
    const dryRunRes = await runCliAsync(
      [
        "run",
        "--target",
        `http://127.0.0.1:${portDead}`,
        "--serve",
        `"${process.execPath}" "${sentinelScript}"`,
        "--agent",
        "mock:unused.mjs",
        "--dry-run"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(dryRunRes.status, 0, `run --dry-run failed: ${dryRunRes.stderr}`);
    assert.equal(fs.existsSync(sentinelFile), false, "run --dry-run must not spawn --serve");

    const dryRecordRes = await runCliAsync(
      [
        "record",
        "--upstream",
        `http://127.0.0.1:${portDead}`,
        "--serve",
        `"${process.execPath}" "${sentinelScript}"`,
        "--dry-run"
      ],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(dryRecordRes.status, 0, `record --dry-run failed: ${dryRecordRes.stderr}`);
    assert.equal(fs.existsSync(sentinelFile), false, "record --dry-run must not spawn --serve");

    const lockCheckRes = await runCliAsync(
      ["lock", "--check", "--serve", `"${process.execPath}" "${sentinelScript}"`],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    // lock.json doesn't exist -> exit 2, and sentinel must NOT be spawned
    assert.equal(lockCheckRes.status, 2);
    assert.equal(fs.existsSync(sentinelFile), false, "lock --check must not spawn --serve");

    // 0-impact verify --affected in isolated git repo
    const gitDir = makeTempDir("vc-ms-git-");
    try {
      createApiQuoteContract(gitDir);
      const gitSentinel = path.join(gitDir, "git-sentinel.txt");
      const gitSentinelScript = path.join(gitDir, "sentinel.mjs");
      fs.writeFileSync(
        gitSentinelScript,
        `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(gitSentinel)}, "spawned\\n");\n`,
        "utf8"
      );
      fs.writeFileSync(path.join(gitDir, "README.md"), "# Demo\n", "utf8");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com"
      };
      const runGit = (args: string[]) => {
        const g = spawnSync("git", args, { cwd: gitDir, env: gitEnv, encoding: "utf8", windowsHide: true });
        assert.equal(g.status, 0, `git ${args.join(" ")} failed: ${g.stderr}`);
      };
      runGit(["init"]);
      runGit(["add", "."]);
      runGit(["commit", "-m", "init"]);
      // Docs-only change -> 0 impacted invariants
      fs.writeFileSync(path.join(gitDir, "README.md"), "# Demo updated\n", "utf8");

      const affectedRes = await runCliAsync(
        [
          "verify",
          "--affected",
          "--target",
          `http://127.0.0.1:${portDead}`,
          "--serve",
          `"${process.execPath}" "${gitSentinelScript}"`
        ],
        gitDir,
        { VIBECODE_VAULT_DIR: vault }
      );
      assert.equal(affectedRes.status, 0, `verify --affected failed: ${affectedRes.stderr}`);
      assert.equal(fs.existsSync(gitSentinel), false, "0-impact verify --affected must not spawn --serve");
    } finally {
      removeDirSafe(gitDir);
    }
  } finally {
    removeDirSafe(dir);
    removeDirSafe(vault);
  }
});

/* ---------------------------------------------------------------- *
 * 4. Stdio MCP: v0.5.0 schema parity + test/android/noDefaultProbes
 * ---------------------------------------------------------------- */

test("managed-serve: stdio MCP tools/list and vibecode_ingest/vibecode_verify/vibecode_lock cover test, android, noDefaultProbes, and device", async () => {
  const dir = makeTempDir("vc-ms-mcp-");
  const vault = makeTempDir("vc-ms-mcp-vault-");
  try {
    const pngBuf = makeSolidPng(16, 16, 20, 120, 220);
    const mockBinDir = createMockAdbBinDir(dir, pngBuf);

    // Prepare test runner script + strict CLI script
    const testRunner = path.join(dir, "run-tests.mjs");
    fs.writeFileSync(
      testRunner,
      `if (process.argv.slice(2).length > 0) { console.error("unexpected flags"); process.exit(2); }
console.log("ALL TESTS PASSED\\n4 passed in 12ms");
`,
      "utf8"
    );

    const cliScript = path.join(dir, "strict-cli.mjs");
    fs.writeFileSync(
      cliScript,
      `if (process.argv.slice(2).length > 0) { console.error("unexpected flag"); process.exit(2); }
console.log("READY");
`,
      "utf8"
    );

    const mcp = startMcpStdio(
      dir,
      vault,
      mockBinDir,
      path.join(mockBinDir, process.platform === "win32" ? "adb.cmd" : "adb")
    );
    try {
      const init = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "managed-serve-test", version: "1.0.0" }
      });
      assert.equal(init.jsonrpc, "2.0");
      mcp.notify("notifications/initialized");

      const listRes = await mcp.request("tools/list", {});
      const tools = (listRes.result as { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, Record<string, unknown>> } }> })?.tools ?? [];
      for (const toolName of ["vibecode_ingest", "vibecode_lock"]) {
        const tool = tools.find((t) => t.name === toolName);
        assert.ok(tool, `Missing MCP tool ${toolName}`);
        const props = tool.inputSchema?.properties ?? {};
        const domainEnum = (props.domain?.enum as string[] | undefined) ?? [];
        assert.ok(domainEnum.includes("test"), `${toolName} domain enum missing "test"`);
        assert.ok(domainEnum.includes("android"), `${toolName} domain enum missing "android"`);
        assert.equal(props.noDefaultProbes?.type, "boolean", `${toolName} missing noDefaultProbes boolean`);
        assert.equal(props.device?.type, "string", `${toolName} missing device string`);
      }

      // 1. vibecode_ingest + vibecode_verify for domain="test"
      const testIngest = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: {
          domain: "test",
          source: `node ${path.basename(testRunner)}`,
          force: true
        }
      });
      assert.equal((testIngest.result as { isError?: boolean })?.isError, undefined, JSON.stringify(testIngest.result));
      const testIngestData = (testIngest.result as { structuredContent?: { domain?: string } })?.structuredContent;
      assert.equal(testIngestData?.domain, "test");

      const testVerify = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: `node ${path.basename(testRunner)}`, strict: true }
      });
      const testVerifyData = (testVerify.result as { structuredContent?: { gate?: { passed?: boolean } } })?.structuredContent;
      assert.equal(testVerifyData?.gate?.passed, true);

      // 2. vibecode_lock for domain="cli" with noDefaultProbes=true
      const lockCli = await mcp.request("tools/call", {
        name: "vibecode_lock",
        arguments: {
          domain: "cli",
          source: `node ${path.basename(cliScript)}`,
          probes: [""],
          noDefaultProbes: true,
          force: true
        }
      });
      assert.equal((lockCli.result as { isError?: boolean })?.isError, undefined, JSON.stringify(lockCli.result));
      const lockData = (lockCli.result as { structuredContent?: { ok?: boolean; manifest?: { visibleInvariants?: number; holdoutInvariants?: number } } })?.structuredContent;
      assert.equal(lockData?.ok, true);
      assert.equal(lockData?.manifest?.visibleInvariants, 1);
      assert.equal(lockData?.manifest?.holdoutInvariants, 0);

      // 3. vibecode_ingest + vibecode_verify for domain="android" with device="emulator-5554"
      const androidIngest = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: {
          domain: "android",
          source: "com.example.managed/.MainActivity",
          device: "emulator-5554",
          force: true
        }
      });
      assert.equal((androidIngest.result as { isError?: boolean })?.isError, undefined, JSON.stringify(androidIngest.result));
      const androidIngestData = (androidIngest.result as { structuredContent?: { domain?: string; invariants?: number } })?.structuredContent;
      assert.equal(androidIngestData?.domain, "android");
      assert.equal(androidIngestData?.invariants, 2);

      const androidVerify = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: "com.example.managed/.MainActivity", strict: true }
      });
      const androidVerifyData = (androidVerify.result as { structuredContent?: { gate?: { passed?: boolean }; hard?: { passed?: number } } })?.structuredContent;
      assert.equal(androidVerifyData?.gate?.passed, true);
      assert.equal(androidVerifyData?.hard?.passed, 1);

      // 4. Reject invalid device flag injection / path escape on MCP
      const badDeviceRes = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: {
          domain: "android",
          source: "com.example.managed/.MainActivity",
          device: "-s evil",
          force: true
        }
      });
      assert.equal((badDeviceRes.result as { isError?: boolean })?.isError, true);

      const badApkRes = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: {
          domain: "android",
          source: "../../outside.apk::com.example.managed/.MainActivity",
          device: "emulator-5554",
          force: true
        }
      });
      assert.equal((badApkRes.result as { isError?: boolean })?.isError, true);
    } finally {
      await mcp.close();
    }

    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "repo root must not have .vibecode/");
    assert.equal(fs.existsSync(path.join(ROOT, "examples", ".vibecode")), false, "examples/ must not have .vibecode/");
  } finally {
    removeDirSafe(dir);
    removeDirSafe(vault);
  }
});
