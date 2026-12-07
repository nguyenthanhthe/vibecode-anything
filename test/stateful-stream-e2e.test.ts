import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { writeContract } from "../dist/core/store.js";
import type { ContractV02, ParityReport } from "../dist/core/types.js";
import type { DiagnosisReport } from "../dist/diagnostics/diagnose.js";
import { decodeWsFrames } from "../dist/oracles/stream.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const ANSI_ESCAPE = "\x1b[";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const SECRET_COOKIE = "sess_secret_42";
const SECRET_TOKEN = "tok_secret_99";
const HOLDOUT_SENTINEL = "HOLDOUT_STREAM_SENTINEL_7741";

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface ItemRecord {
  id: string;
  name: string;
  status: string;
  qty: number;
}

interface LocalServerHandle {
  url: string;
  items: Map<string, ItemRecord>;
  deletedIds: string[];
  receivedPongs: string[];
  close(): Promise<void>;
}

function listFilesSorted(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => String(entry).replace(/\\/g, "/"))
    .sort();
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function assertNoLeaks(
  entries: Array<{ label: string; content: string }>,
  forbidden: readonly string[]
): void {
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

function encodeWsServerFrame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = data.length;
  let hdr: Buffer;
  if (len < 126) {
    hdr = Buffer.from([b0, len]);
  } else if (len <= 0xffff) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, data]);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {}
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function startLocalServer(
  mode: "good" | "broken",
  opts: { forwardedBearer?: string; forwardedCookie?: string } = {}
): Promise<LocalServerHandle> {
  const items = new Map<string, ItemRecord>();
  const deletedIds: string[] = [];
  const receivedPongs: string[] = [];
  const sockets = new Set<net.Socket>();
  const activeTimers = new Set<NodeJS.Timeout>();
  let itemSeq = 0;

  const schedule = (fn: () => void, ms: number): void => {
    const t = setTimeout(() => {
      activeTimers.delete(t);
      fn();
    }, ms);
    activeTimers.add(t);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (method === "POST" && pathname === "/login") {
      const body = await readJsonBody(req);
      if (body.username !== "alice") {
        sendJson(res, 401, { error: "invalid_user" });
        return;
      }
      sendJson(
        res,
        200,
        { token: SECRET_TOKEN, user: { id: "usr-1", role: "operator" } },
        {
          "Set-Cookie": `sid=${SECRET_COOKIE}; Path=/; HttpOnly`,
          "X-Auth-Trace": "trace-login-1"
        }
      );
      return;
    }

    if (method === "GET" && pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Stream-Mode": "sse"
      });
      if (mode === "broken") {
        res.write('event: delta\nid: 1\ndata: {"seq":1,"chunk":"alpha"}\n\n');
        res.end();
        return;
      }
      const chunks = [
        ": keepalive\r\n",
        'event: delta\r\nid: 1\r\ndata: {"seq":1,',
        '"chunk":"alpha"}\r\n\r\n',
        'event: delta\nid: 2\ndata: {"seq":2,"chunk":"beta"}\n\n',
        "event: done\ndata: [DONE]\n\n"
      ];
      let idx = 0;
      const sendNext = (): void => {
        if (res.writableEnded || res.destroyed) return;
        if (idx >= chunks.length) {
          res.end();
          return;
        }
        res.write(chunks[idx++]);
        schedule(sendNext, 5);
      };
      sendNext();
      return;
    }

    if (method === "GET" && pathname === "/holdout-stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      if (mode === "broken") {
        // Fails holdout and emits secret/sentinel payloads to test strict holdout redaction.
        res.write(
          `event: audit\ndata: {"sentinel":"${HOLDOUT_SENTINEL}","auth":"Bearer ${opts.forwardedBearer ?? SECRET_TOKEN}"}\n\n`
        );
        res.end();
        return;
      }
      res.write(`event: audit\ndata: {"sentinel":"${HOLDOUT_SENTINEL}","ok":true}\n\n`);
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/logs") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"seq":1,"level":"info","service":"items","msg":"boot');
      schedule(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write('ed"}\n{"seq":2,"level":"info","service":"items","msg":"ready","done":true}\n');
        res.end();
      }, 5);
      return;
    }

    if (pathname === "/items" || pathname.startsWith("/items/")) {
      const cookieHeader = String(req.headers.cookie || "");
      const authHeader = String(req.headers.authorization || "");
      const hasCookie = cookieHeader.split(";").some((part) => part.trim() === `sid=${SECRET_COOKIE}`);
      const hasBearer = authHeader === `Bearer ${SECRET_TOKEN}`;
      if (!hasCookie || !hasBearer) {
        sendJson(res, 401, { error: "unauthorized", hasCookie, hasBearer });
        return;
      }

      if (method === "POST" && pathname === "/items") {
        const body = await readJsonBody(req);
        const item: ItemRecord = {
          id: `item-${++itemSeq}`,
          name: typeof body.name === "string" && body.name ? body.name : "widget",
          status: "draft",
          qty: typeof body.qty === "number" ? body.qty : 1
        };
        items.set(item.id, item);
        sendJson(res, 201, item);
        return;
      }

      const match = /^\/items\/([^/]+)$/.exec(pathname);
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === "GET") {
          const found = items.get(id);
          if (!found) {
            sendJson(res, 404, { error: "not_found", id });
            return;
          }
          sendJson(res, 200, found);
          return;
        }
        if (method === "PATCH") {
          const found = items.get(id);
          if (!found) {
            sendJson(res, 404, { error: "not_found", id });
            return;
          }
          if (mode === "broken") {
            const extraSecrets = [
              SECRET_TOKEN,
              SECRET_COOKIE,
              ...(opts.forwardedBearer ? [opts.forwardedBearer] : []),
              ...(opts.forwardedCookie ? [opts.forwardedCookie] : [])
            ].join("_");
            sendJson(res, 409, {
              id: found.id,
              name: found.name,
              status: `draft_${extraSecrets}`,
              qty: 2
            });
            return;
          }
          const body = await readJsonBody(req);
          const updated: ItemRecord = {
            ...found,
            status: typeof body.status === "string" ? body.status : found.status,
            qty: typeof body.qty === "number" ? body.qty : found.qty
          };
          items.set(id, updated);
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const existed = items.delete(id);
          if (!existed) {
            sendJson(res, 404, { error: "not_found", id });
            return;
          }
          deletedIds.push(id);
          res.writeHead(204);
          res.end();
          return;
        }
      }
    }

    sendJson(res, 404, { error: "route_not_found" });
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  server.on("upgrade", (req, rawSocket, head) => {
    const socket = rawSocket as net.Socket;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {
      /* ignore abrupt peer reset */
    });

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const wsKey = req.headers["sec-websocket-key"];
    if (reqUrl.pathname !== "/ws" || typeof wsKey !== "string") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_GUID, "ascii").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const processBuffer = (): void => {
      let decoded: ReturnType<typeof decodeWsFrames>;
      try {
        decoded = decodeWsFrames(buf, 1024 * 1024);
      } catch {
        socket.destroy();
        return;
      }
      buf = decoded.remainder;
      for (const frame of decoded.frames) {
        if (frame.opcode === 0xa) {
          receivedPongs.push(frame.payload.toString("utf8"));
        } else if (frame.opcode === 0x8) {
          const codePayload = frame.payload.length >= 2 ? frame.payload.subarray(0, 2) : Buffer.from([0x03, 0xe8]);
          if (socket.writable) socket.write(encodeWsServerFrame(0x8, codePayload));
          socket.end();
        } else if (frame.opcode === 0x1) {
          const parsed = JSON.parse(frame.payload.toString("utf8")) as { channel?: string; msg?: string };
          if (mode === "broken") {
            const brokenReply = {
              ok: true,
              topic: parsed.channel ?? "items",
              echo: `Bearer ${opts.forwardedBearer ?? SECRET_TOKEN}`,
              cookie: `sid=${opts.forwardedCookie ?? SECRET_COOKIE}`,
              token: SECRET_TOKEN,
              seq: "wrong-type"
            };
            if (socket.writable) {
              socket.write(encodeWsServerFrame(0x1, JSON.stringify(brokenReply)));
            }
          } else if (socket.writable) {
            socket.write(encodeWsServerFrame(0x9, "srv-hb-1"));
            socket.write(
              encodeWsServerFrame(
                0x1,
                JSON.stringify({
                  ok: true,
                  channel: parsed.channel ?? "items",
                  echo: parsed.msg ?? "",
                  seq: 1
                })
              )
            );
          }
        }
      }
    };

    if (buf.length > 0) processBuffer();
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      processBuffer();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo | null;
  assert.ok(addr && typeof addr === "object");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    items,
    deletedIds,
    receivedPongs,
    async close(): Promise<void> {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function buildCombinedContract(options: { includeHoldout?: boolean } = {}): ContractV02 {
  const invariants: ContractV02["invariants"] = [
    {
      id: "inv-workflow-items",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Stateful cookie + Bearer login and items CRUD lifecycle with finallySteps cleanup",
      tags: ["workflow"],
      sourceId: "src-e2e",
      input: {
        cookieJar: true,
        timeoutMs: 5000,
        steps: [
          {
            id: "login",
            method: "POST",
            path: "/login",
            body: { username: "alice", role: "operator" },
            extract: { token: "$.token" },
            expected: {
              status: 200,
              headers: { "x-auth-trace": "trace-login-1" },
              jsonPaths: [{ path: "$.user.role", equals: "operator" }]
            }
          },
          {
            id: "create-item",
            method: "POST",
            path: "/items",
            headers: { Authorization: "Bearer {{vars.token}}" },
            body: { name: "widget-alpha", qty: 2 },
            extract: { itemId: "$.id" },
            expected: {
              status: 201,
              jsonSubset: { name: "widget-alpha", status: "draft", qty: 2 }
            }
          },
          {
            id: "get-item",
            method: "GET",
            path: "/items/{{vars.itemId}}",
            headers: { Authorization: "Bearer {{vars.token}}" },
            expected: {
              status: 200,
              jsonSubset: { id: "{{steps.create-item.extracted.itemId}}", status: "draft" }
            }
          },
          {
            id: "patch-item",
            method: "PATCH",
            path: "/items/{{vars.itemId}}",
            headers: { Authorization: "Bearer {{vars.token}}" },
            body: { status: "active", qty: 5 },
            expected: {
              status: 200,
              jsonSchema: {
                type: "object",
                required: ["id", "name", "status", "qty"],
                properties: {
                  id: { type: "string" },
                  name: { type: "string" },
                  status: { type: "string" },
                  qty: { type: "integer" }
                }
              },
              jsonPaths: [
                { path: "$.status", equals: "active" },
                { path: "$.qty", equals: 5 }
              ]
            }
          }
        ],
        finallySteps: [
          {
            id: "cleanup-delete",
            method: "DELETE",
            path: "/items/{{vars.itemId}}",
            headers: { Authorization: "Bearer {{vars.token}}" },
            expected: { status: 204 }
          }
        ]
      },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-stream-sse",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "Chunked SSE /events emits ordered delta frames and terminal [DONE]",
      tags: ["stream", "sse"],
      sourceId: "src-e2e",
      input: { path: "/events", format: "sse", timeoutMs: 5000, maxEvents: 10 },
      expected: {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-stream-mode": "sse" },
        minEvents: 3,
        maxEvents: 3,
        forbidMalformedEvents: true,
        orderedEvents: [
          {
            event: "delta",
            jsonSchema: {
              type: "object",
              required: ["seq", "chunk"],
              properties: { seq: { type: "integer" }, chunk: { type: "string" } }
            },
            jsonSubset: { seq: 1, chunk: "alpha" }
          },
          { event: "delta", jsonSubset: { seq: 2, chunk: "beta" } },
          { event: "done", dataExact: "[DONE]" }
        ],
        terminalEvent: { event: "done", dataExact: "[DONE]" }
      },
      tolerance: {}
    },
    {
      id: "inv-stream-ndjson",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      description: "NDJSON /logs streams structured log lines",
      tags: ["stream", "ndjson"],
      sourceId: "src-e2e",
      input: { path: "/logs", format: "ndjson", timeoutMs: 5000, maxEvents: 10 },
      expected: {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
        minEvents: 2,
        maxEvents: 2,
        forbidMalformedEvents: true,
        orderedEvents: [
          { jsonSubset: { seq: 1, level: "info", service: "items", msg: "booted" } },
          { jsonPaths: [{ path: "$.done", equals: true }] }
        ],
        terminalEvent: { jsonSubset: { seq: 2, done: true } }
      },
      tolerance: {}
    },
    {
      id: "inv-ws-protocol",
      domain: "api",
      type: "ws_protocol",
      severity: "hard",
      description: "RFC 6455 WebSocket /ws echoes structured JSON, handles ping, and closes cleanly with 1000",
      tags: ["ws"],
      sourceId: "src-e2e",
      input: {
        path: "/ws",
        timeoutMs: 5000,
        steps: [
          { action: "send", json: { op: "echo", channel: "items", msg: "ping-check" } },
          {
            action: "expect",
            jsonSchema: {
              type: "object",
              required: ["ok", "channel", "echo", "seq"],
              properties: {
                ok: { type: "boolean" },
                channel: { type: "string" },
                echo: { type: "string" },
                seq: { type: "integer" }
              }
            },
            jsonSubset: { ok: true, channel: "items" },
            jsonPaths: [{ path: "$.echo", equals: "ping-check" }]
          },
          { action: "close", code: 1000 }
        ]
      },
      expected: { closeCode: 1000, maxDurationMs: 5000 },
      tolerance: {}
    }
  ];

  if (options.includeHoldout) {
    invariants.push({
      id: "inv-holdout-stream-audit",
      domain: "api",
      type: "http_stream",
      severity: "hard",
      holdout: true,
      holdoutHint: "hidden stream completion audit",
      description: `Hidden stream sentinel check ${HOLDOUT_SENTINEL}`,
      tags: ["holdout", "stream"],
      sourceId: "src-e2e",
      input: { path: "/holdout-stream", format: "sse", timeoutMs: 5000, maxEvents: 5 },
      expected: {
        status: 200,
        minEvents: 2,
        orderedEvents: [
          { event: "audit", jsonSubset: { sentinel: HOLDOUT_SENTINEL, ok: true } },
          { event: "done", dataExact: "[DONE]" }
        ],
        terminalEvent: { event: "done", dataExact: "[DONE]" }
      },
      tolerance: {}
    });
  }

  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "manual" },
    target: {
      name: "stateful-stream-ws-e2e",
      domains: ["api"],
      sources: [{ id: "src-e2e", kind: "api", ref: "local-stateful-stream-ws", meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants
  };
}

function runCliAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out for: ${args.join(" ")}`));
    }, 60000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" }
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const rawResponses: string[] = [];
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
      rawResponses.push(line);
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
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
    return new Promise<RpcResponse>((resolve, reject) => {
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
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return {
    request,
    notify,
    close,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

test(
  "dogfood CLI: verify/diagnose redact CLI auth headers and emit zero report.html",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-stateful-cli-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-cli-stateful-canary-5109";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const cliBearerSecret = "cli_hdr_bearer_secret_321";
    const cliCookieSecret = "cli_hdr_cookie_secret_654";
    const rawContractSecret = "raw_contract_leak_998877";
    const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

    const brokenServer = await startLocalServer("broken", {
      forwardedBearer: cliBearerSecret,
      forwardedCookie: cliCookieSecret
    });
    const goodServer = await startLocalServer("good", {
      forwardedBearer: cliBearerSecret,
      forwardedCookie: cliCookieSecret
    });

    try {
      // 1. Leaky contract with raw secret in http_workflow vars & ws_protocol headers must fail lint --strict without echoing secret
      const leakyContract = buildCombinedContract();
      (leakyContract.invariants[0].input as Record<string, unknown>).vars = { apiSecret: rawContractSecret };
      (leakyContract.invariants[3].input as Record<string, unknown>).headers = {
        Authorization: `Bearer ${rawContractSecret}`
      };
      fs.writeFileSync(
        path.join(workDir, ".vibecode", "contract.json"),
        JSON.stringify(leakyContract, null, 2) + "\n",
        "utf8"
      );

      // Clean contract redacts forwarded CLI Bearer/Cookie headers during verify & diagnose
      fs.writeFileSync(
        path.join(workDir, ".vibecode", "contract.json"),
        JSON.stringify(buildCombinedContract(), null, 2) + "\n",
        "utf8"
      );

      const brokenRes = await runCliAsync<ParityReport>(
        [
          "verify",
          "--target",
          brokenServer.url,
          "--strict",
          "--header",
          `Authorization: Bearer ${cliBearerSecret}`,
          "--header",
          `Cookie: trace=${cliCookieSecret}`
        ],
        workDir,
        env
      );
      assert.equal(brokenRes.status, 1);
      assert.equal(brokenServer.deletedIds.length, 1);
      assert.equal(brokenServer.items.size, 0);

      const diagPretty = await runCliAsync(["diagnose", "--pretty"], workDir, env);
      assert.equal(diagPretty.status, 1);
      assert.equal(diagPretty.stdout.includes(ANSI_ESCAPE), false);
      assert.match(diagPretty.stdout, /\[STATE_ORDER_BROKEN\]/);
      assert.match(diagPretty.stdout, /\[STREAM_TRUNCATED\]/);
      assert.match(diagPretty.stdout, /\[SCHEMA_DRIFT\]/);

      const goodRes = await runCliAsync<ParityReport>(
        [
          "verify",
          "--target",
          goodServer.url,
          "--strict",
          "--header",
          `Authorization: Bearer ${cliBearerSecret}`,
          "--header",
          `Cookie: trace=${cliCookieSecret}`
        ],
        workDir,
        env
      );
      assert.equal(goodRes.status, 0, `expected good CLI verify exit 0:\n${goodRes.stdout}\n${goodRes.stderr}`);
      assert.equal(goodRes.json?.gate.passed, true);
      assert.equal(goodServer.deletedIds.length, 1);
      assert.equal(goodServer.items.size, 0);
      assert.deepEqual(goodServer.receivedPongs, ["srv-hb-1"]);

      const cleanDiag = await runCliAsync<DiagnosisReport>(["diagnose"], workDir, env);
      assert.equal(cleanDiag.status, 0);
      assert.equal(cleanDiag.json?.ok, true);
      assert.equal(cleanDiag.json?.totalDiagnosed, 0);

      const cleanDiagPretty = await runCliAsync(["diagnose", "--pretty"], workDir, env);
      assert.equal(cleanDiagPretty.status, 0);
      assert.match(cleanDiagPretty.stdout, /\[DIAGNOSE OK\]/);

      assertNoLeaks(
        [
          { label: "broken verify stdout", content: brokenRes.stdout },
          { label: "broken verify stderr", content: brokenRes.stderr },
          { label: "diagnose --pretty stdout", content: diagPretty.stdout },
          { label: "diagnose --pretty stderr", content: diagPretty.stderr },
          { label: "good verify stdout", content: goodRes.stdout },
          { label: "good verify stderr", content: goodRes.stderr },
          { label: "clean diagnose stdout", content: cleanDiag.stdout },
          { label: "last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") }
        ],
        [
          SECRET_COOKIE,
          SECRET_TOKEN,
          cliBearerSecret,
          cliCookieSecret,
          vaultCanary,
          ".vibecode-vault",
          "holdouts.json"
        ]
      );
    } finally {
      await Promise.all([brokenServer.close(), goodServer.close()]);
      cleanupDir(tempRoot);
    }
  }
);

test(
  "dogfood MCP: dist/cli.js mcp stdio JSON-RPC 2.0 verifies & diagnoses http_workflow, http_stream, and ws_protocol with zero secret or vault leakage",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-stateful-mcp-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-mcp-stateful-canary-6419";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const mcpBearerSecret = "mcp_hdr_bearer_secret_555";
    const mcpCookieSecret = "mcp_hdr_cookie_secret_666";

    // Write visible invariants to workDir/.vibecode/contract.json and holdout invariant to isolated vaultDir.
    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      writeContract(buildCombinedContract({ includeHoldout: true }), workDir, {
        force: true,
        replaceHoldouts: true
      });
    } finally {
      if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
    }

    const brokenServer = await startLocalServer("broken", {
      forwardedBearer: mcpBearerSecret,
      forwardedCookie: mcpCookieSecret
    });
    const goodServer = await startLocalServer("good", {
      forwardedBearer: mcpBearerSecret,
      forwardedCookie: mcpCookieSecret
    });

    const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });

    try {
      // 1. JSON-RPC 2.0 initialize handshake
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "stateful-stream-e2e", version: "1.0.0" }
      })) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: unknown };
        };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      assert.ok(init.result.capabilities.tools);
      mcp.notify("notifications/initialized");

      const parseMcp = <T>(resp: { result: { content: Array<{ text: string }> } }): T =>
        JSON.parse(resp.result.content[0]?.text ?? "{}") as T;

      // 2. vibecode_verify against broken server (passing real Bearer + Cookie headers)
      const brokenVerify = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          target: brokenServer.url,
          strict: true,
          headers: {
            Authorization: `Bearer ${mcpBearerSecret}`,
            Cookie: `trace=${mcpCookieSecret}`
          }
        }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent?: unknown;
        };
      };
      assert.equal(brokenVerify.result.isError, undefined, `MCP verify failed: ${JSON.stringify(brokenVerify)}`);
      assert.equal(brokenVerify.result.structuredContent, undefined);
      const brokenReport = parseMcp<ParityReport>(brokenVerify);
      assert.equal(brokenReport.gate.passed, false);
      assert.equal(brokenReport.gate.status, "fail");
      assert.equal(brokenReport.hard.passed, 1);
      assert.equal(brokenReport.hard.failed, 4);
      assert.equal(brokenServer.deletedIds.length, 1, "expected finallySteps DELETE cleanup via MCP verify");
      assert.equal(brokenServer.items.size, 0, "expected broken server items empty after MCP verify");

      // 3. vibecode_diagnose (full) on broken verify report
      const diagFull = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: false }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
      };
      assert.equal(diagFull.result.isError, undefined);
      const diagData = parseMcp<DiagnosisReport & { tool?: string }>(diagFull);
      assert.equal(diagData.ok, false);
      assert.equal(diagData.totalDiagnosed, 4);
      assert.equal(diagData.categoryCounts.STATE_ORDER_BROKEN, 1);
      assert.equal(diagData.categoryCounts.STREAM_TRUNCATED, 1);
      assert.equal(diagData.categoryCounts.SCHEMA_DRIFT, 1);

      const wfItem = diagData.items.find((i) => i.invariantId === "inv-workflow-items");
      assert.ok(wfItem && wfItem.category === "STATE_ORDER_BROKEN");
      const sseItem = diagData.items.find((i) => i.invariantId === "inv-stream-sse");
      assert.ok(sseItem && sseItem.category === "STREAM_TRUNCATED");
      const wsItem = diagData.items.find((i) => i.invariantId === "inv-ws-protocol");
      assert.ok(wsItem && wsItem.category === "SCHEMA_DRIFT");
      const holdoutItems = diagData.items.filter((i) => i.redacted === true);
      assert.equal(holdoutItems.length, 1, "expected 1 strictly redacted holdout diagnosis item");
      assert.deepEqual(holdoutItems[0].evidence, ["[REDACTED_HOLDOUT]"]);
      assert.equal(holdoutItems[0].repro, undefined);

      // 4. vibecode_diagnose (briefOnly: true, bounded maxBriefChars)
      const diagBrief = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: true, maxBriefChars: 900 }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
      };
      assert.equal(diagBrief.result.isError, undefined);
      const diagBriefData = parseMcp<{ ok: boolean; totalDiagnosed: number; items?: unknown; repairBrief: string }>(diagBrief);
      assert.equal(diagBriefData.ok, false);
      assert.equal(diagBriefData.totalDiagnosed, 4);
      assert.equal(diagBriefData.items, undefined);
      assert.ok(diagBriefData.repairBrief.length > 0);
      assert.ok(diagBriefData.repairBrief.length <= 900);

      // Snapshot broken artifacts before good verify overwrites them (v0.6 generates zero report.html)
      const brokenLastReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "report.html")), false);

      // 5. vibecode_verify against good server -> 100% parity (5/5 hard including vault holdout)
      const goodVerify = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          target: goodServer.url,
          strict: true,
          headers: {
            Authorization: `Bearer ${mcpBearerSecret}`,
            Cookie: `trace=${mcpCookieSecret}`
          }
        }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
      };
      assert.equal(goodVerify.result.isError, undefined);
      const goodReport = parseMcp<ParityReport>(goodVerify);
      assert.equal(goodReport.gate.passed, true);
      assert.equal(goodReport.gate.status, "pass");
      assert.equal(goodReport.hard.passed, 5);
      assert.equal(goodReport.hard.failed, 0);
      assert.equal(goodServer.deletedIds.length, 1);
      assert.equal(goodServer.items.size, 0);
      assert.deepEqual(goodServer.receivedPongs, ["srv-hb-1"]);

      // 6. vibecode_diagnose after passing verify -> ok: true, 0 items
      const diagClean = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: false }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
      };
      assert.equal(diagClean.result.isError, undefined);
      const diagCleanData = parseMcp<DiagnosisReport>(diagClean);
      assert.equal(diagCleanData.ok, true);
      assert.equal(diagCleanData.totalDiagnosed, 0);
      assert.deepEqual(diagCleanData.items, []);

      // 7. Prove ZERO leaked cookies, Bearer tokens, holdout sentinels, or vault paths across ENTIRE MCP stdout/stderr & artifacts!
      const forbiddenNeedles = [
        SECRET_COOKIE,
        SECRET_TOKEN,
        mcpBearerSecret,
        mcpCookieSecret,
        HOLDOUT_SENTINEL,
        vaultCanary,
        ".vibecode-vault",
        "holdouts.json"
      ] as const;

      assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "report.html")), false);
      assertNoLeaks(
        [
          { label: "MCP stdout JSON-RPC transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          { label: "broken .vibecode/last-report.json", content: brokenLastReportRaw },
          { label: "good .vibecode/last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") }
        ],
        forbiddenNeedles
      );
    } finally {
      await mcp.close();
      await Promise.all([brokenServer.close(), goodServer.close()]);
      cleanupDir(tempRoot);
    }
  }
);
