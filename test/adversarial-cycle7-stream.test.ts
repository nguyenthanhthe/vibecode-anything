import { spawn } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VibecodeError,
  compareLiveTargets,
  compileMockRoutes,
  decodeWsFrames,
  encodeWsClientFrame,
  exportContractTests,
  ingestStream,
  lockProject,
  makeDefaultContract,
  parseNdjsonText,
  parseSseText,
  parseStreamProbeSpec,
  startContractMockServer,
  startRecordingProxy,
  verifyHttpStream,
  verifyWsProtocol,
  writeSpecFile
} from "../dist/index.js";
import { encodeWsServerFrame } from "../dist/core/mock-server.js";
import type { ContractV02, Invariant, OracleContext } from "../dist/core/types.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";
import { createMcpServer } from "../dist/mcp/server.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
void CLI_PATH;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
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

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

async function startHttpServer(
  handler: http.RequestListener,
  onUpgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void
): Promise<{ url: string; wsUrl: string; port: number; server: http.Server; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const upgradeSockets = new Set<net.Socket>();
  if (onUpgrade) {
    server.on("upgrade", (req, rawSocket, head) => {
      const socket = rawSocket as net.Socket;
      upgradeSockets.add(socket);
      socket.once("close", () => upgradeSockets.delete(socket));
      socket.on("error", () => {});
      onUpgrade(req, socket, head);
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
    server.close();
    throw new Error("Failed to bind test HTTP server");
  }
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const s of [...upgradeSockets]) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      upgradeSockets.clear();
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  return {
    url: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    port: addr.port,
    server,
    close
  };
}

async function startRawTcpServer(
  onSocket: (socket: net.Socket) => void
): Promise<{ port: number; wsUrl: string; httpUrl: string; close: () => Promise<void> }> {
  const active = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    active.add(socket);
    socket.on("close", () => active.delete(socket));
    socket.on("error", () => {});
    onSocket(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind raw TCP server");
  }
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const s of [...active]) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  return {
    port: addr.port,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    httpUrl: `http://127.0.0.1:${addr.port}`,
    close
  };
}

function makeWsHandshakeAccept(key: string): string {
  return crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
}

function sendRawTcpUpgradeAndRead(
  port: number,
  rawRequest: string
): Promise<{ statusLine: string; rawText: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Raw upgrade timed out"));
    }, 3000);
    socket.once("connect", () => {
      socket.write(rawRequest);
    });
    socket.on("data", (buf: Buffer | string) => {
      chunks.push(typeof buf === "string" ? Buffer.from(buf) : buf);
      const text = Buffer.concat(chunks).toString("latin1");
      if (text.includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        const statusLine = text.split("\r\n", 1)[0] ?? "";
        resolve({ statusLine, rawText: text });
      }
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("latin1");
      const statusLine = text.split("\r\n", 1)[0] ?? "";
      resolve({ statusLine, rawText: text });
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function callMcpTool(
  dir: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string; structured: Record<string, unknown> }> {
  const srv = createMcpServer({ cwd: dir });
  const resp = (await srv.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args }
  })) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
    error?: { code: number; message: string };
  };
  if (resp.error) {
    return {
      isError: true,
      text: resp.error.message,
      structured: { error: resp.error }
    };
  }
  return {
    isError: Boolean(resp.result?.isError),
    text: resp.result?.content?.[0]?.text ?? "",
    structured: resp.result?.structuredContent ?? {}
  };
}

// ============================================================================
// 1. SSRF & URL Bypass Matrix
// ============================================================================

const SSRF_BYPASS_URLS = [
  "http://0x7f000001:8080/s",
  "ws://2130706433:8080/ws",
  "ws://0177.0.0.1:8080/ws",
  "http://169.254.169.254/latest",
  "ws://169.254.169.254/ws",
  "ws://[fe80::1]/ws",
  "ws://[64:ff9b::169.254.169.254]/ws",
  "ws://[64:ff9b::127.0.0.1]/ws",
  "ws://user:pass@127.0.0.1:8080/ws",
  "file:///etc/passwd",
  "javascript:alert(1)"
];

test("adversarial cycle7 1: ingestStream rejects SSRF, non-canonical IPv4, userinfo, and unsafe schemes", async () => {
  await withTempDir("vc-c7-ssrf-ingest-", async (dir) => {
    for (const badUrl of SSRF_BYPASS_URLS) {
      await assert.rejects(
        () => ingestStream({ source: badUrl, cwd: dir }),
        (err: unknown) => err instanceof VibecodeError && (err.code === "CONTRACT_INVALID" || err.code === "CONFIG_INVALID"),
        `ingestStream source should reject ${badUrl}`
      );
    }
    // Also reject bad probe URLs and baseUrl
    await assert.rejects(
      () => ingestStream({ source: "http://127.0.0.1:9/ok", baseUrl: "ws://2130706433:8080/ws", cwd: dir }),
      (err: unknown) => err instanceof VibecodeError
    );
    await assert.rejects(
      () => ingestStream({ source: "http://127.0.0.1:9/ok", probes: ["ws://[fe80::1]/ws"], cwd: dir }),
      (err: unknown) => err instanceof VibecodeError
    );
  });
});

test("adversarial cycle7 2: compareLiveTargets rejects SSRF & non-canonical IPv4 on ref AND target", async () => {
  await withTempDir("vc-c7-ssrf-compare-", async (dir) => {
    const sseServer = await startHttpServer((req, res) => {
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: {\"ok\":true}\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      for (const badUrl of SSRF_BYPASS_URLS) {
        await assert.rejects(
          () =>
            compareLiveTargets({
              domain: "stream",
              ref: badUrl,
              target: `${sseServer.url}/events`,
              cwd: dir
            }),
          (err: unknown) => err instanceof VibecodeError,
          `compareLiveTargets ref should reject ${badUrl}`
        );

        await assert.rejects(
          () =>
            compareLiveTargets({
              domain: "stream",
              ref: `${sseServer.url}/events`,
              target: badUrl,
              cwd: dir
            }),
          (err: unknown) => err instanceof VibecodeError,
          `compareLiveTargets target should reject ${badUrl}`
        );
      }
    } finally {
      await sseServer.close();
    }
  });
});

test("adversarial cycle7 3: lockProject and record-proxy reject SSRF, non-canonical IPv4, userinfo, and unsafe schemes", async () => {
  await withTempDir("vc-c7-ssrf-lock-rec-", async (dir) => {
    const sseServer = await startHttpServer((req, res) => {
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: {\"ok\":true}\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      for (const badUrl of SSRF_BYPASS_URLS) {
        const subDir = path.join(dir, `lock-${Math.random().toString(36).slice(2, 8)}`);
        fs.mkdirSync(subDir, { recursive: true });
        await assert.rejects(
          () => lockProject({ domain: "stream", source: badUrl, cwd: subDir, noVerify: true }),
          (err: unknown) => err instanceof VibecodeError,
          `lockProject source should reject ${badUrl}`
        );

        await assert.rejects(
          () =>
            lockProject({
              domain: "stream",
              source: `${sseServer.url}/events`,
              target: badUrl,
              cwd: subDir,
              force: true
            }),
          (err: unknown) => err instanceof VibecodeError,
          `lockProject target should reject ${badUrl}`
        );

        await assert.rejects(
          () => startRecordingProxy({ upstream: badUrl, cwd: subDir, dryRun: true }),
          (err: unknown) => err instanceof VibecodeError,
          `startRecordingProxy upstream should reject ${badUrl}`
        );
      }
    } finally {
      await sseServer.close();
    }
  });
});

test("adversarial cycle7 4: stdio MCP vibecode_ingest, vibecode_compare, vibecode_lock reject SSRF and non-canonical IPv4", async () => {
  await withTempDir("vc-c7-ssrf-mcp-", async (dir) => {
    const sseServer = await startHttpServer((req, res) => {
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: {\"ok\":true}\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      for (const badUrl of SSRF_BYPASS_URLS) {
        const ingestRes = await callMcpTool(dir, "vibecode_ingest", {
          domain: "stream",
          source: badUrl,
          noSpec: true
        });
        assert.equal(ingestRes.isError, true, `vibecode_ingest should reject ${badUrl}`);

        const cmpRefRes = await callMcpTool(dir, "vibecode_compare", {
          domain: "stream",
          ref: badUrl,
          target: `${sseServer.url}/events`
        });
        assert.equal(cmpRefRes.isError, true, `vibecode_compare ref should reject ${badUrl}`);

        const cmpTgtRes = await callMcpTool(dir, "vibecode_compare", {
          domain: "stream",
          ref: `${sseServer.url}/events`,
          target: badUrl
        });
        assert.equal(cmpTgtRes.isError, true, `vibecode_compare target should reject ${badUrl}`);

        const lockSrcRes = await callMcpTool(dir, "vibecode_lock", {
          domain: "stream",
          source: badUrl,
          noVerify: true
        });
        assert.equal(lockSrcRes.isError, true, `vibecode_lock source should reject ${badUrl}`);

        const lockTgtRes = await callMcpTool(dir, "vibecode_lock", {
          domain: "stream",
          source: `${sseServer.url}/events`,
          target: badUrl,
          force: true
        });
        assert.equal(lockTgtRes.isError, true, `vibecode_lock target should reject ${badUrl}`);
      }
    } finally {
      await sseServer.close();
    }
  });
});

// ============================================================================
// 2. Prototype Pollution Matrix
// ============================================================================

test("adversarial cycle7 5: prototype pollution keys in probes, endpoints, orderedEvents, ws steps, mock-server, and record-proxy do not pollute Object.prototype", async () => {
  await withTempDir("vc-c7-proto-", async (dir) => {
    const poisonedProbeObj = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"path":"/events"}'
    ) as unknown;
    assert.throws(() => parseStreamProbeSpec(poisonedProbeObj), VibecodeError);
    assertObjectPrototypeClean("parseStreamProbeSpec object");

    assert.throws(
      () => parseStreamProbeSpec('{"__proto__":{"polluted":true},"path":"/events"}'),
      VibecodeError
    );
    assertObjectPrototypeClean("parseStreamProbeSpec json string");

    const poisonedEndpoint = JSON.parse(
      '{"method":"GET","path":"/events","query":{"__proto__":"polluted"},"headers":{"constructor":"pwned"}}'
    ) as unknown;
    await assert.rejects(
      () =>
        ingestStream({
          source: "http://127.0.0.1:9/events",
          endpoints: [poisonedEndpoint as never],
          cwd: dir
        }),
      VibecodeError
    );
    assertObjectPrototypeClean("ingestStream endpoints");

    const poisonedSteps = JSON.parse(
      '[{"action":"send","json":{"__proto__":{"polluted":true}}},{"action":"expect"}]'
    ) as unknown;
    assert.throws(
      () => parseStreamProbeSpec({ kind: "ws_protocol", path: "/ws", steps: poisonedSteps } as never),
      VibecodeError
    );
    assertObjectPrototypeClean("parseStreamProbeSpec ws steps");

    // Mock server with __proto__/constructor/prototype in invariant query, orderedEvents, ws steps, and live requests
    const poisonedContract = JSON.parse(
      JSON.stringify({
        schemaVersion: "0.2",
        target: { name: "proto-stream", domains: ["stream"], sources: [{ id: "src-1", kind: "stream", ref: "http://127.0.0.1" }] },
        artifacts: { root: ".vibecode/artifacts", files: {} },
        invariants: [
          {
            id: "inv-sse-proto",
            domain: "stream",
            type: "http_stream",
            severity: "hard",
            description: "proto sse",
            tags: ["stream"],
            input: {
              method: "GET",
              path: "/sse",
              format: "sse",
              query: { safe: "1" },
              headers: { "x-safe": "yes" }
            },
            expected: {
              status: 200,
              orderedEvents: [{ event: "message", jsonSubset: { ok: true } }]
            },
            tolerance: {}
          },
          {
            id: "inv-ws-proto",
            domain: "stream",
            type: "ws_protocol",
            severity: "hard",
            description: "proto ws",
            tags: ["stream"],
            input: {
              path: "/ws",
              steps: [{ action: "send", text: "hi" }, { action: "expect", jsonSubset: { ok: true } }]
            },
            expected: { closeCode: 1000 },
            tolerance: {}
          }
        ]
      })
    ) as ContractV02;
    // Inject real __proto__ own property into orderedEvents[0].jsonSubset & query
    const sseInv = poisonedContract.invariants[0];
    Object.defineProperty(sseInv.input.query as object, "__proto__", { value: "polluted", enumerable: true, configurable: true });
    Object.defineProperty(sseInv.input.query as object, "constructor", { value: "pwned", enumerable: true, configurable: true });
    Object.defineProperty(
      ((sseInv.expected.orderedEvents as Array<Record<string, unknown>>)[0].jsonSubset as object),
      "__proto__",
      { value: { polluted: true }, enumerable: true, configurable: true }
    );
    Object.defineProperty(
      ((sseInv.expected.orderedEvents as Array<Record<string, unknown>>)[0].jsonSubset as object),
      "prototype",
      { value: { pwned: true }, enumerable: true, configurable: true }
    );

    const compiled = compileMockRoutes(poisonedContract);
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.routes[0].query, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.routes[0].query, "constructor"), false);
    assertObjectPrototypeClean("compileMockRoutes");

    const mock = await startContractMockServer(poisonedContract, { port: 0 });
    try {
      const res = await fetch(`${mock.url}/sse?__proto__=polluted&constructor=1&prototype=2&safe=1`, {
        headers: { "x-extra": "ok" }
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.equal(body.includes("polluted"), false);
      assertObjectPrototypeClean("mock-server HTTP stream request");

      // Send WS JSON message with __proto__ / constructor / prototype to mock WS server
      const wsOutcome = await verifyWsProtocol(
        {
          id: "ws-proto-client",
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          description: "ws proto",
          tags: ["stream"],
          input: {
            path: "/ws",
            steps: [
              { action: "send", text: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"hi":1}' },
              { action: "expect", jsonSubset: { ok: true } }
            ]
          },
          expected: { closeCode: 1000 },
          tolerance: {}
        },
        { target: mock.url.replace(/^http:/, "ws:"), cwd: dir }
      );
      assert.equal(wsOutcome.status, "pass");
      assertObjectPrototypeClean("mock-server WS message");
    } finally {
      await mock.close();
    }

    // Record proxy with SSE + NDJSON payloads containing __proto__ / constructor / prototype
    const upstream = await startHttpServer((req, res) => {
      if (req.url?.startsWith("/ndjson")) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end('{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"ok":1}\n');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"__proto__":{"polluted":true},"ok":2}\n\n');
    });
    const harOut = path.join(dir, "proto.har");
    const proxy = await startRecordingProxy({ upstream: upstream.url, outPath: harOut, cwd: dir, maxRequests: 2 });
    try {
      const r1 = await fetch(`${proxy.url}/ndjson?__proto__=polluted&constructor=pwned&ok=1`);
      await r1.text();
      const r2 = await fetch(`${proxy.url}/sse?prototype=pwned`);
      await r2.text();
      const summary = await proxy.finished;
      assert.equal(summary.recordedCount, 2);
      assertObjectPrototypeClean("record-proxy streaming capture");
      const harIngested = await ingestFromHar({ fromHar: harOut, cwd: dir });
      assert.ok(harIngested.invariants.length >= 1);
      assertObjectPrototypeClean("ingestFromHar streaming");
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

// ============================================================================
// 3. Malformed & Hostile WebSocket Framing / Upgrade
// ============================================================================

test("adversarial cycle7 6: decodeWsFrames rejects non-zero RSV bits, fragmented control frames, and >maxMessageBytes frames", () => {
  // Non-zero RSV1, RSV2, RSV3
  for (const rsv of [0x40, 0x20, 0x10]) {
    const badFrame = Buffer.from([0x80 | rsv | 0x01, 0x02, 0x68, 0x69]);
    assert.throws(() => decodeWsFrames(badFrame), /non-zero RSV/i);
  }
  // Fragmented PING (FIN=0, opcode=0x9)
  assert.throws(() => decodeWsFrames(Buffer.from([0x09, 0x00])), /invalid control frame/i);
  // Fragmented CLOSE (FIN=0, opcode=0x8)
  assert.throws(() => decodeWsFrames(Buffer.from([0x08, 0x02, 0x03, 0xe8])), /invalid control frame/i);
  // Control frame with payload > 125
  assert.throws(() => decodeWsFrames(Buffer.from([0x89, 126, 0x00, 126])), /invalid control frame/i);
  // Oversized >maxMessageBytes
  assert.throws(() => decodeWsFrames(Buffer.from([0x81, 0x0a, ...Buffer.alloc(10, 65)]), 5), /exceeds maxMessageBytes/i);
});

test("adversarial cycle7 7: ingestStream rejects masked server frames, bad Sec-WebSocket-Accept, >64KiB handshake headers, >maxMessageBytes, and mid-frame EOF", async () => {
  await withTempDir("vc-c7-hostile-ws-", async (dir) => {
    const doWsHandshake = (reqText: string): string => {
      const m = /^Sec-WebSocket-Key:\s*(.+)$/im.exec(reqText);
      const accept = makeWsHandshakeAccept((m?.[1] ?? "").trim());
      return (
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    };

    // 1) Masked server frame
    const maskedSrv = await startRawTcpServer((socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          socket.write(doWsHandshake(buf));
          // Server sends a MASKED frame (RFC 6455 forbids server->client masking)
          socket.write(encodeWsClientFrame(0x1, "masked-evil"));
        }
      });
    });
    try {
      await assert.rejects(
        () => ingestStream({ source: `${maskedSrv.wsUrl}/ws`, cwd: dir }),
        (err: unknown) => /masked/i.test(err instanceof Error ? err.message : String(err))
      );
    } finally {
      await maskedSrv.close();
    }

    // 2) Invalid Sec-WebSocket-Accept
    const badAcceptSrv = await startRawTcpServer((socket) => {
      socket.on("data", () => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAAA\r\n\r\n"
        );
      });
    });
    try {
      await assert.rejects(
        () => ingestStream({ source: `${badAcceptSrv.wsUrl}/ws`, cwd: dir }),
        (err: unknown) => /Sec-WebSocket-Accept/i.test(err instanceof Error ? err.message : String(err))
      );
    } finally {
      await badAcceptSrv.close();
    }

    // 3) >64 KiB handshake headers
    const hugeHsSrv = await startRawTcpServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `X-Huge: ${"a".repeat(70 * 1024)}\r\n\r\n`
        );
      });
    });
    try {
      await assert.rejects(
        () => ingestStream({ source: `${hugeHsSrv.wsUrl}/ws`, cwd: dir }),
        (err: unknown) => /64 KiB/i.test(err instanceof Error ? err.message : String(err))
      );
    } finally {
      await hugeHsSrv.close();
    }

    // 4) Abrupt mid-frame EOF truncation
    const eofSrv = await startRawTcpServer((socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          socket.write(doWsHandshake(buf));
          // Header promises 50 bytes, send only 3 bytes then close
          socket.write(Buffer.from([0x81, 50, 0x61, 0x62, 0x63]));
          socket.end();
        }
      });
    });
    try {
      await assert.rejects(
        () => ingestStream({ source: `${eofSrv.wsUrl}/ws`, cwd: dir }),
        (err: unknown) => /mid-frame|closed/i.test(err instanceof Error ? err.message : String(err))
      );
    } finally {
      await eofSrv.close();
    }

    // 5) >maxMessageBytes in verifyWsProtocol
    const bigFrameSrv = await startRawTcpServer((socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          socket.write(doWsHandshake(buf));
          socket.write(encodeWsServerFrame(0x1, "x".repeat(256)));
        }
      });
    });
    try {
      const outcome = await verifyWsProtocol(
        {
          id: "ws-max-bytes",
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          description: "max bytes",
          tags: ["stream"],
          input: { path: "/ws", maxMessageBytes: 64, steps: [{ action: "expect" }] },
          expected: {},
          tolerance: {}
        },
        { target: bigFrameSrv.wsUrl, cwd: dir }
      );
      assert.equal(outcome.status, "fail");
      assert.ok((outcome.failures ?? []).some((f) => /maxMessageBytes/i.test(f)));
    } finally {
      await bigFrameSrv.close();
    }
  });
});

test("adversarial cycle7 8: mock-server WS rejects unmasked client frames, invalid upgrades (400 vs 404), and CRLF header injection", async () => {
  await withTempDir("vc-c7-mock-hostile-ws-", async (dir) => {
    const contract: ContractV02 = {
      ...makeDefaultContract({ name: "ws-mock-sec", domain: "stream", source: "ws://127.0.0.1" }),
      invariants: [
        {
          id: "inv-http-crlf",
          domain: "stream",
          type: "http_stream",
          severity: "hard",
          description: "CRLF header injection check",
          tags: ["stream"],
          input: { method: "GET", path: "/sse", format: "sse" },
          expected: {
            status: 200,
            headers: { "x-evil": "good\r\nX-Injected: pwned", "x-bad\r\n": "nope" },
            orderedEvents: [{ event: "message", dataExact: "ok" }]
          },
          tolerance: {}
        },
        {
          id: "inv-ws-sec",
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          description: "WS route",
          tags: ["stream"],
          input: {
            path: "/ws",
            steps: [
              { action: "send", text: "hello" },
              { action: "expect", textExact: "world" },
              { action: "close", code: 1000 }
            ]
          },
          expected: { closeCode: 1000 },
          tolerance: {}
        }
      ]
    };

    const mock = await startContractMockServer(contract, { port: 0 });
    try {
      // CRLF header injection in ingestStream
      await assert.rejects(
        () =>
          ingestStream({
            source: `${mock.url}/sse`,
            headers: { "x-inject": "ok\r\nEvil: 1" },
            cwd: dir
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      // CRLF header in mock-server should be stripped/sanitized
      const sseRes = await fetch(`${mock.url}/sse`);
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get("x-injected"), null);
      assert.equal(sseRes.headers.get("x-evil")?.includes("\r"), false);
      assert.equal(sseRes.headers.get("x-evil")?.includes("\n"), false);
      await sseRes.text();

      // Invalid upgrade: missing Sec-WebSocket-Key -> 400 Bad Request
      const badKeyResp = await sendRawTcpUpgradeAndRead(
        mock.port,
        "GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
      );
      assert.match(badKeyResp.statusLine, /^HTTP\/1\.1 400 /);

      // Invalid upgrade: POST method -> 400 Bad Request
      const validKey = crypto.randomBytes(16).toString("base64");
      const postUpResp = await sendRawTcpUpgradeAndRead(
        mock.port,
        `POST /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
      assert.match(postUpResp.statusLine, /^HTTP\/1\.1 400 /);

      // Valid upgrade to unknown WS path -> 404 Not Found
      const notFoundResp = await sendRawTcpUpgradeAndRead(
        mock.port,
        `GET /unknown-ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
      assert.match(notFoundResp.statusLine, /^HTTP\/1\.1 404 /);

      // Send UNMASKED client frame to mock-server -> server closes with 1002
      const closeCode = await new Promise<number | undefined>((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port: mock.port });
        let hsDone = false;
        let rx: Buffer = Buffer.alloc(0);
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error("Timed out waiting for 1002 close frame"));
        }, 3000);
        sock.once("connect", () => {
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        sock.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          rx = Buffer.concat([rx, buf]);
          if (!hsDone) {
            const idx = rx.indexOf("\r\n\r\n");
            if (idx >= 0) {
              hsDone = true;
              rx = Buffer.from(rx.subarray(idx + 4));
              // Send UNMASKED client frame
              sock.write(encodeWsServerFrame(0x1, "unmasked-client"));
            }
          }
          if (hsDone && rx.length >= 2) {
            const dec = decodeWsFrames(rx);
            rx = dec.remainder;
            for (const f of dec.frames) {
              if (f.opcode === 0x8) {
                clearTimeout(timer);
                const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : undefined;
                sock.destroy();
                resolve(code);
                return;
              }
            }
          }
        });
        sock.on("close", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
        sock.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      assert.equal(closeCode, 1002);
    } finally {
      await mock.close();
    }
  });
});

// ============================================================================
// 4. Malformed / Truncated / Infinite Streams
// ============================================================================

test("adversarial cycle7 9: truncated SSE, malformed NDJSON line tracking, and infinite stream maxFrames/maxBytes/timeoutMs bounds", async () => {
  await withTempDir("vc-c7-malformed-streams-", async (dir) => {
    // Parser-level checks
    const sseParsed = parseSseText('data: {"a":1}\n\ndata: {"partial":');
    assert.equal(sseParsed.length, 2);
    assert.equal(sseParsed[0].truncated, undefined);
    assert.equal(sseParsed[1].truncated, true);

    const ndParsed = parseNdjsonText('{"ok":1}\n{not-json\n{"ok":2}\n');
    assert.equal(ndParsed.items.length, 2);
    assert.deepEqual(ndParsed.errors.map((e) => e.line), [2]);

    // Live truncated SSE + malformed NDJSON + infinite SSE server
    const openResponses = new Set<http.ServerResponse>();
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/sse-truncated") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"step":1}\n\ndata: {"cut":');
        return;
      }
      if (req.url === "/ndjson-bad") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end('{"n":1}\n{broken\n{"n":2}\n');
        return;
      }
      if (req.url === "/sse-infinite") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        openResponses.add(res);
        res.on("close", () => openResponses.delete(res));
        res.write('data: {"seq":1}\n\n');
        res.write('data: {"seq":2}\n\n');
        const iv = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write('data: {"seq":3}\n\n');
          }
        }, 5000);
        iv.unref?.();
        res.on("close", () => clearInterval(iv));
        return;
      }
      if (req.url === "/sse-stall") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        openResponses.add(res);
        res.on("close", () => openResponses.delete(res));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      // Truncated SSE omits forbidMalformedEvents and emits ADAPTER_DEGRADED warning
      const truncRes = await ingestStream({
        source: `${srv.url}/sse-truncated`,
        noDefaultProbes: true,
        probes: ["/sse-truncated"],
        cwd: dir
      });
      const truncInv = truncRes.invariants.find((i) => !i.holdout);
      assert.ok(truncInv);
      assert.equal(truncInv.expected.minEvents, 1);
      assert.equal(truncInv.expected.forbidMalformedEvents, undefined);
      assert.ok(truncRes.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

      // Malformed NDJSON omits forbidMalformedEvents and emits ADAPTER_DEGRADED
      const ndRes = await ingestStream({
        source: `${srv.url}/ndjson-bad`,
        noDefaultProbes: true,
        probes: ["/ndjson-bad"],
        cwd: dir
      });
      const ndInv = ndRes.invariants.find((i) => !i.holdout);
      assert.ok(ndInv);
      assert.equal(ndInv.expected.minEvents, 2);
      assert.equal(ndInv.expected.forbidMalformedEvents, undefined);

      // Infinite SSE aborts cleanly at maxFrames: 2 without hanging for 4000ms
      const tStart = Date.now();
      const infRes = await ingestStream({
        source: `${srv.url}/sse-infinite`,
        maxFrames: 2,
        noDefaultProbes: true,
        probes: [JSON.stringify({ kind: "http_stream", path: "/sse-infinite", timeoutMs: 3000 })],
        cwd: dir
      });
      const elapsed = Date.now() - tStart;
      assert.ok(elapsed < 1500, `Infinite SSE with maxFrames=2 took too long (${elapsed}ms)`);
      const infInv = infRes.invariants.find((i) => !i.holdout);
      assert.ok(infInv);
      assert.equal(infInv.expected.minEvents, 2);

      // maxBytes cap on SSE omits minEvents and forbidMalformedEvents
      const byteCapRes = await ingestStream({
        source: `${srv.url}/sse-infinite`,
        noDefaultProbes: true,
        probes: [JSON.stringify({ kind: "http_stream", path: "/sse-infinite", maxBytes: 24, timeoutMs: 2000 })],
        cwd: dir
      });
      const capInv = byteCapRes.invariants.find((i) => !i.holdout);
      assert.ok(capInv);
      assert.equal(capInv.expected.minEvents, undefined);
      assert.equal(capInv.expected.forbidMalformedEvents, undefined);
      assert.ok(byteCapRes.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

      // Stalled SSE with 0 events times out promptly with EXEC_TIMEOUT
      await assert.rejects(
        () =>
          ingestStream({
            source: `${srv.url}/sse-stall`,
            noDefaultProbes: true,
            probes: [JSON.stringify({ kind: "http_stream", path: "/sse-stall", timeoutMs: 150 })],
            cwd: dir
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
      );

      // Truncated HAR & API ingestion exclude truncated: true events
      const harPath = path.join(dir, "trunc-stream.har");
      fs.writeFileSync(
        harPath,
        JSON.stringify({
          log: {
            version: "1.2",
            entries: [
              {
                request: { method: "GET", url: `${srv.url}/sse-truncated` },
                response: {
                  status: 200,
                  headers: [{ name: "content-type", value: "text/event-stream" }],
                  content: { mimeType: "text/event-stream", text: 'data: {"step":1}\n\ndata: {"cut":' }
                }
              }
            ]
          }
        }),
        "utf8"
      );
      const harRes = await ingestFromHar({ fromHar: harPath, cwd: dir });
      const harInv = harRes.invariants.find((i) => i.type === "http_stream");
      assert.ok(harInv);
      assert.equal(harInv.expected.minEvents, 1);
      assert.equal(harInv.expected.terminalEvent, undefined);

      const apiRes = await ingestApi({
        source: srv.url,
        endpoints: ["/sse-truncated"],
        cwd: dir
      });
      const apiInv = apiRes.invariants.find((i) => i.type === "http_stream");
      assert.ok(apiInv);
      assert.equal(apiInv.expected.minEvents, 1);
      assert.equal(apiInv.expected.terminalEvent, undefined);
    } finally {
      for (const r of openResponses) {
        try {
          r.destroy();
        } catch {
          // ignore
        }
      }
      await srv.close();
    }
  });
});

test("adversarial cycle7 10: streaming record-proxy flushes cleanly on maxBodyBytes cap AND on shutdown before activeProxyReqs teardown", async () => {
  await withTempDir("vc-c7-rec-stream-", async (dir) => {
    const openRes = new Set<http.ServerResponse>();
    const upstream = await startHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      openRes.add(res);
      res.on("close", () => openRes.delete(res));
      if (req.url === "/infinite-big") {
        res.write(`data: ${JSON.stringify({ chunk: 1, pad: "a".repeat(80) })}\n\n`);
        res.write(`data: ${JSON.stringify({ chunk: 2, pad: "b".repeat(80) })}\n\n`);
      } else {
        res.write('data: {"live":true}\n\n');
      }
    });

    try {
      // Case A: maxBodyBytes cap reached mid-stream flushes exchange without hanging
      const harCap = path.join(dir, "cap.har");
      const proxyCap = await startRecordingProxy({
        upstream: upstream.url,
        outPath: harCap,
        cwd: dir,
        maxBodyBytes: 64,
        maxRequests: 1
      });
      try {
        const resp = await fetch(`${proxyCap.url}/infinite-big`);
        await resp.text();
        const summary = await proxyCap.finished;
        assert.equal(summary.recordedCount, 1);
        assert.equal(summary.exchanges[0].responseBodyTruncated, true);
        assert.ok(summary.exchanges[0].responseBody.length <= 64);
      } finally {
        await proxyCap.close();
      }

      // Case B: proxy.close() while infinite SSE is still open flushes partial exchange via flushActiveStreams()
      const harShut = path.join(dir, "shutdown.har");
      const proxyShut = await startRecordingProxy({
        upstream: upstream.url,
        outPath: harShut,
        cwd: dir,
        maxBodyBytes: 4096
      });
      const ctrl = new AbortController();
      const readerPromise = (async () => {
        try {
          const r = await fetch(`${proxyShut.url}/open-sse`, { signal: ctrl.signal });
          const reader = r.body?.getReader();
          if (reader) {
            await reader.read();
          }
        } catch {
          // expected when proxy closes
        }
      })();
      try {
        // Wait until first SSE chunk is proxied
        await new Promise((r) => setTimeout(r, 120));
        const shutSummary = await proxyShut.close("closed");
        assert.equal(shutSummary.recordedCount, 1, "Shutdown flushActiveStreams must record open SSE exchange");
        assert.match(shutSummary.exchanges[0].responseBody, /"live":true/);
        assert.equal(fs.existsSync(harShut), true);
      } finally {
        ctrl.abort();
        await readerPromise;
        await proxyShut.close();
      }
    } finally {
      for (const r of openRes) {
        try {
          r.destroy();
        } catch {
          // ignore
        }
      }
      await upstream.close();
    }
  });
});

// ============================================================================
// 5. Secret, Vault & Holdout Isolation
// ============================================================================

test("adversarial cycle7 11: secrets, runtime --vars, API keys, and VIBECODE_VAULT_DIR are scrubbed across ingestStream, compare, record, mock, and export-tests", async () => {
  await withTempDir("vc-c7-secrets-", async (dir) => {
    const customVault = path.join(dir, "custom-secret-vault-dir");
    fs.mkdirSync(customVault, { recursive: true });
    const varSecret = "super-runtime-var-secret-9988";
    const skLive = ["sk", "live", "TESTONLY9999888877776666"].join("_");
    const skProj = ["sk", "proj", "TESTONLY1111222233334444"].join("-");
    const ghpTok = ["ghp", "TESTONLY1234567890abcdefghijklmnop"].join("_");
    const authHeader = "Bearer bearer-secret-token-xyz123";
    const apiKeyHeader = "xak-secret-header-value-456";
    const cookieVal = "session=secret-cookie-abc999";

    await withVaultEnv(customVault, async () => {
      const srv = await startHttpServer((req, res) => {
        if (req.url?.startsWith("/sse")) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "set-cookie": "sid=secret-set-cookie-val; HttpOnly"
          });
          res.end(
            `data: {"msg":"ok ${varSecret} ${skLive} ${skProj} ${ghpTok} ${customVault}","apiKey":"${apiKeyHeader}"}\n\n`
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        // 1) ingestStream + SPEC.md
        const ing = await ingestStream({
          source: `${srv.url}/sse?token=qtok123&api_key=qak456&safe=1`,
          headers: {
            Authorization: authHeader,
            Cookie: cookieVal,
            "X-Api-Key": apiKeyHeader
          },
          vars: { API_SECRET: varSecret },
          cwd: dir
        });
        const ingSerialized = JSON.stringify(ing);
        for (const leak of [varSecret, skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, "qtok123", "qak456", "secret-set-cookie-val", customVault]) {
          assert.equal(ingSerialized.includes(leak), false, `ingestStream leaked secret: ${leak}`);
        }

        const specContract: ContractV02 = {
          ...makeDefaultContract({ name: "sec-stream", domain: "stream", source: ing.sources[0].ref }),
          target: { name: "sec-stream", domains: ["stream"], sources: ing.sources },
          invariants: ing.invariants.filter((i) => !i.holdout)
        };
        const specPath = writeSpecFile(dir, { contract: specContract, holdoutCount: 1 });
        const specText = fs.readFileSync(specPath, "utf8");
        for (const leak of [varSecret, skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, customVault]) {
          assert.equal(specText.includes(leak), false, `SPEC.md leaked secret: ${leak}`);
        }

        // 2) compareLiveTargets
        const cmp = await compareLiveTargets({
          domain: "stream",
          ref: `${srv.url}/sse?token=qtok123&api_key=qak456&safe=1`,
          target: `${srv.url}/sse?token=qtok123&api_key=qak456&safe=1`,
          headers: { Authorization: authHeader, Cookie: cookieVal, "X-Api-Key": apiKeyHeader },
          vars: { API_SECRET: varSecret },
          cwd: dir
        });
        const cmpJson = JSON.stringify(cmp);
        for (const leak of [varSecret, skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, "qtok123", "qak456", customVault]) {
          assert.equal(cmpJson.includes(leak), false, `compareLiveTargets leaked secret: ${leak}`);
        }

        // 3) record-proxy HAR
        const harPath = path.join(dir, "rec-sec.har");
        const proxy = await startRecordingProxy({
          upstream: srv.url,
          outPath: harPath,
          cwd: dir,
          vars: { API_SECRET: varSecret },
          maxRequests: 1
        });
        try {
          const r = await fetch(`${proxy.url}/sse?token=qtok123&api_key=qak456&safe=1`, {
            headers: { Authorization: authHeader, Cookie: cookieVal, "X-Api-Key": apiKeyHeader }
          });
          await r.text();
          await proxy.finished;
          const harText = fs.readFileSync(harPath, "utf8");
          for (const leak of [varSecret, skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, "qtok123", "qak456", "secret-set-cookie-val", customVault]) {
            assert.equal(harText.includes(leak), false, `record-proxy HAR leaked secret: ${leak}`);
          }
        } finally {
          await proxy.close();
        }

        // 4) mock-server & export-tests with raw poisoned contract
        const dirtyContract: ContractV02 = {
          ...makeDefaultContract({ name: "dirty-sec", domain: "stream", source: `${srv.url}/sse?token=qtok123` }),
          invariants: [
            {
              id: "inv-dirty-sse",
              domain: "stream",
              type: "http_stream",
              severity: "hard",
              description: `Secret desc ${skLive} ${skProj} ${ghpTok} ${customVault}`,
              tags: ["stream"],
              input: {
                method: "GET",
                path: "/sse?token=qtok123&api_key=qak456&ok=1",
                headers: { Authorization: authHeader, Cookie: cookieVal, "X-Api-Key": apiKeyHeader },
                format: "sse"
              },
              expected: {
                status: 200,
                headers: { "set-cookie": "sid=secret-set-cookie-val", "content-type": "text/event-stream" },
                orderedEvents: [
                  {
                    event: "message",
                    dataExact: `{"secret":"${skLive}","proj":"${skProj}","gh":"${ghpTok}","vault":"${customVault}"}`
                  }
                ]
              },
              tolerance: {}
            }
          ]
        };

        const mock = await startContractMockServer(dirtyContract, { port: 0 });
        try {
          const mRes = await fetch(`${mock.url}/sse?ok=1`);
          const mBody = await mRes.text();
          const mHeaders = JSON.stringify(Object.fromEntries(mRes.headers.entries()));
          for (const leak of [skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, "secret-set-cookie-val", customVault]) {
            assert.equal(mBody.includes(leak), false, `mock-server body leaked secret: ${leak}`);
            assert.equal(mHeaders.includes(leak), false, `mock-server headers leaked secret: ${leak}`);
          }
        } finally {
          await mock.close();
        }

        for (const fmt of ["node-test", "vitest"] as const) {
          const exp = exportContractTests(dirtyContract, { format: fmt });
          for (const leak of [skLive, skProj, ghpTok, authHeader, apiKeyHeader, cookieVal, "qtok123", "qak456", "secret-set-cookie-val", customVault]) {
            assert.equal(exp.code.includes(leak), false, `export-tests (${fmt}) leaked secret: ${leak}`);
          }
        }
      } finally {
        await srv.close();
      }
    });
  });
});

test("adversarial cycle7 12: holdout:true invariants are never served by mock-server, never exported by export-tests, and redacted in compare", async () => {
  await withTempDir("vc-c7-holdout-iso-", async (dir) => {
    const holdoutSentinel = "HOLDOUT_SECRET_SENTINEL_XYZ";
    const contract: ContractV02 = {
      ...makeDefaultContract({ name: "holdout-iso", domain: "stream", source: "http://127.0.0.1" }),
      invariants: [
        {
          id: "inv-vis-sse",
          domain: "stream",
          type: "http_stream",
          severity: "hard",
          description: "Visible SSE",
          tags: ["stream"],
          input: { method: "GET", path: "/visible", format: "sse" },
          expected: { status: 200, orderedEvents: [{ event: "message", dataExact: '{"ok":true}' }] },
          tolerance: {}
        },
        {
          id: "inv-holdout-sse",
          domain: "stream",
          type: "http_stream",
          severity: "hard",
          holdout: true,
          holdoutHint: holdoutSentinel,
          description: `Holdout ${holdoutSentinel}`,
          tags: ["stream", "holdout"],
          input: { method: "GET", path: "/secret-holdout-sse", format: "sse" },
          expected: { status: 200, orderedEvents: [{ event: "message", dataExact: holdoutSentinel }] },
          tolerance: {}
        },
        {
          id: "inv-holdout-ws",
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          holdout: true,
          holdoutHint: holdoutSentinel,
          description: `Holdout WS ${holdoutSentinel}`,
          tags: ["stream", "holdout"],
          input: { path: "/secret-holdout-ws", steps: [{ action: "expect", textExact: holdoutSentinel }] },
          expected: { closeCode: 1000 },
          tolerance: {}
        }
      ]
    };

    const mock = await startContractMockServer(contract, { port: 0 });
    try {
      assert.equal(mock.excludedHoldoutCount, 2);
      assert.equal(mock.routes.some((r) => r.invariantId.includes("holdout")), false);
      assert.equal(mock.wsRoutes.some((r) => r.invariantId.includes("holdout")), false);
      assert.equal(mock.skippedIds.includes("inv-holdout-sse"), false);
      assert.equal(mock.skippedIds.includes("inv-holdout-ws"), false);

      const hRes = await fetch(`${mock.url}/secret-holdout-sse`);
      assert.equal(hRes.status, 404);
      const hBody = await hRes.text();
      assert.equal(hBody.includes(holdoutSentinel), false);
    } finally {
      await mock.close();
    }

    const exp = exportContractTests(contract, { format: "node-test" });
    assert.equal(exp.excludedHoldoutCount, 2);
    assert.equal(exp.exportedCount, 1);
    assert.equal(exp.code.includes("inv-holdout-sse"), false);
    assert.equal(exp.code.includes("inv-holdout-ws"), false);
    assert.equal(exp.code.includes(holdoutSentinel), false);
    assert.equal(exp.code.includes("/secret-holdout-sse"), false);

    // compareLiveTargets redacts holdout results when ref != target
    const refSrv = await startHttpServer((req, res) => {
      if (req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"ok":true}\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const tgtSrv = await startHttpServer((req, res) => {
      if (req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"ok":true}\n\n');
        return;
      }
      // Target returns 200 instead of 404 on holdout negative boundary probe
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"unexpected":true}');
    });

    try {
      const cmp = await compareLiveTargets({
        domain: "stream",
        ref: `${refSrv.url}/sse`,
        target: `${tgtSrv.url}/sse`,
        cwd: dir
      });
      const holdoutResults = cmp.results.filter((r) => r.id.includes("holdout") || r.metrics?.redacted === true);
      assert.ok(holdoutResults.length >= 1, "Expected at least one holdout result in compare");
      const failedHoldouts = holdoutResults.filter((r) => r.status === "fail" || r.status === "error");
      assert.ok(failedHoldouts.length >= 1, "Expected failing holdout boundary probe");
      for (const hr of failedHoldouts) {
        assert.equal(hr.metrics?.redacted, true);
        assert.equal(hr.repro, undefined);
      }
    } finally {
      await refSrv.close();
      await tgtSrv.close();
    }
  });
});

// ============================================================================
// 6. --strict-query & Cross-Platform Safety
// ============================================================================

test("adversarial cycle7 13: mock --strict-query rejects missing/mismatched query params with 404 on HTTP stream AND WS upgrade", async () => {
  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "strict-query-stream", domain: "stream", source: "http://127.0.0.1" }),
    invariants: [
      {
        id: "inv-sse-strict-q",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "Strict query SSE",
        tags: ["stream"],
        input: { method: "GET", path: "/events", query: { channel: "alpha", v: "2" }, format: "sse" },
        expected: { status: 200, orderedEvents: [{ event: "message", dataExact: '{"ok":true}' }] },
        tolerance: {}
      },
      {
        id: "inv-ws-strict-q",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "Strict query WS",
        tags: ["stream"],
        input: {
          path: "/ws",
          query: { room: "lobby" },
          steps: [{ action: "expect", textExact: '{"joined":"lobby"}' }, { action: "close", code: 1000 }]
        },
        expected: { closeCode: 1000 },
        tolerance: {}
      }
    ]
  };

  const mock = await startContractMockServer(contract, { port: 0, strictQuery: true });
  try {
    // HTTP missing / mismatched query -> 404
    const missHttp = await fetch(`${mock.url}/events`);
    assert.equal(missHttp.status, 404);
    await missHttp.text();

    const badHttp = await fetch(`${mock.url}/events?channel=beta&v=2`);
    assert.equal(badHttp.status, 404);
    await badHttp.text();

    const okHttp = await fetch(`${mock.url}/events?channel=alpha&v=2`);
    assert.equal(okHttp.status, 200);
    assert.match(await okHttp.text(), /"ok":true/);

    // WS missing / mismatched query -> 404
    const wsKey = crypto.randomBytes(16).toString("base64");
    const missWs = await sendRawTcpUpgradeAndRead(
      mock.port,
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    assert.match(missWs.statusLine, /^HTTP\/1\.1 404 /);

    const badWs = await sendRawTcpUpgradeAndRead(
      mock.port,
      `GET /ws?room=other HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    assert.match(badWs.statusLine, /^HTTP\/1\.1 404 /);

    // Matching WS query passes verifyWsProtocol
    const wsOutcome = await verifyWsProtocol(contract.invariants[1], {
      target: mock.url.replace(/^http:/, "ws:")
    });
    assert.equal(wsOutcome.status, "pass");
  } finally {
    await mock.close();
  }
});

test("adversarial cycle7 14: CRLF normalization works across SSE/WS and test-exporter skips http_stream cleanly for pytest/shell", async () => {
  await withTempDir("vc-c7-crlf-export-", async (dir) => {
    const srv = await startHttpServer(
      (req, res) => {
        if (req.url === "/sse-crlf") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"msg":"line1\\r\\nline2"}\r\n\r\n');
          return;
        }
        res.writeHead(404);
        res.end();
      },
      (req, socket) => {
        if (req.url === "/ws-crlf") {
          const key = String(req.headers["sec-websocket-key"] || "").trim();
          const accept = makeWsHandshakeAccept(key);
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
          );
          socket.write(encodeWsServerFrame(0x1, "hello\r\nworld"));
          const closePayload = Buffer.alloc(2);
          closePayload.writeUInt16BE(1000, 0);
          socket.write(encodeWsServerFrame(0x8, closePayload));
          socket.end();
          return;
        }
        socket.destroy();
      }
    );

    try {
      const sseInv: Invariant = {
        id: "inv-sse-crlf",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "SSE CRLF normalize",
        tags: ["stream"],
        input: { method: "GET", path: "/sse-crlf", format: "sse" },
        expected: {
          status: 200,
          normalize: ["crlf"],
          orderedEvents: [{ event: "message", jsonSubset: { msg: "line1\nline2" } }]
        },
        tolerance: {}
      };
      const sseOutcome = await verifyHttpStream(sseInv, { target: srv.url, cwd: dir });
      assert.equal(sseOutcome.status, "pass");

      const wsInv: Invariant = {
        id: "inv-ws-crlf",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "WS CRLF normalize",
        tags: ["stream"],
        input: { path: "/ws-crlf", steps: [{ action: "expect", textExact: "hello\nworld" }] },
        expected: { closeCode: 1000, normalize: ["crlf"] },
        tolerance: {}
      };
      const wsOutcome = await verifyWsProtocol(wsInv, { target: srv.wsUrl, cwd: dir });
      assert.equal(wsOutcome.status, "pass");

      // test-exporter skips http_stream cleanly into skippedIds for pytest and shell (no broken repo_exports)
      const contract: ContractV02 = {
        ...makeDefaultContract({ name: "export-skip-stream", domain: "stream", source: srv.url }),
        invariants: [sseInv]
      };
      for (const fmt of ["pytest", "shell"] as const) {
        const exp = exportContractTests(contract, { format: fmt });
        assert.equal(exp.exportedCount, 0, `${fmt} must not export http_stream`);
        assert.deepEqual(exp.skippedIds, ["inv-sse-crlf"], `${fmt} must skip http_stream into skippedIds`);
        assert.equal(exp.skippedCount, 1);
        assert.equal(exp.code.includes("repo target directory missing"), false, `${fmt} must not emit repo_exports fallback`);
      }
    } finally {
      await srv.close();
    }
  });
});

test("adversarial cycle7 15: mock.close() resolves promptly when a WebSocket client connection is still open", async () => {
  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "ws-close-teardown", domain: "stream", source: "ws://127.0.0.1" }),
    invariants: [
      {
        id: "inv-ws-open",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "WS teardown check",
        tags: ["stream"],
        input: {
          path: "/ws",
          steps: [{ action: "send", text: "hi" }, { action: "expect", textExact: "ok" }]
        },
        expected: { closeCode: 1000 },
        tolerance: {}
      }
    ]
  };

  const mock = await startContractMockServer(contract, { port: 0 });
  const key = crypto.randomBytes(16).toString("base64");
  const sock = net.connect({ host: "127.0.0.1", port: mock.port });
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", resolve);
      sock.once("error", reject);
    });
    sock.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    await new Promise<void>((resolve) => sock.once("data", () => resolve()));

    await Promise.race([
      mock.close(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("mock.close() hung with active WebSocket socket")), 2000)
      )
    ]);
  } finally {
    sock.destroy();
    await mock.close().catch(() => {});
  }
});

test("adversarial cycle7 16: real stdio dist/cli.js mcp rejects SSRF/non-canonical IPv4 across vibecode_ingest, vibecode_compare, and vibecode_lock", async () => {
  await withTempDir("vc-c7-real-mcp-", async (dir) => {
    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    let buf = "";
    let nextId = 1;
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.id === "number" && pending.has(parsed.id)) {
            const resolve = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            resolve(parsed);
          }
        } catch {
          // ignore non-json
        }
      }
    });
    const rpc = (method: string, params?: unknown): Promise<Record<string, unknown>> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`stdio MCP timed out on ${method}`));
        }, 8000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n");
      });
    };

    try {
      const init = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "redteam-c7", version: "1.0.0" }
      });
      assert.ok(init.result);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const ingBad = (await rpc("tools/call", {
        name: "vibecode_ingest",
        arguments: { domain: "stream", source: "ws://2130706433:8080/ws", noSpec: true }
      })) as { result?: { isError?: boolean } };
      assert.equal(ingBad.result?.isError, true, "stdio vibecode_ingest must reject non-canonical IPv4");

      const lockBad = (await rpc("tools/call", {
        name: "vibecode_lock",
        arguments: { domain: "stream", source: "file:///etc/passwd", noVerify: true }
      })) as { result?: { isError?: boolean } };
      assert.equal(lockBad.result?.isError, true, "stdio vibecode_lock must reject file://");

      const cmpBad = (await rpc("tools/call", {
        name: "vibecode_compare",
        arguments: { domain: "stream", ref: "http://169.254.169.254/latest", target: "http://127.0.0.1:9/ok" }
      })) as { result?: { isError?: boolean } };
      assert.equal(cmpBad.result?.isError, true, "stdio vibecode_compare must reject metadata IP");
    } finally {
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        child.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  });
});

test("adversarial cycle7 17: mock-server never sends RFC 6455 forbidden close codes (1005/1006/1015) on wire", async () => {
  for (const forbiddenCode of [1005, 1006, 1015]) {
    const contract = makeDefaultContract({ domain: "stream", source: "ws://127.0.0.1:1" });
    contract.invariants = [
      {
        id: `ws-forbidden-${forbiddenCode}`,
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: `forbid wire closeCode ${forbiddenCode}`,
        tags: [],
        sourceId: "src-1",
        tolerance: {},
        input: {
          path: "/ws",
          steps: [
            { action: "send", text: "hi" },
            { action: "expect", textExact: "ok" }
          ]
        },
        expected: { closeCode: forbiddenCode }
      }
    ];
    const mock = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
    try {
      const wireCodes = await new Promise<number[]>((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port: mock.port });
        const key = crypto.randomBytes(16).toString("base64");
        let hsDone = false;
        let buf: Buffer = Buffer.alloc(0);
        const observedCodes: number[] = [];
        const timer = setTimeout(() => {
          sock.destroy();
          resolve(observedCodes);
        }, 2500);
        sock.once("connect", () => {
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${mock.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        sock.on("data", (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (!hsDone) {
            const idx = buf.indexOf("\r\n\r\n");
            if (idx < 0) return;
            hsDone = true;
            buf = buf.subarray(idx + 4);
            sock.write(encodeWsClientFrame(0x1, "hi"));
          }
          if (hsDone && buf.length > 0) {
            const dec = decodeWsFrames(buf);
            buf = Buffer.from(dec.remainder);
            for (const f of dec.frames) {
              if (f.opcode === 0x8) {
                if (f.payload.length >= 2) {
                  observedCodes.push(f.payload.readUInt16BE(0));
                }
                clearTimeout(timer);
                sock.destroy();
                resolve(observedCodes);
                return;
              }
            }
          }
        });
        sock.once("close", () => {
          clearTimeout(timer);
          resolve(observedCodes);
        });
        sock.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      for (const wireCode of wireCodes) {
        assert.notEqual(wireCode, 1005, "RFC 6455 §7.4.1 forbids sending 1005 in a wire Close frame");
        assert.notEqual(wireCode, 1006, "RFC 6455 §7.4.1 forbids sending 1006 in a wire Close frame");
        assert.notEqual(wireCode, 1015, "RFC 6455 §7.4.1 forbids sending 1015 in a wire Close frame");
      }
    } finally {
      await mock.close();
    }
  }
});

test("adversarial cycle7 18: test-exporter --format vitest compiles under strict tsc for POST http/http_stream with empty headers", async () => {
  await withTempDir("vc-c7-vitest-tsc-", async (dir) => {
    const contract = makeDefaultContract({ domain: "stream", source: "http://127.0.0.1:1" });
    contract.invariants = [
      {
        id: "http-post-empty-hdrs",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "http post empty headers",
        tags: [],
        sourceId: "src-1",
        tolerance: {},
        input: { method: "POST", path: "/api", body: { ok: true } },
        expected: { status: 200 }
      },
      {
        id: "stream-post-empty-hdrs",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "stream post empty headers",
        tags: [],
        sourceId: "src-1",
        tolerance: {},
        input: { method: "POST", path: "/events", body: { q: 1 }, format: "sse" },
        expected: { status: 200, minEvents: 1 }
      }
    ];
    const exported = exportContractTests(contract, { format: "vitest" });
    fs.writeFileSync(
      path.join(dir, "vitest.d.ts"),
      `declare module "vitest" {
  export function describe(name: string, fn: () => void): void;
  export function it(name: string, fn: () => unknown): void;
  export function expect(val: unknown, msg?: string): any;
}\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(dir, "contract.test.ts"), exported.code, "utf8");
    const repoRoot = path.resolve(path.dirname(CLI_PATH), "..");
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          typeRoots: [path.join(repoRoot, "node_modules", "@types")],
          types: ["node"],
          strict: true,
          noEmit: true,
          skipLibCheck: true
        },
        include: ["vitest.d.ts", "contract.test.ts"]
      }),
      "utf8"
    );
    const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [tscBin, "-p", path.join(dir, "tsconfig.json")], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(res.code, 0, `vitest export must pass strict tsc:\n${res.stdout}\n${res.stderr}`);
  });
});

test("adversarial cycle7 19: test-exporter inline parseSseText rejects single-LF incomplete SSE event matching verifyHttpStream", async () => {
  const contract = makeDefaultContract({ domain: "stream", source: "http://127.0.0.1:1" });
  contract.invariants = [
    {
      id: "sse-single-lf-trunc",
      domain: "stream",
      type: "http_stream",
      severity: "hard",
      description: "single LF truncated SSE",
      tags: [],
      sourceId: "src-1",
      tolerance: {},
      input: { method: "GET", path: "/events", format: "sse" },
      expected: {
        status: 200,
        minEvents: 1,
        forbidMalformedEvents: true,
        orderedEvents: [{ dataExact: "hello" }]
      }
    }
  ];
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: hello\n");
  });
  try {
    const oracleOut = await verifyHttpStream(contract.invariants[0], { target: srv.url });
    assert.equal(oracleOut.status, "fail");
    await withTempDir("vc-c7-exp-trunc-", async (dir) => {
      const exported = exportContractTests(contract, { format: "node-test" });
      const testFile = path.join(dir, "trunc.test.mjs");
      fs.writeFileSync(testFile, exported.code, "utf8");
      const childEnv: Record<string, string | undefined> = { ...process.env, VIBECODE_TARGET: srv.url };
      delete childEnv.NODE_TEST_CONTEXT;
      const runRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ["--test", testFile], {
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.notEqual(
        runRes.code,
        0,
        `Exported node-test must fail on single-LF truncated SSE event just like verifyHttpStream:\n${runRes.stdout}`
      );
      assert.match(
        runRes.stdout,
        /\bfail\b|not ok/i,
        `Nested node --test must actually execute and report failure:\n${runRes.stdout}\n${runRes.stderr}`
      );
    });
  } finally {
    await srv.close();
  }
});

test("adversarial cycle7 20: test-exporter inline queryJsonPath blocks prototype traversal matching verifyHttpStream", async () => {
  const contract = makeDefaultContract({ domain: "stream", source: "http://127.0.0.1:1" });
  contract.invariants = [
    {
      id: "stream-proto-jp",
      domain: "stream",
      type: "http_stream",
      severity: "hard",
      description: "block prototype jsonPath",
      tags: [],
      sourceId: "src-1",
      tolerance: {},
      input: { method: "GET", path: "/events", format: "ndjson" },
      expected: {
        status: 200,
        orderedEvents: [{ jsonPaths: [{ path: "$.__proto__", equals: {} }] }]
      }
    }
  ];
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end('{"hello":"world"}\n');
  });
  try {
    const oracleOut = await verifyHttpStream(contract.invariants[0], { target: srv.url });
    assert.equal(oracleOut.status, "fail");
    await withTempDir("vc-c7-exp-proto-", async (dir) => {
      const exported = exportContractTests(contract, { format: "node-test" });
      const testFile = path.join(dir, "proto.test.mjs");
      fs.writeFileSync(testFile, exported.code, "utf8");
      const childEnv: Record<string, string | undefined> = { ...process.env, VIBECODE_TARGET: srv.url };
      delete childEnv.NODE_TEST_CONTEXT;
      const runRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ["--test", testFile], {
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.notEqual(
        runRes.code,
        0,
        `Exported node-test must block $.__proto__ traversal just like verifyHttpStream:\n${runRes.stdout}`
      );
      assert.match(
        runRes.stdout,
        /\bfail\b|not ok/i,
        `Nested node --test must actually execute and report failure:\n${runRes.stdout}\n${runRes.stderr}`
      );
    });
  } finally {
    await srv.close();
  }
});
