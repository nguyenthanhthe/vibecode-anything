import test from "node:test";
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

import {
  analyzeImpact,
  auditContractStrength,
  checkLockStatus,
  compareLiveTargets,
  compileMockRoutes,
  detectDomain,
  diagnoseReport,
  discoverProject,
  encodeWsClientFrame,
  exportContractTests,
  ingestStream,
  lintContract,
  lockProject,
  makeDefaultContract,
  readContract,
  readHoldouts,
  startRecordingProxy,
  verifyContract,
  writeContract,
  writeSpecFile
} from "../dist/index.js";
import { encodeWsServerFrame } from "../dist/core/mock-server.js";
import { decodeWsFrames } from "../dist/oracles/stream.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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

function tempDir(prefix: string): string {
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

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  }
}

function runCli(args: string[], cwd: string, vaultDir: string, extraEnv?: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...(extraEnv ?? {}) },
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

async function startServer(
  handler: http.RequestListener,
  onUpgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void
): Promise<{ httpUrl: string; wsUrl: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const sockets = new Set<net.Socket>();
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
  });
  if (onUpgrade) {
    server.on("upgrade", (req, socket, head) => {
      const s = socket as net.Socket;
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
      onUpgrade(req, s, head);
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
    throw new Error("Expected TCP address");
  }
  return {
    httpUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    port: addr.port,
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

function attachWsEchoHandler(
  onMessage: (text: string, sendText: (payload: string) => void, closeWith: (code: number) => void) => void,
  options?: { sendGreeting?: string; sendPingBeforeReply?: boolean; requireQuery?: Record<string, string> }
) {
  return (req: http.IncomingMessage, socket: net.Socket, head: Buffer): void => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (options?.requireQuery) {
      for (const [k, v] of Object.entries(options.requireQuery)) {
        if (parsedUrl.searchParams.get(k) !== v) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          socket.destroy();
          return;
        }
      }
    }
    const key = String(req.headers["sec-websocket-key"] || "");
    const accept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const sendText = (payload: string): void => {
      if (socket.writable && !socket.destroyed) {
        socket.write(encodeWsServerFrame(0x1, Buffer.from(payload, "utf8")));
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

    if (options?.sendGreeting) {
      sendText(options.sendGreeting);
    }

    let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processBuf = (): void => {
      const res = decodeWsFrames(buf, 1024 * 1024);
      buf = Buffer.from(res.remainder);
      for (const frame of res.frames) {
        if (frame.opcode === 0x8) {
          closeWith(1000);
          return;
        }
        if (frame.opcode === 0x9) {
          if (socket.writable && !socket.destroyed) {
            socket.write(encodeWsServerFrame(0xa, frame.payload));
          }
          continue;
        }
        if (frame.opcode === 0x1) {
          if (options?.sendPingBeforeReply && socket.writable && !socket.destroyed) {
            socket.write(encodeWsServerFrame(0x9, Buffer.from("hb", "utf8")));
          }
          onMessage(frame.payload.toString("utf8"), sendText, closeWith);
        }
      }
    };
    if (buf.length > 0) processBuf();
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      processBuf();
    });
  };
}

function sendWsClientRequest(
  wsUrl: string,
  steps: Array<{ send?: string }>
): Promise<{ statusCode: number; received: string[] }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection(Number(parsed.port), parsed.hostname);
    let handshakeDone = false;
    let buf: Buffer = Buffer.alloc(0);
    const received: string[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("WS client timeout"));
    }, 5000);

    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("connect", () => {
      socket.write(
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\nHost: ${parsed.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshakeDone) {
        const hdrEnd = buf.indexOf("\r\n\r\n");
        if (hdrEnd < 0) return;
        const hdrStr = buf.slice(0, hdrEnd).toString("latin1");
        const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(hdrStr);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        buf = buf.slice(hdrEnd + 4);
        if (statusCode !== 101) {
          clearTimeout(timer);
          socket.destroy();
          resolve({ statusCode, received });
          return;
        }
        handshakeDone = true;
        for (const s of steps) {
          if (typeof s.send === "string") {
            socket.write(encodeWsClientFrame(0x1, Buffer.from(s.send, "utf8")));
          }
        }
      }
      if (handshakeDone && buf.length > 0) {
        const decoded = decodeWsFrames(buf, 1024 * 1024);
        buf = Buffer.from(decoded.remainder);
        for (const f of decoded.frames) {
          if (f.opcode === 0x1) {
            received.push(f.payload.toString("utf8"));
          } else if (f.opcode === 0x8) {
            clearTimeout(timer);
            socket.destroy();
            resolve({ statusCode: 101, received });
            return;
          }
        }
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve({ statusCode: handshakeDone ? 101 : 0, received });
    });
  });
}

test("detectDomain maps ws:// and wss:// to 'stream' while keeping http(s):// as 'web'", () => {
  assert.equal(detectDomain("ws://127.0.0.1:8080/ws"), "stream");
  assert.equal(detectDomain("wss://stream.example.com/v1/events?room=alpha"), "stream");
  assert.equal(detectDomain("http://127.0.0.1:3000"), "web");
  assert.equal(detectDomain("https://example.com"), "web");
});

test("ingestStream probes live SSE, NDJSON, and WebSocket servers with --var redaction, --max-frames, and verified holdouts", async () => {
  const workDir = tempDir("vibecode-stream-ingest-");
  const vaultDir = tempDir("vibecode-stream-vault-");
  const secretToken = "tok_stream_supersecret_9988";

  const sseServer = await startServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events") {
      if (req.headers.authorization !== `Bearer ${secretToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (u.searchParams.get("__vibecode_invalid__") === "1") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid stream query" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"seq":1,"delta":"hel"}\n\n');
      res.write('event: token\ndata: {"seq":2,"delta":"lo"}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    if (u.pathname === "/events-with-secret") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"seq":1,"authEcho":"Bearer ' + secretToken + '"}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    if (u.pathname === "/ndjson") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write('{"step":1,"status":"ok"}\n');
      res.write('{"step":2,"status":"complete","done":true}\n');
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const wsServer = await startServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    attachWsEchoHandler(
      (msg, sendText, closeWith) => {
        const parsed = JSON.parse(msg) as { type?: string; text?: string };
        if (parsed.type === "ping") {
          sendText(JSON.stringify({ type: "pong", ok: true }));
        } else if (parsed.type === "echo") {
          sendText(JSON.stringify({ type: "echo_reply", text: parsed.text }));
          closeWith(1000);
        } else {
          sendText(JSON.stringify({ type: "error", code: "UNKNOWN_OP" }));
          closeWith(1000);
        }
      },
      { sendPingBeforeReply: true }
    )
  );

  try {
    await withVaultEnv(vaultDir, async () => {
      // 1. SSE ingest with secret --var, sensitive query param, and verified holdouts
      const sseRes = await ingestStream({
        source: `${sseServer.httpUrl}/events?channel=chat&api_key=leak_me_123`,
        headers: { Authorization: "Bearer {{vars.API_TOKEN}}" },
        vars: { API_TOKEN: secretToken },
        cwd: workDir
      });
      assert.equal(sseRes.domain, "stream");
      const visibleSse = sseRes.invariants.filter((i) => !i.holdout);
      const holdoutSse = sseRes.invariants.filter((i) => i.holdout === true);
      assert.equal(visibleSse.length, 1);
      assert.ok(holdoutSse.length >= 1, "Expected >=1 live-verified holdout for SSE");
      assert.equal(visibleSse[0].type, "http_stream");
      assert.equal(visibleSse[0].expected.minEvents, 3);
      assert.equal(visibleSse[0].expected.forbidMalformedEvents, true);
      assert.ok(visibleSse[0].expected.terminalEvent, "Expected terminalEvent for [DONE]");

      const serialized = JSON.stringify(sseRes);
      assert.equal(serialized.includes(secretToken), false, "Secret --var leaked into IngestResult");
      assert.equal(serialized.includes("leak_me_123"), false, "Sensitive query param leaked into IngestResult");
      assert.equal(serialized.includes("Authorization"), false, "Authorization header leaked into IngestResult");

      const secretEchoRes = await ingestStream({
        source: `${sseServer.httpUrl}/events-with-secret`,
        vars: { API_TOKEN: secretToken },
        cwd: workDir
      });
      assert.equal(JSON.stringify(secretEchoRes).includes(secretToken), false, "Echoed secret leaked into IngestResult");

      // 2. maxFrames cap + NDJSON endpoint probe
      const ndjsonRes = await ingestStream({
        source: sseServer.httpUrl,
        endpoints: [
          { method: "GET", path: "/events", headers: { Authorization: "Bearer {{vars.API_TOKEN}}" } },
          { method: "GET", path: "/ndjson", format: "ndjson" }
        ],
        vars: { API_TOKEN: secretToken },
        maxFrames: 2,
        cwd: workDir
      });
      const ndInv = ndjsonRes.invariants.find((i) => !i.holdout && i.input.path === "/ndjson");
      assert.ok(ndInv, "Expected NDJSON http_stream invariant");
      assert.equal(ndInv.input.format, "ndjson");
      assert.equal(ndInv.expected.minEvents, 2);

      const cappedEventsInv = ndjsonRes.invariants.find((i) => !i.holdout && i.input.path === "/events");
      assert.ok(cappedEventsInv);
      assert.equal(cappedEventsInv.expected.minEvents, 2);
      assert.equal(cappedEventsInv.expected.terminalEvent, undefined, "Truncated by maxFrames should omit terminalEvent");

      // 3. Byte-cap truncation guard emits ADAPTER_DEGRADED and omits minEvents/forbidMalformedEvents
      const byteCapped = await ingestStream({
        source: `${sseServer.httpUrl}/events?channel=chat`,
        headers: { Authorization: `Bearer ${secretToken}` },
        probes: [JSON.stringify({ kind: "http_stream", method: "GET", path: "/events", maxBytes: 40 })],
        noDefaultProbes: true,
        cwd: workDir
      });
      assert.ok(byteCapped.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));
      assert.equal(byteCapped.invariants[0]?.expected.minEvents, undefined);
      assert.equal(byteCapped.invariants[0]?.expected.forbidMalformedEvents, undefined);

      // 4. WebSocket ingest (default + explicit --probe)
      const wsRes = await ingestStream({
        source: `${wsServer.wsUrl}/ws?room=alpha`,
        probes: [
          JSON.stringify({
            kind: "ws_protocol",
            path: "/ws",
            steps: [
              { action: "send", text: '{"type":"echo","text":"hello-ws"}' },
              { action: "expect" },
              { action: "close", code: 1000 }
            ]
          })
        ],
        cwd: workDir
      });
      assert.equal(wsRes.domain, "stream");
      const visibleWs = wsRes.invariants.filter((i) => !i.holdout);
      const holdoutWs = wsRes.invariants.filter((i) => i.holdout === true);
      assert.equal(visibleWs.length, 1);
      assert.equal(visibleWs[0].type, "ws_protocol");
      assert.equal(visibleWs[0].expected.closeCode, 1000);
      assert.ok(holdoutWs.length >= 1, "Expected >=1 live-verified holdout for WS");

      // Verify ingested contracts pass against live servers via verifyContract
      const contract: ContractV02 = {
        ...makeDefaultContract({ name: "stream-verify", domain: "stream", source: wsServer.wsUrl }),
        invariants: [...visibleSse, ...visibleWs]
      };
      const verifySse = await verifyContract(
        { ...contract, invariants: visibleSse },
        { target: sseServer.httpUrl, vars: { API_TOKEN: secretToken }, headers: { Authorization: `Bearer ${secretToken}` } }
      );
      assert.equal(verifySse.gate.passed, true, `verifySse failed: ${JSON.stringify(verifySse.results)}`);

      const verifyWs = await verifyContract(
        { ...contract, invariants: visibleWs },
        { target: wsServer.wsUrl }
      );
      assert.equal(verifyWs.gate.passed, true);
    });
  } finally {
    await sseServer.close();
    await wsServer.close();
    cleanupDir(workDir);
    cleanupDir(vaultDir);
  }
});

test("ingestApi and ingestFromHar auto-detect text/event-stream and application/x-ndjson into http_stream", async () => {
  const workDir = tempDir("vibecode-stream-har-");
  const sseServer = await startServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: msg\ndata: {"id":1,"text":"hi"}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write('{"line":1}\n{"line":2,"done":true}\n');
    res.end();
  });

  try {
    const apiRes = await ingestApi({
      source: sseServer.httpUrl,
      endpoints: [
        { method: "GET", path: "/api/sse" },
        { method: "GET", path: "/api/ndjson" }
      ],
      cwd: workDir
    });
    const streamInvs = apiRes.invariants.filter((i) => i.type === "http_stream");
    assert.equal(streamInvs.length, 2);
    assert.equal(streamInvs[0].domain, "api");
    assert.equal(streamInvs[0].input.format, "sse");
    assert.equal(streamInvs[1].input.format, "ndjson");

    const harPath = path.join(workDir, "streams.har");
    fs.writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          version: "1.2",
          entries: [
            {
              request: { method: "GET", url: `${sseServer.httpUrl}/api/sse`, headers: [] },
              response: {
                status: 200,
                headers: [{ name: "content-type", value: "text/event-stream" }],
                content: {
                  mimeType: "text/event-stream",
                  text: 'event: msg\ndata: {"id":1}\n\ndata: {"id":2}\n\ndata: {"partial":'
                }
              }
            },
            {
              request: { method: "GET", url: `${sseServer.httpUrl}/api/ndjson`, headers: [] },
              response: {
                status: 200,
                headers: [{ name: "content-type", value: "application/x-ndjson" }],
                content: {
                  mimeType: "application/x-ndjson",
                  text: '{"a":1}\n{"a":2,"done":true}\n'
                }
              }
            }
          ]
        }
      }),
      "utf8"
    );
    const harRes = await ingestFromHar({ fromHar: harPath, cwd: workDir });
    const harStreamInvs = harRes.invariants.filter((i) => i.type === "http_stream");
    assert.equal(harStreamInvs.length, 2);
    assert.equal(harStreamInvs[0].expected.minEvents, 2, "Truncated trailing SSE frame should be excluded");
    assert.equal(harStreamInvs[1].expected.minEvents, 2);
    assert.ok(harStreamInvs[1].expected.terminalEvent);
  } finally {
    await sseServer.close();
    cleanupDir(workDir);
  }
});

test("compareLiveTargets and compiled CLI compare --domain stream with --normalize and --save", async () => {
  const cmpDir = tempDir("vibecode-stream-cmp-");
  const saveDir = tempDir("vibecode-stream-save-");
  const vaultDir = tempDir("vibecode-stream-cmp-vault-");

  const refServer = await startServer(
    (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('event: msg\ndata: {"ts":"2026-01-01T00:00:00.000Z","text":"  hello world  "}\n\n');
        res.write("event: done\ndata: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    },
    attachWsEchoHandler((msg, sendText, closeWith) => {
      const parsed = JSON.parse(msg) as { type?: string };
      if (parsed.type === "ping") {
        sendText("\x1b[32mOK\x1b[0m 2026-01-01T00:00:00.000Z C:\\work\\out.txt\r\n  ");
        closeWith(1000);
      }
    })
  );

  const fixedCandServer = await startServer(
    (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('event: msg\ndata: {"ts":"2026-12-06T12:34:56.789Z","text":"hello world"}\n\n');
        res.write("event: done\ndata: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    },
    attachWsEchoHandler((msg, sendText, closeWith) => {
      const parsed = JSON.parse(msg) as { type?: string };
      if (parsed.type === "ping") {
        sendText("OK 2026-12-06T22:11:00.123Z C:/work/out.txt\n");
        closeWith(1000);
      }
    })
  );

  const brokenCandServer = await startServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: msg\ndata: {"ts":"2026-12-06T12:34:56.789Z","text":"DIFFERENT_PAYLOAD"}\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // 1. Ephemeral CLI compare broken SSE -> exit 1, zero .vibecode/
    const brokenCli = await runCli(
      [
        "compare",
        "--domain",
        "stream",
        "--ref",
        `${refServer.httpUrl}/events`,
        "--target",
        `${brokenCandServer.httpUrl}/events`,
        "--normalize",
        "timestamps,trim"
      ],
      cmpDir,
      vaultDir
    );
    assert.equal(brokenCli.status, 1);
    assert.equal(brokenCli.json?.ok, false);
    assert.equal(brokenCli.json?.saved, false);
    assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

    // 2. Ephemeral CLI compare fixed SSE -> exit 0, zero .vibecode/
    const fixedCli = await runCli(
      [
        "compare",
        "--domain",
        "stream",
        "--ref",
        `${refServer.httpUrl}/events`,
        "--target",
        `${fixedCandServer.httpUrl}/events`,
        "--normalize",
        "timestamps,trim"
      ],
      cmpDir,
      vaultDir
    );
    assert.equal(fixedCli.status, 0, `CLI SSE compare failed:\n${fixedCli.stdout}\n${fixedCli.stderr}`);
    assert.equal(fixedCli.json?.ok, true);
    assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

    // 3. Auto-detected ws:// compare with full normalize modes
    const wsCmpCli = await runCli(
      [
        "compare",
        "--ref",
        `${refServer.wsUrl}/ws`,
        "--target",
        `${fixedCandServer.wsUrl}/ws`,
        "--normalize",
        "crlf,ansi,timestamps,paths,trim"
      ],
      cmpDir,
      vaultDir
    );
    assert.equal(wsCmpCli.status, 0, `CLI WS compare failed:\n${wsCmpCli.stdout}\n${wsCmpCli.stderr}`);
    assert.equal(wsCmpCli.json?.domain, "stream");
    assert.equal(wsCmpCli.json?.ok, true);
    assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

    // 4. Programmatic compareLiveTargets with --save persists contract + SPEC + vault holdouts
    await withVaultEnv(vaultDir, async () => {
      const savedRes = await compareLiveTargets({
        ref: `${refServer.httpUrl}/events`,
        target: `${fixedCandServer.httpUrl}/events`,
        domain: "stream",
        normalize: ["timestamps", "trim"],
        save: true,
        cwd: saveDir
      });
      assert.equal(savedRes.ok, true);
      assert.equal(savedRes.saved, true);
      assert.equal(fs.existsSync(path.join(saveDir, ".vibecode", "contract.json")), true);
      assert.equal(fs.existsSync(path.join(saveDir, ".vibecode", "SPEC.md")), true);
      assert.equal(readContract(saveDir).target.domains[0], "stream");
    });
  } finally {
    await refServer.close();
    await fixedCandServer.close();
    await brokenCandServer.close();
    cleanupDir(cmpDir);
    cleanupDir(saveDir);
    cleanupDir(vaultDir);
  }
});

test("streaming record -> HAR -> compiled dist/cli.js mock --strict-query -> verify --strict -> export-tests roundtrip", async () => {
  const workDir = tempDir("vibecode-stream-e2e-");
  const vaultDir = tempDir("vibecode-stream-e2e-vault-");

  const upstream = await startServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/sse" && u.searchParams.get("topic") === "ai") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: chunk\ndata: {"idx":1,"msg":"alpha"}\n\n');
      res.write('event: chunk\ndata: {"idx":2,"msg":"beta"}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let mockChild: ReturnType<typeof spawn> | null = null;
  try {
    // 1. Bounded streaming record via startRecordingProxy
    await withVaultEnv(vaultDir, async () => {
      const rec = await startRecordingProxy({
        upstream: upstream.httpUrl,
        cwd: workDir,
        maxRequests: 1
      });
      const r = await fetch(`${rec.url}/sse?topic=ai`);
      assert.equal(r.status, 200);
      await r.text();
      const summary = await rec.finished;
      assert.equal(summary.recordedCount, 1);
      assert.equal(fs.existsSync(summary.outPath), true);
    });

    const recordedContract = readContract(workDir);
    assert.ok(recordedContract.invariants.some((i) => i.type === "http_stream"));

    // Add a ws_protocol invariant (plus a holdout) to verify CLI mock --strict-query for both HTTP SSE & WS
    const wsInv: Invariant = {
      id: "inv-ws-strict",
      domain: "stream",
      type: "ws_protocol",
      severity: "hard",
      description: "WS strict query test",
      tags: ["stream", "ws_protocol"],
      sourceId: "src-1",
      input: {
        path: "/chat",
        query: { room: "lobby" },
        steps: [
          { action: "send", text: '{"type":"ping"}' },
          { action: "expect", jsonSubset: { type: "pong" } },
          { action: "close", code: 1000 }
        ]
      },
      expected: { closeCode: 1000 },
      tolerance: {}
    };
    const holdoutWsInv: Invariant = {
      ...wsInv,
      id: "inv-ws-holdout-secret",
      holdout: true,
      input: { path: "/holdout-only", steps: [{ action: "expect", textExact: "TOP_SECRET" }] }
    };
    recordedContract.invariants.push(wsInv, holdoutWsInv);
    writeContract(recordedContract, workDir, { force: true });
    writeSpecFile(workDir, { contract: recordedContract, holdoutCount: 1 });

    // compileMockRoutes directly excludes inline holdout: true invariants
    const directCompiled = compileMockRoutes(recordedContract);
    assert.equal(directCompiled.excludedHoldoutCount, 1);
    assert.equal(directCompiled.wsRoutes.length, 1);

    // 2. Dry-run CLI mock --strict-query (readContract loads visible invariants; holdouts are in vault)
    const dryRes = await runCli(["mock", "--dry-run", "--strict-query"], workDir, vaultDir);
    assert.equal(dryRes.status, 0);
    assert.equal(dryRes.json?.strictQuery, true);
    assert.equal(dryRes.json?.wsRouteCount, 1);

    // 3. Live CLI mock --port 0 --strict-query
    mockChild = spawn(process.execPath, [CLI, "mock", "--port", "0", "--strict-query"], {
      cwd: workDir,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const mockInfo = await new Promise<{ url: string; wsRoutes: unknown[] }>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`Mock startup timeout: ${buf}`)), 15000);
      mockChild!.stdout?.setEncoding("utf8");
      mockChild!.stdout?.on("data", (chunk: string) => {
        buf += chunk;
        try {
          const parsed = JSON.parse(buf) as { url?: string; wsRoutes?: unknown[] };
          if (parsed.url) {
            clearTimeout(timer);
            resolve({ url: parsed.url, wsRoutes: parsed.wsRoutes ?? [] });
          }
        } catch {
          // keep buffering
        }
      });
      mockChild!.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Matching query passes, missing/wrong query returns 404 for both HTTP/SSE and WS
    const badHttp = await fetch(`${mockInfo.url}/sse?topic=wrong`);
    assert.equal(badHttp.status, 404);
    const missingHttp = await fetch(`${mockInfo.url}/sse`);
    assert.equal(missingHttp.status, 404);
    const okHttp = await fetch(`${mockInfo.url}/sse?topic=ai`);
    assert.equal(okHttp.status, 200);
    await okHttp.text();

    const wsBase = mockInfo.url.replace(/^http:/, "ws:");
    const badWs = await sendWsClientRequest(`${wsBase}/chat?room=wrong`, []);
    assert.equal(badWs.statusCode, 404);
    const holdoutWsCheck = await sendWsClientRequest(`${wsBase}/holdout-only`, []);
    assert.equal(holdoutWsCheck.statusCode, 404);

    // verify --strict against mock server passes
    const verMock = await runCli(
      ["verify", "--target", mockInfo.url, "--strict"],
      workDir,
      vaultDir
    );
    assert.equal(verMock.status, 0, `verify against mock failed:\n${verMock.stdout}\n${verMock.stderr}`);
    assert.equal((verMock.json?.gate as { passed?: boolean } | undefined)?.passed, true);

    // 4. export-tests across node-test, vitest, pytest, and shell
    const streamOnlyContract: ContractV02 = {
      ...recordedContract,
      invariants: recordedContract.invariants.filter((i) => i.type === "http_stream")
    };
    const vitestExp = exportContractTests(streamOnlyContract, { format: "vitest", target: mockInfo.url });
    assert.equal(vitestExp.exportedCount, 1);
    assert.match(vitestExp.code, /parseSseText/);

    const pytestExp = exportContractTests(streamOnlyContract, { format: "pytest", target: mockInfo.url });
    assert.equal(pytestExp.exportedCount, 0);
    assert.equal(pytestExp.skippedCount, 1);

    const shellExp = exportContractTests(streamOnlyContract, { format: "shell", target: mockInfo.url });
    assert.equal(shellExp.exportedCount, 0);
    assert.equal(shellExp.skippedCount, 1);

    const exportedTestPath = path.join(workDir, "stream-regression.test.mjs");
    const nodeExp = await runCli(
      ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", mockInfo.url],
      workDir,
      vaultDir
    );
    assert.equal(nodeExp.status, 0, `export-tests failed:\n${nodeExp.stdout}\n${nodeExp.stderr}`);
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const runExported = spawnSync(process.execPath, ["--test", exportedTestPath], {
      cwd: workDir,
      env: childEnv,
      encoding: "utf8",
      timeout: 30000
    });
    assert.equal(runExported.status, 0, `Exported node --test failed:\n${runExported.stdout}\n${runExported.stderr}`);
    assert.match(runExported.stdout, /(?:ℹ tests 1|# tests 1)/i, `Expected exported test to run:\n${runExported.stdout}`);
    assert.match(runExported.stdout, /(?:ℹ pass 1|# pass 1)/i, `Expected exported test to pass:\n${runExported.stdout}`);
  } finally {
    if (mockChild) {
      mockChild.kill();
      if (mockChild.exitCode === null) {
        await once(mockChild, "close").catch(() => {});
      }
    }
    await upstream.close();
    cleanupDir(workDir);
    cleanupDir(vaultDir);
  }
});

test("discoverProject detects SSE/NDJSON/WebSocket hints and suggests stream without misclassifying vibecode-anything", () => {
  // 1. Real repo must NOT misclassify as stream
  const selfDiscovery = discoverProject(REPO_ROOT);
  assert.equal(selfDiscovery.primaryDomain, "cli");
  assert.equal(selfDiscovery.suggestedDomains[1], "repo");
  assert.equal(selfDiscovery.streamHints?.length ?? 0, 0);

  // 2. Offline streaming/WS app workspace
  const appDir = tempDir("vibecode-stream-disc-");
  try {
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({
        name: "realtime-gateway",
        version: "1.0.0",
        dependencies: { ws: "^8.18.0" }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(appDir, "src", "server.ts"),
      `import http from "node:http";
import { WebSocketServer } from "ws";

const server = http.createServer((req, res) => {
  if (req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: ok\\n\\n");
    res.end();
    return;
  }
  if (req.url === "/feed") {
    res.setHeader("content-type", "application/x-ndjson");
    res.end('{"ok":true}\\n');
  }
});
const wss = new WebSocketServer({ server, path: "/ws" });
server.listen(4120);
`,
      "utf8"
    );

    const report = discoverProject(appDir);
    assert.ok((report.streamHints?.length ?? 0) >= 3, `Expected >=3 streamHints, got ${JSON.stringify(report.streamHints)}`);
    assert.ok(report.suggestedDomains.includes("stream"));
    assert.ok(report.slices.some((s) => s.id === "slice-stream" && s.domain === "stream"));
    assert.ok(report.commands.some((c) => c.command.includes("--domain stream")));
  } finally {
    cleanupDir(appDir);
  }
});

test("diagnoseReport, lintContract, analyzeImpact, and lockProject handle 'stream' contracts cleanly", async () => {
  const workDir = tempDir("vibecode-stream-ops-");
  const vaultDir = tempDir("vibecode-stream-ops-vault-");

  const wsServer = await startServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    attachWsEchoHandler((msg, sendText, closeWith) => {
      const parsed = JSON.parse(msg) as { type?: string };
      if (parsed.type === "ping") {
        sendText(JSON.stringify({ type: "pong", ok: true }));
        closeWith(1000);
      } else {
        sendText(JSON.stringify({ type: "error" }));
        closeWith(1000);
      }
    })
  );

  try {
    await withVaultEnv(vaultDir, async () => {
      fs.mkdirSync(path.join(workDir, "src", "streams"), { recursive: true });
      fs.writeFileSync(path.join(workDir, "src", "streams", "ws.ts"), "export const wsPath = '/ws';\n", "utf8");

      // 1. lockProject on ws:// target + checkLockStatus
      const lockRes = await lockProject({
        cwd: workDir,
        source: `${wsServer.wsUrl}/ws`,
        domain: "stream"
      });
      assert.equal(lockRes.manifest.domain, "stream");
      assert.equal(lockRes.manifest.baselineGate, "pass");

      const lockCheck = checkLockStatus(workDir);
      assert.equal(lockCheck.exists, true);
      assert.equal(lockCheck.valid, true);
      assert.equal(lockCheck.contractTampered, false);

      // 2. lintContract + auditContractStrength on locked stream contract
      const contract = readContract(workDir);
      const lint = lintContract(contract);
      assert.equal(lint.ok, true);
      const strength = auditContractStrength(contract);
      assert.ok(strength.score > 0);

      // 3. analyzeImpact maps src/streams/ws.ts to stream/ws_protocol invariants
      const impact = analyzeImpact(contract, ["src/streams/ws.ts"], { cwd: workDir });
      assert.equal(impact.fallbackReason, "none");
      assert.ok(impact.selectedInvariantIds.length >= 1);

      // 4. diagnoseReport classifies stream truncation and redacts holdouts
      const holdoutInv = readHoldouts(workDir)[0];
      const diag = await diagnoseReport(
        {
          schemaVersion: "0.2",
          timestamp: new Date().toISOString(),
          passed: 0,
          total: holdoutInv ? 2 : 1,
          parity: 0,
          compositeScore: 0,
          hard: { passed: 0, failed: holdoutInv ? 2 : 1, skipped: 0, evaluated: holdoutInv ? 2 : 1, total: holdoutInv ? 2 : 1, parity: 0 },
          soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1, parity: 1 },
          gate: { passed: false, status: "fail", exitCode: 1, reasons: ["Hard parity < 100%"] },
          nextAction: "fix_hard_invariants_first",
          results: [
            {
              id: contract.invariants[0].id,
              type: "http_stream",
              severity: "hard",
              status: "fail",
              score: 0,
              durationMs: 12,
              failures: ["event count 1 < minEvents 3 (incomplete final SSE event)"],
              diff: { minEvents: { expected: 3, actual: 1 } }
            },
            ...(holdoutInv
              ? [
                  {
                    id: holdoutInv.id,
                    type: holdoutInv.type,
                    severity: "hard" as const,
                    status: "fail" as const,
                    score: 0,
                    metrics: { redacted: true, holdout: true },
                    durationMs: 5,
                    failures: ["Holdout failed [REDACTED]"]
                  }
                ]
              : [])
          ]
        },
        { contract, cwd: workDir }
      );
      assert.equal(diag.items.length, holdoutInv ? 2 : 1);
      assert.equal(diag.items[0].category, "STREAM_TRUNCATED");
      if (holdoutInv) {
        assert.equal(diag.items[1].redacted, true);
      }
    });
  } finally {
    await wsServer.close();
    cleanupDir(workDir);
    cleanupDir(vaultDir);
  }
});

test("stdio MCP dist/cli.js mcp exercises vibecode_discover, vibecode_ingest, vibecode_compare, vibecode_lock, and vibecode_verify with stream", async () => {
  const workDir = tempDir("vibecode-stream-mcp-");
  const lockDir = tempDir("vibecode-stream-mcp-lock-");
  const vaultDir = tempDir("vibecode-stream-mcp-vault-");

  const sseServer = await startServer(
    (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('event: msg\ndata: {"seq":1,"text":"hello"}\n\n');
        res.write("event: done\ndata: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    },
    attachWsEchoHandler((msg, sendText, closeWith) => {
      const parsed = JSON.parse(msg) as { type?: string };
      if (parsed.type === "ping") {
        sendText(JSON.stringify({ type: "pong", ok: true }));
        closeWith(1000);
      } else {
        sendText(JSON.stringify({ type: "error" }));
        closeWith(1000);
      }
    })
  );

  fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, "src", "stream.ts"),
    `import { WebSocketServer } from "ws";
export function start(server: unknown) { return new WebSocketServer({ noServer: true }); }
`,
    "utf8"
  );

  const mcp = startMcpStdio(workDir, vaultDir);
  const mcpLock = startMcpStdio(lockDir, vaultDir);
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stream-domain-test", version: "1.0.0" }
    });
    mcp.notify("notifications/initialized");

    const disc = await mcp.request("tools/call", {
      name: "vibecode_discover",
      arguments: {}
    });
    const discData = (disc.result as { structuredContent?: { streamHints?: unknown[] } })?.structuredContent;
    assert.ok((discData?.streamHints?.length ?? 0) >= 1);

    const cmp = await mcp.request("tools/call", {
      name: "vibecode_compare",
      arguments: {
        domain: "stream",
        ref: `${sseServer.httpUrl}/events`,
        target: `${sseServer.httpUrl}/events`,
        normalize: ["timestamps", "trim"]
      }
    });
    const cmpData = (cmp.result as { structuredContent?: { ok?: boolean; saved?: boolean; summary?: { parity?: number } } })
      ?.structuredContent;
    assert.equal(cmpData?.ok, true);
    assert.equal(cmpData?.saved, false);
    assert.equal(cmpData?.summary?.parity, 1);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    const ing = await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "stream",
        source: `${sseServer.httpUrl}/events`,
        force: true
      }
    });
    const ingData = (ing.result as { structuredContent?: { ok?: boolean; domain?: string } })?.structuredContent;
    assert.equal(ingData?.ok, true);
    assert.equal(ingData?.domain, "stream");

    const ver = await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: {
        target: sseServer.httpUrl,
        strict: true
      }
    });
    const verData = (ver.result as { structuredContent?: { gate?: { passed?: boolean } } })?.structuredContent;
    assert.equal(verData?.gate?.passed, true);

    await mcpLock.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stream-domain-lock-test", version: "1.0.0" }
    });
    mcpLock.notify("notifications/initialized");

    const lockCall = await mcpLock.request("tools/call", {
      name: "vibecode_lock",
      arguments: {
        domain: "stream",
        source: `${sseServer.wsUrl}/ws`,
        target: `${sseServer.wsUrl}/ws`
      }
    });
    const lockData = (lockCall.result as { structuredContent?: { ok?: boolean; manifest?: { domain?: string } } })
      ?.structuredContent;
    assert.equal(lockData?.ok, true);
    assert.equal(lockData?.manifest?.domain, "stream");
  } finally {
    await mcp.close();
    await mcpLock.close();
    await sseServer.close();
    cleanupDir(workDir);
    cleanupDir(lockDir);
    cleanupDir(vaultDir);
  }
});
