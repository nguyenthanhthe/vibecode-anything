#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractLintReport } from "../../dist/core/lint.js";
import type { ContractV02, ParityReport } from "../../dist/core/types.js";
import type { DiagnosisReport } from "../../dist/diagnostics/diagnose.js";
import { decodeWsFrames } from "../../dist/oracles/stream.js";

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

interface DemoServerHandle {
  url: string;
  items: Map<string, ItemRecord>;
  deletedIds: string[];
  receivedPongs: string[];
  close(): Promise<void>;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SECRET_COOKIE = "sess_secret_42";
const SECRET_TOKEN = "tok_secret_99";
const VAULT_CANARY = "vault-stateful-ws-canary-9182";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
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

async function startDemoServer(mode: "good" | "broken"): Promise<DemoServerHandle> {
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
        // Truncates stream after first delta frame, omitting second delta and terminal [DONE]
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
            // Fails PATCH status & state transition while embedding secret values so redaction is actively exercised.
            sendJson(res, 409, {
              id: found.id,
              name: found.name,
              status: `draft_${SECRET_TOKEN}_${SECRET_COOKIE}`,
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
          if (socket.writable) {
            socket.write(encodeWsServerFrame(0x8, codePayload));
          }
          socket.end();
        } else if (frame.opcode === 0x1) {
          const parsed = JSON.parse(frame.payload.toString("utf8")) as { channel?: string; msg?: string };
          if (mode === "broken") {
            // Wrong JSON field (`topic` instead of required `channel`) + wrong types (`echo`, `seq`)
            const brokenReply = {
              ok: true,
              topic: parsed.channel ?? "items",
              echo: 404,
              seq: "wrong-type",
              token: SECRET_TOKEN
            };
            if (socket.writable) {
              socket.write(encodeWsServerFrame(0x1, JSON.stringify(brokenReply)));
            }
          } else {
            // Send server PING first to exercise RFC 6455 auto-pong, then structured JSON echo
            if (socket.writable) {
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
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP AddressInfo from demo HTTP server");
  }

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

function buildContract(): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: {
      name: "vibecode-anything",
      version: "0.4.0",
      adapter: "manual"
    },
    target: {
      name: "stateful-stream-ws-demo",
      domains: ["api"],
      sources: [
        {
          id: "src-local-demo",
          kind: "api",
          ref: "local-stateful-stream-ws",
          meta: {}
        }
      ]
    },
    artifacts: {
      root: ".vibecode/artifacts",
      files: {}
    },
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
    invariants: [
      {
        id: "inv-workflow-items",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "Stateful cookie + Bearer login and items CRUD lifecycle with guaranteed finallySteps cleanup",
        tags: ["workflow", "auth", "crud"],
        sourceId: "src-local-demo",
        input: {
          cookieJar: true,
          timeoutMs: 5000,
          steps: [
            {
              id: "login",
              method: "POST",
              path: "/login",
              body: { username: "alice", role: "operator" },
              extract: {
                token: "$.token",
                userId: "$.user.id"
              },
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
                jsonSubset: { name: "widget-alpha", status: "draft", qty: 2 },
                jsonSchema: {
                  type: "object",
                  required: ["id", "name", "status", "qty"],
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    status: { type: "string" },
                    qty: { type: "integer" }
                  }
                }
              }
            },
            {
              id: "get-item",
              method: "GET",
              path: "/items/{{vars.itemId}}",
              headers: { Authorization: "Bearer {{vars.token}}" },
              expected: {
                status: 200,
                jsonSubset: {
                  id: "{{steps.create-item.extracted.itemId}}",
                  name: "widget-alpha",
                  status: "draft"
                }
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
        description: "Chunked SSE /events emits ordered delta JSON frames and terminal [DONE] event",
        tags: ["stream", "sse"],
        sourceId: "src-local-demo",
        input: {
          path: "/events",
          format: "sse",
          timeoutMs: 5000,
          maxEvents: 10
        },
        expected: {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-stream-mode": "sse"
          },
          minEvents: 3,
          maxEvents: 3,
          forbidMalformedEvents: true,
          orderedEvents: [
            {
              event: "delta",
              jsonSchema: {
                type: "object",
                required: ["seq", "chunk"],
                properties: {
                  seq: { type: "integer" },
                  chunk: { type: "string" }
                }
              },
              jsonSubset: { seq: 1, chunk: "alpha" }
            },
            {
              event: "delta",
              jsonSubset: { seq: 2, chunk: "beta" }
            },
            {
              event: "done",
              dataExact: "[DONE]"
            }
          ],
          terminalEvent: {
            event: "done",
            dataExact: "[DONE]"
          }
        },
        tolerance: {}
      },
      {
        id: "inv-stream-ndjson",
        domain: "api",
        type: "http_stream",
        severity: "hard",
        description: "NDJSON /logs streams structured log objects with terminal ready event",
        tags: ["stream", "ndjson"],
        sourceId: "src-local-demo",
        input: {
          path: "/logs",
          format: "ndjson",
          timeoutMs: 5000,
          maxEvents: 10
        },
        expected: {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson"
          },
          minEvents: 2,
          maxEvents: 2,
          forbidMalformedEvents: true,
          orderedEvents: [
            {
              jsonSubset: { seq: 1, level: "info", service: "items", msg: "booted" }
            },
            {
              jsonSchema: {
                type: "object",
                required: ["seq", "level", "service", "msg", "done"],
                properties: {
                  seq: { type: "integer" },
                  level: { type: "string" },
                  service: { type: "string" },
                  msg: { type: "string" },
                  done: { type: "boolean" }
                }
              },
              jsonPaths: [{ path: "$.done", equals: true }]
            }
          ],
          terminalEvent: {
            jsonSubset: { seq: 2, done: true }
          }
        },
        tolerance: {}
      },
      {
        id: "inv-ws-protocol",
        domain: "api",
        type: "ws_protocol",
        severity: "hard",
        description: "RFC 6455 WebSocket /ws echoes structured JSON, handles server ping, and closes with 1000",
        tags: ["websocket", "ws"],
        sourceId: "src-local-demo",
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
        expected: {
          closeCode: 1000,
          maxDurationMs: 5000
        },
        tolerance: {}
      }
    ]
  };
}

// Must use async spawn (never spawnSync) because the ephemeral HTTP/WS servers run in this process.
function runVibecode<T = unknown>(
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-stateful-stream-ws-"));
const workDir = path.join(tempRoot, "workspace");
const vaultDir = path.join(tempRoot, VAULT_CANARY);
fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  VIBECODE_VAULT_DIR: vaultDir
};

const forbiddenNeedles = [
  SECRET_COOKIE,
  SECRET_TOKEN,
  VAULT_CANARY,
  ".vibecode-vault",
  "holdouts.json"
] as const;

try {
  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  fs.writeFileSync(contractPath, JSON.stringify(buildContract(), null, 2) + "\n", "utf8");

  const brokenServer = await startDemoServer("broken");
  const goodServer = await startDemoServer("good");

  try {
    // 1. lint --strict -> exit 0 (0 errors, 0 warnings)
    const lintRes = await runVibecode<ContractLintReport & { command?: string }>(
      ["lint", "--strict"],
      workDir,
      env
    );
    assert.equal(lintRes.status, 0, `lint --strict failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
    assert.ok(lintRes.json, "expected JSON output from lint --strict");
    assert.equal(lintRes.json.ok, true);
    assert.equal(lintRes.json.summary.invariants, 4);
    assert.equal(lintRes.json.summary.hard, 4);
    assert.equal(lintRes.json.summary.errors, 0);
    assert.equal(lintRes.json.summary.warnings, 0);
    assert.deepEqual(lintRes.json.issues, []);
    assertNoLeaks(
      [
        { label: "lint stdout", content: lintRes.stdout },
        { label: "lint stderr", content: lintRes.stderr }
      ],
      forbiddenNeedles
    );
    console.log(
      `1. lint --strict -> exit 0 (ok=${lintRes.json.ok}, invariants=${lintRes.json.summary.invariants}, hard=${lintRes.json.summary.hard}, errors=${lintRes.json.summary.errors}, warnings=${lintRes.json.summary.warnings})`
    );

    // 2. verify --target <brokenUrl> --strict -> exit 1 (catches workflow, truncated SSE, WS drift + finallySteps cleanup ran!)
    const brokenVerify = await runVibecode<ParityReport>(
      ["verify", "--target", brokenServer.url, "--strict"],
      workDir,
      env
    );
    assert.equal(
      brokenVerify.status,
      1,
      `expected broken verify exit 1, got ${brokenVerify.status}\n${brokenVerify.stdout}\n${brokenVerify.stderr}`
    );
    assert.ok(brokenVerify.json, "expected JSON ParityReport from broken verify");
    assert.equal(brokenVerify.json.gate.passed, false);
    assert.equal(brokenVerify.json.gate.status, "fail");
    assert.equal(brokenVerify.json.hard.passed, 1);
    assert.equal(brokenVerify.json.hard.failed, 3);

    const wfBroken = brokenVerify.json.results.find((r) => r.id === "inv-workflow-items");
    assert.ok(wfBroken && wfBroken.status === "fail", "expected inv-workflow-items failure on broken server");
    assert.equal(wfBroken.metrics?.finallyStepsExecuted, 1);
    assert.equal(wfBroken.metrics?.finallyStepsPassed, 1);
    assert.equal(brokenServer.deletedIds.length, 1, "expected broken server to receive finallySteps DELETE cleanup");
    assert.equal(brokenServer.items.size, 0, "expected broken server items store to be empty after finallySteps cleanup");

    const sseBroken = brokenVerify.json.results.find((r) => r.id === "inv-stream-sse");
    assert.ok(sseBroken && sseBroken.status === "fail", "expected inv-stream-sse failure on broken server");
    assert.ok(
      sseBroken.failures?.some((f) => /stream truncated/i.test(f)),
      `expected stream truncated failure, got ${JSON.stringify(sseBroken.failures)}`
    );

    const ndjsonBroken = brokenVerify.json.results.find((r) => r.id === "inv-stream-ndjson");
    assert.ok(ndjsonBroken && ndjsonBroken.status === "pass", "expected inv-stream-ndjson to pass");

    const wsBroken = brokenVerify.json.results.find((r) => r.id === "inv-ws-protocol");
    assert.ok(wsBroken && wsBroken.status === "fail", "expected inv-ws-protocol failure on broken server");
    assert.ok(
      wsBroken.failures?.some((f) => /jsonSchema|jsonSubset|jsonPath/i.test(f)),
      `expected WS payload failure, got ${JSON.stringify(wsBroken.failures)}`
    );

    const brokenLastReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
    const brokenHtmlReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8");
    assertNoLeaks(
      [
        { label: "verify broken stdout", content: brokenVerify.stdout },
        { label: "verify broken stderr", content: brokenVerify.stderr },
        { label: "broken last-report.json", content: brokenLastReportRaw },
        { label: "broken report.html", content: brokenHtmlReportRaw }
      ],
      forbiddenNeedles
    );
    console.log(
      `2. verify broken --strict -> exit ${brokenVerify.status} (gate=${brokenVerify.json.gate.status}, hard=${brokenVerify.json.hard.passed}/${brokenVerify.json.hard.evaluated}, finallyCleanup=${String(wfBroken.metrics?.finallyStepsPassed)}/${String(wfBroken.metrics?.finallyStepsExecuted)}, serverItemsLeft=${brokenServer.items.size}, zero secret leaks)`
    );

    // 3. diagnose --brief & JSON diagnose -> classifies STATE_ORDER_BROKEN, STREAM_TRUNCATED, SCHEMA_DRIFT with zero leaks
    const diagBrief = await runVibecode(["diagnose", "--brief"], workDir, env);
    assert.equal(diagBrief.status, 1, `expected diagnose --brief exit 1, got ${diagBrief.status}\n${diagBrief.stderr}`);
    assert.equal(diagBrief.stdout.includes(ANSI_ESCAPE), false, "diagnose --brief must emit zero ANSI escapes");
    assert.match(diagBrief.stdout, /^# Repair Brief/m);
    assert.match(diagBrief.stdout, /\[STATE_ORDER_BROKEN\]/);
    assert.match(diagBrief.stdout, /\[STREAM_TRUNCATED\]/);
    assert.match(diagBrief.stdout, /\[SCHEMA_DRIFT\]/);
    assert.ok(
      diagBrief.stdout.trim().length <= 2400,
      `expected compact repair brief <= 2400 chars, got ${diagBrief.stdout.trim().length}`
    );

    const diagJson = await runVibecode<DiagnosisReport & { command?: string }>(["diagnose"], workDir, env);
    assert.equal(diagJson.status, 1, `expected diagnose JSON exit 1, got ${diagJson.status}\n${diagJson.stderr}`);
    assert.ok(diagJson.json, "expected JSON DiagnosisReport from diagnose");
    assert.equal(diagJson.json.ok, false);
    assert.equal(diagJson.json.totalDiagnosed, 3);
    assert.equal(diagJson.json.categoryCounts.STATE_ORDER_BROKEN, 1);
    assert.equal(diagJson.json.categoryCounts.STREAM_TRUNCATED, 1);
    assert.equal(diagJson.json.categoryCounts.SCHEMA_DRIFT, 1);

    const wfDiag = diagJson.json.items.find((i) => i.invariantId === "inv-workflow-items");
    assert.ok(wfDiag && wfDiag.category === "STATE_ORDER_BROKEN", `unexpected workflow diagnosis: ${JSON.stringify(wfDiag)}`);
    const sseDiag = diagJson.json.items.find((i) => i.invariantId === "inv-stream-sse");
    assert.ok(sseDiag && sseDiag.category === "STREAM_TRUNCATED", `unexpected SSE diagnosis: ${JSON.stringify(sseDiag)}`);
    const wsDiag = diagJson.json.items.find((i) => i.invariantId === "inv-ws-protocol");
    assert.ok(wsDiag && wsDiag.category === "SCHEMA_DRIFT", `unexpected WS diagnosis: ${JSON.stringify(wsDiag)}`);

    assertNoLeaks(
      [
        { label: "diagnose --brief stdout", content: diagBrief.stdout },
        { label: "diagnose --brief stderr", content: diagBrief.stderr },
        { label: "diagnose JSON stdout", content: diagJson.stdout },
        { label: "diagnose JSON stderr", content: diagJson.stderr }
      ],
      forbiddenNeedles
    );
    const categoriesSorted = Object.keys(diagJson.json.categoryCounts).sort().join(",");
    console.log(
      `3. diagnose (--brief + JSON) -> exit ${diagJson.status} (categories=${categoriesSorted}, brief=${diagBrief.stdout.trim().length} chars, zero secret leaks)`
    );

    // 4. verify --target <goodUrl> --strict --pretty -> exit 0 (100% parity across workflow + SSE + NDJSON + WebSocket)
    const goodPretty = await runVibecode(
      ["verify", "--target", goodServer.url, "--strict", "--pretty"],
      workDir,
      env
    );
    assert.equal(
      goodPretty.status,
      0,
      `expected good verify --strict --pretty exit 0, got ${goodPretty.status}\n${goodPretty.stdout}\n${goodPretty.stderr}`
    );
    assert.equal(goodPretty.stdout.includes(ANSI_ESCAPE), false, "verify --pretty must emit zero ANSI escapes in pipe");
    assert.match(goodPretty.stdout, /\[PASS\]/);
    assert.match(goodPretty.stdout, /100\.0% \(4\/4 passed\)/);

    const goodLastReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
    const goodHtmlReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8");
    const goodReport = JSON.parse(goodLastReportRaw) as ParityReport;
    assert.equal(goodReport.gate.passed, true);
    assert.equal(goodReport.hard.passed, 4);
    assert.equal(goodReport.hard.failed, 0);

    const goodWs = goodReport.results.find((r) => r.id === "inv-ws-protocol");
    assert.ok(goodWs && goodWs.status === "pass", "expected inv-ws-protocol to pass on good server");
    assert.equal(goodWs.metrics?.pongsSent, 1);
    assert.equal(goodWs.metrics?.closeCode, 1000);
    assert.deepEqual(goodServer.receivedPongs, ["srv-hb-1"]);
    assert.equal(goodServer.deletedIds.length, 1);
    assert.equal(goodServer.items.size, 0);

    assertNoLeaks(
      [
        { label: "verify good --pretty stdout", content: goodPretty.stdout },
        { label: "verify good --pretty stderr", content: goodPretty.stderr },
        { label: "good last-report.json", content: goodLastReportRaw },
        { label: "good report.html", content: goodHtmlReportRaw }
      ],
      forbiddenNeedles
    );
    console.log(
      `4. verify good --strict --pretty -> exit ${goodPretty.status} (gate=pass, hard=${goodReport.hard.passed}/${goodReport.hard.evaluated}, parity=100.0%, wsPongs=${String(goodWs.metrics?.pongsSent)}, wsClose=${String(goodWs.metrics?.closeCode)}, serverItemsLeft=${goodServer.items.size})`
    );
  } finally {
    await Promise.all([brokenServer.close(), goodServer.close()]);
  }
} finally {
  removeDirSafe(tempRoot);
}
