#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encodeWsServerFrame } from "../../dist/core/mock-server.js";
import { decodeWsFrames, readContract } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  saved?: boolean;
  recordedCount?: number;
  strictQuery?: boolean;
  suggestedDomains?: string[];
  streamHints?: Array<{ kind?: string; path?: string }>;
  slices?: Array<{ id?: string; domain?: string }>;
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
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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

async function startServer(
  handler: http.RequestListener,
  wsHandler?: (msg: string, sendText: (text: string) => void, closeWith: (code: number) => void) => void
): Promise<{ httpUrl: string; wsUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const sockets = new Set<net.Socket>();
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
  });
  if (wsHandler) {
    server.on("upgrade", (req, rawSocket, head) => {
      const socket = rawSocket as net.Socket;
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const key = String(req.headers["sec-websocket-key"] || "");
      const accept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const sendText = (text: string): void => {
        if (socket.writable && !socket.destroyed) {
          socket.write(encodeWsServerFrame(0x1, Buffer.from(text, "utf8")));
        }
      };
      const closeWith = (code: number): void => {
        if (socket.writable && !socket.destroyed) {
          const b = Buffer.alloc(2);
          b.writeUInt16BE(code & 0xffff, 0);
          socket.write(encodeWsServerFrame(0x8, b));
          socket.end();
        }
      };
      let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const processBuf = (): void => {
        const dec = decodeWsFrames(buf, 1024 * 1024);
        buf = Buffer.from(dec.remainder);
        for (const f of dec.frames) {
          if (f.opcode === 0x8) {
            closeWith(1000);
            return;
          }
          if (f.opcode === 0x9) {
            if (socket.writable && !socket.destroyed) {
              socket.write(encodeWsServerFrame(0xa, f.payload));
            }
            continue;
          }
          if (f.opcode === 0x1) {
            wsHandler(f.payload.toString("utf8"), sendText, closeWith);
          }
        }
      };
      if (buf.length > 0) processBuf();
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        processBuf();
      });
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  return {
    httpUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        server.close(() => resolve());
      })
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-stream-"));
const cmpDir = path.join(tempRoot, "compare");
const recDir = path.join(tempRoot, "record");
const appDir = path.join(tempRoot, "discover-app");
const rpcDir = path.join(tempRoot, "mcp");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(cmpDir, { recursive: true });
fs.mkdirSync(recDir, { recursive: true });
fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
fs.mkdirSync(rpcDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

const refServer = await startServer(
  (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events" && u.searchParams.get("channel") === "chat") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"ts":"2026-01-01T00:00:00.000Z","text":"  hello stream  "}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  },
  (msg, sendText, closeWith) => {
    const parsed = JSON.parse(msg) as { type?: string };
    if (parsed.type === "ping") {
      sendText("\x1b[32mREADY\x1b[0m 2026-01-01T00:00:00.000Z\r\n  ");
      closeWith(1000);
    } else {
      sendText("ERR_UNKNOWN");
      closeWith(1000);
    }
  }
);

const brokenSseServer = await startServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write('event: token\ndata: {"ts":"2026-12-06T12:00:00.000Z","text":"WRONG_OUTPUT"}\n\n');
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});

const fixedServer = await startServer(
  (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events" && u.searchParams.get("channel") === "chat") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"ts":"2026-12-06T12:00:00.000Z","text":"hello stream"}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  },
  (msg, sendText, closeWith) => {
    const parsed = JSON.parse(msg) as { type?: string };
    if (parsed.type === "ping") {
      sendText("READY 2026-12-06T22:15:00.123Z\n");
      closeWith(1000);
    } else {
      sendText("ERR_UNKNOWN");
      closeWith(1000);
    }
  }
);

let mockChild: ReturnType<typeof spawn> | null = null;

try {
  // 1. Ephemeral compare --domain stream --normalize timestamps,trim (broken fails exit 1, fixed passes exit 0, zero .vibecode/)
  const cmpBroken = await runVibecode(
    [
      "compare",
      "--domain",
      "stream",
      "--ref",
      `${refServer.httpUrl}/events?channel=chat`,
      "--target",
      `${brokenSseServer.httpUrl}/events?channel=chat`,
      "--normalize",
      "timestamps,trim"
    ],
    cmpDir,
    vaultDir
  );
  assert.equal(cmpBroken.status, 1);
  assert.equal(cmpBroken.json?.ok, false);
  assert.equal(cmpBroken.json?.saved, false);

  const cmpFixed = await runVibecode(
    [
      "compare",
      "--domain",
      "stream",
      "--ref",
      `${refServer.httpUrl}/events?channel=chat`,
      "--target",
      `${fixedServer.httpUrl}/events?channel=chat`,
      "--normalize",
      "timestamps,trim"
    ],
    cmpDir,
    vaultDir
  );
  assert.equal(cmpFixed.status, 0, `SSE compare fixed failed:\n${cmpFixed.stdout}\n${cmpFixed.stderr}`);
  assert.equal(cmpFixed.json?.ok, true);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
  console.log(
    `1. compare --domain stream SSE (--normalize timestamps,trim) -> broken=exit 1, fixed=exit 0 (parity=${cmpFixed.json?.summary?.parity}, zero .vibecode/ residue)`
  );

  // 2. Ephemeral compare on ws:// servers (auto-detected "stream", --normalize crlf,ansi,timestamps,trim, exit 0)
  const cmpWs = await runVibecode(
    [
      "compare",
      "--ref",
      `${refServer.wsUrl}/ws`,
      "--target",
      `${fixedServer.wsUrl}/ws`,
      "--normalize",
      "crlf,ansi,timestamps,trim"
    ],
    cmpDir,
    vaultDir
  );
  assert.equal(cmpWs.status, 0, `WS compare failed:\n${cmpWs.stdout}\n${cmpWs.stderr}`);
  assert.equal(cmpWs.json?.domain, "stream");
  assert.equal(cmpWs.json?.ok, true);
  assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
  console.log(
    `2. compare ws:// auto-detected stream (--normalize crlf,ansi,timestamps,trim) -> exit 0 (parity=${cmpWs.json?.summary?.parity}, zero .vibecode/ residue)`
  );

  // 3. CLI record --upstream <sse-server> --max-requests 1 -> mock --port 0 --strict-query -> verify --strict -> export-tests --format node-test
  const recordChild = spawn(
    process.execPath,
    [CLI, "record", "--upstream", refServer.httpUrl, "--max-requests", "1"],
    {
      cwd: recDir,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  let recStdout = "";
  let recStderr = "";
  let triggeredTraffic = false;
  recordChild.stdout.setEncoding("utf8");
  recordChild.stderr.setEncoding("utf8");
  recordChild.stdout.on("data", (chunk: string) => {
    recStdout += chunk;
  });
  recordChild.stderr.on("data", (chunk: string) => {
    recStderr += chunk;
    const m = /\[RECORD PROXY\] listening on (http:\/\/[^\s]+)/.exec(recStderr);
    if (m && !triggeredTraffic) {
      triggeredTraffic = true;
      void fetch(`${m[1]}/events?channel=chat`).then((r) => r.text()).catch(() => {});
    }
  });
  const [recCode] = (await once(recordChild, "close")) as [number | null];
  assert.equal(recCode, 0, `record failed:\nstdout:\n${recStdout}\nstderr:\n${recStderr}`);
  const recJson = JSON.parse(recStdout) as CliJson;
  assert.equal(recJson.recordedCount, 1);
  const recordedContract = readContract(recDir);
  assert.ok(recordedContract.invariants.some((i) => i.type === "http_stream"));

  mockChild = spawn(process.execPath, [CLI, "mock", "--port", "0", "--strict-query"], {
    cwd: recDir,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  const mockUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`mock startup timed out: ${buf}`)), 15000);
    mockChild!.stdout?.setEncoding("utf8");
    mockChild!.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      try {
        const parsed = JSON.parse(buf) as { url?: string };
        if (parsed.url) {
          clearTimeout(timer);
          resolve(parsed.url);
        }
      } catch {
        // wait for full JSON
      }
    });
    mockChild!.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const mismatchRes = await fetch(`${mockUrl}/events?channel=wrong`);
  assert.equal(mismatchRes.status, 404);

  const verMock = await runVibecode(["verify", "--target", mockUrl, "--strict"], recDir, vaultDir);
  assert.equal(verMock.status, 0, `verify mock failed:\n${verMock.stdout}\n${verMock.stderr}`);
  assert.equal(verMock.json?.gate?.passed, true);

  const exportedTestFile = path.join(recDir, "stream-contract.test.mjs");
  const expRes = await runVibecode(
    ["export-tests", "--format", "node-test", "--out", exportedTestFile, "--target", mockUrl],
    recDir,
    vaultDir
  );
  assert.equal(expRes.status, 0, `export-tests failed:\n${expRes.stdout}\n${expRes.stderr}`);

  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const runExported = spawnSync(process.execPath, ["--test", exportedTestFile], {
    cwd: recDir,
    env: childEnv,
    encoding: "utf8",
    timeout: 30000
  });
  assert.equal(runExported.status, 0, `exported node --test failed:\n${runExported.stdout}\n${runExported.stderr}`);
  assert.match(runExported.stdout, /(?:ℹ tests 1|# tests 1)/i, `expected exported test to run:\n${runExported.stdout}`);
  assert.match(runExported.stdout, /(?:ℹ pass 1|# pass 1)/i, `expected exported test to pass:\n${runExported.stdout}`);
  console.log(
    `3. record -> mock --strict-query -> verify --strict -> export-tests (node --test) -> exit 0 (strictQuery404=true, parity=${verMock.json?.hard?.parity})`
  );

  // 4. discover on offline streaming/WS workspace detecting stream domain/slices
  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify({ name: "stream-demo", version: "1.0.0", dependencies: { ws: "^8.18.0" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(appDir, "src", "server.ts"),
    `import http from "node:http";
import { WebSocketServer } from "ws";
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end("data: ok\\n\\n");
});
const wss = new WebSocketServer({ server, path: "/ws" });
server.listen(4311);
`,
    "utf8"
  );
  const discRes = await runVibecode(["discover", "--dir", appDir], tempRoot, vaultDir);
  assert.equal(discRes.status, 0, `discover failed:\n${discRes.stdout}\n${discRes.stderr}`);
  assert.ok(discRes.json?.suggestedDomains?.includes("stream"));
  assert.ok(discRes.json?.slices?.some((s) => s.domain === "stream"));
  assert.equal(fs.existsSync(path.join(appDir, ".vibecode")), false);
  console.log(
    `4. discover (stream/WS workspace) -> ok (streamHints=${discRes.json?.streamHints?.length}, slice-stream=true, zero .vibecode/ residue)`
  );

  // 5. Stdio MCP (dist/cli.js mcp) vibecode_compare (domain: "stream")
  const mcp = startMcpStdio(rpcDir, vaultDir);
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tech-stream-differential", version: "1.0.0" }
    });
    mcp.notify("notifications/initialized");

    const cmpCall = await mcp.request("tools/call", {
      name: "vibecode_compare",
      arguments: {
        domain: "stream",
        ref: `${refServer.httpUrl}/events?channel=chat`,
        target: `${fixedServer.httpUrl}/events?channel=chat`,
        normalize: ["timestamps", "trim"]
      }
    });
    const mcpData = (cmpCall.result as { structuredContent?: CliJson })?.structuredContent;
    assert.equal(mcpData?.ok, true);
    assert.equal(mcpData?.saved, false);
    assert.equal(mcpData?.summary?.parity, 1);
    assert.equal(fs.existsSync(path.join(rpcDir, ".vibecode")), false);
    console.log("5. mcp stdio vibecode_compare (domain=stream) -> ok (parity=1, zero .vibecode/ residue)");
  } finally {
    await mcp.close();
  }
} finally {
  if (mockChild) {
    mockChild.kill();
    if (mockChild.exitCode === null) {
      await once(mockChild, "close").catch(() => {});
    }
  }
  await refServer.close();
  await brokenSseServer.close();
  await fixedServer.close();
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
