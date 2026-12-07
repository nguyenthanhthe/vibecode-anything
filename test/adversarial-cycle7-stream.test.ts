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
  decodeWsFrames,
  encodeWsClientFrame,
  ingestStream,
  lockProject,
  makeDefaultContract,
  parseNdjsonText,
  parseSseText,
  parseStreamProbeSpec,
  startRecordingProxy,
  verifyHttpStream,
  verifyWsProtocol,
  writeSpecFile
} from "../dist/index.js";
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



// ============================================================================
// 6. --strict-query & Cross-Platform Safety
// ============================================================================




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




